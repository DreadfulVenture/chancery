/**
 * The acceptance harness's pass machinery (PRJ-548, DV-626): the intake
 * posts, the per-event settle waits over the bot's journal, the
 * review-shaped pass over one boot, and the reply-shaped pass.
 * `runtime-compat-run.ts` owns the boots; these functions own the shape
 * each pass asserts, parameterized by the deps the runner composes.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { spawn } from "node:child_process";

/** One boot's reachables: the serve and bot bases, the two fakes' ports
 * for the diagnostics, the env file, the child process, and the config
 * home. */
export interface Boot {
  /** The serve's base URL (the probes' target). */
  serveUrl: string;
  /** The bot's intake base. */
  botBase: string;
  mockEvents: string;
  fakeBase: string;
  /** Both bound bases, for the diagnostics. */
  mockBound: string;
  fakeBound: string;
  envFile: string;
  stack: ReturnType<typeof spawn>;
  configHome: string;
}

/** The state the passes read that is not on a boot: the bot's journal
 * dir, the serve's log dir, the fixture head, and the fixture identity. */
export interface PassDeps {
  botState: string;
  /** The XDG_DATA_HOME the serve writes its log under. */
  serveDataDir: string;
  headSha: string;
  repo: string;
  pr: number;
  /** One pass's settle bound; the deadline failure names it. */
  runTimeoutMs: number;
}

/** Post one intake event. The runs surface carries the review kind's rows
 * only, keyed by nothing a caller can match a pass on beyond its repo and
 * PR; the reply pass reads its own settle evidence off the fakes instead. */
export async function postIntakeEvent(
  boot: Boot,
  event: {
    eventId: string;
  } & Record<string, unknown>,
): Promise<void> {
  if (boot.stack.exitCode !== null) {
    throw new Error("the stack exited before the event was posted");
  }
  const accepted = await fetch(`${boot.botBase}/v1/events`, {
    method: "POST",
    headers: {
      authorization: `Bearer event-secret`,
      "content-type": "application/json",
    },
    body: JSON.stringify(event),
    signal: AbortSignal.timeout(15_000),
  });
  if (accepted.status !== 202) {
    throw new Error(
      `the intake refused the event with ${accepted.status}: ${await accepted.text()}`,
    );
  }
}

/** Wait for the review run's own settle in the bot's journal: the review
 * record for the pass's own eventId with a settled outcome. The runs
 * surface carries no per-event key, and a state dir shared across boots
 * leaves the other boot's rows standing in the window — the journal line
 * is the per-event ground truth both boots write. The loop carries the
 * stack-exit watchdog: a boot that dies mid-flight fails the wait by
 * name instead of burning the deadline on a settle that never comes. */
