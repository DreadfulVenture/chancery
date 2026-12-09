// The lane tools: dispatch, steer, worker status, and session discovery —
// the director's command surface over the host session API. Dispatch and
// steering are enqueues; the tools never await a worker's turn and never
// stream one. Each tool returns its reply as both the content text (JSON,
// for a native tool-call caller) and the declared output value — the
// schema is permissive on purpose: the reply shapes are the tests'
// contract, not a runtime validation cliff.

import type { DebugLog } from "./debug.ts";
import { unreadReports } from "./reports.ts";
import { autoWatchBranch } from "./auto-watch.ts";
import type { WatchReply } from "./auto-watch.ts";
import { dispatchLineageLeg } from "./lineage.ts";
import {
  DIRECTOR_STAMP,
  ORIGIN_STAMP,
  STAMP,
  UNATTENDED_POLICY,
  originRecord,
  stampOf,
} from "./stamps.ts";
import { epoch, modelText, stateOf } from "./session-state.ts";
import type { ContextUsage } from "./usage.ts";
import {
  asRow,
  type HostContext,
  type SessionRow,
  type ToolContext,
  type ToolDefinition,
} from "./types.ts";
import {
  mainRepoOf,
  trackWorktree,
  validateDispatchBase,
  worktreeState,
} from "./worktree.ts";
import {
  branchTicketRefusal,
  ticketGateStep,
  type CheckedTicket,
} from "./ticket-gate.ts";
import { verifyDispatchAgent } from "./agent-check.ts";

// The host's session.list is paged; director_sessions walks it. The cap
// keeps a host that keeps serving cursors from spinning the walk forever.
export const SESSION_PAGE_CAP = 10;

// The tool's whole model knob, parsed the way opencode's Model.Ref.parse
// (packages/schema/src/model.ts) parses references: a required provider id
// before the first "/", the model id after it — which may carry its own
// slashes and colons — up to an optional "#variant". The grammar mirrors
// the schema; it does not police beyond it. Returns null when absent and
// undefined when present but malformed.
export function parseModelPin(value: unknown):
  | null
  | undefined
  | {
      providerID: string;
      id: string;
      variant?: string;
      text: string;
    } {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  const providerEnd = text.indexOf("/");
  if (providerEnd <= 0) return undefined;
  const providerID = text.slice(0, providerEnd);
  const variantStart = text.indexOf("#", providerEnd + 1);
  const id = text.slice(
    providerEnd + 1,
    variantStart === -1 ? undefined : variantStart,
  );
  const variant =
    variantStart === -1 ? undefined : text.slice(variantStart + 1);
  if (
    !id ||
    providerID.includes("#") ||
    (variant !== undefined && (!variant || variant.includes("#")))
  ) {
    return undefined;
  }
  return {
    providerID,
    id,
    ...(variant ? { variant } : {}),
    text: `${providerID}/${id}${variant ? `#${variant}` : ""}`,
  };
}

// The slice title a brief without one gets: its first non-blank line,
// cut to 48 characters.
function deriveTitle(brief: string): string {
  const line = brief.split("\n").find((candidate) => candidate.trim());
  const title = line ? line.trim().slice(0, 48) : "";
  return title || "director worker";
}

const dispatchSchema = {
  type: "object",
  properties: {
    directory: {
      type: "string",
      description:
        "Absolute path of the worktree directory the worker session runs in.",
    },
    brief: {
      type: "string",
      description:
        "The work brief delivered verbatim as the worker's waking prompt.",
    },
    agent: {
      type: "string",
      description: "Agent the worker runs as. Default: build.",
    },
    title: {
      type: "string",
      description:
        "Slice name for the session. Derived from the brief when omitted.",
    },
    model: {
      type: "string",
      description:
        'Model the worker runs on, an opencode model reference "provider/model" with an optional "#variant"; the model id may carry slashes and colons (e.g. "example-proxy/auto/example-model", "kilo/baidu/ernie-5.5-preview:free"). Omitted: the host catalog default decides.',
    },
    base: {
      type: "string",
      description:
        'The commit the target worktree\'s HEAD must be at — a ref ("origin/main", a branch name) or a sha. When given, the dispatch validates the worktree at the call and refuses the mismatch named (not a worktree, a detached HEAD, or a HEAD not at this base, both commits named) instead of a worker discovering the staleness mid-turn; the result and the tracking row carry the worktree it validated. Omitted: no validation.',
    },
  },
  required: ["directory", "brief"],
  additionalProperties: false,
};

const steerSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string", description: "The worker session to steer." },
    instruction: {
      type: "string",
      description: "Delivered verbatim as the session's waking prompt.",
    },
  },
  required: ["sessionID", "instruction"],
  additionalProperties: false,
};

const statusSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string", description: "The worker session to read." },
  },
  required: ["sessionID"],
  additionalProperties: false,
};

const sessionsSchema = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

// The dispatch's validated input: a directory, a brief, the agent, the
// slice title (derived when absent), and the parsed model pin.
function dispatchInput(raw: unknown): {
  directory: string;
  brief: string;
  agent: string;
  title: string;
  modelPin: ReturnType<typeof parseModelPin>;
  base: string | undefined;
} {
  const row = asRow(raw);
  const directory = String(row.directory || "").trim();
  if (!directory) throw new Error("director_dispatch: directory is required");
  const brief = String(row.brief || "");
  if (!brief.trim()) throw new Error("director_dispatch: brief is required");
  const agent = String(row.agent || "build").trim() || "build";
  const title = String(row.title || "") || deriveTitle(brief);
  const modelPin = parseModelPin(row.model);
  if (modelPin === undefined)
    throw new Error(
      `director_dispatch: model "${String(row.model).trim()}" must be an opencode model reference: "provider/model" or "provider/model#variant", the model id may carry slashes and colons (e.g. "example-proxy/auto/example-model", "kilo/baidu/ernie-5.5-preview:free")`,
    );
  const base =
    row.base === undefined || row.base === null
      ? undefined
      : String(row.base).trim();
  return { directory, brief, agent, title, modelPin, base };
}

// The worker session's creation: the unattended permission policy rides
// the create call, so it is in place before the waking prompt is
// admitted — first-turn tools are covered, and no reload can lose it —
// the host projects the stamp onto the durable session row. The
// coordinator stamp names the dispatching session; the origin record
// rides the same create call (ADR 20261124-session-origin-signal), so
// the memory client registers the worker's lineage at create time.
async function createWorker(
  ctx: HostContext,
  input: {
    director: string;
    directory: string;
    title: string;
    agent: string;
    modelPin: ReturnType<typeof parseModelPin>;
  },
): Promise<string> {
  const created = await ctx.session.create({
    title: input.title,
    agent: input.agent,
    permissions: UNATTENDED_POLICY,
    metadata: {
      [STAMP]: {
        [DIRECTOR_STAMP]: input.director,
        slice: input.title,
        dispatchedAt: new Date().toISOString(),
        ...(input.modelPin ? { model: input.modelPin.text } : {}),
      },
      [ORIGIN_STAMP]: originRecord(input.director),
    },
    location: { directory: input.directory },
  });
  const sessionID = created?.id;
  if (!sessionID) {
    throw new Error(
      `session.create returned no id: ${JSON.stringify(created)?.slice(0, 200)}`,
    );
  }
  return sessionID;
}

// A pin that cannot resolve is a dispatch error, not a silent default:
// switch before the waking prompt, so an unresolved pin never runs the
// brief on the catalog default.
async function pinModel(
  ctx: HostContext,
  sessionID: string,
  modelPin: NonNullable<ReturnType<typeof parseModelPin>>,
): Promise<void> {
  await ctx.session.switchModel({
    sessionID,
    model: {
      providerID: modelPin.providerID,
      id: modelPin.id,
      ...(modelPin.variant ? { variant: modelPin.variant } : {}),
    },
  });
}

// The dispatch record carries the worktree it validated: the tracking
// row gains the worker session (and the worktree itself, when the module
// had no row for it yet), so the store answers "which sessions own which
// worktrees" for dispatch-adopted worktrees too. A failed record never
// undoes a delivered brief — the mail lane does not depend on the row —
// it is said in the log.
async function recordWorktree(
  ctx: HostContext,
  input: {
    directory: string;
    base: string | null;
    branch: string;
    head: string;
    baseCommit: string;
    owner: string;
    sessionID: string;
  },
): Promise<void> {
  try {
    await trackWorktree(ctx, {
      path: input.directory,
      repo: await mainRepoOf(input.directory),
      branch: input.branch,
      head: input.head,
      base: input.base,
      baseCommit: input.baseCommit,
      owner: input.owner,
      session: input.sessionID,
    });
  } catch (error) {
    console.error(
      `[director] dispatch worktree record failed for ${input.sessionID} at ${input.directory}: ${error}`,
    );
  }
}

