// The run, pr, and branch watches' poll pass: the head resolves fresh
// each pass, so a later push presents new runs of the same watch; the
// close rides first; the queue's deliveries answer ahead of the REST
// reads (PRJ-542) and even keep the pass alive across a failing read.
// The pr-ci composite's poll rides beside them: the pr watch's close
// and head-CI legs plus the pr-reviews watch's review leg, one watch
// per pull request (DV-689 half two).

import type {
  AdoptedWatch,
  Debug,
  WatchCursor,
  WatchEvent,
  WatchRowSeed,
} from "../kernel/kernel.ts";
import { RegisterRefusalError } from "../kernel/kernel.ts";
import {
  parsePullRecord,
  parseRunRows,
  prLifecycle,
  runIsTerminal,
  runRowOf,
} from "./parse.ts";
import {
  lifecycleEventOf,
  LIFECYCLE,
  runEventOf,
  baseEventOf,
  branchGoneEventOf,
  mergeableEventOf,
} from "./mail.ts";
import {
  scheduledMergeEventsOf,
  scheduledFloorOf,
  timelineRowsOf,
  type TimelineRead,
} from "./scheduled-merge.ts";
import {
  webhookPrMarkerKey,
  webhookRunSpent,
  type IngestEntry,
} from "./webhook.ts";
import { takeIngest, drainAfterRead, ingestEvents, ownSpent } from "./drain.ts";
import type { ForgejoIngest, ForgejoReads } from "./reads.ts";
import { reviewsPollOf } from "./reviews.ts";
import type { PassContext } from "../kernel/kernel.ts";

// The composite kind's name (DV-674/DV-689 half two): one watch per
// pull request carrying the review wakes and the head's CI verdicts
// the pr and pr-reviews kinds carry apart.
export const COMPOSITE_KIND = "pr-ci";

// The poll's host: the composition's reads, the queue, the debug
// surface, the branch watches' absence counters (the dissolve rule's
// state — the source instance owns the map and passes it in this view; a
// host built without one holds the absent branch as the old shape did),
// and the forge's page ceiling once the settings read settled it (the
// walk's ask; absent — the default ask rides).
export type HeadPollHost = {
  debug: Debug;
  reads: ForgejoReads;
  ingest: ForgejoIngest | null;
  branchAbsences?: Map<string, number>;
  branchPageSize?: number;
  // The timeline walk's cap journal: once per watch, the repo walk's
  // cap-refusal precedent.
  journalTimelineCap: () => void;
};

// The runs listing's page: the composite's baseline spends the same
// page its poll reads (reviews.ts imports the constant).
export const RUNS_PER_HEAD = 20;
// The branch walk's page bound, and the page size asked when the forge's
// own ceiling is unknown. The forge clamps every list page to its
// settings ceiling (GET /settings/api's max_response_items — 50, read
// live 2026-12-09), so the asked size and the served size can disagree;
// the walk's termination never keys on a short page for that reason.
const BRANCH_PAGES = 10;
export const BRANCH_PAGE_SIZE = 100;

// The branch walk: the listing walked page by page until the branch
// answers. Three answers: found; absent — an EMPTY page (the listing
// genuinely ended without the branch) or the listing read's marked 404
// (the repo itself is not the configured forge's); and unresolved — a
// found row whose head is unusable, or a walk that exhausted its page
// bound with rows still served (the forge served rows to the cap, so the
// branch may sit past it: the walk rules nothing and strikes nothing).
// A page shorter than the ask is never an end — the clamp guarantees
// short pages on every repo past the ceiling.
type BranchResolution =
  | { kind: "found"; sha: string }
  | { kind: "absent" }
  | { kind: "unresolved" };

