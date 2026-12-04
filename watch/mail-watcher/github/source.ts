// The GitHub source: the watcher's second source on the kernel contract
// (kernel/kernel.ts), beside the Forgejo
// source in forgejo/source.ts and composed in composer.ts. Where the
// PagerDuty and Linear sources are
// config-mapped (the operator maps each watched thing to a director
// session), the GitHub kinds are tool-registered: a register request
// carries the repo as owner/name and the number — the notifications
// kind, the literal repo "github" and the feed's name instead — and the
// watch rides the
// registering session's stamp like any Forgejo watch. The kernel owns the
// poll pass, the registry and its adoption walk, the stamp machinery
// (the sole writer of the `chancery.watches` rows it adopts), the
// delivery discipline, and per-source failure isolation; this module is
// the source logic — the poll reads per watch kind, the config read, and
// the verdict renders. The zod boundaries live in github-parse.ts and
// the REST client in github-reads.ts.
//
// Four kinds:
//
// - "github-pr" — one pull request by number. What wakes: a new review
//   (one wake per review id, the Forgejo pr-reviews shape — every
//   reviewer's, the registering session's own included, because a wake
//   is a prompt, not a re-run), a new comment (one wake per issue-comment
//   id — a PR's comments are issue comments on GitHub), the record's
//   own change (a state move, a draft flip, a title edit the api carries
//   only as the record's updated_at bump), and the head's CI verdict
//   (below). The close ends the watch: one terminal mail (merged, or
//   closed unmerged), then the row dissolves and no forget is needed —
//   the Forgejo pr watch's lifecycle, and a closed pull request runs
//   nothing new. Reopening a dissolved watch
//   takes a fresh register.
//
// - "github-issue" — one issue by number. The same comment and change
//   wakes, no terminal: an issue reopens casually, so close and reopen
//   are state changes riding the change wake's state field, and the
//   watch ends only at watcher_forget or when its stamped session dies.
//
// - "github-branch" — one branch by name, the Forgejo branch watch's
//   GitHub twin for a pushed head with no pull request yet. Its only wake
//   is the head's CI verdict. The head resolves fresh each pass from the
//   branch record, so a later push presents a new head; a deleted branch
//   skips the pass and leaves the watch in place. No terminal: the watch
//   ends at watcher_forget or when its stamped session dies.
//
// - "github-notifications" — the token user's own notifications feed
//   (GET /notifications), the review coordinator's feed. What wakes: a
//   review request aimed at the token's user — a first request, or a
//   re-request (the thread's updated_at bump is the re-request's new
//   marker); a row with any other reason never wakes and takes no
//   marker — the kind exists for review requests. The read asks the
//   api's all=true — read threads stay in the answer, so a request the
//   token user reads in their own GitHub ui never hides from the
//   watcher — and the watcher still never marks a thread read: the
//   user's unread state stays theirs. The delivered marker is the
//   thread id and the updated_at together, so an unchanged row never
//   re-wakes and a bumped one is a new wake. The register-time
//   baseline spends the feed's review requests as the backlog; a feed
//   the register read could not see splits at the register time on its
//   first successful read, by the rows' updated_at. The subject's PR
//   title stops at the parser — the event and the mail carry ids, the
//   pull request's ref, and the subject's url.
//
// The CI verdict, on github-pr and github-branch alike, reads three
// surfaces on the head sha — the GitHub Actions workflow runs, the check
// runs, and the combined commit status — and wakes once per head sha,
// under the `ci@<sha>` marker, when every workflow run and check run has
// completed and the combined status is no longer pending: success when
// nothing failed, failure when any run, check, or status did. A head
// with no workflow run, no third-party check run, and no status has no
// CI yet and waits. The check runs carry what apps other than Actions
// report (a review bot, a security scanner); the check-run list also
// carries every Actions job, and those rows drop out of the judgment
// because the workflow runs already judge Actions, by workflow rather
// than by job name, which two workflows can share. GitHub refuses the
// check-run route to a fine-grained personal access token, and that
// refusal fails the CI read like any other error: a verdict that
// silently skipped the checks would report success over a failing one.
// A workflow run concluded action_required is a fork pull request's run
// waiting for a maintainer's approval, and it holds the verdict until
// approval re-runs it. A cancelled run stops counting once a later run
// of the same workflow and event exists, so a run a concurrency group
// cancelled and then replaced never fails the head; every other run
// counts, so one workflow's run never hides another's. A cancelled check
// run stops counting the same way once a later run of the same app and
// check name exists. The failure mail names the failing workflows,
// checks, and status contexts. The three reads each page up to one
// shared cap, and a short read holds the verdict; its head.ci.incomplete
// note says whether the api's total passed the cap, the walk returned
// fewer rows than the total, or a row failed to parse. The Forgejo
// source wakes once per Actions run; a GitHub head commonly carries
// several workflow runs and checks, so the verdict is the head's
// instead. A pushed new head is a new sha, so it arms a fresh verdict,
// and the old head's verdict never wakes once the watch has moved on.
// The trade: a workflow run or check run created after the head's others
// all completed is outside the verdict already delivered for that sha,
// and a third-party check that never completes holds the verdict for
// good. Like the Forgejo source's run
// wakes, the verdict takes no register-time baseline: a watch registered
// on a head whose CI already finished reports that verdict once. A
// github-pr watch whose CI read fails loses only that pass's CI wake;
// its other wakes still go.
//
// Every read asks the watched repo about the head sha, so CI that reports
// anywhere else never reaches the verdict. A commit status that external
// CI posts to a fork's repo is invisible, because a status belongs to the
// repo it was posted in. So is a check or status posted to the pull
// request's test merge commit instead of its head. Actions runs for a
// pull_request event report on the head sha in the base repo, fork pull
// requests included, so they are read.
//
// The cursor is the kernel's stamp-carried delivered map — the brief's
// "last seen item id/timestamp" lives in it, not beside it. The event id
// is the once-only marker key, prefixed so the id namespaces can never
// collide inside one row (`r<id>` for reviews, `c<id>` for comments,
// `chg@<updated_at>` for the record's change, `ci@<sha>` for a head's CI
// verdict, the fixed `closed` for the terminal — a GitHub review id and
// comment id come from two independent sequences). The register-time baseline spends the backlog
// the watch already carries — the reviews and comments on the pages the
// read serves, plus the record's change marker — and never the terminal:
// a watch registered after a fast pipeline reports the finished result
// never spends a close, so a close is never spent silently.
// When the register-time read cannot run, the row stamps baseline-pending
// with the register time, and the first poll pass that reads splits its
// pages at that time: the reviews, comments, and record bump at or
// before it are spent, and later ones wake. A pending row carrying no
// register time spends its first pages whole. The pending pass reads no
// close, so a pull request closed by then reports its close on the next
// pass — a narrow, named trade.
//
// The change wake's account rule, stateless across passes: the record's
// updated_at bump is accounted for when a parsed review or comment
// carries the bump's own timestamp (its arrival was the bump — the item
// wake is the bump's one wake), when a fresh item rides the same pass
// (the item wakes carry it), or when a spent chg@ marker already
// timestamps at or past the bump. Only a bump no item accounts for — a
// title edit, a state move — wakes as the change, carrying the state the
// record names now; the woken session fetches the rest on demand. A
// comment and an edit landing in the same window fold into the item's
// wake (the linear window-fallback's own trade), and a straddling edit
// wakes on its own pass.
//
// The reviews read diverges from the Forgejo source's page-1-only shape on
// purpose: GitHub's review list is ordered ascending, so page 1 holds
// the oldest reviews and a page-1-only read would blind the watch to new
// reviews on any pull request past the page size. The read walks to the
// Link header's rel="last" page — the newest window the api serves —
// one extra read only past the first page's worth of reviews. The
// comments read sorts newest-first on the wire, so its first page is the
// window. An older item that falls off its page wakes late if a later
// read brings it back; the marker keeps every wake to one.
//
// The rate limit never crashes a pass: a 403 or 429 carrying
// x-ratelimit-remaining: 0 sets an in-memory backoff-until from the
// api's own x-ratelimit-reset (capped fifteen minutes out; a flat minute
// when the header is absent), said once on its named line when it
// extends. While the backoff holds, the source answers nothing usable
// without a read — the pass skips, the markers keep their once, and the
// first pass after expiry reads normally. No in-pass retries.
//
// The privacy contract holds the Forgejo source's line: no free-text field
// exists — no title, no comment body, no review body rides an event or a
// mail. The event is pointer data and machine status; the woken session
// fetches content on demand. The CI verdict names its failing checks by
// the workflow names, check names, and status contexts CI reports, never
// their output. (Linear's change mail carries the ticket title, but linear rides the legacy leg outside the kernel boundary;
// an event carrying a title here would be refused at the kernel's
// boundary — the contract has nowhere to put one.)
//
// The credential is a deploy-time concern: the token rides the watcher's
// plugins entry (options.watcher.github.token, or GITHUB_TOKEN in the
// host's environment) and never reaches an error message or a log line;
// the tests stub the client's side with a loopback fake and stub tokens.
// The api base defaults to the public endpoint and rides
// options.watcher.github.url or GITHUB_API_URL for a proxy or a test.
// The source is opt-in: the composer builds nothing without the github
// block (the absence is silent), and a block it cannot serve — no token,
// an unusable url — says so once on its named line while the other
// sources carry on.