// The dispatch reply: the session created, the worktree it validated
// (when a base was given), the pin that rides it, and the wake contract.
function dispatchReply(input: {
  sessionID: string;
  agent: string;
  directory: string;
  title: string;
  modelPin: ReturnType<typeof parseModelPin>;
  validated: { head: string; branch: string; baseCommit: string } | undefined;
  base: string | null;
  ticket?: CheckedTicket;
}): Record<string, unknown> {
  return {
    ok: true,
    sessionID: input.sessionID,
    agent: input.agent,
    directory: input.directory,
    title: input.title,
    ...(input.validated
      ? {
          worktree: {
            path: input.directory,
            branch: input.validated.branch,
            head: input.validated.head,
            base: input.base,
            baseCommit: input.validated.baseCommit,
          },
        }
      : {}),
    ...(input.ticket ? { ticket: input.ticket } : {}),
    ...(input.modelPin ? { model: input.modelPin.text } : {}),
    delivery:
      "waking prompt queued; the turn end files a report and wakes this session — call report_read",
  };
}

// The base-preflight: PRJ-444's branch-vs-worktree validation runs
// before anything is created, so a stale or detached worktree refuses
// at the call with the mismatch named — no session exists to strand.
// The refusal is bare-named like the other pre-flight checks.
async function validatedBase(
  directory: string,
  base: string | undefined,
  steps: string[],
): Promise<{ head: string; branch: string; baseCommit: string } | undefined> {
  if (base === undefined) return undefined;
  if (!base)
    throw new Error(
      "director_dispatch: base, when given, must be a ref or a sha",
    );
  const validated = await validateDispatchBase(directory, base);
  steps.push(
    `validated worktree ${directory} HEAD ${validated.head} (branch ${validated.branch}) at ${base}`,
  );
  return validated;
}

// The catch's failure narration (from @sysread/thatch, src/opencode/
// v2.ts ~784-848, MIT): what completed, and any stranded session. A pin
// that failed leaves the session watched, unpinned, and briefless; the
// narration must say so, because steering or re-dispatching into that
// state is the caller's recovery.
function dispatchFailure(
  error: unknown,
  steps: string[],
  sessionID: string | undefined,
  modelPin: ReturnType<typeof parseModelPin>,
  pinResolved: boolean,
): Error {
  const reason = error instanceof Error ? error.message : String(error);
  const strandedPin =
    modelPin && sessionID && !pinResolved
      ? ` The model pin "${modelPin.text}" did not resolve; the waking prompt was not delivered.`
      : "";
  return new Error(
    `director_dispatch failed: ${reason}. Completed steps: ${steps.length ? steps.join("; ") : "none"}.` +
      (sessionID
        ? ` The session ${sessionID} exists and is watched — name it in director_steer or director_worker_status.${strandedPin}`
        : " No session was created; the directory is the usual suspect (it must already exist)."),
  );
}

function makeDispatchTool(ctx: HostContext, debug: DebugLog): ToolDefinition {
  return {
    name: "director_dispatch",
    description: `Dispatch a worker session: create a new session in \`directory\` running \`agent\` (default "build"), stamp this session as its coordinator, deliver \`brief\` as a waking prompt, pinning \`model\` ("provider/model") to the session first when given, and return immediately with the session id. The worker also gets an unattended permission policy at creation (every action allowed for that session) so its tool calls never wait on a permission ask no headless session could answer; config-level deny rules are overridden for the worker too. Never spawns a subprocess and never streams stdout; each turn end files a report for this session and wakes it with a fixed notice naming the worker session and the unread count — call report_read to read the bodies. Worker text never rides the notice; a long body is cut to its head — to its tail when the text carries no STATUS line — with its last STATUS line, any BLOCKED paragraph, and a pointer to the full text kept. One stored report and at most one notice per turn end (none if the send fails): overlapping plugin activations that see the same turn end are deduped by its event id — in-process by the delivery claim, across restarts by the stored report row, so a replayed terminal event delivers nothing new. A subagent's turns are part of its parent's and never report on their own. A turn interrupted with no recorded reason (a host shutdown) files an interrupted report and wakes you the same way: the host may resume that turn after a restart, and if resumed it reports when it ends. A turn whose final step ended with no text and no tool call — a provider cut mid-execution — files as a truncated report with the same wake. A worker that stays busy across a restart may never report, so check its session (director_worker_status) before re-dispatching or steering it. When \`base\` is given, the target worktree is validated before anything is created: a directory that is not a readable git worktree, a detached HEAD, or a HEAD not exactly at that commit refuses the dispatch at the call with the mismatch named, and the result carries the worktree it validated (path, branch, head, base). The worktree's checked-out branch is also gated: the deployment's ticket resolver (\`ticket_resolve\`) reads the branch name and rules on the binding under the deployment's own ticket convention before anything is created — a name bound to an id the resolver reports as not-found refuses the dispatch named, because the branch name is what links the PR to the ticket — and the result carries the checked ticket (\`ticket\`) with the title the resolver returned, with the title the resolver returned, and no \`ticket\` field when no resolver is wired or the lookup could not rule on the branch — that consult degrades to the gate's named log. The dispatch also registers the mail-watcher's branch watch for the worktree's branch when the watcher family is reachable in this host's registry: every CI run of that branch's head then mails this session unasked, and the reply's \`watch\` field carries the registration (watch id, kind, repo, branch — forget it with watcher_forget when the slice closes; a watch another session already owns carries \`claimed: true, claimedBy\` — its verdict rides mail to that session, not here — and a self-owned re-register carries \`existing: true\`) or, where the watcher family is absent or the registration fails, a named \`{registered: false, reason}\` degrade that never fails the dispatch. The named agent itself is verified before anything is created: the running instance's served agent list is compared against the definitions deployed on this host, a served definition that differs from the deployed file refuses the dispatch named ("the running opencode serves a stale <agent> definition — restart opencode"), and a shipped definition the instance does not serve refuses the same way — with no readable surface the check degrades to a named log and the dispatch proceeds. The dispatch also files the worker's memory lineage registration itself (parent = this session, initiator agent) into the memory queue the deployment drains — the link stands from create time rather than the worker's own client's first prompt; a deployment that names no memory queue, or a failed write, is a named log and the dispatch proceeds.`,
    input: dispatchSchema,
    output: { type: "object", additionalProperties: true },
    execute: (raw, context) => executeDispatch(ctx, debug, raw, context),
  };
}