const branchResolutionOf = async (
  debug: Debug,
  reads: ForgejoReads,
  watch: AdoptedWatch,
  owner: string,
  repo: string,
  pageSize: number,
): Promise<BranchResolution> => {
  for (let page = 1; page <= BRANCH_PAGES; page += 1) {
    let data: unknown;
    try {
      data = await reads.branchesOf(owner, repo, page, pageSize);
    } catch (error) {
      // The client's marked 404 — "the forge has no such row" — is the
      // absence answer: the read can never serve this branch. Any other
      // failure is transient and throws past here (the pass holds; the
      // strike count is untouched).
      if ((error as { status?: number })?.status === 404) {
        return { kind: "absent" };
      }
      throw error;
    }
    const rows = Array.isArray(data) ? data : [];
    const row = rows.find((candidate) => candidate?.name === watch.ref);
    if (row) {
      const sha = row.commit?.id;
      if (typeof sha === "string" && sha) return { kind: "found", sha };
      debug("watch.head.unresolved", { id: watch.id, kind: watch.kind });
      return { kind: "unresolved" };
    }
    // An empty page is the listing's end — the only absence evidence
    // besides the repo's own 404. Rows still served: keep walking.
    if (rows.length === 0) return { kind: "absent" };
  }
  debug("branch.walk.capped", {
    id: watch.id,
    kind: watch.kind,
    pages: BRANCH_PAGES,
  });
  return { kind: "unresolved" };
};

// The absence strikes, stated exactly: one absence answer is one strike;
// two consecutive absences — the strike count reaching two with no found
// resolution between — dissolve the watch; any resolved head resets the
// count to zero; and a read that throws never counts and never resets
// (the pass holds, the count stands). The dissolve rides the silent
// terminal, the pr watch's shape: no mail, the row leaves the registry
// and the stamp, no forget owed. This is the branch-kind rows' exit —
// the wrong-forge branch watch (a Forgejo-kind branch watch on a repo
// the configured host does not have read 404 every pass until now —
// 24k log lines) and the genuinely-dead branch's — a watch whose branch
// existed at register (the register probe's word, or the dispatch's
// ls-remote) and is gone on the forge. A wrong-forge pr or run watch
// has no walk here and still throws per pass; the strike rule dissolves
// branch-kind rows only. The counter rides the source instance's map,
// per watch id; a host built without one (a direct-call test) holds the
// branch as the old shape did, and a restart re-counts.
const BRANCH_ABSENCE_STRIKES = 2;

const branchAbsenceEvents = (
  debug: Debug,
  watch: AdoptedWatch,
  absences: Map<string, number> | undefined,
): WatchEvent[] | null => {
  if (!absences) return null;
  const count = (absences.get(watch.id) ?? 0) + 1;
  absences.set(watch.id, count);
  if (count < BRANCH_ABSENCE_STRIKES) {
    debug("branch.absent.held", {
      id: watch.id,
      kind: watch.kind,
      absent: count,
    });
    return null;
  }
  absences.delete(watch.id);
  debug("branch.absent.dissolving", { id: watch.id, kind: watch.kind });
  return [branchGoneEventOf()];
};

// The branch kind's head leg: the resolution, the strikes beside it.
const pollBranchHead = async (
  host: HeadPollHost,
  watch: AdoptedWatch,
  owner: string,
  repo: string,
): Promise<{ sha?: string; events?: WatchEvent[] | null }> => {
  const resolution = await branchResolutionOf(
    host.debug,
    host.reads,
    watch,
    owner,
    repo,
    host.branchPageSize ?? BRANCH_PAGE_SIZE,
  );
  if (resolution.kind === "found") {
    host.branchAbsences?.delete(watch.id);
    return { sha: resolution.sha };
  }
  if (resolution.kind === "absent") {
    return {
      events: branchAbsenceEvents(host.debug, watch, host.branchAbsences),
    };
  }
  return { events: null };
};

