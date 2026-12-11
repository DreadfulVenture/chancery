// The record kinds' poll machinery (the github-pr, github-issue, and
// github-branch watches), split from source.ts the way
// notifications.ts and reviewer.ts are — the kinds' docs live in
// source.ts's header beside the others'; this module holds the
// functions the source class delegates to, over the same per-pass deps.
// The kind booleans ride in (the dispatch knows the kind; this module
// needs no kind strings): pr drives the review rows, the close
// lifecycle, and the head CI; branch swaps the record read for the
// branch head's.
//
// The wake's event and mail builders live in events.ts; the CI verdict
// rule itself is told once at ciVerdictOf (parse.ts).

import type {
  AdoptedWatch,
  PassContext,
  WatchCursor,
  WatchEvent,
} from "../kernel/kernel.ts";
import { GH_LIST_CAP, type GithubPassDeps } from "./reads.ts";
import {
  arrivedAfter,
  ciVerdictOf,
  parseBranchHead,
  parseCheckRunPage,
  parseCombinedStatus,
  parseCommentRows,
  parseRecord,
  parseReviewRows,
  parseWorkflowRunPage,
  type ParsedComment,
  type ParsedRecord,
  type ParsedReview,
} from "./parse.ts";
import {
  branchGoneEventOf,
  changeEventOf,
  ciEventOf,
  closedEventOf,
  commentEventOf,
  reviewEventOf,
} from "./events.ts";

type ParsedRecordFull = NonNullable<ReturnType<typeof parseRecord>>;

// The record kinds' ref shapes: a branch needs a name; the numbers
// must be positive integers.
const refUsable = (watch: AdoptedWatch, branch: boolean): boolean => {
  if (branch) return watch.ref.length > 0;
  const number = Number(watch.ref);
  return Number.isInteger(number) && number > 0;
};

// The change wake's account rule, stateless across passes: a spent
// chg@ marker at or past the bump means the change already woke (or an
// older bump did — the markers ratchet).
const changeOvertaken = (
  delivered: Record<string, boolean>,
  updatedAt: string,
): boolean => {
  for (const key of Object.keys(delivered)) {
    if (!key.startsWith("chg@")) continue;
    if (key.slice(4) >= updatedAt) return true;
  }
  return false;
};

// An item carrying the bump's own timestamp means the item's wake is
// the bump's.
const bumpAccounted = (
  record: ParsedRecord,
  items: Array<{ ts?: string }>,
): boolean => {
  return items.some(
    (item) => item.ts !== undefined && item.ts === record.updatedAt,
  );
};

// The record's change event, when the bump is neither spent nor
// overtaken nor accounted for by a served item.
const changeWakeOf = (
  deps: GithubPassDeps,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  record: ParsedRecordFull,
  reviewRows: ParsedReview[],
  commentRows: ParsedComment[],
): WatchEvent | undefined => {
  const freshReviews = reviewRows.filter(
    (review) => !deps.isSpent(cursor, `r${review.id}`),
  );
  const freshComments = commentRows.filter(
    (comment) => !deps.isSpent(cursor, `c${comment.id}`),
  );
  if (
    freshReviews.length === 0 &&
    freshComments.length === 0 &&
    !deps.isSpent(cursor, `chg@${record.updatedAt}`) &&
    !changeOvertaken(cursor.delivered, record.updatedAt) &&
    !bumpAccounted(record, [
      ...reviewRows.map((review) => ({ ts: review.submittedAt })),
      ...commentRows.map((comment) => ({ ts: comment.createdAt })),
    ])
  ) {
    return changeEventOf(record);
  }
  return undefined;
};

