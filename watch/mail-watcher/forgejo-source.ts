// The Forgejo watcher (PRJ-244): the family's first source adapter on
// the watcher kernel (kernel.ts).
// The kernel owns everything the sources have in common — the poll pass,
// the registry and its adoption walk, the stamp machinery (it is the
// sole writer of the `chancery.watches` rows it adopts), the delivery
// discipline, and per-source failure isolation. This module is the
// Forgejo source: the source logic (the poll reads per watch kind, the
// zod boundaries, the verdict renders) and the register validation. The
// REST client (forge-client.ts), the config (config.ts), the family's
// tool surface (tools.ts), the projection wiring (projection-sync.ts),
// and the composition (composer.ts, behind the plugin entry) are their
// own modules beside this one.
//
// In-process only — one poller interval on the host process; no daemon,
// no subprocess, no model calls, and nothing ever writes to a forge:
// the poller only reads the Forgejo REST API and delivers mail.
//
// The registry is source-agnostic in shape and Forgejo-specific here. A
// `run` watch polls one Actions run by id. A `pr` or `branch` watch
// resolves its head's current sha and polls that head's runs, so a later
// push on the same head arrives as new runs of the same watch. A pr watch
// also follows the pull request itself: the read that resolves its head
// carries the PR's state, and a closed one ends the watch — one terminal
// mail (merged, or closed unmerged), then the watch dissolves and no
// forget is needed. A `pr-reviews` watch (PRJ-399) reads one pull
// request's reviews — one reviews read per watch per pass, the poll
// budget — and wakes once per review the stamp has not spent: every
// reviewer's, the registering session's own included, because a wake is a
// prompt, not a re-run, and no loop exists. The wake is for reviews that
// arrive after the watch, never the backlog: register spends the reviews
// page the PR carries at creation (the register path's own baseline
// read; when the forge cannot answer, the first poll pass spends its
// page instead), and an unsubmitted draft (PENDING) is filtered before
// any of it. It follows no lifecycle: it reads reviews until
// watcher_forget. A `run` or `branch` watch ends only
// at watcher_forget or when its stamped session dies — no expiry, no cap.
// A watch whose session is gone is inert: the stamp lives with its
// session, the adopted row is dropped, and nothing is delivered nowhere.
//
// The REST reads and their shapes (the zod boundary; a shape that drifts
// parses to null and the pass is skipped — a poll that cannot read the
// forge never invents a verdict or a row):
// - `GET /repos/{owner}/{repo}/pulls?state=open&page&limit` — the
//   open-PR list the projection walks; the state filter rides the wire
//   (verified live 2026-11-18: the deployed route's x-total-count
//   answers the open set, not every PR ever), so the walk's budget
//   scales with open PRs; the rows are still filtered open after the
//   read, and the walk's empty-page end plus the sweep's per-PR words
//   keep a wrongful answer from costing a row. The rows are the
//   pull-request records themselves (`index`, `title`,
//   `state`, `draft`, `head.sha`, `base.ref`).
// - `GET /repos/{owner}/{repo}/pulls/{index}` — one pull-request record:
//   the pr watch's lifecycle read (`state`, `merged`, `merged_at`,
//   `closed_at`) and its head resolution (`head.sha`), and the sweep's
//   direct word about a PR the list did not name.
// - `GET /repos/{owner}/{repo}/pulls/{index}/reviews?limit` — one page
//   per read (the wake's budget, never paged after), as JSON records
//   (`{id, user: {login}, state, body, submitted_at, created_at,
//   html_url, …}`).
// - `GET /repos/{owner}/{repo}/commits/{sha}/statuses?limit` — the
//   commit-status leaves per head sha (the leaf's state field is
//   `status` on the gitea-shaped record and `state` on the combined
//   flavor; the answer arrives as the statuses array itself or wrapped
//   in it).
// - `GET /repos/{owner}/{repo}/branches?page&limit` — the listing a
//   branch watch resolves its head from (`[{name, commit: {id}}]`).
// - `GET /repos/{owner}/{repo}/actions/runs?head_sha&limit` — the runs
//   per head, as JSON (`{workflow_runs: […]}` or the bare array), rows
//   of `{id, status, head_sha, title, html_url, …}`; and
//   `GET …/actions/runs/{run_id}` — one run's record.
// - `GET …/actions/runs/{run_id}/jobs` — the run's full job list (the
//   forge answers it whole; the verdict caps its read at
//   JOBS_READ_CAP and says so past it); and
//   `GET …/jobs/{job_id}/logs?max_bytes` — the failing job's plaintext
//   log (a JSON `{content}` wrapper accepted), the tail lines the
//   verdict mail carries.
// - `list_workflow_runs` filters on the full 40-character sha; a short
//   sha matches nothing, so heads are always passed as resolved.
// - run and job statuses on the wire: success, failure, cancelled,
//   skipped are terminal; running, waiting, pending, blocked are not;
//   anything unfamiliar is treated as non-terminal and logged once.