// The register-time branch probe (the forge register's refusal): the
// branch read at arm time, one walk of the listing. Answers the spent
// map ({} — the branch kind spends no backlog) when the forge serves the
// branch; throws the register refusal when the branch is absent on the
// configured host — a listing read's 404 (the repo itself is not the
// configured forge's), or a walk whose empty page ended the listing
// without the branch (never pushed); answers null when the read could
// not run (an outage, a timeout) or could not finish (every page of the
// bound served rows — the branch may sit past it) — the pending path,
// the github register's rule: the row stamps baseline-pending and the
// first pass splits instead.
export const probeBranch = async (
  reads: ForgejoReads,
  seed: WatchRowSeed,
  pageSize: number,
): Promise<Record<string, boolean> | null> => {
  const [owner, repo] = seed.repo.split("/");
  for (let page = 1; page <= BRANCH_PAGES; page += 1) {
    let data: unknown;
    try {
      data = await reads.branchesOf(owner, repo, page, pageSize);
    } catch (error) {
      if ((error as { status?: number })?.status === 404) {
        throw new RegisterRefusalError(
          branchAbsentRefusal(seed, "the branch read answered HTTP 404"),
        );
      }
      return null;
    }
    const rows = Array.isArray(data) ? data : [];
    if (rows.some((candidate) => candidate?.name === seed.ref)) return {};
    // The empty page ends the listing: the branch is truly absent.
    if (rows.length === 0) {
      throw new RegisterRefusalError(
        branchAbsentRefusal(
          seed,
          "the branch listing ended without the branch",
        ),
      );
    }
  }
  // Every page of the bound served rows: the walk rules nothing here
  // either — the register proceeds pending, and the first pass re-walks.
  return null;
};

const branchAbsentRefusal = (seed: WatchRowSeed, detail: string): string =>
  `watcher_register: ${seed.kind} ${seed.repo}@${seed.ref} — ${detail}: the branch is absent on the configured forge host — it was never pushed, or the repo is not the configured forge's, or the token cannot see it. No watch was registered.`;

// The run watch's poll read: the queue's deliveries for this run id,
// ahead of the record read. The REST side absorbs a run a webhook
// delivered (the dedupe id's prefix, the row's own id) and skips the
// non-terminal rows as before; the ids this pass's drain took answer
// once, from the queue.
export const pollRun = async (
  host: HeadPollHost,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  owner: string,
  repo: string,
): Promise<WatchEvent[] | null> => {
  const wantRun = (entry: IngestEntry) =>
    entry.family === "run" &&
    entry.runId !== undefined &&
    String(entry.runId) === watch.ref;
  const queued = takeIngest(host.ingest, watch, cursor, wantRun);
  let run;
  try {
    run = runRowOf(await host.reads.runRecord(owner, repo, Number(watch.ref)));
  } catch (error) {
    // The drain ran before the read, and the boundary take answers what
    // landed while it was in flight: the entries answer even when the
    // read failed — a verified delivery is never lost behind a failing
    // read. Nothing queued: the read's failure is the answer, said and
    // left to the next pass.
    const drained = drainAfterRead(
      host.ingest,
      watch,
      cursor,
      wantRun,
      queued,
    ).drained;
    host.debug("run.record.unread", {
      id: watch.id,
      run: watch.ref,
      error: String(error),
    });
    if (drained.length > 0) return drained;
    throw error;
  }
  const { drained, takenRunIds } = drainAfterRead(
    host.ingest,
    watch,
    cursor,
    wantRun,
    queued,
  );
  if (!run) {
    host.debug("run.record.unparsed", { id: watch.id, run: watch.ref });
    return drained;
  }
  return [...drained, ...restRunEvent(host, watch, cursor, takenRunIds, run)];
};

// The REST side of a run watch: the run's own event, unless it is
// non-terminal, already spent in either marker form, or one of the ids
// this pass's drain took (the queue entry answered it).
const restRunEvent = (
  host: HeadPollHost,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  takenRunIds: Set<number>,
  run: NonNullable<ReturnType<typeof runRowOf>>,
): WatchEvent[] => {
  return !runIsTerminal(run, host.debug) ||
    ownSpent(cursor, run.id) ||
    takenRunIds.has(run.id) ||
    webhookRunSpent(cursor.delivered, watch.repo, run.id)
    ? []
    : [runEventOf(run)];
};