import {
  isRecord,
  type AdoptedWatch,
  type Debug,
  type DeliverCheckpoint,
  type PassContext,
  type RegisterRequest,
  type WatchCursor,
  type WatchEvent,
  type WatchRowSeed,
} from "../kernel/kernel.ts";
import { WatchSource } from "../kernel/source.ts";

import {
  GH_LIST_CAP,
  readsOf,
  type GitHubError,
  type GitHubReads,
} from "./reads.ts";
import {
  ciVerdictOf,
  parseBranchHead,
  parseCheckRunPage,
  parseCombinedStatus,
  parseCommentRows,
  parseNotificationRows,
  parseRecord,
  parseReviewRows,
  parseWorkflowRunPage,
  type ParsedComment,
  type ParsedNotification,
  type ParsedRecord,
  type ParsedReview,
} from "./parse.ts";
import {
  changeEventOf,
  ciEventOf,
  ciMail,
  closedEventOf,
  commentEventOf,
  commentMail,
  changeMail,
  closedMail,
  eventValue,
  notificationEventOf,
  notificationMarkerOf,
  reviewEventOf,
  reviewMail,
  reviewRequestMail,
} from "./events.ts";

const GH_DEFAULT_URL = "https://api.github.com";
const GH_KIND_PR = "github-pr";
const GH_KIND_ISSUE = "github-issue";
const GH_KIND_BRANCH = "github-branch";
const GH_KIND_NOTIFICATIONS = "github-notifications";
// The notifications kind's register shape: the repo field is the
// literal "github" (the slack-channel kind's "slack"), the ref the feed.
const GH_NOTIFICATIONS_REPO = "github";
const GH_NOTIFICATIONS_FEED = "notifications";
// The rate limit's backoff ceiling: the api's own reset, never trusted
// further than fifteen minutes out (a bad clock must not park the
// source past a plausible window).
const GH_RATE_LIMIT_CAP_MS = 15 * 60_000;

