// Coordination patterns (failure narration, coordinator stamps) derived
// from @sysread/thatch's opencode v2 coordinator, MIT — see LICENSE.

// The director module (PRJ-317): directors dispatch and steer worker sessions
// in-process over the host session API — no `opencode run` subprocess, no
// stdout event stream. The dispatching session id is stamped into the
// child's session metadata at create time; each watched child's turn end
// files one stored report for that stamp and sends the director a fixed
// wake notice, and the director pulls the bodies with report_read.
// Provider and turn failures file as reports too, rather than as a silent
// success.
//
// Transport, against the opencode v2 plugin surface (v2.3.0 is the
// deployed host — system commit 3d29196, deployed 15:52; 2.0.29 is the
// design basis the single-delivery work was verified against):
// - session.prompt admits the message and returns while the turn runs
//   asynchronously; its default delivery is a steer, which wakes an idle
//   session. Dispatch and steering are enqueues; the tools never await a
//   worker's turn and never stream one.
// - the host runs one plugin activation per location, and a worker's turn
//   runs in the worker's own location. Plugin event streams are not
//   filtered by location: every activation sees every session's events.
//   One deliverer per turn end: the activation whose location directory is
//   the worker session's directory. It adopts the worker lazily from its
//   stamp (session.get) on the first event it sees for it, so a dispatching
//   director's location going idle, a plugin reload, or a host restart
//   costs no report lane, and no session.list walk is needed (2.0.29's
//   surface had none; the tool fails named when a surface lacks it). Two
//   locations that share a directory under
//   different workspace ids would both match, as would an old and a new
//   activation overlapping during a location reload; the delivery claim
//   below is what keeps those to one stored report and one notice.
// - subagent sessions inherit their parent's metadata and location, stamp
//   included, so a session with a parentID is never a worker of its own.
// - session.metadata is a durable host-opaque record carrying the dispatch
//   stamp the lazy adoption reads.
// - a turn's session.text.ended blocks arrive between its
//   session.execution.started and one terminal execution event
//   (succeeded / failed / interrupted). Report = the buffered text plus
//   the terminal's own kind; at most one stored report and one wake
//   notice per terminal event. A turn interrupted by shutdown and later
//   resumed has two terminal events, so it can bring a notice and then
//   the resumed turn's own report. A succeeded turn whose final step
//   ended (provider finish "stop") without producing one text block is a
//   degenerate completion — a provider cut mid-execution — and files as
//   its own "truncated" kind (PRJ-499); a turn with no recorded step
//   evidence files as "report", since there is nothing to judge.
// - a dispatched session has no permission answerer: no TUI dialog and no
//   `opencode run` auto-replier is attached, so an ask-shaped permission
//   rule would park the turn's tool fiber on a deferred nobody resolves —
//   busy forever, no terminal, no mail. The dispatch therefore stamps an
//   unattended permission policy on the worker's session at create time,
//   before the waking prompt is admitted; session-level rules out-rank
//   agent- and config-level rules in the host's evaluation.
// - a session that has never ended a turn carries no time.idle at all: the
//   mapper renders the row's null time_idle as undefined, so "no time.idle"
//   on the session object reads as "never ended a turn", never an invented
//   epoch zero. Verified against the opencode v2 source,
//   packages/core/src/session/info.ts:57:
//
//     idle: row.time_idle === null ? undefined : DateTime.makeUnsafe(row.time_idle),
//
// PRJ-342 completes the family with a read-only discovery leg:
// director_sessions enumerates the sessions the host's session API knows —
// id, directory, agent, busy/idle, and the last turn-end stamp — so a
// coordinator can poll lanes whose ids it does not already hold. It reads
// the host's in-process session rows, with no second state store behind
// it; it returns no message content and no metadata, and when the client
// surface lacks session.list (as 2.0.29's did) it fails named instead of
// reaching for storage.
//
// The UP direction is pull (PRJ-347). A turn end stores the report and
// wakes the director; the bodies are read on demand:
//
// - The report row lives in ctx.storage, the plugin-scoped view of the
//   host's kv table (SQLite: packages/core/src/kv/sql.ts; the plugin
//   surface: packages/core/src/plugin/host.ts:498 and :663-690, promise-
//   adapted at packages/plugin/src/promise/adapter.ts:508-512). It
//   survives a plugin reload and a host restart. Rows are keyed
//   report/<director>/<worker>/<terminal event id>, so a scan of one
//   director's prefix is exactly that director's mail, unread flags ride
//   the row, and the claim below is what makes one row and one notice out
//   of overlapping activations. Read rows are pruned after a week on the
//   next store for the same director.
// - The wake notice is a synthetic whose text is fixed apart from the
//   worker session id and the cumulative unread count — never any text
//   the worker wrote. Worker text reaches the model only as a report_read
//   tool result. The notice rides plain, and the wrapped forms are the
//   wrong shape twice over: a user message made only of <system-reminder>
//   blocks is classified by the deployed provider (cursor-opencode-
//   provider 0.8.7, dist/language-model.js) as a host note that
//   contributes nothing to the user turn (hostTailNote returns {},
//   :7030; liveUserTurn falls back to ".", :7553-7561) — every wrapped
//   mail reached the model as ".". A <system-update>-wrapped note does
//   not ride as the user turn either, but it is not lost: the same wake
//   delivers it through the turn-boundary collection
//   (prepareUserTurnHostNotes, :~4005-4009) as a one-shot reminder
//   (:1901) that admitContextEpoch combines into a mid-conversation
//   system note (dist/context/epoch.js:136 and :168-177), rewrapped as
//   <system_reminder> — system authority, which plugin-authored content
//   must never carry. The plain-text notice needs neither path: it is
//   the live user turn itself, and its fixed words are the plugin's.
//   Plain text returns undefined from hostTailNote (:7025). The host
//   passes a synthetic's text through as the user
//   turn's content verbatim (packages/core/src/session/runner/
//   to-llm-message.ts:274-275), with description and metadata kept out of
//   the prompt — that pair is what renders the notice as a "◈ Notice" row
//   (metadata.source names the module), the same shape the host's own
//   shell-error synthetics use (packages/core/src/session/session.ts:
//   202-206).
// - One wake per terminal event, the unread count coalescing the state
//   across events: suppressing a wake while earlier reports sit unread
//   risks a report nothing ever pulls, and the fixed notice bounds each
//   event's cost. report_read drains every unread report in one call,
//   under numeric page and character budgets, and marks what it returned
//   read. A notice whose send fails keeps its claim — the row is stored,
//   and a sibling re-noticing the same terminal event would overwrite it
//   with its own buffer's text — so the stranded report waits for the
//   next terminal event's coalesced count. A report whose store failed
//   gives the claim back and wakes nobody, since a notice without a
//   pullable report would lie; the export pointer is logged.
//
// An interrupt with no recorded reason reads as "shutdown" on the wire;
// the host keeps that turn's claim and may resume it after a restart, but
// nothing guarantees a resume, or that a resumed turn's end reaches this
// module. That interrupt attempts its own notice rather than staying
// silent; the pump can be torn down by the same shutdown before it sends.

