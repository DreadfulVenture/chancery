// The PR-state projection (PRJ-406) and its forgejo_state tool: per watched
// repo, the poll pass walks the open-PR list, reads the reviews per open
// PR and the commit statuses per head sha, and maps the validated answers
// into a local SQLite database — a pure mirror, every row stamped with
// its syncedAt. One entity per table composes the projection
// (projection.js with pr-state.js, review-log.js and ci-log.js beside
// the entry in the shipped directory): the sync writes through the
// entity classes, forgejo_state reads their boards, and the zod schemas
// validate at each entity's Forgejo boundary. The pass's reads are shared
// with the pr-reviews wakes through a per-pass memo, so a repo whose
// reviews a wake already read this pass costs the projection nothing.
//
// This module is the projection's wiring: the database holder (opened on
// first use, retried each pass), the open-PR list walk, the per-repo
// sync and its sweep, and the kernel's afterPass stage. The composer
// hands it the REST reads and the kernel accessor.

import { openProjectionDb } from "./projection.ts";
import { parsePullList } from "./pr-state.ts";
import { parsePullRecord, prLifecycle, REVIEWS_PER_READ } from "../parse.ts";

// The open-PR list walk's page: the size the walk asks for. The page
// that comes back may be smaller — Forgejo's own page size governs —
// which is why the walk ends on an EMPTY page, never a short one.
// Exported for the repo watch's poll pass (DV-796), which walks the
// same list with the same budget: one vocabulary for the two readers.
export const PRS_PER_READ = 50;
export const PR_LIST_PAGES = 10;

// The commit-status read's page (the deployed route's own maximum).
const STATUS_PER_READ = 50;

// The sync legs' shared wiring: the REST reads, the database holder,
// the kernel accessor, the per-repo reason line, and the debug.
type SyncDeps = {
  reads: {
    prListPage: (
      owner: string,
      name: string,
      page: number,
      limit: number,
    ) => Promise<unknown>;
    prRecord: (owner: string, name: string, index: number) => Promise<unknown>;
    reviewsOf: (
      owner: string,
      name: string,
      index: number,
      limit: number,
    ) => Promise<unknown>;
    commitStatuses: (
      owner: string,
      name: string,
      sha: string,
      limit: number,
    ) => Promise<unknown>;
  };
  debug: (op: string, attrs?: Record<string, unknown>) => void;
  projectionDb: () => ReturnType<typeof openProjectionDb>;
  getKernel: () => { watches: () => unknown[]; isStopped: () => boolean };
  noteSync: (repo: string, reasons: string[]) => void;
};

// The projection warmed at composition, before the route serves: the
// migration chain runs at boot, so a fresh file is full-shape and a
// file born under the hand-rolled DDL is brought forward before
// anything reads it. A boot that cannot open the file is said and
// stays with the lazy retry — a projection failure costs the sync,
// never the watches.
const warmProjection = (
  dbPath: string,
  projectionDb: () => ReturnType<typeof openProjectionDb>,
) => {
  try {
    projectionDb();
  } catch (error) {
    console.error(
      `[forgejo-watcher] the projection's boot warmup failed for ${dbPath}: ${
        error instanceof Error ? error.message : error
      }; the passes retry the open`,
    );
  }
};