class FailedRead {
  readonly error: unknown;
  constructor(error: unknown) {
    this.error = error;
  }
}

// The config read, as the Forgejo source's readConfigOf: thrown messages are the
// ready reasons, named once. A watcher block without a github block
// never reaches here (the composer builds nothing) — the thrown line
// says so for the ready path's honesty.
const readConfigOf = (
  watcherOptions: unknown,
): { token: string; url: string } => {
  const options = isRecord(watcherOptions) ? watcherOptions : {};
  const block = isRecord(options.github) ? options.github : null;
  if (!block) {
    throw new Error(
      "no github block under options.watcher.github — the source is opt-in, and the composer builds nothing without the block",
    );
  }

  const env = typeof process === "object" ? process.env : {};
  const rawToken = block.token ?? env.GITHUB_TOKEN;
  if (
    typeof rawToken !== "string" ||
    rawToken.trim() === "" ||
    rawToken.trim() === "null"
  ) {
    throw new Error(
      "no api token — set options.watcher.github.token on the watcher's plugins entry, or GITHUB_TOKEN in the host's environment",
    );
  }

  const rawUrl = block.url ?? env.GITHUB_API_URL ?? GH_DEFAULT_URL;
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl).trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("not http(s)");
    }
  } catch {
    throw new Error(
      `url must be the GitHub api's http(s) base (got ${JSON.stringify(rawUrl)})`,
    );
  }
  // A query or a fragment is never the api's base: the client composes
  // routes under it, so one riding in would be silently dropped here —
  // a misconfiguration that reads as configured. The source is off
  // instead, said on its line — and the url is not echoed past its
  // origin and path, because its query is exactly the part that must
  // never log.
  if (parsed.search || parsed.hash) {
    throw new Error(
      `url must be the GitHub api's http(s) base without a query or a fragment (got ${parsed.origin}${parsed.pathname} plus a query or fragment)`,
    );
  }
  const url = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  return { token: rawToken.trim(), url };
};

// The api's timestamps carry their offset, so they parse as absolute
// times against the host's register time; the two clocks can drift, so
// an item within the skew of the register can land on either side.
const arrivedAfter = (ts: string | undefined, at: number | null): boolean => {
  if (at === null || ts === undefined) return false;
  const time = Date.parse(ts);
  return Number.isFinite(time) && time > at;
};