// Mail and stamps reuse the director package's. The envelope is imported —
// one mail-leg definition for the family, never a fork — across the deployed
// layout: the mail-watcher package materializes coordinate/director/director.ts
// at the relative spot this import resolves to, rebuilt from it on every
// build (see the package.nix and NOTICE.md). The watch stamp rides the same
// `chancery` namespace the module stamps (`chancery.watches` beside
// `chancery.coordinatedBy`; NOTICE.md maps the derivation).
//
// from @sysread/thatch (src/opencode/v2.ts ~788-798, MIT): the
// namespaced-metadata stamp pattern — the same span the module's
// coordinator-stamp row carries. The watcher's watches ride
// chancery.watches the way the module's children ride chancery.coordinatedBy.

// The watcher kernel: the poll pass, the registry and its adoption walk,
// the stamp machinery (the sole writer of the rows it adopts), the
// delivery discipline, and the per-source isolation. The source-contract
// base class (source.ts) owns what the adapters shared; this module is
// the Forgejo specifics.
import {
  type AdoptedWatch,
  type Debug,
  type DeliverCheckpoint,
  type PassContext,
  type RegisterRequest,
  type WatchCursor,
  type WatchEvent,
  type WatchRowSeed,
} from "./kernel.ts";
import { WatchSource } from "./source.ts";
import { forgejoReady } from "./config.ts";
import {
  WAIT_REVIEW_KIND,
  normalizeWaitRequest,
  waitPollOf,
  waitProbeOf,
} from "./forgejo-wait.ts";
// The Forgejo boundary's parsers and the wakes' mail builders: the api's
// own shapes and the mails they render, imported, not forked.
import {
  jobsOf,
  parsePullRecord,
  parseReviews,
  parseRunRows,
  prLifecycle,
  REVIEWS_PER_READ,
  runIsTerminal,
  runRowOf,
} from "./forgejo-parse.ts";
import {
  eventValue,
  jobsLine,
  lifecycleEventOf,
  lifecycleMail,
  LIFECYCLE,
  reviewEventOf,
  reviewMail,
  runEventOf,
  runViewOf,
  unwrapLog,
  verdictMail,
} from "./forgejo-mail.ts";
// The webhook deliveries' event side (PRJ-542): the ingest queue's
// shape the drain reads, the Actions statuses (one vocabulary for the
// wire's two doors), and the cross-family absorbs — a webhook-delivered
// run or review's marker stops the REST read from waking it again.
import {
  reviewDedupeId,
  webhookPrMarkerKey,
  webhookRunSpent,
  type IngestEntry,
  type IngestQueue,
} from "./webhook-events.ts";