// The pr watch's base move (DV-665): the record's base sha against the
// watch's delivered base markers. Each base sha the watch has carried
// is one spent marker (the event id encodes it, and the register-time
// baseline stamps the first): a sha with no marker is the base moving
// under the PR, woken — the merge may conflict. On the baseline pass
// (a register whose own read could not run) the current sha spends
// silently instead. A watch stamped before the feature carried no
// marker: its first pass wakes on the base it already carries, and
// that wake is its baseline — the watcher cannot know a prior it
// never saw. The pr-ci composite carries no base leg (its register
// passes baseMoves false): a base move under a CI watch's PR is the pr
// watch's lane, not the composite's.
const baseEventsOf = (
  cursor: WatchCursor,
  pull: ReturnType<typeof parsePullRecord>,
): WatchEvent[] => {
  const sha = pull?.base?.sha;
  if (typeof sha !== "string" || !sha) return [];
  const event = baseEventOf(sha);
  if (cursor.baselinePending) return [{ ...event, baseline: true }];
  if (ownSpent(cursor, event.id)) return [];
  return [event];
};

// The pr watch's mergeable leg (DV-812): the record's mergeable field
// read beside the base move, deduped on the row's last seen value.
// Null or absent is unknown — the forge computes the field lazily, so a
// not-yet-computed word is never a flip and never a value; the field
// stays whatever it was. The wake condition is purely the fresh word
// differing from the row's field; the field's rewrite rides the
// delivery's stamp write, moving only when the write commits (the
// source's annotate shapes the row, the committed hook moves the
// memory), and register spends the state it answered into the field. A
// row with no recorded value — a null register read, a row stamped
// before the leg shipped — spends its first trusted word silently as
// its baseline, the same rule register follows, so the first mail only
// ever fires on a real flip.
const mergeableEventsOf = (
  watch: AdoptedWatch,
  cursor: WatchCursor,
  pull: ReturnType<typeof parsePullRecord>,
): WatchEvent[] => {
  if (typeof pull?.mergeable !== "boolean") return [];
  const event = mergeableEventOf(pull.mergeable, pull.html_url);
  if (cursor.baselinePending || watch.mergeableLast === undefined) {
    return [{ ...event, baseline: true }];
  }
  if (watch.mergeableLast === pull.mergeable) return [];
  return [event];
};

// The read's bound: the pending pass reads the window from the register
// time; a settled pass reads from the watch's floor — undefined when
// the watch carries none, the upgrade's first read, the whole timeline.
const scheduledSinceOf = (cursor: WatchCursor): string | undefined =>
  cursor.baselinePending && cursor.baselineAt !== null
    ? new Date(cursor.baselineAt).toISOString()
    : (scheduledFloorOf(cursor.delivered) ?? undefined);

// The scheduled-merge read's failure answer, said here: a read that
// cannot run or does not parse. A pending pass throws — the row holds
// baseline-pending, the reviews family's own shape: the pass never
// spends a baseline it did not read beside. A settled pass answers
// null — said, and the other legs carry on (the reviews leg's
// isolation, this leg's own).
const timelineReadOf = async (
  host: HeadPollHost,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  owner: string,
  repo: string,
): Promise<TimelineRead | null> => {
  let read;
  try {
    read = await timelineRowsOf(
      host.reads,
      owner,
      repo,
      Number(watch.ref),
      scheduledSinceOf(cursor),
    );
  } catch (error) {
    host.debug("pr.timeline.unread", {
      id: watch.id,
      pr: watch.ref,
      error: String(error),
    });
    if (cursor.baselinePending) throw error;
    return null;
  }
  if (!read) {
    host.debug("pr.timeline.unparsed", { id: watch.id, pr: watch.ref });
    if (cursor.baselinePending) {
      throw new Error("the timeline read did not parse");
    }
  }
  return read;
};