const refUsable = (watch: AdoptedWatch): boolean => {
  if (watch.kind === GH_KIND_BRANCH) return watch.ref.length > 0;
  const number = Number(watch.ref);
  return Number.isInteger(number) && number > 0;
};

// The GitHub source: the contract's class shape over the module's pure
// boundary (the parsers, the event builders, the mail builders) and its
// reads. The claim group gives github-pr one owner per repo+number — a
// second register returns the claimed watch instead of a second owner —
// because the lifecycle dissolve makes a single owner the safe shape;
// github-issue never dissolves itself, so it claims nothing.
export class GitHubSource extends WatchSource {
  readonly id = "github";

  // The config and the reads over it, materialized by the ready gate's
  // config read (the kernel calls ready once before any poll runs) —
  // a source whose config cannot serve is dropped by the kernel and
  // never reads.
  private config: { token: string; url: string } | null = null;
  private reads: GitHubReads | null = null;

  // The rate limit's in-memory state: a backoff-until said once when it
  // extends, reset by nothing (expiry reads normally again).
  private backoffUntil = 0;

  constructor(deps: { debug: Debug }) {
    super(deps.debug);
  }

  // The config read, as the Forgejo source's: thrown messages are the ready
  // reasons, named once (the kernel's own disabled-source line carries
  // them). A watcher block without a github block never reaches here
  // (the composer builds nothing) — the thrown line says so for the
  // ready path's honesty.
  protected readConfig(watcherOptions: unknown): unknown {
    const read = readConfigOf(watcherOptions);
    this.config = read;
    this.reads = readsOf(read);
    return read;
  }

  private get githubReads(): GitHubReads {
    if (this.reads === null) {
      throw new Error("the github source's reads read before its config");
    }
    return this.reads;
  }

  private noteRateLimit(untilMs: number) {
    const capped = Math.min(untilMs, Date.now() + GH_RATE_LIMIT_CAP_MS);
    if (capped <= this.backoffUntil) return;
    this.backoffUntil = capped;
    console.error(
      `[forgejo-watcher] the github source hit the api rate limit; reads hold until ${new Date(capped).toISOString()} and the watches keep their cursors`,
    );
  }

  private limitNoteOf(error: unknown): number | null {
    const until = (error as GitHubError | null)?.rateLimitUntil;
    return typeof until === "number" ? until : null;
  }

  // The per-pass read memo: one read per surface key, shared by every
  // consumer in the pass — a github-pr watch and a github-issue watch on
  // the same number share the comments read. A read that failed this
  // pass rethrows to every consumer, not only the first, so a later one
  // never mistakes the failure for an honest null answer (the branch
  // path reads null as a deleted branch).
  private async throughMemo(
    memo: Map<string, unknown>,
    key: string,
    read: () => Promise<unknown>,
  ): Promise<unknown> {
    let held = memo.get(key);
    if (held instanceof FailedRead) throw held.error;
    if (held === undefined) {
      try {
        held = await read();
        memo.set(key, held);
      } catch (error) {
        memo.set(key, new FailedRead(error));
        const until = this.limitNoteOf(error);
        if (until !== null) this.noteRateLimit(until);
        throw error;
      }
    }
    return held;
  }

  // The change wake's account rules, stateless: a spent chg@ marker at
  // or past the bump means the change already woke (or an older bump
  // did — the markers ratchet); an item carrying the bump's own
  // timestamp means the item's wake is the bump's.
  private changeOvertaken(
    delivered: Record<string, boolean>,
    updatedAt: string,
  ): boolean {
    for (const key of Object.keys(delivered)) {
      if (!key.startsWith("chg@")) continue;
      if (key.slice(4) >= updatedAt) return true;
    }
    return false;
  }

  private bumpAccounted(
    record: ParsedRecord,
    items: Array<{ ts?: string }>,
  ): boolean {
    return items.some(
      (item) => item.ts !== undefined && item.ts === record.updatedAt,
    );
  }

  kinds(): readonly string[] {
    return [GH_KIND_PR, GH_KIND_ISSUE, GH_KIND_BRANCH, GH_KIND_NOTIFICATIONS];
  }

  // A branch claims in its own group: a branch named "12" and pull
  // request #12 are different watches. The notifications feed claims
  // too: one owner per feed, so a second register returns the claimed watch.
  claimGroupOf(kind: string): string | null {
    if (kind === GH_KIND_PR) return "github-pull";
    if (kind === GH_KIND_BRANCH) return "github-branch";
    if (kind === GH_KIND_NOTIFICATIONS) return "github-notifications";
    return null;
  }

