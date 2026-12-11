// The pr-reviews watch's poll pass: one reviews read per registered
// watch per pass, the queue's deliveries answered ahead of the REST
// rows (PRJ-542), and the page's fresh reviews as the kernel's events.
// The register-time baseline read rides beside them.

import type {
  AdoptedWatch,
  BaselineAnswer,
  Debug,
  PassContext,
  WatchCursor,
  WatchEvent,
  WatchRowSeed,
} from "../kernel/kernel.ts";
import { RegisterRefusalError } from "../kernel/kernel.ts";
import {
  parseReviews,
  parsePullRecord,
  parseRunRows,
  runIsTerminal,
  REVIEWS_PER_READ,
} from "./parse.ts";
import { COMPOSITE_KIND, RUNS_PER_HEAD } from "./head.ts";
import { reviewDedupeId, type IngestEntry } from "./webhook.ts";
import { reviewEventOf, baseMarkerOf } from "./mail.ts";
import { scheduledMergeBaselineOf } from "./scheduled-merge.ts";
import {
  takeIngest,
  takeAfterRead,
  drainedReviews,
  drainedOrNothing,
  ownSpent,
} from "./drain.ts";
import type { ForgejoIngest, ForgejoReads } from "./reads.ts";

// The runs baseline's silent debug leg (runIsTerminal's unknown-status
// word); the runs page's budget is head.ts's RUNS_PER_HEAD — the same
// page the poll reads, one constant.
const silentDebug: Debug = () => {};

// The poll's host: the composition's reads, the queue, and the family's
// debug surface (register.baseline.unread included).
export type ReviewsPollHost = {
  debug: Debug;
  reads: ForgejoReads;
  ingest: ForgejoIngest | null;
};

// The register-time baseline read (review 213's note on the backlog):
// the reviews the pull request already carries are the backlog, spent
// at creation — the watch wakes on reviews that arrive after it, never
// on the page it registered against. The baseline read is one read,
// through the same client a pass reads with; when Forgejo cannot
// answer it (an outage, an answer that does not parse), the kernel
// stamps the watch baseline-pending with the register time, and the
// first poll pass that reads spends the reviews submitted up to that
// time instead — the backlog never wakes, whatever the timing. A 404
// is not an unread page: the pull request is absent on the configured
// forge host, and no pending row could ever read it, so the register
// refuses named instead (the GitHub register's refusal). (The kind
// guard and the unread-to-pending mapping are the base class's
// baseline template.)
export const readBaselineOf = async (
  reads: ForgejoReads,
  seed: WatchRowSeed,
): Promise<Record<string, boolean> | BaselineAnswer | null> => {
  try {
    return await backlogOf(reads, seed);
  } catch (error) {
    // The client marks the 404 (the forge's "no such row"). Every
    // other failure — an outage, another status, an answer that does
    // not parse — could clear on a later read and stays on the
    // pending path.
    if ((error as { status?: number } | null)?.status === 404) {
      throw new RegisterRefusalError(
        `watcher_register: ${seed.kind} ${seed.repo}#${seed.ref} — the register read answered HTTP 404: the pull request is absent on the configured forge host — it does not exist, or the token cannot see it. No watch was registered.`,
      );
    }
    throw error;
  }
};