export const createProjectionSync = ({
  reads: { prListPage, prRecord, reviewsOf, commitStatuses },
  debug,
  dbPath,
  getKernel,
}) => {
  // The projection's database, opened on first use and retried each pass
  // when the file cannot be opened — a projection failure costs the sync,
  // never the watches. A composer whose rollback failed has closed its
  // file (a stranded transaction would fail every later write): it is
  // replaced by a fresh open on the next use.
  let projection = null;
  const projectionDb = () => {
    if (projection !== null && !projection.usable) projection = null;
    return (projection ??= openProjectionDb(dbPath));
  };

  // The boot warmup runs the chain at composition, before the route
  // serves (warmProjection's own comment).
  warmProjection(dbPath, projectionDb);

  // One reason line per repo, logged when it changes and cleared when
  // the repo syncs clean (the read failures' own memo pattern).
  const lastSyncReasons = new Map();
  const noteSync = (repo: string, reasons: string[]) =>
    noteSyncReasons(lastSyncReasons, debug, repo, reasons);

  // The projection, after the wakes: every watched repo's board,
  // synced through the same memo. The projection is the Forgejo source's
  // mirror — only Forgejo watches' repos ride it, never a github watch's
  // (a GitHub repo read against the Forgejo api would answer the sweep
  // wrong) and never a slack watch's (whose repo is not a repository at
  // all). One repo's unexpected failure says and moves on: the rest of
  // the boards still sync this pass (the watch loop's shape).
  const deps: SyncDeps = {
    reads: { prListPage, prRecord, reviewsOf, commitStatuses },
    debug,
    projectionDb,
    getKernel,
    noteSync,
  };
  const afterPass = (memo) => syncAllRepos(deps, memo);

  return { afterPass, projectionDb, close: () => projection?.close() };
};

// The per-repo reason line, logged when it changes and cleared when
// the repo syncs clean (the read failures' own memo pattern).
const noteSyncReasons = (
  held: Map<string, string>,
  debug: SyncDeps["debug"],
  repo: string,
  reasons: string[],
): void => {
  const why = reasons.join("; ");
  if (!reasons.length) {
    if (held.delete(repo)) {
      debug("projection.synced", { repo });
    }
    return;
  }
  if (held.get(repo) !== why) {
    held.set(repo, why);
    console.error(
      `[forgejo-watcher] the pr-state projection for ${repo} keeps its rows: ${why}`,
    );
  }
};

// The pass's repos: every Forgejo watch's repo, sorted, each synced with
// the pass's memo. One repo's unexpected failure says and moves on: the
// rest of the boards still sync this pass (the watch loop's shape).
const syncAllRepos = async (deps: SyncDeps, memo: unknown) => {
  const repos = new Set(
    deps
      .getKernel()
      .watches()
      .map((watch: { source: string; repo: string }) =>
        watch.source === "forgejo" ? watch.repo : null,
      )
      .filter((repo) => typeof repo === "string" && repo.includes("/")),
  );
  for (const repo of [...repos].sort()) {
    if (deps.getKernel().isStopped()) break;
    try {
      await syncRepo(deps, repo, memo);
    } catch (error) {
      console.error(
        `[forgejo-watcher] the projection sync for ${repo} failed: ${error}`,
      );
    }
  }
};

// The per-repo sync, run after the watches each pass: the repo's
// open-PR list (walked to its empty page), then the reviews per open PR
// and the commit statuses per head sha — every read through the
// per-pass memo, so a read a wake already made is not made twice. The
// sweep then gives every open row the list did not name a direct word
// from Forgejo. The answers go to the projection whole; whatever
// failed to read or to validate comes back as a reason, logged when it
// changes and retried on the next pass.
const syncRepo = async (deps: SyncDeps, repo: string, memo: unknown) => {
  const [owner, name] = repo.split("/");
  if (!owner || !name) return;
  const reasons: string[] = [];
  // The open-PR list: walked to its end, because a page applied as the
  // whole open set would let the sweep retire rows the walk could not
  // see. `open` stays null when the walk refused: the projection
  // replaces nothing of the repo's board, and the sweep skips entirely
  // (Forgejo's word per un-named PR cannot be had from a repo this
  // pass cannot read).
  let open = null;
  try {
    const walked = await walkOpenPrs(deps.reads, owner, name, memo);
    if (walked.complete) {
      open = walked.open;
      if (walked.dropped) {
        deps.debug("projection.prs.dropped", { repo, dropped: walked.dropped });
      }
    } else {
      reasons.push(walked.why);
    }
  } catch (error) {
    reasons.push(`the open-pr list read failed: ${error?.message ?? error}`);
  }
  const answers = await readItems(deps, owner, name, repo, open, memo);
  const now = new Date().toISOString();
  const sweep = await sweepRows(deps, owner, name, repo, open, now);
  try {
    reasons.push(
      ...deps.projectionDb().sync({
        repo,
        open,
        reviewAnswers: answers.reviews,
        statusAnswers: answers.statuses,
        reviewLimit: REVIEWS_PER_READ,
        statusLimit: STATUS_PER_READ,
        sweep,
        now,
      }),
    );
  } catch (error) {
    reasons.push(`the projection write failed: ${error?.message ?? error}`);
  }
  deps.noteSync(repo, reasons);
};