  normalize(req: RegisterRequest): WatchRowSeed {
    const kind = this.checkKind(req);
    const ref = String(req.ref || "").trim();
    // The notifications feed is not a repo record: its repo is the
    // literal "github" and its ref names the one feed the kind reads.
    if (kind === GH_KIND_NOTIFICATIONS) {
      const repo = String(req.repo || "").trim();
      if (repo !== GH_NOTIFICATIONS_REPO) {
        throw new Error(
          `watcher_register: for kind ${GH_KIND_NOTIFICATIONS}, repo must be "${GH_NOTIFICATIONS_REPO}" (got ${JSON.stringify(req.repo)})`,
        );
      }
      if (ref !== GH_NOTIFICATIONS_FEED) {
        throw new Error(
          `watcher_register: for kind ${GH_KIND_NOTIFICATIONS}, ref must name the feed — "${GH_NOTIFICATIONS_FEED}" (got ${JSON.stringify(req.ref)})`,
        );
      }
      return { kind, repo, ref, note: this.normalizeNote(req) };
    }
    // The repo reads lowercase, the Forgejo pair's symmetric form: the
    // claim match is exact-equality on the repo, so a mixed-case
    // spelling would fork a second watch row beside its lowercase
    // sibling (one head's verdict, two mails). GitHub's own api answers
    // mixed case without complaint — the fold is the family's canonical
    // form, not the api's requirement.
    const repo = String(req.repo || "")
      .trim()
      .toLowerCase();
    if (!/^[^/]+\/[^/]+$/.test(repo)) {
      throw new Error(
        `watcher_register: repo must be owner/name (got ${JSON.stringify(req.repo)})`,
      );
    }
    if (kind === GH_KIND_BRANCH) {
      if (!ref || ref.length > 200) {
        throw new Error("watcher_register: ref must be a branch name");
      }
    } else if (!/^\d+$/.test(ref)) {
      throw new Error(
        `watcher_register: ref must be the numeric ${kind === GH_KIND_PR ? "pull request" : "issue"} number (got ${JSON.stringify(req.ref)})`,
      );
    }
    const note = this.normalizeNote(req);
    return { kind, repo, ref, note };
  }

  // The register-time baseline: the items the pages already carry and
  // the record's change marker are the spent backlog — the watch wakes
  // on what arrives after it, never on the page it registered against,
  // and never on a close: a register-time baseline never spends a
  // terminal. When the api
  // cannot answer, the kernel stamps the watch baseline-pending and the
  // first poll pass that reads spends what predates the register
  // instead. The kind guard and the
  // unread-to-pending mapping are the base's template.
  protected baselineKinds(): readonly string[] {
    return [GH_KIND_PR, GH_KIND_ISSUE, GH_KIND_NOTIFICATIONS];
  }

  protected noteBaselineUnread(_seed: WatchRowSeed, error: unknown): void {
    const until = this.limitNoteOf(error);
    if (until !== null) this.noteRateLimit(until);
    this.debug("register.baseline.unread", { error: String(error) });
  }

  protected async readBaseline(
    seed: WatchRowSeed,
  ): Promise<Record<string, boolean> | null> {
    // The notifications feed's backlog: the review requests the feed
    // already carries, spent at their own markers. A row of any other
    // reason takes no marker — it can never wake.
    if (seed.kind === GH_KIND_NOTIFICATIONS) {
      const rows = parseNotificationRows(
        await this.githubReads.notifications(),
      );
      if (rows === null) return null;
      return Object.fromEntries(
        rows.map((row) => [notificationMarkerOf(row), true]),
      );
    }
    const [owner, repo] = seed.repo.split("/");
    const number = Number(seed.ref);
    const pr = seed.kind === GH_KIND_PR;
    const record = parseRecord(
      await this.githubReads.record(owner, repo, number, pr),
      pr,
    );
    if (!record) return null;
    const spent: Record<string, boolean> = {};
    if (pr) {
      const reviewRows = parseReviewRows(
        await this.githubReads.reviews(owner, repo, number),
      );
      if (reviewRows === null) return null;
      for (const review of reviewRows) spent[`r${review.id}`] = true;
    }
    const commentRows = parseCommentRows(
      await this.githubReads.comments(owner, repo, number),
    );
    if (commentRows === null) return null;
    for (const comment of commentRows) spent[`c${comment.id}`] = true;
    spent[`chg@${record.updatedAt}`] = true;
    return spent;
  }