// The entry composes the family: the guidance registration and the
// permission re-assert (registration.ts), the delegation reminder legs
// (reminder.ts), the pump's tracking and delivery (tracker.ts), and the
// tools — the lane (dispatch.ts), the pull leg (reports.ts), the
// manifest surface (manifest.ts), and the worktree lifecycle
// (worktree.ts). The re-exports below are the package's public surface:
// the tests, the origin contract test in the memory client, and the
// mail-watcher family import them from here.
import { makeDebug } from "./debug.ts";
import { makeLaneTools } from "./dispatch.ts";
import { makeManifestTools } from "./manifest.ts";
import {
  registerAgent,
  registerCommands,
  registerPermissionReassert,
  registerSkills,
} from "./registration.ts";
import { makeReportReadTool } from "./reports.ts";
import { registerReminder } from "./reminder.ts";
import { createTracker, makeDeliver, startPump } from "./tracker.ts";
import type { HostContext } from "./types.ts";
import { makeWorktreeTools } from "./worktree.ts";

export { originRecord, mailEnvelope } from "./stamps.ts";
export { autoWatchBranch } from "./auto-watch.ts";
export type { WatchReply } from "./auto-watch.ts";
export {
  BranchTicketId,
  branchTicketRefusal,
  TicketResolveInput,
  TicketResolveReply,
  ticketGateStep,
  type BranchTicketGate,
  type CheckedTicket,
} from "./ticket-gate.ts";
export { parseFrontmatter, FrontmatterError } from "./frontmatter.ts";
export type { FrontmatterValue } from "./frontmatter.ts";
export {
  loadAgentDefinition,
  loadSkillDefinition,
  loadCommandDefinition,
} from "./guidance.ts";
export type {
  AgentDefinition,
  SkillDefinition,
  CommandFile,
} from "./guidance.ts";

const setup = async (ctx: HostContext): Promise<() => void> => {
  const debug = makeDebug(ctx);
  const directorPermissions = await registerAgent(ctx, debug);
  await registerSkills(ctx, debug);
  await registerCommands(ctx, debug);
  const hookRegistration = await registerPermissionReassert(
    ctx,
    directorPermissions,
    debug,
  );
  // The per-turn delegation reminder (PRJ-519): both legs, degrade like
  // every registration here — a host without a surface runs without the
  // leg, and the load does not fail.
  const reminder = await registerReminder(ctx, debug);
  const tracker = createTracker(ctx, debug);
  const deliver = makeDeliver(ctx, tracker, debug);
  const lane = makeLaneTools(ctx, debug, tracker.contextUsage);
  const reportRead = makeReportReadTool(ctx);
  const manifest = makeManifestTools(ctx, debug);
  const worktree = makeWorktreeTools(ctx, debug);
  // The strictness here is deliberate: `input` is a plain JSON Schema object
  // flow, which the host's converter passes through untouched, and strict
  // objects surface argument mistakes as tool errors instead of crashes on
  // undefined fields later.
  // from @sysread/thatch (src/opencode/v2.ts ~186-204, MIT): the plain-JSON-schema-over-zod rationale.
  const registration = await ctx.tool.transform((editor) => {
    editor.add(lane.dispatch);
    editor.add(lane.steer);
    editor.add(lane.status);
    editor.add(reportRead);
    editor.add(lane.sessions);
    editor.add(manifest.write);
    editor.add(manifest.read);
    editor.add(manifest.drop);
    editor.add(worktree.add);
    editor.add(worktree.remove);
    editor.add(worktree.list);
  });
  const controller = startPump(ctx, tracker, deliver);
  return () => {
    controller.abort();
    reminder.controller?.abort();
    void Promise.resolve(registration?.dispose?.());
    void Promise.resolve(hookRegistration?.dispose?.());
    void Promise.resolve(reminder.registration?.dispose?.());
  };
};

export default {
  id: "director",
  setup,
};