// The pr-ci composite's register baseline (DV-674): the reviews the
// PR already carries are spent, and so are the head's already-terminal
// runs — the head's in-flight run at register is left unspent and is
// followed to its verdict. The runs read that cannot run costs the map
// only its run half (said; the pending pass's own rule takes over —
// the kernel never spends a first-pass terminal event silently, so the
// runs the pending window wakes are the window's price); the
// pull-request read that answers 404 refuses the register named,
// through the caller's mapping; every other failure rides the pending
// row.
const compositeBaselineOf = async (
  reads: ForgejoReads,
  seed: WatchRowSeed,
): Promise<Record<string, boolean> | null> => {
  const [owner, repo] = seed.repo.split("/");
  const pull = parsePullRecord(
    await reads.prRecord(owner, repo, Number(seed.ref)),
  );
  if (!pull) return null;
  const spent: Record<string, boolean> = {};
  const sha = pull.head?.sha;
  if (typeof sha === "string" && sha) {
    try {
      const runs = parseRunRows(
        await reads.runsOfHead(owner, repo, sha, RUNS_PER_HEAD),
      );
      if (runs) {
        for (const run of runs) {
          if (runIsTerminal(run, silentDebug)) spent[String(run.id)] = true;
        }
      }
    } catch (error) {
      console.error(
        `[forgejo-watcher] the register baseline's runs read for ${seed.repo}#${seed.ref} failed: ${error} — the runs' backlog is left to the first pass`,
      );
    }
  }
  const reviews = parseReviews(
    await reads.reviewsOf(owner, repo, Number(seed.ref), REVIEWS_PER_READ),
  );
  if (reviews) {
    for (const review of reviews) spent[String(review.id)] = true;
  }
  // The scheduled merges the timeline already carries and the scheduled-merge read's
  // floor (DV-787): the same throw-through — a read that cannot run
  // stamps the row baseline-pending, the first pass spends the backlog
  // instead.
  Object.assign(
    spent,
    await scheduledMergeBaselineOf(reads, owner, repo, Number(seed.ref)),
  );
  return spent;
};

const backlogOf = async (
  reads: ForgejoReads,
  seed: WatchRowSeed,
): Promise<Record<string, boolean> | BaselineAnswer | null> => {
  // The pr watch's register baseline: the base sha the watch starts
  // on, one spent marker (DV-665) — the poll treats it as seen, and a
  // later sha with no marker is the base move. The mergeable word's
  // state the register read answered rides beside it as the row's last
  // seen value (DV-812): a PR registered already conflicted never wakes
  // on that state, and a null field is no state at all — the first
  // trusted word the poll reads wakes with the neutral copy. The
  // scheduled merges the timeline already carries and the read's floor
  // (DV-787) ride beside them: the timeline read's failure throws — the
  // row stamps baseline-pending, the first pass spends the backlog.
  if (seed.kind === "pr") {
    const [owner, repo] = seed.repo.split("/");
    const scheduled = await scheduledMergeBaselineOf(
      reads,
      owner,
      repo,
      Number(seed.ref),
    );
    const pull = parsePullRecord(
      await reads.prRecord(owner, repo, Number(seed.ref)),
    );
    if (!pull) return null;
    const sha = pull.base?.sha;
    if (typeof sha !== "string" || !sha) return null;
    const answer: BaselineAnswer = {
      spent: { [baseMarkerOf(sha)]: true, ...scheduled },
    };
    if (typeof pull.mergeable === "boolean") {
      answer.mergeableLast = pull.mergeable;
    }
    return answer;
  }
  if (seed.kind === COMPOSITE_KIND) {
    return compositeBaselineOf(reads, seed);
  }
  const [owner, repo] = seed.repo.split("/");
  const data = await reads.reviewsOf(
    owner,
    repo,
    Number(seed.ref),
    REVIEWS_PER_READ,
  );
  const reviews = parseReviews(data);
  if (!reviews) return null;
  return Object.fromEntries(reviews.map((review) => [review.id, true]));
};