  // The poll read, per kind — a pure read answering normalized events.
  // Null answers "the read gave nothing usable" (the pass skips; a
  // baseline-pending row keeps its flag); an array answers a successful
  // read (a baseline-pending row spends its baseline-marked events, empty
  // or not, and the rest wake). Never writes
  // stamps, never delivers — the kernel owns both.
  async poll(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    pass: PassContext,
  ): Promise<WatchEvent[] | null> {
    // A held backoff reads nothing: the pass skips, the markers keep
    // their once, and the first pass after expiry reads normally.
    if (Date.now() < this.backoffUntil) {
      this.debug("github.backoff.held", {
        id: watch.id,
        until: new Date(this.backoffUntil).toISOString(),
      });
      return null;
    }
    // The notifications feed is not a repo record: its repo is the
    // literal "github", so it dispatches before the owner/name split.
    if (watch.kind === GH_KIND_NOTIFICATIONS) {
      return this.pollNotifications(watch, cursor, pass);
    }
    return this.pollRecord(watch, cursor, pass);
  }

  // The notifications feed's pass: one /notifications read per pass,
  // shared by every watch of this kind through the memo's key, and the
  // review requests the markers have not spent.
  private async pollNotifications(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    pass: PassContext,
  ): Promise<WatchEvent[] | null> {
    const rows = parseNotificationRows(
      await this.throughMemo(
        pass.memo,
        `github notifications ${watch.repo}/${watch.ref}`,
        () => this.githubReads.notifications(),
      ),
    );
    if (rows === null) {
      this.debug("notifications.unparsed", { id: watch.id, kind: watch.kind });
      return null;
    }
    if (cursor.baselinePending) {
      return this.notificationsSplit(rows, cursor.baselineAt);
    }
    return rows
      .filter((row) => !this.isSpent(cursor, notificationMarkerOf(row)))
      .map(notificationEventOf);
  }

  // The baseline-pending pass's split at the register time: a review
  // request whose updated_at is past it arrived after the watch and
  // wakes; the rest is the backlog, spent and waking nobody. A row with
  // no parseable time — or a stamp with no register time — is spent.
  private notificationsSplit(
    rows: ParsedNotification[],
    baselineAt: number | null,
  ): WatchEvent[] {
    return rows.map((row) => {
      const event = notificationEventOf(row);
      return arrivedAfter(row.updatedAt, baselineAt)
        ? event
        : { ...event, baseline: true };
    });
  }

  // The record kinds' pass: the pr, issue, and branch watches.
  private async pollRecord(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    pass: PassContext,
  ): Promise<WatchEvent[] | null> {
    const [owner, repo] = watch.repo.split("/");
    const branch = watch.kind === GH_KIND_BRANCH;
    const number = Number(watch.ref);
    const pr = watch.kind === GH_KIND_PR;
    if (!owner || !repo || !refUsable(watch)) {
      this.debug("watch.ref.unusable", { id: watch.id, kind: watch.kind });
      return null;
    }

    if (branch) return this.pollBranch(watch, cursor, pass, owner, repo);

    const recordKey = `github record ${pr ? "pulls" : "issues"} ${watch.repo}#${number}`;
    const record = parseRecord(
      await this.throughMemo(pass.memo, recordKey, () =>
        this.githubReads.record(owner, repo, number, pr),
      ),
      pr,
    );
    if (!record) {
      this.debug("record.unparsed", { id: watch.id, kind: watch.kind, number });
      return null;
    }
    if (cursor.baselinePending) {
      return this.baselineEvents(watch, cursor, pass, pr, number, record);
    }
    // The close ends a github-pr watch: the record read alone decides it
    // (the Forgejo pr lifecycle's shape — the close pass reads no items),
    // one terminal mail, then the row dissolves.
    if (pr && record.state === "closed") {
      return [closedEventOf(record)];
    }
    return this.freshEvents(watch, cursor, pass, pr, number, record);
  }

  // The baseline-pending pass: the reviews and comments the pages carry
  // and the record's change, split at the register time.
  private async baselineEvents(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    pass: PassContext,
    pr: boolean,
    number: number,
    record: NonNullable<ReturnType<typeof parseRecord>>,
  ): Promise<WatchEvent[] | null> {
    const [owner, repo] = watch.repo.split("/");
    const reviewRows = pr
      ? parseReviewRows(
          await this.throughMemo(
            pass.memo,
            `github reviews ${watch.repo}#${number}`,
            () => this.githubReads.reviews(owner, repo, number),
          ),
        )
      : [];
    const commentRows = parseCommentRows(
      await this.throughMemo(
        pass.memo,
        `github comments ${watch.repo}#${number}`,
        () => this.githubReads.comments(owner, repo, number),
      ),
    );
    if (reviewRows === null || commentRows === null) {
      this.debug("items.unparsed", {
        id: watch.id,
        kind: watch.kind,
        number,
      });
      return null;
    }
    return this.baselineSplit(cursor, record, reviewRows, commentRows);
  }

