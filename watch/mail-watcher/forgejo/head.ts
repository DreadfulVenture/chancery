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
} from "../kernel/kernel.ts";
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
} from "./mail.ts";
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

// The poll's host: the composition's reads, the queue, and the debug
// surface (the polls' head/record/list debug ops included).
export type HeadPollHost = {
  debug: Debug;
  reads: ForgejoReads;
  ingest: ForgejoIngest | null;
};

// The runs listing's page: the composite's baseline spends the same
// page its poll reads (reviews.ts imports the constant).
export const RUNS_PER_HEAD = 20;
const BRANCH_PAGES = 10;
const BRANCH_PAGE_SIZE = 100;

// A branch watch follows the listing: the current sha is resolved fresh
// each pass, so a later push presents new runs of the same watch. An
// unresolved head (a deleted branch) skips the pass and leaves the
// watch in place — nothing expires silently.
const branchSha = async (
  debug: Debug,
  reads: ForgejoReads,
  watch: AdoptedWatch,
): Promise<string | null> => {
  const [owner, repo] = watch.repo.split("/");
  // The listing is walked page by page until the branch answers. A page
  // that comes back short ends the walk, so a deleted branch resolves
  // to a clean, unexpired nothing. This is a search, not a sweep: a
  // page Forgejo clamped shorter than asked costs a missed branch
  // only in the head's next resolution, never a deleted row.
  for (let page = 1; page <= BRANCH_PAGES; page += 1) {
    const data = await reads.branchesOf(owner, repo, page, BRANCH_PAGE_SIZE);
    const rows = Array.isArray(data) ? data : [];
    const row = rows.find((candidate) => candidate?.name === watch.ref);
    if (row) {
      const sha = row.commit?.id;
      if (typeof sha === "string" && sha) return sha;
      debug("watch.head.unresolved", { id: watch.id, kind: watch.kind });
      return null;
    }
    if (rows.length < BRANCH_PAGE_SIZE) break;
  }
  debug("watch.head.unresolved", { id: watch.id, kind: watch.kind });
  return null;
};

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

// The pr watch's head read: the pull-request read decides three things
// every pass — the watch's lifecycle (a closed pull request ends it,
// before any run is read), the base move (a wake that ends the pass —
// the runs' reads answer on the next one, the head sha unchanged), and
// on an open one, the head the run reads follow. `events` answers when
// the pass ends here: the close's events, the base move's wake, a
// failure's queue-only answer (or its rethrow), or null for an
// unresolved head.
const prHead = async (
  host: HeadPollHost,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  closed: IngestEntry[],
  owner: string,
  repo: string,
  { baseMoves = true }: { baseMoves?: boolean } = {},
): Promise<
  | { events: WatchEvent[] | null; sha?: undefined; baseline?: undefined }
  | { events?: undefined; sha: string; baseline?: WatchEvent[] }
> => {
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
  const life = prLifecycle(pull, host.debug);
  if (life) return { events: closeEvents(watch, cursor, drainedCloses, life) };
  const wake = baseMoves ? baseEventsOf(cursor, pull) : [];
  if (wake.length > 0 && wake[0].baseline !== true) return { events: wake };
  const baseline = wake.filter((event) => event.baseline === true);
  const sha = pull?.head?.sha;
  if (typeof sha !== "string" || !sha) {
    host.debug("watch.head.unresolved", { id: watch.id, kind: watch.kind });
    if (drainedCloses.length > 0) return { events: drainedCloses };
    if (baseline.length > 0) return { events: baseline };
    return { events: null };
  }
  return { sha, baseline: baseline.length > 0 ? baseline : undefined };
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
    const head = await prHead(host, watch, cursor, closed, owner, repo);
    if (head.events !== undefined) return head.events;
    sha = head.sha;
    extra = head.baseline ?? [];
  } else {
    sha = await branchSha(host.debug, host.reads, watch);
  }
  if (typeof sha !== "string" || !sha) {
    return extra.length > 0 ? extra : null;
  }
  // The head's run deliveries: taken inside headRunEvents, after the
  // sha resolved here — the payload's head sha is the match — and
  // before the runs read, so the queue's entries answer first and the
  // REST page absorbs what they spent (the prefix read, own keys only).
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
  // A queue-only answer (the listing unparsed, the drain empty) carries
  // no events: the extras ride alone rather than spreading null — the
  // base markers the pass owes are delivered, not thrown away.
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
  const events = [...ci, ...(reviews ?? [])];
  return events.length > 0 ? events : null;
};