const WATCH_KINDS = new Set([
  "run",
  "pr",
  "branch",
  "pr-reviews",
  WAIT_REVIEW_KIND,
]);
// The PagerDuty and Linear sources' claims rows (kinds "pagerduty" and
// "linear") also ride the `chancery.watches` stamp — stamped on the
// session the config names — but they are config-owned: the poll pass
// re-ensures each of them from the config every pass (pagerduty.ts,
// linear.ts), so adoption never takes them into the registry, and the
// kinds above are all the registry polls. No
// pass resets or rewrites the rows it does not adopt — that is the
// claims row's at-most-once floor (review 339's 16307): adoption reads
// without writing, every stamp write goes through the kernel's
// patchStamps with a patch that touches only the row it matched by id
// (settle, dissolve, forget all filter or mutate by id, never by kind),
// and a session's death deletes nothing on its stamp — the stamp leaves
// with the session. A row whose kind sits outside this set therefore
// keeps its delivered markers exactly as its owner wrote them; nothing
// rebuilds it with an empty map, so nothing re-wakes.
// The delivered marker on a pr watch whose pull request is closed: a run
// id on the same record is always numeric, so the key cannot collide. A
// review id is numeric too, so a pr-reviews watch's markers cannot
// collide with it either.
const RUNS_PER_HEAD = 20;
// One reviews read per registered pr-reviews watch per pass: the read
// takes the largest page the API answers, and never pages after. An
// older review that fell off the first page is read as new if a later
// read brings it back — the stamp keeps every wake to one. (The budget
// constant and the review-list parser share one home: forgejo-parse.ts.)
const BRANCH_PAGES = 10;
const BRANCH_PAGE_SIZE = 100;
// The run's job list arrives whole; the verdict caps how much of it it
// reads and says so past the cap.
const JOBS_READ_CAP = 1000;
// A pr watch resolves its head from the pull-request read it takes for
// the lifecycle; a branch watch follows the listing: the current sha is
// resolved fresh each pass, so a later push presents new runs of the
// same watch. An unresolved head (a deleted branch) skips the pass and
// leaves the watch in place — nothing expires silently.
const branchSha = async (watch, debug, branchesOf) => {
  const [owner, repo] = watch.repo.split("/");
  // The listing is walked page by page until the branch answers. A page
  // that comes back short ends the walk, so a deleted branch resolves
  // to a clean, unexpired nothing. This is a search, not a sweep: a
  // page the forge clamped shorter than asked costs a missed branch
  // only in the head's next resolution, never a deleted row.
  for (let page = 1; page <= BRANCH_PAGES; page += 1) {
    const data = await branchesOf(owner, repo, page, BRANCH_PAGE_SIZE);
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

export { parsePullRecord, prLifecycle, REVIEWS_PER_READ };

// The REST reads the source polls with, over the forge client (the
// composer builds them; the tests dial loopback fakes).
type ForgejoReads = {
  prRecord: (owner: string, name: string, index: number) => Promise<unknown>;
  reviewsOf: (
    owner: string,
    name: string,
    index: number,
    limit: number,
  ) => Promise<unknown>;
  runsOfHead: (
    owner: string,
    name: string,
    headSha: string,
    limit: number,
  ) => Promise<unknown>;
  runRecord: (owner: string, name: string, runId: number) => Promise<unknown>;
  runJobs: (owner: string, name: string, runId: number) => Promise<unknown>;
  jobLog: (
    owner: string,
    name: string,
    runId: number,
    jobId: number,
  ) => Promise<unknown>;
  branchesOf: (
    owner: string,
    name: string,
    page: number,
    limit: number,
  ) => Promise<unknown>;
};

// The ingest half (PRJ-542): the verified webhook deliveries' queue,
// drained at each pass. Typed at its take alone — the source never
// pushes; the receiver does.
type ForgejoIngest = Pick<IngestQueue, "take">;

// The Forgejo source: the contract's class shape over the module's pure
// boundary (the run and review parsers, the pull-record lifecycle, the
// log-tail read) and the REST reads built beside it. A pr or branch
// watch shares one claim group — a second register on the same repo+ref
// returns the claimed watch instead of a second owner. The ingest queue
// (PRJ-542) rides in as the third wiring: the receiver's verified
// deliveries, drained at each pass before the REST reads.
export class ForgejoSource extends WatchSource {
  readonly id = "forgejo";

  private readonly ingest: ForgejoIngest | null;

  readonly reads: ForgejoReads;

  constructor(reads: ForgejoReads, debug: Debug, ingest?: ForgejoIngest) {
    super(debug);
    this.reads = reads;
    this.ingest = ingest ?? null;
  }

  protected readConfig(config: unknown): unknown {
    const verdict = forgejoReady(config);
    if (!verdict.ok) throw new Error(verdict.reason);
    return verdict.config;
  }

  kinds(): readonly string[] {
    return [...WATCH_KINDS];
  }

  claimGroupOf(kind: string): string | null {
    return kind === "pr" || kind === "branch" ? "pull" : null;
  }

  // The batched wait arm's contract (PRJ-403), delegations to forgejo-wait.ts.
  waitKinds = () => [WAIT_REVIEW_KIND] as const;
  waitNormalize = (req: { repo?: unknown; pr?: unknown }) =>
    normalizeWaitRequest(req);
  waitProbe = (seed: WatchRowSeed) => waitProbeOf(this.reads, this.debug, seed);

  // The register request's validation: the source's own argument errors,
  // thrown for the tool to surface. The messages are today's, word for
  // word; the kind check and the note limit are the base's. The repo
  // reads lowercase — the canonical form the ingest queue keys by (the
  // receiver's payload normalization canonicalizes its side the same
  // way), so a case-mismatched spelling can never miss a delivery.
  normalize(req: RegisterRequest): WatchRowSeed {
    const kind = this.checkKind(req);
    const repo = String(req.repo || "")
      .trim()
      .toLowerCase();
    if (!/^[^/]+\/[^/]+$/.test(repo)) {
      throw new Error(
        `watcher_register: repo must be owner/name (got ${JSON.stringify(req.repo)})`,
      );
    }
    const ref = String(req.ref || "").trim();
    if (kind === "branch") {
      if (!ref || ref.length > 200) {
        throw new Error("watcher_register: ref must be a branch name");
      }
    } else if (!/^\d+$/.test(ref)) {
      throw new Error(
        `watcher_register: ref must be a numeric ${kind} ${kind === "run" ? "id" : "index"} (got ${JSON.stringify(req.ref)})`,
      );
    }
    const note = this.normalizeNote(req);
    return { kind, repo, ref, note };
  }

  // The pr-reviews baseline (review 213's note on the backlog): the
  // reviews the pull request already carries are the backlog, spent at
  // creation — the watch wakes on reviews that arrive after it, never
  // on the page it registered against. The baseline read is one read,
  // through the same client a pass reads with; when the forge cannot
  // answer it (an outage, an answer that does not parse), the kernel
  // stamps the watch baseline-pending, and the first poll pass spends
  // its page instead — the backlog never wakes, whatever the timing.
  // (The kind guard and the unread-to-pending mapping are the base's
  // baseline template.)
  protected baselineKinds(): readonly string[] {
    return ["pr-reviews"];
  }

  protected async readBaseline(
    seed: WatchRowSeed,
  ): Promise<Record<string, boolean> | null> {
    const [owner, repo] = seed.repo.split("/");
    const data = await this.reads.reviewsOf(
      owner,
      repo,
      Number(seed.ref),
      REVIEWS_PER_READ,
    );
    const reviews = parseReviews(data);
    if (!reviews) return null;
    return Object.fromEntries(reviews.map((review) => [review.id, true]));
  }

  // The ingest's takes, per watch kind: the queue's entries this watch
  // can consume, drained BEFORE the API reads (PRJ-542) so a verified
  // delivery is processed even when the read then fails, and never
  // delayed behind one. A baseline-pending watch takes nothing — the
  // fresh page its first pass spends whole covers the queue's entries,
  // and the spend's markers keep their replays absorbed (the baseline
  // race's resolution). A queue entry the watch cannot consume stays
  // queued for the watch that can; a repo's register still in flight
  // is no consumer at all.
  private takeIngest(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    want: (entry: IngestEntry) => boolean,
  ): IngestEntry[] {
    if (cursor.baselinePending || !this.ingest) return [];
    return this.ingest.take(watch.repo, want);
  }

  // The drain's absorb: a queue entry whose dedupe id is spent (a
  // replayed delivery) or whose REST-form id is spent (the other path
  // got there first — the REST row's plain id, the lifecycle's
  // "closed") is dropped here; the marker either form wrote keeps the
  // item at one wake.
  private ingestEvents(
    entries: IngestEntry[],
    cursor: WatchCursor,
    restSpent: (entry: IngestEntry) => boolean,
  ): WatchEvent[] {
    return entries
      .filter(
        (entry) => !this.isSpent(cursor, entry.event.id) && !restSpent(entry),
      )
      .map((entry) => entry.event);
  }

  // The poll read, per kind — a pure read answering normalized events.
  // Null answers "the read gave nothing usable" (the pass skips; a
  // baseline-pending row keeps its flag); an array answers a successful
  // read (a baseline-pending row spends it, empty or not). The cursor is
  // the watch's stamp-carried progress; the memo shares this pass's
  // reads with the projection. The ingest queue's entries (PRJ-542)
  // answer ahead of the REST rows, in the order the read of each
  // surface follows them.
  async poll(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    pass: PassContext,
  ): Promise<WatchEvent[] | null> {
    const [owner, repo] = watch.repo.split("/");
    if (watch.kind === "pr-reviews") {
      return this.pollReviews(watch, cursor, pass, owner, repo);
    }
    if (watch.kind === WAIT_REVIEW_KIND)
      return waitPollOf(this, watch, cursor, pass, owner, repo);
    if (watch.kind === "run") {
      return this.pollRun(watch, cursor, owner, repo);
    }
    // The pr and branch watches: the head resolves fresh each pass, so a
    // later push presents new runs of the same watch. The pr watch's
    // close rides first — a queue entry for it (the delivery's own
    // dedupe id) ahead of the lifecycle read's word.
    return this.pollHead(watch, cursor, owner, repo);
  }

  // The drain's events for a reviews watch: the taken entries whose
  // neither-form ids are unspent. A verified delivery is never lost
  // behind a failing read.
  private drainedReviews(
    queued: IngestEntry[],
    cursor: WatchCursor,
  ): WatchEvent[] {
    return this.ingestEvents(queued, cursor, (entry) =>
      this.isSpent(cursor, entry.reviewId ?? NaN),
    );
  }

  private drainedOrNothing(
    queued: IngestEntry[],
    cursor: WatchCursor,
  ): WatchEvent[] | null {
    const fromQueue = this.drainedReviews(queued, cursor);
    return fromQueue.length > 0 ? fromQueue : null;
  }

  // The drain's events for a run-family watch, spent-filtered the same
  // way.
  private drainedRuns(
    queued: IngestEntry[],
    cursor: WatchCursor,
  ): WatchEvent[] {
    return this.ingestEvents(queued, cursor, (entry) =>
      this.isSpent(cursor, String(entry.runId)),
    );
  }

  // The reviews read, shared with the projection's sync through the
  // per-pass memo — a pass that already read this PR's reviews for the
  // projection (or for another wake) reads them no second time, and a
  // read that already failed this pass fails the wake without a retry
  // (its error is the answer when nothing queued survived the drain).
  private async reviewsPage(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    pass: PassContext,
    memoKey: string,
    owner: string,
    repo: string,
    fresh = false,
  ): Promise<{ data: unknown | null; failed?: true; error?: unknown }> {
    // A fresh read skips the memo: the wait arm's close path ranks
    // against the forge's state at the close read, not a stale page.
    let data = fresh ? undefined : pass.memo.get(memoKey);
    if (data === undefined) {
      try {
        data = await this.reads.reviewsOf(
          owner,
          repo,
          Number(watch.ref),
          REVIEWS_PER_READ,
        );
        pass.memo.set(memoKey, data);
      } catch (error) {
        pass.memo.set(memoKey, null);
        // The drain ran before the read: its entries are answered even
        // when the read failed — a verified delivery is never lost
        // behind a failing read. Nothing queued: the read's failure is
        // the answer, said and left to the next pass.
        return { data: null, failed: true, error };
      }
    }
    return { data };
  }

  async pollReviews(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    pass: PassContext,
    owner: string,
    repo: string,
    fresh = false,
  ): Promise<WatchEvent[] | null> {
    // The poll budget: one reviews read per registered watch per pass.
    // The read takes the tool's largest page; whatever it brings that
    // the stamp has not spent wakes once, whoever wrote it.
    const queued = this.takeIngest(
      watch,
      cursor,
      (entry) =>
        entry.family === "pr-review" && String(entry.index) === watch.ref,
    );
    const memoKey = `reviews ${watch.repo} ${Number(watch.ref)}`;
    const read = await this.reviewsPage(
      watch,
      cursor,
      pass,
      memoKey,
      owner,
      repo,
      fresh,
    );
    if (read.failed) {
      const fromQueue = this.drainedReviews(queued, cursor);
      if (fromQueue.length > 0) return fromQueue;
      throw read.error;
    }
    if (read.data === null) {
      // A read that already failed this pass: the drain's entries are
      // answered even so — a verified delivery is never lost behind a
      // failing read.
      return this.drainedOrNothing(queued, cursor);
    }
    const reviews = parseReviews(read.data);
    if (!reviews) return this.unparsedReviews(queued, cursor, watch);
    if (cursor.baselinePending) return this.baselineReviews(reviews);
    return [
      ...this.drainedReviews(queued, cursor),
      ...this.freshReviewEvents(watch, cursor, queued, reviews),
    ];
  }

  // A register whose own baseline read could not run (the forge was
  // down, the entry unusable) left the baseline to this pass: the
  // page as it stands is the backlog, spent whole, waking nobody.
  private baselineReviews(
    reviews: Array<NonNullable<ReturnType<typeof parseReviews>>[number]>,
  ): WatchEvent[] {
    return reviews.map((review) => ({
      ...reviewEventOf(review),
      baseline: true,
    }));
  }

  // The page the parser refused: said on the watch's own line, and the
  // pass's drain answers whatever the queue still holds.
  private unparsedReviews(
    queued: WatchEvent[],
    cursor: WatchCursor,
    watch: AdoptedWatch,
  ): WatchEvent[] {
    this.debug("reviews.list.unparsed", { id: watch.id, pr: watch.ref });
    return this.drainedOrNothing(queued, cursor);
  }
  // The REST page's fresh reviews: a review either family's marker
  // already spent is skipped, and so is a review id this pass's drain
  // took — the queue entry answers, the REST row does not repeat it
  // (one pass, one wake per review).
  private freshReviewEvents(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    queued: IngestEntry[],
    reviews: Array<NonNullable<ReturnType<typeof parseReviews>>[number]>,
  ): WatchEvent[] {
    const takenReviewIds = new Set(
      queued.map((entry) => entry.reviewId).filter((id) => id !== undefined),
    );
    const reviewSpent = (review: { id: number }) =>
      this.isSpent(cursor, review.id) ||
      takenReviewIds.has(review.id) ||
      this.isSpent(
        cursor,
        reviewDedupeId(watch.repo, Number(watch.ref), review.id),
      );
    return reviews
      .filter((review) => !reviewSpent(review))
      .map((review) => reviewEventOf(review));
  }

  private async pollRun(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    owner: string,
    repo: string,
  ): Promise<WatchEvent[] | null> {
    // The run watch's drain: the queue's deliveries for this run id,
    // ahead of the record read. The REST side absorbs a run a webhook
    // delivered (the dedupe id's prefix, the row's own id) and skips
    // the non-terminal rows as before; the ids this pass's drain took
    // answer once, from the queue.
    const queued = this.takeIngest(
      watch,
      cursor,
      (entry) =>
        entry.family === "run" &&
        entry.runId !== undefined &&
        String(entry.runId) === watch.ref,
    );
    const takenRunIds = new Set(
      queued.map((entry) => entry.runId).filter((id) => id !== undefined),
    );
    const drained = this.drainedRuns(queued, cursor);
    let run;
    try {
      run = runRowOf(
        await this.reads.runRecord(owner, repo, Number(watch.ref)),
      );
    } catch (error) {
      // The drain ran before the read; its entries answer even when
      // the read failed — a verified delivery is never lost behind a
      // failing read. Nothing queued: the read's failure is the
      // answer, said and left to the next pass.
      this.debug("run.record.unread", {
        id: watch.id,
        run: watch.ref,
        error: String(error),
      });
      if (drained.length > 0) return drained;
      throw error;
    }
    if (!run) {
      this.debug("run.record.unparsed", { id: watch.id, run: watch.ref });
      return drained;
    }
    return [...drained, ...this.restRunEvent(watch, cursor, takenRunIds, run)];
  }

  // The REST side of a run watch: the run's own event, unless it is
  // non-terminal, already spent in either marker form, or one of the
  // ids this pass's drain took (the queue entry answered it).
  private restRunEvent(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    takenRunIds: Set<number>,
    run: NonNullable<ReturnType<typeof runRowOf>>,
  ): WatchEvent[] {
    return !runIsTerminal(run, this.debug) ||
      this.isSpent(cursor, run.id) ||
      takenRunIds.has(run.id) ||
      webhookRunSpent(cursor.delivered, watch.repo, run.id)
      ? []
      : [runEventOf(run)];
  }

  // The pr watch's head read: the pull-request read decides two things
  // every pass — the watch's lifecycle (a closed pull request ends it,
  // before any run is read) and, on an open one, the head the run
  // reads follow. `events` answers when the pass ends here: the close's
  // events, a failure's queue-only answer (or its rethrow), or null for
  // an unresolved head.
  private async prHead(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    closed: IngestEntry[],
    owner: string,
    repo: string,
  ): Promise<
    | { events: WatchEvent[] | null; sha?: undefined }
    | { events?: undefined; sha: string }
  > {
    const drainedCloses = this.ingestEvents(closed, cursor, () =>
      this.isSpent(cursor, LIFECYCLE),
    );
    let pull;
    try {
      pull = parsePullRecord(
        await this.reads.prRecord(owner, repo, Number(watch.ref)),
      );
    } catch (error) {
      this.debug("pr.record.unread", {
        id: watch.id,
        pr: watch.ref,
        error: String(error),
      });
      if (drainedCloses.length > 0) return { events: drainedCloses };
      throw error;
    }
    if (pull === null) {
      this.debug("pr.record.unparsed", { id: watch.id, pr: watch.ref });
      return { events: drainedCloses };
    }
    const life = prLifecycle(pull, this.debug);
    if (life)
      return { events: this.closeEvents(watch, cursor, drainedCloses, life) };
    const sha = pull?.head?.sha;
    if (typeof sha !== "string" || !sha) {
      this.debug("watch.head.unresolved", { id: watch.id, kind: watch.kind });
      return { events: null };
    }
    return { sha };
  }

  // The close, twice named (the queue's delivery and the read's
  // word): the first settles, the second finds no row to mark —
  // the one-terminal-mail rule, unchanged. The drain's entry goes
  // first, the read's word behind it. A close a webhook delivered
  // earlier carries its dedupe id on the row; the read's word
  // answers under that marker's own key, so the heal pass's
  // settle reads it spent — the mail already went — and rides the
  // dissolve, never a second close mail.
  private closeEvents(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    drainedCloses: WatchEvent[],
    life: NonNullable<ReturnType<typeof prLifecycle>>,
  ): WatchEvent[] {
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
  }

  // The head's runs read: the listing per head, each terminal entry's
  // verdict built from the run's full record — the listing entry stands
  // in when that read cannot keep up (the listing held a fine record
  // too). The answer shapes: the pass's events, the queue-only answer
  // for a walk that cannot serve (null when nothing queued), and the
  // failed read whose queue was empty (the caller rethrows).
  private async headRunEvents(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    headRuns: IngestEntry[],
    owner: string,
    repo: string,
    sha: string,
  ): Promise<
    | { kind: "events"; events: WatchEvent[] }
    | { kind: "queue"; events: WatchEvent[] | null }
    | { kind: "failed"; error: unknown }
  > {
    const takenRunIds = new Set(
      headRuns.map((entry) => entry.runId).filter((id) => id !== undefined),
    );
    const drained = this.drainedRuns(headRuns, cursor);
    let listed;
    try {
      listed = parseRunRows(
        await this.reads.runsOfHead(owner, repo, sha, RUNS_PER_HEAD),
      );
    } catch (error) {
      this.debug("runs.list.unread", {
        id: watch.id,
        error: String(error),
      });
      if (drained.length > 0) return { kind: "queue", events: drained };
      return { kind: "failed", error };
    }
    if (!listed) {
      this.debug("runs.list.unparsed", { id: watch.id });
      return { kind: "queue", events: drained.length ? drained : null };
    }
    const events: WatchEvent[] = [];
    for (const entry of listed) {
      if (
        !runIsTerminal(entry, this.debug) ||
        this.isSpent(cursor, entry.id) ||
        takenRunIds.has(entry.id) ||
        webhookRunSpent(cursor.delivered, watch.repo, entry.id)
      ) {
        continue;
      }
      events.push(runEventOf(await this.freshRun(watch, entry)));
    }
    return { kind: "events", events: [...drained, ...events] };
  }

  // The verdict's run record, read fresh per terminal listing entry; a
  // read failure is said and the listing entry stands in.
  private async freshRun(
    watch: AdoptedWatch,
    entry: ReturnType<typeof runRowOf> & object,
  ): Promise<ReturnType<typeof runRowOf> & object> {
    const [owner, repo] = watch.repo.split("/");
    try {
      const record = runRowOf(
        await this.reads.runRecord(owner, repo, entry.id),
      );
      if (record) return record;
      this.debug("run.record.unparsed", { id: watch.id, run: entry.id });
    } catch (error) {
      this.debug("run.record.unread", {
        id: watch.id,
        run: entry.id,
        error: String(error),
      });
    }
    return entry;
  }

  private async pollHead(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    owner: string,
    repo: string,
  ): Promise<WatchEvent[] | null> {
    const closed =
      watch.kind === "pr"
        ? this.takeIngest(
            watch,
            cursor,
            (entry) =>
              entry.family === "pr-close" && String(entry.index) === watch.ref,
          )
        : [];
    let sha;
    if (watch.kind === "pr") {
      const head = await this.prHead(watch, cursor, closed, owner, repo);
      if (head.events !== undefined) return head.events;
      sha = head.sha;
    } else {
      sha = await branchSha(watch, this.debug, this.reads.branchesOf);
    }
    if (!sha) return null;
    // The head's run deliveries: taken after the sha resolves — the
    // payload's head sha is the match — and before the runs read, so the
    // queue's entries answer first and the REST page absorbs what they
    // spent (the prefix read, own keys only).
    const headRuns = this.takeIngest(
      watch,
      cursor,
      (entry) => entry.family === "run" && entry.headSha === sha,
    );
    const read = await this.headRunEvents(
      watch,
      cursor,
      headRuns,
      owner,
      repo,
      sha,
    );
    if (read.kind === "failed") throw read.error;
    return read.events;
  }

  // The verdict's detail reads — the job states and the failing job's
  // log tail — taken BEFORE the stamp write so that nothing but the mail
  // follows it. The forge answers the run's full job list in one read;
  // the verdict caps how much of it it takes and says so past the cap.
  // The answer is opaque to the kernel; render lays it into the mail.
  async prepare(watch: AdoptedWatch, event: WatchEvent) {
    if (event.type !== "run") return undefined;
    // The run's id comes off the event's fields (the `run` field both
    // families lay down): the webhook events' ids are the content-derived
    // dedupe ids, and Number(event.id) would read a run that does not
    // exist.
    const runId = Number(eventValue(event, "run") ?? event.id);
    const [owner, name] = watch.repo.split("/");
    const jobs = await this.readJobs(watch, runId, owner, name);
    const jobsText = jobsLine(jobs);
    const tail = await this.readJobTail(watch, runId, owner, name, jobs);
    return { jobsText, tail };
  }

  // The run's job list, capped at the read cap; null when the answer
  // does not parse, and the cap overrun said on its line.
  private async readJobs(
    watch: AdoptedWatch,
    runId: number,
    owner: string,
    name: string,
  ) {
    let jobs = null;
    try {
      const rows = jobsOf(await this.reads.runJobs(owner, name, runId));
      if (rows === null) {
        this.debug("jobs.unparsed", { id: watch.id, run: runId });
      } else if (rows.length > JOBS_READ_CAP) {
        jobs = rows.slice(0, JOBS_READ_CAP);
        console.error(
          `[forgejo-watcher] run ${runId} of ${watch.repo} lists ${rows.length} jobs; its verdict reads the first ${JOBS_READ_CAP}`,
        );
      } else {
        jobs = rows;
      }
    } catch (error) {
      this.debug("jobs.unread", {
        id: watch.id,
        run: runId,
        error: String(error),
      });
    }
    return jobs;
  }

  // The failing job's log tail: the first failing job's log, unwrapped
  // and kept to its lines locally; a miss (no content, a failed read)
  // is said and the verdict rides without a tail.
  private async readJobTail(
    watch: AdoptedWatch,
    runId: number,
    owner: string,
    name: string,
    jobs: ReturnType<typeof jobsOf>,
  ) {
    const failing = Array.isArray(jobs)
      ? jobs.filter(
          (job) => String(job?.status ?? "").toLowerCase() === "failure",
        )
      : [];
    if (!failing.length) return null;
    try {
      // Omitting offset is the forge's tail read; the client tails the
      // lines locally besides, so a route that answers the whole log
      // still costs the mail only its tail.
      const text = await this.reads.jobLog(
        owner,
        name,
        runId,
        Number(failing[0].id),
      );
      if (typeof text !== "string" || text === "") {
        this.debug("log.unread", {
          id: watch.id,
          job: failing[0]?.id,
          error: "the job-log answer carries no content",
        });
        return null;
      }
      return {
        job: String(failing[0].name ?? failing[0].id),
        lines: unwrapLog(text),
      };
    } catch (error) {
      this.debug("log.unread", {
        id: watch.id,
        job: failing[0]?.id,
        error: String(error),
      });
      return null;
    }
  }

  // The verdicts, byte for byte today's mails: the event's fields laid
  // back out under the mail builders' own names, the detail (the job
  // states and the log tail) exactly as prepare read it.
  render(watch: AdoptedWatch, event: WatchEvent, detail: unknown): string {
    if (event.type === "run") {
      const jobs = (detail ?? null) as {
        jobsText?: string | null;
        tail?: { job: string; lines: string[] } | null;
      } | null;
      return verdictMail(
        watch,
        runViewOf(event),
        jobs?.jobsText ?? null,
        jobs?.tail ?? null,
      );
    }
    if (event.type === "review") {
      return reviewMail(watch, {
        id: event.id,
        reviewer: eventValue(event, "reviewer"),
        state: eventValue(event, "review-state"),
        url: eventValue(event, "review-url"),
      });
    }
    return lifecycleMail(
      watch,
      eventValue(event, "how"),
      eventValue(event, "closed-at"),
    );
  }

  // The delivery discipline's debug ops, named as today's: verdict.* for
  // a run's CI verdict, review.* for a review wake, lifecycle.* for a
  // pr watch's close.
  debugOp(
    checkpoint: DeliverCheckpoint,
    watch: AdoptedWatch,
    event: WatchEvent,
  ) {
    if (event.terminal) {
      if (checkpoint === "unstamped") {
        return { op: "lifecycle.unstamped", attrs: { id: watch.id } };
      }
      return {
        op: `lifecycle.${checkpoint}`,
        attrs: { id: watch.id, how: eventValue(event, "how") },
      };
    }
    const stem = event.type === "run" ? "verdict" : "review";
    const attrs =
      event.type === "run"
        ? { id: watch.id, run: event.id }
        : { id: watch.id, review: event.id };
    return { op: `${stem}.${checkpoint}`, attrs };
  }
}