// The worker's start: the session created and stamped, the model pin
// switched before the waking prompt (a pin that cannot resolve is a
// dispatch error, not a silent default — an unresolved pin never runs
// the brief on the catalog default), and the brief admitted. The steps
// narrate the completed ones, and the progress recorder is filled as
// each step lands, so a mid-start failure narrates the stranded state.
async function startWorker(
  ctx: HostContext,
  input: {
    director: string;
    directory: string;
    title: string;
    brief: string;
    agent: string;
    modelPin: ReturnType<typeof parseModelPin>;
  },
  steps: string[],
  progress: { sessionID?: string; pinResolved?: boolean },
): Promise<void> {
  const sessionID = await createWorker(ctx, input);
  progress.sessionID = sessionID;
  steps.push(
    `created session ${sessionID} in ${input.directory} (agent ${input.agent}) with the unattended permission policy`,
  );
  // The worker's own location activation adopts it from the stamp
  // and delivers its turn ends; the dispatching activation tracks
  // nothing, so it cannot become a second deliverer.
  steps.push(`${sessionID} reports to this director`);
  if (input.modelPin) {
    await pinModel(ctx, sessionID, input.modelPin);
    progress.pinResolved = true;
    steps.push(`${sessionID} pinned to model ${input.modelPin.text}`);
  }
  await ctx.session.prompt({ sessionID, text: input.brief });
  steps.push("brief admitted as waking prompt");
}

// The branch gate leg (PRJ-576): the worktree's checked-out branch
// resolved through the injected ticket resolver before anything is
// created. A directory with no readable HEAD carries no branch to gate,
// and the base validation refuses those when base is given — but the
// read reports itself: an unreadable worktree is a degrade the header's
// rule names, never a silent pass.
async function dispatchBranchGate(
  ctx: HostContext,
  director: string,
  directory: string,
  steps: string[],
): Promise<CheckedTicket | undefined> {
  let branch: string | null = null;
  try {
    branch = (await worktreeState(directory)).branch;
  } catch (error) {
    console.error(
      `[director] the dispatch's branch read for ${directory} failed (${error instanceof Error ? error.message : error}) — no branch to gate, the dispatch proceeds ungated`,
    );
    branch = null;
  }
  const gate = await branchTicketRefusal(ctx, director, branch ?? "");
  if (gate.gate === "refuse")
    throw new Error(`director_dispatch: ${gate.reason}`);
  if (gate.ticket) steps.push(ticketGateStep(gate.ticket));
  return gate.ticket;
}

// The agent pre-flight (DV-347): the named agent's served definition is
// compared against the deployed one before anything is created, so a
// stale or missing agent refuses the dispatch named instead of
// stranding a worker whose first turn fails with AgentNotFoundError —
// or, on a host the reload has not reached, silently runs the old
// definition. A can't-verify degrade keeps the error line, never a
// silent pass.
async function dispatchAgentPreflight(
  ctx: HostContext,
  agent: string,
  steps: string[],
): Promise<void> {
  const agentCheck = await verifyDispatchAgent(ctx, agent);
  if (agentCheck.status === "refused")
    throw new Error(`director_dispatch: ${agentCheck.reason}`);
  if (agentCheck.status === "degraded")
    console.error(
      `[director] dispatch agent check degraded for "${agent}": ${agentCheck.reason}`,
    );
  else steps.push(agentCheck.note);
}