// The scheduled-merge read (DV-787): the timeline read behind the
// watch's own floor, the fresh scheduled rows as events. The walk's
// cap journals once per watch, and the floor's presence picks the
// settled read's shape — a watch carrying no floor at all is the
// upgrade's first pass (adopted before this leg shipped: neither floor
// nor scheduled markers), and its read spends the backlog silently the
// register's own way.
const readScheduledMerges = async (
  host: HeadPollHost,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  owner: string,
  repo: string,
): Promise<WatchEvent[]> => {
  const read = await timelineReadOf(host, watch, cursor, owner, repo);
  if (read === null) return [];
  if (read.capped) {
    // The window outgrew the walk's safety cap: said once per watch,
    // and the pass's floor commit (the watermark, or a delivery's own
    // annotate) never sits past the rows this walk read — the next
    // pass resumes from there.
    host.journalTimelineCap();
  }
  return scheduledMergeEventsOf(
    read.rows,
    cursor,
    scheduledFloorOf(cursor.delivered) !== null,
  );
};

// The open pull request's half: the lifecycle (a closed pull request
// ends it, before any run is read), the base move (a wake that ends the
// pass — the runs' reads answer on the next one, the head sha
// unchanged), the scheduled-merge read, the mergeable leg, and the head
// sha the run reads follow.
const openPullHead = async (
  host: HeadPollHost,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  drainedCloses: WatchEvent[],
  owner: string,
  repo: string,
  pull: NonNullable<ReturnType<typeof parsePullRecord>>,
  baseMoves: boolean,
  mergeableMoves: boolean,
): Promise<PrHeadAnswer> => {
  const life = prLifecycle(pull, host.debug);
  if (life) return { events: closeEvents(watch, cursor, drainedCloses, life) };
  const wake = baseMoves ? baseEventsOf(cursor, pull) : [];
  if (wake.length > 0 && wake[0].baseline !== true) return { events: wake };
  const baseline = wake.filter((event) => event.baseline === true);
  const scheduled = await readScheduledMerges(host, watch, cursor, owner, repo);
  const mergeable = mergeableMoves
    ? mergeableEventsOf(watch, cursor, pull)
    : [];
  const sha = pull.head?.sha;
  if (typeof sha !== "string" || !sha) {
    host.debug("watch.head.unresolved", { id: watch.id, kind: watch.kind });
    if (drainedCloses.length > 0) return { events: drainedCloses };
    const tail = [...baseline, ...scheduled];
    if (tail.length > 0) return { events: tail };
    return { events: null };
  }
  return {
    sha,
    baseline: baseline.length > 0 ? baseline : undefined,
    scheduled: scheduled.length > 0 ? scheduled : undefined,
    mergeable: mergeable.length > 0 ? mergeable : undefined,
  };
};

// The pr watch's head read: the pull-request read decides three things
// every pass — the watch's lifecycle (a closed pull request ends it,
// before any run is read), the base move (a wake that ends the pass —
// the runs' reads answer on the next one, the head sha unchanged), and
// on an open one, the head the run reads follow. `events` answers when
// the pass ends here: the close's events, the base move's wake, a
// failure's queue-only answer (or its rethrow), or null for an
// unresolved head.
// The pr watch's head read's answer: the pass's events (the close's,
// the base move's wake, a failure's queue-only answer, or null for an
// unresolved head), or the resolved sha with the baseline, mergeable,
// and scheduled-merge legs' events riding beside it (the extras the
// poll returns with the runs read). The mergeable leg rides the
// resolved path only: a failed runs read drops the events the pass
// computed, and the leg re-emits on the next pass with a fresh id —
// the word moves only when a delivery commits, so the deferral is one
// pass of latency, never a loss.
type PrHeadAnswer =
  | {
      events: WatchEvent[] | null;
      sha?: undefined;
      baseline?: undefined;
      mergeable?: undefined;
      scheduled?: undefined;
    }
  | {
      events?: undefined;
      sha: string;
      baseline?: WatchEvent[];
      mergeable?: WatchEvent[];
      scheduled?: WatchEvent[];
    };