  // The baseline-pending pass's split at the register time: a review
  // submitted, a comment created, or a record bump after it arrived after
  // the watch and wakes; the rest is the backlog, spent and waking
  // nobody. A post-register bump takes the open pass's change rule over
  // the post-register items, so an item that accounts for it is its one
  // wake. An item without a time that parses, or a row with no register
  // time, has no honest split point and is spent.
  private baselineSplit(
    cursor: WatchCursor,
    record: ParsedRecord,
    reviewRows: ParsedReview[],
    commentRows: ParsedComment[],
  ): WatchEvent[] {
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
    const change = this.changeEvent(
      record,
      cursor,
      reviewRows.filter((review) => arrived(review.submittedAt)),
      commentRows.filter((comment) => arrived(comment.createdAt)),
    );
    if (change) events.push(change);
    return events;
  }

  // The open watch's fresh events: the reviews and comments neither
  // marker spent, and the record's change when the bump is neither
  // spent nor overtaken nor accounted for by a served item.
  private async freshEvents(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    pass: PassContext,
    pr: boolean,
    number: number,
    record: NonNullable<ReturnType<typeof parseRecord>>,
  ): Promise<WatchEvent[]> {
    const [owner, repo] = watch.repo.split("/");
    const reviewsKey = `github reviews ${watch.repo}#${number}`;
    const commentsKey = `github comments ${watch.repo}#${number}`;
    const reviewRows = pr
      ? parseReviewRows(
          await this.throughMemo(pass.memo, reviewsKey, () =>
            this.githubReads.reviews(owner, repo, number),
          ),
        )
      : [];
    const commentRows = parseCommentRows(
      await this.throughMemo(pass.memo, commentsKey, () =>
        this.githubReads.comments(owner, repo, number),
      ),
    );
    if (reviewRows === null || commentRows === null) {
      this.debug("items.unparsed", { id: watch.id, kind: watch.kind, number });
      return [];
    }
    const events: WatchEvent[] = [
      ...this.freshItems(cursor, reviewRows, commentRows),
    ];
    const change = this.changeEvent(record, cursor, reviewRows, commentRows);
    if (change) events.push(change);
    if (pr) {
      events.push(
        ...(await this.prCiEvents(watch, cursor, pass, record, owner, repo)),
      );
    }
    return events;
  }

  // The pull request's head CI, read only while the head's verdict is
  // unspent. A CI read that fails costs this pass its CI wake alone: the
  // review, comment, and change wakes the pass already holds still go.
  private async prCiEvents(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    pass: PassContext,
    record: ParsedRecord,
    owner: string,
    repo: string,
  ): Promise<WatchEvent[]> {
    if (!record.headSha) {
      this.debug("watch.head.unresolved", { id: watch.id, kind: watch.kind });
      return [];
    }
    try {
      return await this.ciEvents(
        watch,
        cursor,
        pass,
        record.headSha,
        owner,
        repo,
      );
    } catch (error) {
      this.debug("head.ci.unread", { id: watch.id, error: String(error) });
      return [];
    }
  }

  // The branch watch's pass: the head resolves fresh each pass, so a
  // later push presents a new head and a fresh verdict to wait on. A
  // deleted branch skips the pass and leaves the watch in place.
  private async pollBranch(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    pass: PassContext,
    owner: string,
    repo: string,
  ): Promise<WatchEvent[] | null> {
    const sha = parseBranchHead(
      await this.throughMemo(
        pass.memo,
        `github branch ${watch.repo}:${watch.ref}`,
        () => this.githubReads.branch(owner, repo, watch.ref),
      ),
    );
    if (!sha) {
      this.debug("watch.head.unresolved", { id: watch.id, kind: watch.kind });
      return null;
    }
    return this.ciEvents(watch, cursor, pass, sha, owner, repo);
  }