// Reviews per open PR, and commit statuses per distinct head sha:
// each read once per pass, shared with the wakes through the memo.
const readItems = async (
  deps: SyncDeps,
  owner: string,
  name: string,
  repo: string,
  open: unknown,
  memo: unknown,
) => {
  const reviewAnswers = new Map();
  for (const row of open ?? []) {
    const key = `reviews ${repo} ${row.pr}`;
    if (!memo.has(key)) {
      try {
        memo.set(
          key,
          await deps.reads.reviewsOf(owner, name, row.pr, REVIEWS_PER_READ),
        );
      } catch {
        memo.set(key, null);
      }
    }
    reviewAnswers.set(row.pr, memo.get(key));
  }
  const statusAnswers = new Map();
  for (const sha of new Set((open ?? []).map((row) => row.headSha))) {
    const key = `statuses ${repo} ${sha}`;
    if (!memo.has(key)) {
      try {
        memo.set(
          key,
          await deps.reads.commitStatuses(owner, name, sha, STATUS_PER_READ),
        );
      } catch {
        memo.set(key, null);
      }
    }
    statusAnswers.set(sha, memo.get(key));
  }
  return { reviews: reviewAnswers, statuses: statusAnswers };
};

// The open-PR list walk: pages of the repo's PR list until Forgejo
// says the list ended. The walk carries `state=open` on the wire —
// verified live 2026-11-18 against the deployed route (x-total-count
// answers the open set, not every PR ever) — so the walk's budget
// scales with open PRs, not history, and its empty-page end plus the
// sweep's per-PR words keep a wrongful answer from costing a row. The
// end's proof is the EMPTY page: Forgejo may serve fewer rows than the
// limit asked — its own page size governs the answer — so a short page
// proves nothing and the walk reads once more; the empty answer is the
// one size-independent end (review 283; the cost is one extra read per
// walk). Completeness is what the sweep's per-PR checks stand on — the
// walk refuses (complete: false, with the reason) whenever it cannot
// prove the list ended: a page that brings nothing new (a pager that
// does not advance), or the page cap.
// The page a wake's list walk already read this pass is not read twice
// (DV-796): the repo watch's poll memoizes the pages it read, keyed per
// repo and page, and the board walk reads them back. A key the memo
// does not hold — a failed read leaves no entry, and a repo with no
// repo watch holds none at all — the board walk reads itself, the way
// it always has.
const memoOrRead = async (
  memo: unknown,
  reads: SyncDeps["reads"],
  owner: string,
  name: string,
  page: number,
): Promise<unknown> => {
  const key = `prList ${owner}/${name} ${page}`;
  if (memo instanceof Map && memo.has(key)) return memo.get(key);
  return reads.prListPage(owner, name, page, PRS_PER_READ);
};