type PrHeadOptions = { baseMoves?: boolean; mergeableMoves?: boolean };

const prHead = async (
  host: HeadPollHost,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  closed: IngestEntry[],
  owner: string,
  repo: string,
  { baseMoves = true, mergeableMoves = false }: PrHeadOptions = {},
): Promise<PrHeadAnswer> => {
  const drainedCloses = ingestEvents(cursor, closed, () =>
    ownSpent(cursor, LIFECYCLE),
  );
  let pull;
  try {
    pull = parsePullRecord(
      await host.reads.prRecord(owner, repo, Number(watch.ref)),
    );
  } catch (error) {
    host.debug("pr.record.unread", {
      id: watch.id,
      pr: watch.ref,
      error: String(error),
    });
    if (drainedCloses.length > 0) return { events: drainedCloses };
    throw error;
  }
  if (pull === null) {
    host.debug("pr.record.unparsed", { id: watch.id, pr: watch.ref });
    return { events: drainedCloses };
  }
  return openPullHead(
    host,
    watch,
    cursor,
    drainedCloses,
    owner,
    repo,
    pull,
    baseMoves,
    mergeableMoves,
  );
};

// The close, twice named (the queue's delivery and the read's word):
// the first settles, the second finds no row to mark — the
// one-terminal-mail rule, unchanged. The drain's entry goes first, the
// read's word behind it. A close a webhook delivered earlier carries
// its dedupe id on the row; the read's word answers under that marker's
// own key, so the heal pass's settle reads it spent — the mail already
// went — and rides the dissolve, never a second close mail.
const closeEvents = (
  watch: AdoptedWatch,
  cursor: WatchCursor,
  drainedCloses: WatchEvent[],
  life: NonNullable<ReturnType<typeof prLifecycle>>,
): WatchEvent[] => {
  const markerKey = webhookPrMarkerKey(
    cursor.delivered,
    watch.repo,
    Number(watch.ref),
  );
  const restClose = lifecycleEventOf(life);
  return [
    ...drainedCloses,
    markerKey ? { ...restClose, id: markerKey } : restClose,
  ];
};

// The listing's fresh events: each terminal entry the markers and the
// merged take's ids leave unspent, its verdict built from the run's
// full record — the listing entry stands in when that read cannot keep
// up (the listing held a fine record too).
const listingRunEvents = async (
  host: HeadPollHost,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  takenRunIds: Set<number>,
  listed: NonNullable<ReturnType<typeof parseRunRows>>,
): Promise<WatchEvent[]> => {
  const events: WatchEvent[] = [];
  for (const entry of listed) {
    if (
      !runIsTerminal(entry, host.debug) ||
      ownSpent(cursor, entry.id) ||
      takenRunIds.has(entry.id) ||
      webhookRunSpent(cursor.delivered, watch.repo, entry.id)
    ) {
      continue;
    }
    events.push(runEventOf(await freshRun(host, watch, entry)));
  }
  return events;
};

// The failed listing's answer: the boundary take's entries answer even
// when the read failed — a verified delivery is never lost behind a
// failing read. Nothing drained: the read's failure is the answer,
// said and left to the next pass (the caller rethrows).
const failedListingAnswer = (
  host: HeadPollHost,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  wantRun: (entry: IngestEntry) => boolean,
  first: IngestEntry[],
  error: unknown,
):
  | { kind: "queue"; events: WatchEvent[] }
  | { kind: "failed"; error: unknown } => {
  host.debug("runs.list.unread", {
    id: watch.id,
    error: String(error),
  });
  const drained = drainAfterRead(
    host.ingest,
    watch,
    cursor,
    wantRun,
    first,
  ).drained;
  if (drained.length > 0) return { kind: "queue", events: drained };
  return { kind: "failed", error };
};