// The record kinds' pass: the pr, issue, and branch watches. The branch
// absence counter rides the source instance's map (the strikes live with
// the source, the only state that survives across passes); an absent map
// holds the branch as the old shape did.
export const recordPoll = async (
  deps: GithubPassDeps,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  pass: PassContext,
  kinds: { pr: boolean; branch: boolean },
  branchAbsences?: Map<string, number>,
): Promise<WatchEvent[] | null> => {
  const [owner, repo] = watch.repo.split("/");
  const number = Number(watch.ref);
  if (!owner || !repo || !refUsable(watch, kinds.branch)) {
    deps.debug("watch.ref.unusable", { id: watch.id, kind: watch.kind });
    return null;
  }

  if (kinds.branch) {
    return pollBranch(deps, watch, cursor, pass, owner, repo, branchAbsences);
  }

  const recordKey = `github record ${kinds.pr ? "pulls" : "issues"} ${watch.repo}#${number}`;
  const record = parseRecord(
    await deps.memoRead(recordKey, () =>
      deps.reads.record(owner, repo, number, kinds.pr),
    ),
    kinds.pr,
  );
  if (!record) {
    deps.debug("record.unparsed", { id: watch.id, kind: watch.kind, number });
    return null;
  }
  if (cursor.baselinePending) {
    return baselineEvents(deps, watch, cursor, pass, kinds.pr, number, record);
  }
  // The close ends a github-pr watch: the record read alone decides it
  // (the Forgejo pr lifecycle's shape — the close pass reads no items),
  // one terminal mail, then the row dissolves.
  if (kinds.pr && record.state === "closed") {
    return [closedEventOf(record)];
  }
  return freshEvents(deps, watch, cursor, pass, kinds.pr, number, record);
};

// The baseline-pending pass: the reviews and comments the pages carry
// and the record's change, split at the register time.
const baselineEvents = async (
  deps: GithubPassDeps,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  pass: PassContext,
  pr: boolean,
  number: number,
  record: ParsedRecordFull,
): Promise<WatchEvent[] | null> => {
  const [owner, repo] = watch.repo.split("/");
  const reviewRows = pr
    ? parseReviewRows(
        await deps.memoRead(`github reviews ${watch.repo}#${number}`, () =>
          deps.reads.reviews(owner, repo, number),
        ),
      )
    : [];
  const commentRows = parseCommentRows(
    await deps.memoRead(`github comments ${watch.repo}#${number}`, () =>
      deps.reads.comments(owner, repo, number),
    ),
  );
  if (reviewRows === null || commentRows === null) {
    deps.debug("items.unparsed", { id: watch.id, kind: watch.kind, number });
    return null;
  }
  return baselineSplit(deps, watch, cursor, record, reviewRows, commentRows);
};

// The baseline-pending pass's split at the register time: a review
// submitted, a comment created, or a record bump after it arrived after
// the watch and wakes; the rest is the backlog, spent and waking
// nobody. A post-register bump takes the open pass's change rule over
// the post-register items, so an item that accounts for it is its one
// wake. An item without a time that parses has no honest split point
// and is spent; a row with no register time never reaches this split —
// the kernel holds it before polling.
const baselineSplit = (
  deps: GithubPassDeps,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  record: ParsedRecord,
  reviewRows: ParsedReview[],
  commentRows: ParsedComment[],
): WatchEvent[] => {
  const arrived = (ts: string | undefined) =>
    arrivedAfter(ts, cursor.baselineAt);
  const late = (event: WatchEvent, ts: string | undefined) =>
    arrived(ts) ? event : { ...event, baseline: true };
  const events = [
    ...reviewRows.map((review) =>
      late(reviewEventOf(review), review.submittedAt),
    ),
    ...commentRows.map((comment) =>
      late(commentEventOf(comment), comment.createdAt),
    ),
  ];
  if (!arrived(record.updatedAt)) {
    events.push({ ...changeEventOf(record), baseline: true });
    return events;
  }
  const change = changeWakeOf(
    deps,
    watch,
    cursor,
    record,
    reviewRows.filter((review) => arrived(review.submittedAt)),
    commentRows.filter((comment) => arrived(comment.createdAt)),
  );
  if (change) events.push(change);
  return events;
};