const walkOpenPrs = async (
  reads: SyncDeps["reads"],
  owner: string,
  name: string,
  memo: unknown,
) => {
  const open = [];
  const seen = new Set();
  let dropped = 0;
  for (let page = 1; page <= PR_LIST_PAGES; page += 1) {
    let data;
    try {
      data = await memoOrRead(memo, reads, owner, name, page);
    } catch (error) {
      return {
        complete: false,
        why: `the open-pr list read failed on page ${page}: ${error?.message ?? error}`,
      };
    }
    const parsed = parsePullList(data);
    if (!parsed) {
      return {
        complete: false,
        why: "the open-pr list answer did not parse as a pull-request list",
      };
    }
    dropped += parsed.dropped;
    let fresh = 0;
    for (const identity of parsed.seen) {
      if (!seen.has(identity)) {
        seen.add(identity);
        fresh += 1;
      }
    }
    for (const row of parsed.open) open.push(row);
    // The empty page: the list's own end, whatever the page size.
    if (parsed.seen.length + parsed.dropped === 0) {
      return { complete: true, open, dropped };
    }
    if (fresh === 0) {
      const why = `the open-pr list answered page ${page} with nothing new; the pass cannot walk further, so the repo keeps its rows`;
      return { complete: false, why };
    }
  }
  return {
    complete: false,
    why: `the open-pr list runs past ${PR_LIST_PAGES} pages; the pass reads no further, so the repo keeps its rows`,
  };
};

// The sweep: the open-PR list's silence is never a removal's
// license. The projection's open rows the list did not name this
// pass — their syncedAt predates it — each get a direct
// pull-request read: Forgejo's word for that one PR closes the
// row in place (its terminal state and timestamps), removes it when
// Forgejo has none, or leaves it with a fresh stamp and a log
// line when Forgejo still says open (a race, a paging artifact).
// A check that cannot run says nothing and leaves the row for the
// next pass. A refused walk skips the sweep entirely (review 303):
// a repo this pass cannot read would answer every direct read
// wrong — a deleted, renamed, or token-scoped-away repo would
// retire its whole review history in one pass while its pr_state
// rows stayed open forever — and the per-PR reads would pile up
// against it, each able to sit out the full read timeout.
const sweepRows = async (
  deps: SyncDeps,
  owner: string,
  name: string,
  repo: string,
  open: unknown,
  now: string,
) => {
  const sweep = [];
  if (open === null) return sweep;
  try {
    for (const row of deps.projectionDb().stale(repo, now)) {
      if (deps.getKernel().isStopped()) break;
      if (open.some((cand) => cand.pr === row.pr)) continue;
      sweep.push(...(await sweepRow(deps, owner, name, repo, row)));
    }
  } catch (error) {
    // The stale read itself failed: the sweep skips this pass and the
    // rows keep theirs.
    deps.debug("projection.sweep.unread", { repo, error: String(error) });
  }
  return sweep;
};

// One stale row's Forgejo word: the direct pull-request read. A row the
// boundary cannot name is left for the next pass; a 404 retires the
// row as gone; a still-open answer keeps the row with a fresh stamp.
const sweepRow = async (
  deps: SyncDeps,
  owner: string,
  name: string,
  repo: string,
  row: { pr: number; headSha: string | null },
) => {
  try {
    const record = parsePullRecord(
      await deps.reads.prRecord(owner, name, row.pr),
    );
    if (record === null) {
      deps.debug("projection.sweep.unparsed", { repo, pr: row.pr });
      return [];
    }
    const life = prLifecycle(record, deps.debug);
    if (life === null) {
      console.error(
        `[forgejo-watcher] the open-pr list of ${repo} does not name pr ${row.pr}, but the direct read says it is open; its row keeps with a fresh stamp`,
      );
      return [{ pr: row.pr, sha: row.headSha, how: "open" }];
    }
    return [
      {
        pr: row.pr,
        sha: row.headSha,
        how: "terminal",
        mergedAt: life.how === "merged" ? (record.merged_at ?? null) : null,
        closedAt: record.closed_at ?? null,
      },
    ];
  } catch (error) {
    if (error?.status === 404) {
      return [{ pr: row.pr, sha: row.headSha, how: "gone" }];
    }
    deps.debug("projection.sweep.unread", {
      repo,
      pr: row.pr,
      error: String(error),
    });
    return [];
  }
};