async function executeDispatch(
  ctx: HostContext,
  debug: DebugLog,
  raw: unknown,
  context: ToolContext | undefined,
): Promise<{ content: string; output: unknown }> {
  const director = context?.sessionID;
  if (!director)
    throw new Error("director_dispatch: tool context carried no session id");
  const { directory, brief, agent, title, modelPin, base } = dispatchInput(raw);

  // from @sysread/thatch (src/opencode/v2.ts ~784-848, MIT): the failure-narration
  // pattern — a completed-steps log, and a catch that names what completed and
  // any stranded session.
  const steps: string[] = [];
  const progress: { sessionID?: string; pinResolved?: boolean } = {};
  await dispatchAgentPreflight(ctx, agent, steps);
  const ticket = await dispatchBranchGate(ctx, director, directory, steps);
  const validated = await validatedBase(directory, base, steps);
  try {
    await startWorker(
      ctx,
      { director, directory, title, brief, agent, modelPin },
      steps,
      progress,
    );
    return await finishDispatch(ctx, debug, context, {
      director,
      directory,
      title,
      agent,
      modelPin,
      base: base ?? null,
      validated,
      progress,
      steps,
      ticket,
    });
  } catch (error) {
    throw dispatchFailure(
      error,
      steps,
      progress.sessionID,
      modelPin,
      progress.pinResolved === true,
    );
  }
}

// The tracking row the validated worktree lands (PRJ-444): the worker
// session joins the row the dispatch adopted.
async function recordDispatchWorktree(
  ctx: HostContext,
  input: {
    director: string;
    directory: string;
    base: string | null;
    validated: { head: string; branch: string; baseCommit: string };
    sessionID: string;
  },
): Promise<void> {
  await recordWorktree(ctx, {
    directory: input.directory,
    base: input.base,
    branch: input.validated.branch,
    head: input.validated.head,
    baseCommit: input.validated.baseCommit,
    owner: input.director,
    sessionID: input.sessionID,
  });
}

// The post-start tail: the validated worktree rides the tracking row,
// the dispatch is logged, and the reply carries the session, the
// worktree, and the pin.
async function finishDispatch(
  ctx: HostContext,
  debug: DebugLog,
  context: ToolContext | undefined,
  input: {
    director: string;
    directory: string;
    title: string;
    agent: string;
    modelPin: ReturnType<typeof parseModelPin>;
    base: string | null;
    validated: { head: string; branch: string; baseCommit: string } | undefined;
    progress: { sessionID?: string; pinResolved?: boolean };
    steps: string[];
    ticket?: CheckedTicket;
  },
): Promise<{ content: string; output: unknown }> {
  if (input.validated) {
    await recordDispatchWorktree(ctx, {
      director: input.director,
      directory: input.directory,
      base: input.base,
      validated: input.validated,
      sessionID: input.progress.sessionID!,
    });
  }
  dispatchLineageLeg(input.steps, {
    sessionID: input.progress.sessionID!,
    director: input.director,
    directory: input.directory,
  });
  return dispatchTail(ctx, debug, context, input);
}

// The post-filing tail: the dispatch is logged, the branch watch resolves,
// and the reply carries the session, the worktree, and the pin.
async function dispatchTail(
  ctx: HostContext,
  debug: DebugLog,
  context: ToolContext | undefined,
  input: {
    director: string;
    directory: string;
    title: string;
    agent: string;
    modelPin: ReturnType<typeof parseModelPin>;
    base: string | null;
    validated: { head: string; branch: string; baseCommit: string } | undefined;
    progress: { sessionID?: string; pinResolved?: boolean };
    steps: string[];
    ticket?: CheckedTicket;
  },
): Promise<{ content: string; output: unknown }> {
  debug("dispatch", {
    session: input.progress.sessionID,
    director: input.director,
    directory: input.directory,
    agent: input.agent,
  });
  const watch = await dispatchWatchLeg(ctx, debug, context, input.steps, {
    sessionID: input.progress.sessionID!,
    directory: input.directory,
    branch: input.validated?.branch,
  });
  const reply = dispatchReply({
    sessionID: input.progress.sessionID!,
    agent: input.agent,
    directory: input.directory,
    title: input.title,
    modelPin: input.modelPin,
    validated: input.validated,
    base: input.base,
    ticket: input.ticket,
  });
  reply.watch = watch;
  return { content: JSON.stringify(reply), output: reply };
}