export async function awaitReviewSettle(
  boot: Boot,
  deps: PassDeps,
  eventId: string,
): Promise<{ outcome: string; failure?: { stage: string; message: string } }> {
  const runDeadline = Date.now() + deps.runTimeoutMs;
  const journalFile = join(deps.botState, "reviews.jsonl");
  for (;;) {
    if (boot.stack.exitCode !== null) {
      throw new Error(`the stack exited while the review run was in flight`);
    }
    const record = readJournal(journalFile).find(
      (row) =>
        row.eventId === eventId &&
        (row.outcome === "posted" ||
          row.outcome === "failed" ||
          row.outcome === "skipped"),
    );
    if (record) {
      return { outcome: record.outcome ?? "", failure: record.failure };
    }
    if (Date.now() > runDeadline) {
      throw new Error(
        `the review run ${eventId} never settled within ${deps.runTimeoutMs / 1000}s`,
      );
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/** The journal's records, read fresh; a missing file reads empty. */
function readJournal(journalFile: string): Array<{
  eventId?: string;
  outcome?: string;
  failure?: { stage: string; message: string };
}> {
  try {
    return readFileSync(journalFile, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map(
        (line) =>
          JSON.parse(line) as {
            eventId?: string;
            outcome?: string;
            failure?: { stage: string; message: string };
          },
      );
  } catch {
    return [];
  }
}

/** Wait for one event row's shape to appear on a boot's fake feed, with
 * a matcher the pass composes. The loop carries the stack-exit watchdog:
 * a boot that dies mid-flight fails the wait by name instead of burning
 * the deadline. */
async function awaitFakeRow<T = unknown>(
  boot: Boot,
  url: string,
  match: (row: { kind: string; [k: string]: unknown }) => boolean,
  what: string,
  deps: PassDeps,
): Promise<T[]> {
  const deadline = Date.now() + deps.runTimeoutMs;
  let rows: Array<{ kind: string; [k: string]: unknown }> = [];
  while (Date.now() < deadline) {
    if (boot.stack.exitCode !== null) {
      throw new Error(`the stack exited while the pass was in flight`);
    }
    const feed = (await fetch(url)
      .then((r) => r.json())
      .catch(() => null)) as {
      events?: Array<{ kind: string; [k: string]: unknown }>;
      [k: string]: unknown;
    } | null;
    rows = (feed?.events ?? []).filter(match);
    if (rows.length > 0) return rows as unknown as T[];
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(
    `${what} never appeared on the fake feed within ${deps.runTimeoutMs / 1000}s`,
  );
}

// The review-shaped pass: one review event through the bot's intake —
// the pipeline guards, the per-PR worktree from the fixture repo, the
// reviewer session running its own skill flow (the review-pr load the
// package's own tree serves) and, with the plugin live (the wired boot),
// its own recall out of the memory store — the post through the
// deployment's forge MCP, and the bookkeeping lookup. A boot whose
// memory is broken or absent asserts the outage shape instead: the
// review still posts, and no memory call ever reached the door. The
// daemon-down boot additionally asserts the named failure line: the
// serve's own log file carries the memory server's connection failure at
// its default verbosity — the pipeline owns no memory line anymore (the
// gateway retired with DV-626), so the serve's log is the surface that
// survived at default verbosity.
export async function reviewPass(
  boot: Boot,
  deps: PassDeps,
  n: number,
  expectMemoryRecall: boolean,
  expectMemoryFailure = false,
): Promise<void> {
  const event = {
    kind: "review_requested",
    eventId: `zt-accept-event-${n}`,
    repo: deps.repo,
    pr: deps.pr,
    requesterLogin: "example-user",
    commentId: `zt-accept-comment-${n}`,
    text: "please review",
  };
  await postIntakeEvent(boot, event);
  const settled = await awaitReviewSettle(boot, deps, event.eventId);
  if (settled.outcome !== "posted") {
    throw new Error(
      `the review run settled ${settled.outcome}: ${JSON.stringify(settled.failure ?? {})}`,
    );
  }

  // The landed review's evidence: the fake forge recorded one post (via
  // the reviewer session's MCP tool), against the head the event named,
  // and the skill load row says the package's own tree served review-pr
  // into the session.
  const fakeEvents = (await fetch(`${boot.fakeBase}/events`).then((r) =>
    r.json(),
  )) as {
    events: Array<{ kind: string; at: number; detail?: unknown }>;
    posts: Array<{ via: string; expectedHeadSha: string; body: string }>;
  };
  const post = fakeEvents.posts.at(-1);
  if (!post) {
    throw new Error(
      "the fake forge recorded no review post: the session never landed the review",
    );
  }
  if (post.via !== "mcp") {
    throw new Error(
      `the review landed via ${post.via}, not the deployment's forge MCP`,
    );
  }
  if (post.expectedHeadSha !== deps.headSha) {
    throw new Error(
      `the review landed against ${post.expectedHeadSha}, not the requested head ${deps.headSha}`,
    );
  }
  const skillRow = (await (await fetch(boot.mockEvents)).json())
    .filter(
      (e: { kind: string; stage?: string; succeeded?: boolean }) =>
        e.kind === "review-flow" && e.stage === "skill-loaded",
    )
    .at(-1) as { succeeded?: boolean } | undefined;
  if (!skillRow?.succeeded) {
    throw new Error(
      "the reviewer session's skill load did not return the review-pr content: the package's skills tree never reached the session",
    );
  }
  if (!expectMemoryRecall) {
    // The outage boot's shape: the review posted with no memory door call
    // of any kind — a memory leg that is inert or failed-at-call — and
    // the review runs anyway.
    const doorRows = fakeEvents.events.filter(
      (e: { kind: string; detail?: unknown }) =>
        e.kind === "mcp-call" &&
        (e.detail as { server?: string } | undefined)?.server === "memory",
    );
    if (doorRows.length > 0) {
      throw new Error(
        `the memory-outage boot's review session reached the memory door ${doorRows.length} time(s): the plugin was to be working off a dead daemon or inert, not half-wired to a door`,
      );
    }
    console.log(
      "zt accept: the outage boot's review landed a posted review with no memory call",
    );
    if (expectMemoryFailure) {
      // The daemon-down boot's named failure line (DV-626 review 22017):
      // the serve's own log file — the surface that carries it at default
      // verbosity, since the pipeline owns no memory line with the
      // gateway retired — must name the memory server's failure.
      const serveLog = join(deps.serveDataDir, "opencode/log/opencode.log");
      let logText = "";
      try {
        logText = readFileSync(serveLog, "utf8");
      } catch {
        throw new Error(
          `the serve's log file at ${serveLog} is unreadable: the memory failure line cannot be asserted against anything`,
        );
      }
      const failed = logText
        .split("\n")
        .filter(
          (line) =>
            line.includes("level=WARN") &&
            line.includes("mcp http request failed") &&
            line.includes("server=memory"),
        );
      if (failed.length === 0) {
        throw new Error(
          `the serve's log carried no memory-server failure line at default verbosity: the daemon-down boot was to name its failure (the file read ${logText.length} bytes)`,
        );
      }
      console.log(
        "zt accept: the daemon-down boot's serve log names the memory server's failure at default verbosity",
      );
    }
    return;
  }
  // The memory-in-session boot's shape: the reviewer session's own recall
  // reached the memory door — the session's cwd is the review worktree,
  // so the recall is scoped to the repository the run reviewed.
  const recallRows = fakeEvents.events.filter(
    (e: { kind: string; detail?: unknown }) =>
      e.kind === "mcp-call" &&
      (e.detail as { server?: string; tool?: string } | undefined)?.server ===
        "memory" &&
      (e.detail as { tool?: string }).tool === "memory_recall",
  );
  const recall = recallRows.at(-1) as
    | { detail?: { arguments?: { cwd?: string; query?: string } } }
    | undefined;
  if (!recall) {
    throw new Error(
      "the reviewer session never recalled from the memory door: the review flow's recall leg never moved into the session",
    );
  }
  const cwd = recall.detail?.arguments?.cwd ?? "";
  if (!cwd.startsWith(join(deps.botState, "worktrees"))) {
    throw new Error(
      `the recall was stamped at cwd ${JSON.stringify(cwd)}, not the review worktree the session sits in`,
    );
  }
  console.log(
    "zt accept: the reviewer session recalled from the memory door at the review worktree",
  );
}

// The reply-shaped pass (DV-626): a reply to the review the review pass
// landed runs the answer session, which stores its durable learning
// through its own memory tools and then answers. The gate on the
// memory door: exactly one session-native memory_remember, stamped with
// the plugin's conversation link and the reply session's cwd (the
// repo's canonical clone — the pipeline hands the session the same
// checkout the old server-side write stamped by hand), and the answer
// posted in thread.
export async function replyPass(boot: Boot, deps: PassDeps): Promise<void> {
  // The target comment the reply points at: the same read the
  // bookkeeping lookup made, so the event's inReplyTo is an id the
  // bot's index really holds.
  const lookup = (await fetch(
    `${boot.fakeBase}/review?repo=${encodeURIComponent(deps.repo)}&pr=${deps.pr}`,
  ).then((r) => r.json())) as { reviewCommentId?: string };
  const reviewId = lookup.reviewCommentId;
  if (!reviewId) {
    throw new Error("the reply pass found no landed review to reply to");
  }
  await postIntakeEvent(boot, {
    kind: "reply",
    eventId: "zt-accept-reply-1",
    repo: deps.repo,
    pr: deps.pr,
    authorLogin: "example-user",
    inReplyTo: reviewId,
    commentId: "zt-accept-reply-comment-1",
    text: "You approved this, but why is README the only change?",
  });
  // The answer's settle evidence is the answer's forge post: the answers
  // the reply session ran end in a posted threaded reply, or the pass
  // stalls to its deadline and the diagnostics carry what ran.
  await awaitFakeRow(
    boot,
    `${boot.fakeBase}/events`,
    (row) => row.kind === "reply-post",
    "the posted answer",
    deps,
  );
  const eventFeed = (await fetch(`${boot.fakeBase}/events`).then((r) =>
    r.json(),
  )) as { events?: Array<{ kind: string; detail?: unknown }> };
  const events = eventFeed.events ?? [];
  const replyPosted = events.filter((e) => e.kind === "reply-post");
  if (replyPosted.length === 0) {
    throw new Error("the answer never landed in the thread");
  }
  const rememberRows = events.filter(
    (e: { kind: string; detail?: unknown }) =>
      e.kind === "mcp-call" &&
      (e.detail as { server?: string; tool?: string } | undefined)?.server ===
        "memory" &&
      (e.detail as { tool?: string }).tool === "memory_remember",
  );
  if (rememberRows.length !== 1) {
    throw new Error(
      `the memory door recorded ${rememberRows.length} memory_remember call(s), not the answer session's one session-native write`,
    );
  }
  const remember = (
    rememberRows[0] as {
      detail?: {
        arguments?: {
          content?: string;
          source?: string;
          cwd?: string;
          conversation_id?: string;
        };
      };
    }
  ).detail;
  if (
    !remember?.arguments?.content ||
    !remember.arguments.content.includes("zt-accept-reply-learning")
  ) {
    throw new Error(
      `the session-native remember carried no learning marker: ${JSON.stringify(remember?.arguments?.content ?? "")}`,
    );
  }
  if (!remember.arguments.conversation_id) {
    throw new Error(
      "the session-native remember carried no conversation link: the plugin's session stamp never reached the write",
    );
  }
  const cwd = remember.arguments.cwd ?? "";
  if (!cwd.startsWith(join(deps.botState, "canonical-clones"))) {
    throw new Error(
      `the reply write was stamped at cwd ${JSON.stringify(cwd)}, not the repo's canonical clone the session sits in`,
    );
  }
  console.log(
    "zt accept: the reply's learning was stored by the session itself at the canonical clone",
  );
}