// The reviews read, shared with the projection's sync through the
// per-pass memo — a pass that already read this PR's reviews for the
// projection (or for another wake) reads them no second time, and a
// read that already failed this pass fails the wake without a retry
// (its error is the answer when nothing queued survived the drain).
const reviewsPage = async (
  reads: ForgejoReads,
  watch: AdoptedWatch,
  pass: PassContext,
  memoKey: string,
  owner: string,
  repo: string,
  fresh = false,
): Promise<{ data: unknown | null; failed?: true; error?: unknown }> => {
  // A fresh read skips the memo: the wait arm's close path ranks
  // against Forgejo's state at the close read, not a stale page.
  let data = fresh ? undefined : pass.memo.get(memoKey);
  if (data === undefined) {
    try {
      data = await reads.reviewsOf(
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
};

// The baseline-pending pass's split: a review submitted after the
// register time arrived after the watch and wakes; the rest is the
// backlog, spent and waking nobody. A review without a submit time that
// parses has no honest split point and is spent. A row with no register
// time never reaches this split: the kernel holds such a row before
// polling — no honest split point means it neither spends nor wakes,
// until the watch is re-registered. The submit time is Forgejo's clock
// and the register time the host's, so a review within the clock skew
// can land on either side.
const baselineReviews = (
  reviews: Array<NonNullable<ReturnType<typeof parseReviews>>[number]>,
  baselineAt: number | null,
): WatchEvent[] =>
  reviews.map((review) => {
    const submitted =
      review.submittedAt === undefined ? NaN : Date.parse(review.submittedAt);
    return baselineAt !== null &&
      Number.isFinite(submitted) &&
      submitted > baselineAt
      ? reviewEventOf(review)
      : { ...reviewEventOf(review), baseline: true };
  });

// The page the parser refused: said on the watch's own line, and the
// pass's drain answers whatever the queue still holds.
const unparsedReviews = (
  debug: Debug,
  cursor: WatchCursor,
  queued: WatchEvent[],
  watch: AdoptedWatch,
): WatchEvent[] => {
  debug("reviews.list.unparsed", { id: watch.id, pr: watch.ref });
  return drainedOrNothing(cursor, queued);
};

// The REST page's fresh reviews: a review either family's marker
// already spent is skipped, and so is a review id this pass's drain
// took — the queue entry answers, the REST row does not repeat it
// (one pass, one wake per review).
const freshReviewEvents = (
  watch: AdoptedWatch,
  cursor: WatchCursor,
  queued: IngestEntry[],
  reviews: Array<NonNullable<ReturnType<typeof parseReviews>>[number]>,
): WatchEvent[] => {
  const takenReviewIds = new Set(
    queued.map((entry) => entry.reviewId).filter((id) => id !== undefined),
  );
  const reviewSpent = (review: { id: number }) =>
    ownSpent(cursor, review.id) ||
    takenReviewIds.has(review.id) ||
    ownSpent(cursor, reviewDedupeId(watch.repo, Number(watch.ref), review.id));
  return reviews
    .filter((review) => !reviewSpent(review))
    .map((review) => reviewEventOf(review));
};

// The pr-reviews watch's poll read, the class's pollReviews body: the
// poll budget is one reviews read per registered watch per pass; the
// read takes the tool's largest page, and whatever it brings that the
// stamp has not spent wakes once, whoever wrote it.
export const reviewsPollOf = async (
  host: ReviewsPollHost,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  pass: PassContext,
  owner: string,
  repo: string,
  fresh = false,
): Promise<WatchEvent[] | null> => {
  const wantReview = (entry: IngestEntry) =>
    entry.family === "pr-review" && String(entry.index) === watch.ref;
  const queuedFirst = takeIngest(host.ingest, watch, cursor, wantReview);
  const memoKey = `reviews ${watch.repo} ${Number(watch.ref)}`;
  const read = await reviewsPage(
    host.reads,
    watch,
    pass,
    memoKey,
    owner,
    repo,
    fresh,
  );
  const queued = takeAfterRead(
    host.ingest,
    watch,
    cursor,
    wantReview,
    queuedFirst,
  );
  if (read.failed) {
    const fromQueue = drainedReviews(cursor, queued);
    if (fromQueue.length > 0) return fromQueue;
    throw read.error;
  }
  if (read.data === null) {
    // A read that already failed this pass: the drain's entries are
    // answered even so — a verified delivery is never lost behind a
    // failing read.
    return drainedOrNothing(cursor, queued);
  }
  const reviews = parseReviews(read.data);
  if (!reviews) return unparsedReviews(host.debug, cursor, queued, watch);
  if (cursor.baselinePending) {
    return baselineReviews(reviews, cursor.baselineAt);
  }
  return [
    ...drainedReviews(cursor, queued),
    ...freshReviewEvents(watch, cursor, queued, reviews),
  ];
};