// The dispatch's auto-watch leg (PRJ-581): the watcher family registers
// the worktree branch's watch, so the head's CI verdicts mail this
// session unasked. A named degrade never fails the dispatch; the
// degrade is the deployment-side residual (the watcher family may not
// be enrolled on every host's daemon).
async function dispatchWatchLeg(
  ctx: HostContext,
  debug: DebugLog,
  context: ToolContext | undefined,
  steps: string[],
  io: { sessionID: string; directory: string; branch: string | undefined },
): Promise<WatchReply> {
  const watch = await autoWatchBranch(
    ctx,
    io.sessionID,
    io.directory,
    io.branch,
    context,
    debug,
  );
  if (watch.registered) {
    steps.push(
      `${io.sessionID} watched: ${watch.kind} ${watch.repo}@${watch.branch} (watch ${watch.id}${watch.claimed ? `, claimed by ${watch.claimedBy}` : watch.existing ? ", self-owned" : ""})${watch.prReviews.registered ? `, reviews watch ${watch.prReviews.id} on pr ${watch.prReviews.pr}${watch.prReviews.base ? ` (base ${watch.prReviews.base})` : ""}` : ""}`,
    );
    if (!watch.prReviews.registered) {
      // The designed not-yet degrades (no open pull request yet, a
      // stale row) are the leg's common path — the next dispatch
      // re-resolves them — so they ride the debug surface, and the
      // genuine degrades keep the error line.
      if (watch.prReviews.designed)
        debug("watch.prReviews.not-yet", {
          session: io.sessionID,
          reason: watch.prReviews.reason,
        });
      else
        console.error(
          `[director] dispatch auto-watch pr-reviews degraded for ${io.sessionID}: ${watch.prReviews.reason}`,
        );
    }
  } else
    console.error(
      `[director] dispatch auto-watch degraded for ${io.sessionID}: ${watch.reason}`,
    );
  return watch;
}
// The steer reply: whether the steered session reports back, and to
// whom.
function steerReply(
  sessionID: string,
  mailTo: string | null,
): Record<string, unknown> {
  return mailTo
    ? {
        ok: true,
        sessionID,
        delivery: "waking prompt queued",
        turnMail: mailTo,
        note: "the turn end files a report for this director — read it with report_read",
      }
    : {
        ok: true,
        sessionID,
        delivery: "waking prompt queued",
        turnMail: null,
        note: "not a dispatched worker: no turn report will be filed",
      };
}

function makeSteerTool(ctx: HostContext, debug: DebugLog): ToolDefinition {
  return {
    name: "director_steer",
    description: `Deliver \`instruction\` to an existing session as a waking prompt and return immediately. Turn-end reports flow for dispatched workers; the result names whether this session reports back. Each turn end files one stored report and sends at most one wake notice (none if the send fails), deduped by its event id across overlapping plugin activations; report_read returns the bodies.`,
    input: steerSchema,
    output: { type: "object", additionalProperties: true },
    execute: async (raw, context: ToolContext | undefined) => {
      const input = asRow(raw);
      const sessionID = String(input.sessionID || "").trim();
      const instruction = String(input.instruction || "");
      if (!sessionID) throw new Error("director_steer: sessionID is required");
      if (!instruction.trim())
        throw new Error("director_steer: instruction is required");
      let info;
      try {
        info = await ctx.session.get({ sessionID });
      } catch {
        // from @sysread/thatch (src/opencode/v2.ts ~877, MIT): the dead-target refusal's
        // opening clause ("No live session with id ..."); the rest is ours.
        throw new Error(
          `No live session with id ${sessionID}. It may have been deleted or lives on another host — ` +
            "director_worker_status with a known-dispatched id to recover a handle.",
        );
      }
      // A stamped session steers fine from anywhere: its mail flows to the
      // director its stamp names, never to the steering director, and is
      // delivered from the worker's own location, never from here.
      const mailTo = stampOf(info?.metadata);
      await ctx.session.prompt({ sessionID, text: instruction });
      debug("steer", {
        session: sessionID,
        director: context?.sessionID,
        mailTo: mailTo ?? null,
      });
      const reply = steerReply(sessionID, mailTo ?? null);
      return { content: JSON.stringify(reply), output: reply };
    },
  };
}

// Unread mail the caller has not pulled yet: from this worker, and in
// total. A failed scan omits the fields — the status itself does not
// depend on the store.
async function unreadSummary(
  ctx: HostContext,
  caller: string,
  sessionID: string,
): Promise<
  | {
      fromThisWorker: number;
      total: number;
      truncated: boolean;
    }
  | undefined
> {
  try {
    const scan = await unreadReports(ctx, caller);
    return {
      fromThisWorker: scan.unread.filter(
        (item) => item.row.worker === sessionID,
      ).length,
      total: scan.unread.length,
      truncated: scan.truncated,
    };
  } catch (error) {
    console.error(`[director] unread count for worker_status failed: ${error}`);
    return undefined;
  }
}