// The head's runs read: the listing per head, each terminal entry's
// verdict built from the run's full record — the listing entry stands
// in when that read cannot keep up (the listing held a fine record
// too). The run deliveries are taken here, after the caller resolved
// the sha — the payload's head sha is the match — and before the
// listing read, so the queue's entries answer first and the REST page
// absorbs what they spent (the prefix read, own keys only); the first
// take and the boundary take share this function's own predicate, so
// the merge cannot pair with foreign entries. The answer shapes: the
// pass's events, the queue-only answer for a walk that cannot serve
// (null when nothing queued), and the failed read whose queue was
// empty (the caller rethrows).
const headRunEvents = async (
  host: HeadPollHost,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  wantRun: (entry: IngestEntry) => boolean,
  owner: string,
  repo: string,
  sha: string,
): Promise<
  | { kind: "events"; events: WatchEvent[] }
  | { kind: "queue"; events: WatchEvent[] | null }
  | { kind: "failed"; error: unknown }
> => {
  const first = takeIngest(host.ingest, watch, cursor, wantRun);
  let listed;
  try {
    listed = parseRunRows(
      await host.reads.runsOfHead(owner, repo, sha, RUNS_PER_HEAD),
    );
  } catch (error) {
    return failedListingAnswer(host, watch, cursor, wantRun, first, error);
  }
  const { drained, takenRunIds } = drainAfterRead(
    host.ingest,
    watch,
    cursor,
    wantRun,
    first,
  );
  if (!listed) {
    host.debug("runs.list.unparsed", { id: watch.id });
    return { kind: "queue", events: drained.length ? drained : null };
  }
  const events = await listingRunEvents(
    host,
    watch,
    cursor,
    takenRunIds,
    listed,
  );
  return { kind: "events", events: [...drained, ...events] };
};

// The verdict's run record, read fresh per terminal listing entry; a
// read failure is said and the listing entry stands in.
const freshRun = async (
  host: HeadPollHost,
  watch: AdoptedWatch,
  entry: ReturnType<typeof runRowOf> & object,
): Promise<ReturnType<typeof runRowOf> & object> => {
  const [owner, repo] = watch.repo.split("/");
  try {
    const record = runRowOf(await host.reads.runRecord(owner, repo, entry.id));
    if (record) return record;
    host.debug("run.record.unparsed", { id: watch.id, run: entry.id });
  } catch (error) {
    host.debug("run.record.unread", {
      id: watch.id,
      run: entry.id,
      error: String(error),
    });
  }
  return entry;
};

// The pr and branch watches' poll read, the class's pollHead body. The
// pr watch's close rides first — a queue entry for it (the delivery's
// own dedupe id) ahead of the lifecycle read's word.
// The pr watch's queue-first close (the delivery's own dedupe id rides
// ahead of the lifecycle read's word): the kinds' queue takes, named
// once.
const closedOf = (
  watch: AdoptedWatch,
  cursor: WatchCursor,
  ingest: ForgejoIngest | null,
): IngestEntry[] =>
  watch.kind === "pr" || watch.kind === COMPOSITE_KIND
    ? takeIngest(
        ingest,
        watch,
        cursor,
        (entry) =>
          entry.family === "pr-close" && String(entry.index) === watch.ref,
      )
    : [];