// The open watch's fresh events: the reviews and comments neither
// marker spent, and the record's change when the bump is neither
// spent nor overtaken nor accounted for by a served item.
const freshEvents = async (
  deps: GithubPassDeps,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  pass: PassContext,
  pr: boolean,
  number: number,
  record: ParsedRecordFull,
): Promise<WatchEvent[]> => {
  const [owner, repo] = watch.repo.split("/");
  const reviewRows = pr
    ? parseReviewRows(
        await deps.memoRead(`github reviews ${watch.repo}#${number}`, () =>
          deps.reads.reviews(owner, repo, number),
        ),
      )
    : [];
  const commentRows = parseCommentRows(
    await deps.memoRead(`github comments ${watch.repo}#${number}`, () =>
      deps.reads.comments(owner, repo, number),
    ),
  );
  if (reviewRows === null || commentRows === null) {
    deps.debug("items.unparsed", { id: watch.id, kind: watch.kind, number });
    return [];
  }
  const events: WatchEvent[] = [
    ...reviewRows
      .filter((review) => !deps.isSpent(cursor, `r${review.id}`))
      .map(reviewEventOf),
    ...commentRows
      .filter((comment) => !deps.isSpent(cursor, `c${comment.id}`))
      .map(commentEventOf),
  ];
  const change = changeWakeOf(
    deps,
    watch,
    cursor,
    record,
    reviewRows,
    commentRows,
  );
  if (change) events.push(change);
  if (pr) {
    events.push(
      ...(await prCiEvents(deps, watch, cursor, pass, record, owner, repo)),
    );
  }
  return events;
};

// The pull request's head CI, read only while the head's verdict is
// unspent. A CI read that fails costs this pass its CI wake alone: the
// review, comment, and change wakes the pass already holds still go.
const prCiEvents = async (
  deps: GithubPassDeps,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  pass: PassContext,
  record: ParsedRecord,
  owner: string,
  repo: string,
): Promise<WatchEvent[]> => {
  if (!record.headSha) {
    deps.debug("watch.head.unresolved", { id: watch.id, kind: watch.kind });
    return [];
  }
  try {
    return await ciEvents(
      deps,
      watch,
      cursor,
      pass,
      record.headSha,
      owner,
      repo,
    );
  } catch (error) {
    deps.debug("head.ci.unread", { id: watch.id, error: String(error) });
    return [];
  }
};

// The branch watch's absence strikes, stated exactly: one absence answer
// is one strike; two consecutive absences — the strike count reaching
// two with no found resolution between — dissolve the watch; any
// resolved head resets the count to zero; and a read that throws never
// counts and never resets (the pass holds, the count stands). The
// absence evidence is the branch read's 404 — the client's null, the
// api's own "no such ref" answer for the exact route on an authenticated
// read that reached it — and that answer is also the api's reply for a
// private repo the credential cannot see, so a token whose scope
// narrows mid-watch strikes out the same way; the held and dissolving
// debug lines are the diagnosis trail. A read that fails any other way
// (an outage, a timeout, a rate limit) throws. The dissolve rides the silent terminal,
// the reviewer watch's dissolve shape: no mail, the row leaves the
// registry and the stamp, no forget owed — and it exists for branches
// that existed at register (the register probe's word, or the dispatch's
// ls-remote) and later vanished. The counter is the source instance's,
// per watch id; a restart re-counts (two more windows).
const BRANCH_ABSENCE_STRIKES = 2;

const branchAbsenceEvents = (
  deps: GithubPassDeps,
  watch: AdoptedWatch,
  absences: Map<string, number> | undefined,
): WatchEvent[] | null => {
  if (!absences) return null;
  const count = (absences.get(watch.id) ?? 0) + 1;
  absences.set(watch.id, count);
  if (count < BRANCH_ABSENCE_STRIKES) {
    deps.debug("branch.absent.held", {
      id: watch.id,
      kind: watch.kind,
      absent: count,
    });
    return null;
  }
  absences.delete(watch.id);
  deps.debug("branch.absent.dissolving", { id: watch.id, kind: watch.kind });
  return [branchGoneEventOf()];
};