// The status reply: the session's live fields, the stamp, the unread
// mail, and the context usage — each absent field omitted.
function statusReply(
  sessionID: string,
  info: SessionRow | undefined,
  stamp: string | null,
  unread: Awaited<ReturnType<typeof unreadSummary>> | undefined,
  usage: ContextUsage | undefined,
): Record<string, unknown> {
  // The pin reads as "providerID/modelID" for the caller. The host's
  // live model record wins; the pin the dispatch stamp carries is the
  // fallback when the host row reports none.
  return {
    ok: true,
    sessionID,
    title: info?.title ?? null,
    agent: info?.agent ?? null,
    model:
      modelText(info?.model) ??
      asRow(asRow(info?.metadata)[STAMP]).model ??
      null,
    directory: info?.location?.directory ?? null,
    state: stateOf(info ?? {}),
    outcome: info?.outcome ?? null,
    watched: Boolean(stamp),
    dispatchedBy: stamp ?? null,
    ...(unread
      ? {
          unreadReportsFromWorker: unread.fromThisWorker,
          unreadReportsTotal: unread.total,
          ...(unread.truncated ? { unreadTruncated: true } : {}),
        }
      : {}),
    ...(usage
      ? {
          contextTokens: usage.tokens,
          contextWindow: usage.window,
          contextShare: usage.share,
        }
      : {}),
  };
}

function makeStatusTool(
  ctx: HostContext,
  debug: DebugLog,
  contextUsage: (sessionID: string) => Promise<ContextUsage | undefined>,
): ToolDefinition {
  return {
    name: "director_worker_status",
    description: `Read a session's live state from the session API: busy or idle, its last completed outcome, location, dispatch stamp, how many of its reports are unread for you, and its context usage when it is readable (contextTokens measured against contextWindow, with contextShare; measured the way compaction measures it, from the worker's last completed step event — replayed from the transcript once per session when no step measurement is held, after a restart — omitted when there are no usable tokens or the model has no known window). contextWindow belongs to the model the measurement was taken under — the sample's model ref, not the session's live model field, so a session that switched models mid-flight reports the window the tokens were measured under. Convenience only — it is never authoritative over the worktree; landed work is verified in the worktree itself.`,
    input: statusSchema,
    output: { type: "object", additionalProperties: true },
    execute: async (raw, context: ToolContext | undefined) => {
      const input = asRow(raw);
      const sessionID = String(input.sessionID || "").trim();
      if (!sessionID)
        throw new Error("director_worker_status: sessionID is required");
      let info;
      try {
        info = await ctx.session.get({ sessionID });
      } catch {
        // from @sysread/thatch (src/opencode/v2.ts ~877, MIT): the same dead-target
        // refusal phrasing director_steer carries.
        throw new Error(
          `No live session with id ${sessionID}. It may have been deleted or never created.`,
        );
      }
      const stamp = stampOf(info?.metadata);
      const caller = context?.sessionID;
      const unread = caller
        ? await unreadSummary(ctx, caller, sessionID)
        : undefined;
      // PRJ-522: the worker's context usage rides the status whenever it
      // is readable — the threshold gates only the notice clause, never
      // the number. An absent or failed read omits the fields. The
      // window is the model the sample was measured under: the ref
      // rides the step's start event (or the fallback's anchor), so a
      // session whose row switched models still reports the window its
      // tokens were measured against.
      const usage = await contextUsage(sessionID);
      const reply = statusReply(sessionID, info, stamp, unread, usage);
      return { content: JSON.stringify(reply), output: reply };
    },
  };
}

// One listed row onto the five read-only fields, deduped by session id.
// A session id the page walk listed twice enumerates once, and the
// first sighting stands. Throws when the row is unusable; the caller
// counts and names the skip.
function readSessionRow(
  row: unknown,
  seenIDs: Set<string>,
): {
  sessionID: string;
  directory: string | null;
  agent: string | null;
  state: string;
  lastTurnEnd: number | null;
} {
  const record = asRow(row);
  const time = asRow(record.time);
  const location = asRow(record.location);
  const id = typeof record.id === "string" ? record.id.trim() : "";
  if (!id) {
    throw new Error(
      row === null || typeof row !== "object"
        ? "not a session object"
        : "no usable id",
    );
  }
  if (seenIDs.has(id))
    throw new Error(
      `session ${id} was listed again on the page walk; enumerated once`,
    );
  seenIDs.add(id);
  return {
    sessionID: id,
    directory:
      typeof location.directory === "string" ? location.directory : null,
    agent:
      typeof record.agent === "string" && record.agent ? record.agent : null,
    state: stateOf(row),
    // While an execution runs, time.idle holds the previous turn's
    // end — which is what "last turn end" means in either state.
    // The host emits no time.idle at all for a session that has
    // never ended a turn, so absence means "never ended a turn":
    // null, never an invented epoch zero.
    lastTurnEnd: epoch(time.idle) ?? null,
  };
}