  // The head's verdict, once per sha: nothing while the head has no CI
  // or any of it is still running, and nothing once the sha's marker is
  // spent — the reads stop there too.
  private async ciEvents(
    watch: AdoptedWatch,
    cursor: WatchCursor,
    pass: PassContext,
    sha: string,
    owner: string,
    repo: string,
  ): Promise<WatchEvent[]> {
    if (this.isSpent(cursor, `ci@${sha}`)) return [];
    const runs = parseWorkflowRunPage(
      await this.throughMemo(
        pass.memo,
        `github workflow-runs ${watch.repo}@${sha}`,
        () => this.githubReads.workflowRuns(owner, repo, sha),
      ),
    );
    const checks = parseCheckRunPage(
      await this.throughMemo(
        pass.memo,
        `github check-runs ${watch.repo}@${sha}`,
        () => this.githubReads.checkRuns(owner, repo, sha),
      ),
    );
    const status = parseCombinedStatus(
      await this.throughMemo(
        pass.memo,
        `github status ${watch.repo}@${sha}`,
        () => this.githubReads.combinedStatus(owner, repo, sha),
      ),
    );
    if (!runs || !checks || !status) {
      this.debug("head.ci.unparsed", { id: watch.id, sha });
      return [];
    }
    const verdict = ciVerdictOf(runs, checks, status);
    if (verdict.state === "incomplete") {
      const reads = {
        "workflow-runs": runs,
        "check-runs": checks,
        statuses: status,
      };
      this.noteIncomplete(watch, sha, verdict.surface, reads[verdict.surface]);
      return [];
    }
    if (verdict.state !== "done") {
      this.debug(`head.ci.${verdict.state}`, { id: watch.id, sha });
      return [];
    }
    return [ciEventOf(sha, verdict)];
  }

  // A short read says why, so an operator can tell a head past the page
  // cap, which never reaches a verdict, from a list that returned fewer
  // rows than its own total (most likely the list changed between pages,
  // and a later pass may read it whole) and from a row the parser dropped.
  private noteIncomplete(
    watch: AdoptedWatch,
    sha: string,
    surface: string,
    read: { total: number; served: number },
  ): void {
    const { total, served } = read;
    this.debug("head.ci.incomplete", {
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
  }

  // The reviews and comments neither marker spent.
  private freshItems(
    cursor: WatchCursor,
    reviewRows: NonNullable<ReturnType<typeof parseReviewRows>>,
    commentRows: NonNullable<ReturnType<typeof parseCommentRows>>,
  ): WatchEvent[] {
    return [
      ...reviewRows
        .filter((review) => !this.isSpent(cursor, `r${review.id}`))
        .map(reviewEventOf),
      ...commentRows
        .filter((comment) => !this.isSpent(cursor, `c${comment.id}`))
        .map(commentEventOf),
    ];
  }

  // The record's change event, when the bump is neither spent nor
  // overtaken nor accounted for by a served item.
  private changeEvent(
    record: NonNullable<ReturnType<typeof parseRecord>>,
    cursor: WatchCursor,
    reviewRows: NonNullable<ReturnType<typeof parseReviewRows>>,
    commentRows: NonNullable<ReturnType<typeof parseCommentRows>>,
  ): WatchEvent | undefined {
    const freshReviews = reviewRows.filter(
      (review) => !this.isSpent(cursor, `r${review.id}`),
    );
    const freshComments = commentRows.filter(
      (comment) => !this.isSpent(cursor, `c${comment.id}`),
    );
    if (
      freshReviews.length === 0 &&
      freshComments.length === 0 &&
      !this.isSpent(cursor, `chg@${record.updatedAt}`) &&
      !this.changeOvertaken(cursor.delivered, record.updatedAt) &&
      !this.bumpAccounted(record, [
        ...reviewRows.map((review) => ({ ts: review.submittedAt })),
        ...commentRows.map((comment) => ({ ts: comment.createdAt })),
      ])
    ) {
      return changeEventOf(record);
    }
    return undefined;
  }

  // The verdicts: the event's fields laid back out under the mail
  // builders' own names. A wake is a prompt, not a diff — the mail
  // names what is knowable; the woken session fetches the rest.
  render(watch: AdoptedWatch, event: WatchEvent): string {
    if (event.type === "review") return reviewMail(watch, event);
    if (event.type === "comment") return commentMail(watch, event);
    if (event.type === "change") return changeMail(watch, event);
    if (event.type === "ci") return ciMail(watch, event);
    if (event.type === "review-request") return reviewRequestMail(watch, event);
    return closedMail(watch, event);
  }

  // The delivery discipline's debug ops, source-named: review.* for a
  // review wake, comment.* for a comment, change.* for the record's
  // change, ci.* for a head's CI verdict, review-request.* for a review
  // request aimed at the user, lifecycle.* for the terminal close. The
  // poll's own notes on a head's CI read are head.ci.*, so a filter on
  // ci. sees only delivery.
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
    const attrs =
      event.type === "review"
        ? { id: watch.id, review: event.id }
        : event.type === "comment"
          ? { id: watch.id, comment: event.id }
          : event.type === "ci"
            ? { id: watch.id, ci: event.id }
            : event.type === "review-request"
              ? { id: watch.id, request: event.id }
              : { id: watch.id, change: event.id };
    return { op: `${event.type}.${checkpoint}`, attrs };
  }
}