export const pollHead = async (
  host: HeadPollHost,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  owner: string,
  repo: string,
): Promise<WatchEvent[] | null> => {
  const closed = closedOf(watch, cursor, host.ingest);
  let sha;
  let extra: WatchEvent[] = [];
  if (watch.kind === "pr") {
    const head = await prHead(host, watch, cursor, closed, owner, repo, {
      mergeableMoves: true,
    });
    if (head.events !== undefined) return head.events;
    sha = head.sha;
    extra = [
      ...(head.baseline ?? []),
      ...(head.mergeable ?? []),
      ...(head.scheduled ?? []),
    ];
  } else {
    const branch = await pollBranchHead(host, watch, owner, repo);
    if (branch.events !== undefined) return branch.events;
    sha = branch.sha;
  }
  if (typeof sha !== "string" || !sha) {
    return extra.length > 0 ? extra : null;
  }
  return headRunAnswerOf(host, watch, cursor, owner, repo, sha, extra);
};

// The head's run deliveries: taken inside headRunEvents, after the
// caller resolved the sha — the payload's head sha is the match — and
// before the runs read, so the queue's entries answer first and the
// REST page absorbs what they spent (the prefix read, own keys only).
// A queue-only answer (the listing unparsed, the drain empty) carries
// no events: the extras ride alone rather than spreading null — the
// base markers the pass owes are delivered, not thrown away.
const headRunAnswerOf = async (
  host: HeadPollHost,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  owner: string,
  repo: string,
  sha: string,
  extra: WatchEvent[],
): Promise<WatchEvent[] | null> => {
  const wantHeadRun = (entry: IngestEntry) =>
    entry.family === "run" && entry.headSha === sha;
  const read = await headRunEvents(
    host,
    watch,
    cursor,
    wantHeadRun,
    owner,
    repo,
    sha,
  );
  if (read.kind === "failed") throw read.error;
  return read.events === null
    ? extra.length > 0
      ? extra
      : null
    : [...extra, ...read.events];
};

// The pr-ci composite's poll read (DV-689 half two): the close rides
// first (the pr watch's lifecycle leg), the head resolves, the head's
// CI verdicts build (the pr watch's runs leg, queue ahead of REST), and
// the PR's fresh reviews ride beside them (the pr-reviews leg). Each
// leg answers on its own: a reviews read that failed costs the
// composite its review leg this pass — said, and the CI events it did
// read still wake, never starved behind the other leg's outage.
//
// The verdicts per head are per run: one wake per terminal run bound to
// the head, each carrying the run's number and status, the job states,
// and the failing job's log tail. A repo with one workflow per head
// gets exactly one CI verdict wake per head push; a repo with several
// gets one per run — the runs list cannot bound a head's full run set
// (the API findings), so a single aggregated verdict per head would
// need a completeness fact the reads cannot give, and the per-run wake
// never silently drops a failing workflow.
export const pollComposite = async (
  host: HeadPollHost,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  pass: PassContext,
  owner: string,
  repo: string,
): Promise<WatchEvent[] | null> => {
  const closed = closedOf(watch, cursor, host.ingest);
  const head = await prHead(host, watch, cursor, closed, owner, repo, {
    baseMoves: false,
  });
  if (head.events !== undefined) return head.events;
  const { sha } = head;
  if (typeof sha !== "string" || !sha) {
    host.debug("watch.head.unresolved", { id: watch.id, kind: watch.kind });
    return null;
  }
  const wantHeadRun = (entry: IngestEntry) =>
    entry.family === "run" && entry.headSha === sha;
  const read = await headRunEvents(
    host,
    watch,
    cursor,
    wantHeadRun,
    owner,
    repo,
    sha,
  );
  if (read.kind === "failed") throw read.error;
  const ci = read.events ?? [];
  let reviews: WatchEvent[] | null = null;
  try {
    reviews = await reviewsPollOf(host, watch, cursor, pass, owner, repo);
  } catch (error) {
    host.debug("composite.reviews.unread", {
      id: watch.id,
      pr: watch.ref,
      error: String(error),
    });
  }
  const events = [...(head.scheduled ?? []), ...ci, ...(reviews ?? [])];
  return events.length > 0 ? events : null;
};