// The enumeration: page-walk the host's list, dedupe by session id, and
// render the five read-only fields per session. A row that cannot be
// read is skipped named, never fatal.
function enumeratedRows(rows: unknown[]): {
  sessions: Array<{
    sessionID: string;
    directory: string | null;
    agent: string | null;
    state: string;
    lastTurnEnd: number | null;
  }>;
  skipped: number;
} {
  const sessions: Array<{
    sessionID: string;
    directory: string | null;
    agent: string | null;
    state: string;
    lastTurnEnd: number | null;
  }> = [];
  const seenIDs = new Set<string>();
  let skipped = 0;
  for (const [index, row] of rows.entries()) {
    const skip = (reason: string): void => {
      skipped += 1;
      console.error(
        `[director] director_sessions: skipped session row ${index + 1} of ${rows.length}: ${reason}`,
      );
    };
    try {
      sessions.push(readSessionRow(row, seenIDs));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A listed-again id is named on its own line, not as a skip.
      if (message.includes("listed again"))
        console.error(`[director] director_sessions: ${message}`);
      else skip(`row could not be read: ${error}`);
    }
  }
  return { sessions, skipped };
}

function makeSessionsTool(ctx: HostContext): ToolDefinition {
  return {
    // PRJ-342: the enumeration answer to "poll each director". The truth
    // source is the session API alone, no second state store.
    name: "director_sessions",
    description: `Enumerate the sessions the host's session API knows, so a coordinator can poll or steer lanes whose ids it does not already hold: per session, its id, workspace directory, agent, state (busy or idle, read from the session's time record exactly as director_worker_status reads it), and the epoch-millis timestamp of the session's last turn end (null for a session that has never ended one — the host omits time.idle until a turn has ended). Sorted most-recent-turn first; a session with no turn yet sorts last. The walk reads at most ${SESSION_PAGE_CAP} pages of the host's list, dedupes the rows by session id, and when a cursor is still pending after that cap the result carries truncated: true, holding only what the walk reached. Posture: the tool surfaces every session the host's session API knows; filtering is by lane/workspace at the caller's side. Read-only: this tool performs no writes, reads no message contents, and returns no session metadata — only the five fields above. It requires the client surface's session.list; when that surface lacks the method, this tool fails with a named error and tries no fallback.`,
    input: sessionsSchema,
    output: { type: "object", additionalProperties: true },
    execute: async () => {
      if (typeof ctx.session?.list !== "function") {
        throw new Error(
          "director_sessions: the client surface lacks session.list — no enumeration surface exists on this host (no fallback is attempted)",
        );
      }
      let cursor: string | undefined;
      const rows: SessionRow[] = [];
      for (let page = 0; page < SESSION_PAGE_CAP; page += 1) {
        const listed = await ctx.session.list(cursor ? { cursor } : undefined);
        const pageRows = Array.isArray(listed) ? listed : (listed?.data ?? []);
        rows.push(...pageRows);
        cursor = Array.isArray(listed) ? undefined : listed?.cursor?.next;
        if (!cursor) break;
      }
      const truncated = Boolean(cursor);
      const { sessions, skipped } = enumeratedRows(rows);
      // Most recent turn first; a session with no turn end (yet) sorts
      // after every session that has one.
      sessions.sort(
        (a, b) =>
          (b.lastTurnEnd ?? Number.NEGATIVE_INFINITY) -
          (a.lastTurnEnd ?? Number.NEGATIVE_INFINITY),
      );
      if (truncated) {
        console.error(
          `[director] director_sessions: stopped at the ${SESSION_PAGE_CAP}-page cap with a cursor pending; the result is truncated`,
        );
      }
      const reply = {
        ok: true,
        sessions,
        skipped,
        ...(truncated ? { truncated } : {}),
      };
      return { content: JSON.stringify(reply), output: reply };
    },
  };
}

// The four lane tools share the session API and the reply shape.
export function makeLaneTools(
  ctx: HostContext,
  debug: DebugLog,
  contextUsage: (sessionID: string) => Promise<ContextUsage | undefined>,
): {
  dispatch: ToolDefinition;
  steer: ToolDefinition;
  status: ToolDefinition;
  sessions: ToolDefinition;
} {
  return {
    dispatch: makeDispatchTool(ctx, debug),
    steer: makeSteerTool(ctx, debug),
    status: makeStatusTool(ctx, debug, contextUsage),
    sessions: makeSessionsTool(ctx),
  };
}