// The branch watch's pass: the head resolves fresh each pass, so a later
// push presents a new head and a fresh verdict to wait on. The branch
// read answers the api's 404 as null — the absence evidence the strikes
// count; every other failure throws past here and the kernel's per-watch
// catch holds the pass.
const pollBranch = async (
  deps: GithubPassDeps,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  pass: PassContext,
  owner: string,
  repo: string,
  absences?: Map<string, number>,
): Promise<WatchEvent[] | null> => {
  const branchRead = await deps.memoRead(
    `github branch ${watch.repo}:${watch.ref}`,
    () => deps.reads.branch(owner, repo, watch.ref),
  );
  if (branchRead === null) {
    return branchAbsenceEvents(deps, watch, absences);
  }
  absences?.delete(watch.id);
  const sha = parseBranchHead(branchRead);
  if (!sha) {
    deps.debug("watch.head.unresolved", { id: watch.id, kind: watch.kind });
    return null;
  }
  return ciEvents(deps, watch, cursor, pass, sha, owner, repo);
};

// The head's verdict, once per sha: nothing while the head has no CI
// or any of it is still running, and nothing once the sha's marker is
// spent — the reads stop there too.
const ciEvents = async (
  deps: GithubPassDeps,
  watch: AdoptedWatch,
  cursor: WatchCursor,
  pass: PassContext,
  sha: string,
  owner: string,
  repo: string,
): Promise<WatchEvent[]> => {
  if (deps.isSpent(cursor, `ci@${sha}`)) return [];
  const runs = parseWorkflowRunPage(
    await deps.memoRead(`github workflow-runs ${watch.repo}@${sha}`, () =>
      deps.reads.workflowRuns(owner, repo, sha),
    ),
  );
  const checks = parseCheckRunPage(
    await deps.memoRead(`github check-runs ${watch.repo}@${sha}`, () =>
      deps.reads.checkRuns(owner, repo, sha),
    ),
  );
  const status = parseCombinedStatus(
    await deps.memoRead(`github status ${watch.repo}@${sha}`, () =>
      deps.reads.combinedStatus(owner, repo, sha),
    ),
  );
  if (!runs || !checks || !status) {
    deps.debug("head.ci.unparsed", { id: watch.id, sha });
    return [];
  }
  const verdict = ciVerdictOf(runs, checks, status);
  if (verdict.state === "incomplete") {
    const reads = {
      "workflow-runs": runs,
      "check-runs": checks,
      statuses: status,
    };
    noteIncomplete(deps, watch, sha, verdict.surface, reads[verdict.surface]);
    return [];
  }
  if (verdict.state !== "done") {
    deps.debug(`head.ci.${verdict.state}`, { id: watch.id, sha });
    return [];
  }
  return [ciEventOf(sha, verdict)];
};

// A short read says why, so an operator can tell a head past the page
// cap, which never reaches a verdict, from a list that returned fewer
// rows than its own total (most likely the list changed between pages,
// and a later pass may read it whole) and from a row the parser dropped.
const noteIncomplete = (
  deps: GithubPassDeps,
  watch: AdoptedWatch,
  sha: string,
  surface: string,
  read: { total: number; served: number },
): void => {
  const { total, served } = read;
  deps.debug("head.ci.incomplete", {
    id: watch.id,
    sha,
    surface,
    reason:
      total > GH_LIST_CAP
        ? `the api's total of ${total} passes the ${GH_LIST_CAP}-row page cap`
        : served < total
          ? `the page walk returned ${served} rows of the api's total of ${total}`
          : "a row the parser could not read",
  });
};
