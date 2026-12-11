// The GitHub source: the watcher's second source on the kernel contract
// (kernel/kernel.ts), beside the Forgejo source in forgejo/source.ts and
// composed in composer.ts. Where the PagerDuty and Linear sources are
// config-mapped (the operator maps each watched thing to a director
// session), the GitHub kinds are tool-registered: a register request
// carries the repo as owner/name and the number — the notifications
// kind, the literal repo "github" and the feed's name instead — and the
// watch rides the registering session's stamp like any Forgejo watch.
// The kernel owns the poll pass, the registry and its adoption walk, the
// stamp machinery (the sole writer of the `chancery.watches` rows it
// adopts), the delivery discipline, and per-source failure isolation;
// this module is the source logic — the poll reads per watch kind, the
// config read, and the verdict renders. The zod boundaries live in
// parse.ts and the REST client in reads.ts.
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
//   the Forgejo pr watch's lifecycle — and reopening a dissolved watch
//   takes a fresh register.
//
// - "github-issue" — one issue by number. The same comment and change
//   wakes, no terminal: an issue reopens casually, so close and reopen
//   are state changes riding the change wake's state field, and the
//   watch ends only at watcher_forget or when its stamped session dies.
//
// - "github-branch" — one branch by name, the Forgejo branch watch's
//   GitHub twin for a pushed head with no pull request yet. Its only wake
//   is the head's CI verdict. The register reads the branch once and
//   refuses named on a 404 — the branch is absent on the remote (never
//   pushed, or deleted) — so every stamped row's branch existed at
//   register, and a slice branch still local-only at dispatch gets no
//   watch yet: its first push registers it. The head resolves fresh each
//   pass from the branch record, so a later push presents a new head;
//   the branch read's 404 — the api's own absence answer for the route —
//   dissolves the watch on the second consecutive absence (one absence
//   holds the pass; a read that fails any other way never counts),
//   silently, the reviewer watch's dissolve shape: a merged-and-deleted
//   branch is not actionable news, and the row leaves with no forget
//   owed.
//
// - "github-notifications" — the token user's own notifications feed
//   (GET /notifications), the review coordinator's feed. What wakes: a
//   review request aimed at the token's user — a first request, or a
//   re-request (the thread's updated_at bump is the re-request's new
//   marker) — or a mention of that user, both on a pull request (the
//   reason set broadened 2026-12, after a live re-review ask arrived
//   as a comment plus a mention and the thread's reason read mention);
//   a row with any other reason never wakes and takes no marker. The
//   wake and its mail carry the reason, so the consumer tells a
//   request from a mention. The read asks the api's all=true — read
//   threads stay in the answer, so a request the token user reads in
//   their own GitHub ui never hides from the watcher — and the
//   watcher still never marks a thread read: the user's unread state
//   stays theirs. The delivered marker is the thread id and the
//   updated_at together, so an unchanged row never re-wakes and a
//   bumped one is a new wake. The read takes one page — the feed's own
//   50-row ceiling — so the page is the newest window, and the window
//   has a miss: a request bumped while 50 other threads updated more
//   recently is invisible that pass and never wakes unless the thread
//   bumps again. The register-time
//   baseline spends the feed's waking rows as the backlog; a feed
//   the register read could not see splits at the register time on its
//   first successful read, by the rows' updated_at. The subject's PR
//   title stops at the parser — the event and the mail carry ids, the
//   pull request's ref, and the subject's url.
//
// - "github-reviewer" — one pull request by number, the reviewer
//   watch: the timeline's review requests and mentions aimed at the
//   token user, the identity resolve (the login and the team match
//   keys, frozen on the row at register), and the silent dissolve at
//   the close. Its full kind doc and poll live in reviewer.ts, beside
//   notifications.ts for the feed's poll; the wake's events and mails
//   live in events.ts.
//
// The CI verdict, on github-pr and github-branch alike, reads the head
// sha's three surfaces — the GitHub Actions workflow runs, the check
// runs, and the combined commit status — and wakes once per head sha,
// under the `ci@<sha>` marker, when all of them are finished: success
// when nothing failed, failure when anything did. The verdict rule
// itself — what passes, what fails, which runs drop out, what holds the
// verdict — is told once at ciVerdictOf (github/parse.ts). GitHub
// refuses the check-run route to a fine-grained personal access token,
// and that refusal fails the CI read like any other error: a verdict
// that silently skipped the checks would report success over a failing
// one. The three reads each page up to one shared cap, and a short read
// holds the verdict, said through the head.ci.incomplete note (the
// reasons are that note's own). Like the Forgejo source's run wakes,
// the verdict takes no register-time baseline: a watch registered on a
// head whose CI already finished reports that verdict once. A github-pr
// watch whose CI read fails loses only that pass's CI wake; its other
// wakes still go.
//
// Every read asks the watched repo about the head sha, so CI that
// reports anywhere else never reaches the verdict: a commit status that
// external CI posts to a fork's repo is invisible, because a status
// belongs to the repo it was posted in; so is anything posted to the
// pull request's test merge commit instead of its head. Actions runs
// for a pull_request event report on the head sha in the base repo,
// fork pull requests included, so they are read.
//
// The cursor is the kernel's stamp-carried delivered map. The event id
// is the once-only marker key, prefixed so the id namespaces can never
// collide inside one row (`r<id>` for reviews, `c<id>` for comments,
// `chg@<updated_at>` for the record's change, `ci@<sha>` for a head's CI
// verdict, `n<thread>@<updated_at>` for a notifications row, `t<id>`
// for the reviewer watch's timeline events, the fixed
// `closed` for the terminal — a GitHub review id and comment id come
// from two independent sequences). The register-time
// baseline spends the backlog the watch already carries — the pages'
// reviews and comments, plus the record's change marker — and never
// the terminal.
// When the register-time read cannot run, the row stamps baseline-pending
// with the register time, and the first poll pass that reads splits its
// pages at that time: the reviews, comments, and record bump at or
// before it are spent, and later ones wake. A pending row carrying no
// register time is never polled — the kernel holds it, said once, until
// the watch is re-registered. The pending pass reads no close, so a
// pull request closed by then reports its close on the next pass — a
// narrow, named trade.
//
// The change wake's account rule, stateless across passes: the record's
// updated_at bump is accounted for when a parsed review or comment
// carries the bump's own timestamp, when a fresh item rides the same
// pass, or when a spent chg@ marker already timestamps at or past the
// bump. Only a bump no item accounts for — a title edit, a state move —
// wakes as the change; the woken session fetches the rest on demand. A
// comment and an edit landing in the same window fold into the item's
// wake, and a straddling edit wakes on its own pass.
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
// their output. (Linear's change mail carries the ticket title, but
// linear rides the legacy leg outside the kernel boundary — an event
// carrying a title here would be refused, the contract has nowhere to
// put one.)
//
// The credential is a deploy-time concern: the token rides the watcher's
// plugins entry (options.watcher.github.token, or GITHUB_TOKEN in the
// host's environment) and never reaches an error message or a log line;
// the tests stub the client's side with a loopback fake and stub tokens.
// The api base defaults to the public endpoint and rides
// options.watcher.github.url or GITHUB_API_URL for a proxy or a test.
// The source is opt-in: the composer builds nothing without the github
// block, and a block it cannot serve — no token, an unusable url — says
// so once on its named line while the other sources carry on.

import {
  isRecord,
  RegisterRefusalError,
  type AdoptedWatch,
  type Debug,
  type DeliverCheckpoint,
  type PassContext,
  type RegisterRequest,
  type WatchCursor,
  type WatchEvent,
  type WatchRowSeed,
  type StampRow,
} from "../kernel/kernel.ts";
import { WatchSource } from "../kernel/source.ts";

import { readsOf, type GitHubError, type GitHubReads } from "./reads.ts";
import { parseNotificationRows, parseRecord } from "./parse.ts";
import { notificationsPoll, notificationsSeedOf } from "./notifications.ts";
import {
  reviewerBaselineSpend,
  reviewerIdentitySeed,
  reviewerPoll,
  type ReviewerDeps,
} from "./reviewer.ts";
import { recordPoll } from "./record.ts";
import {
  changeMail,
  ciMail,
  closedMail,
  commentMail,
  eventValue,
  notificationMarkerOf,
  reviewMail,
  reviewRequestMail,
  reviewerMentionMail,
  reviewerRequestMail,
} from "./events.ts";

const GH_DEFAULT_URL = "https://api.github.com";
const GH_KIND_PR = "github-pr";
const GH_KIND_ISSUE = "github-issue";
const GH_KIND_BRANCH = "github-branch";
const GH_KIND_NOTIFICATIONS = "github-notifications";
const GH_KIND_REVIEWER = "github-reviewer";
// The rate limit's backoff ceiling: the api's own reset, never trusted
// further than fifteen minutes out (a bad clock must not park the
// source past a plausible window).
const GH_RATE_LIMIT_CAP_MS = 15 * 60_000;
// The github leg's per-pass budget, the pagerduty leg's shape
// (PD_LEG_BUDGET_MS): every github read in a pass shares one deadline —
// the first fresh read of the pass sets it on the pass memo, the rest
// read it. A read past the deadline refuses named and the watch's pass
// holds (a thrown read never counts toward the strike rules), so a slow
// read set — a wide feed, a queue of lane-mates — narrows the pass
// instead of widening it past every other source's cadence, the failure
// mode the dead-watch quota incident ran out.
const GH_LEG_BUDGET_MS = 60_000;
const GH_BUDGET_KEY = "github pass deadline";
const GH_BUDGET_NOTED_KEY = "github pass budget noted";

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

// The register's record read: a 404 — or a 403 carrying the SSO
// challenge header — is not an unread page: the record is absent for
// this credential, and no pending row could ever read it. The register
// refuses named — the two answers GitHub gives for an unauthorized
// private repo — instead of stamping a pending row.
const registerRecordOf = async (
  reads: GitHubReads,
  seed: WatchRowSeed,
  pr: boolean,
): Promise<ReturnType<typeof parseRecord>> => {
  const [owner, repo] = seed.repo.split("/");
  const number = Number(seed.ref);
  try {
    return parseRecord(await reads.record(owner, repo, number, pr), pr);
  } catch (error) {
    const status = (error as GitHubError)?.status;
    if (status === 404 || (status === 403 && (error as GitHubError)?.sso)) {
      throw new RegisterRefusalError(
        `watcher_register: ${seed.kind} ${seed.repo}#${seed.ref} — the record read answered HTTP ${status}: the ${
          pr ? "pull request" : "issue"
        } is absent for this credential — it does not exist, or the token cannot see it (GitHub answers 404 for an unauthorized private repo, or 403 with an SSO challenge when the org enforces SAML SSO and the token lacks its SSO authorization). No watch was registered.`,
      );
    }
    throw error;
  }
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

  // The branch watches' absence counters, per watch id: the state the
  // poll path's dissolve rule counts across passes (record.ts's strikes).
  // The instance's process state — a restart re-counts, two more windows.
  private branchAbsences = new Map<string, number>();

  // The token user's identity, resolved lazily for rows that carry no
  // frozen cache (the reviewer watch's): the login and team match keys
  // part-wise, filled by the reads that succeed. The reviewer module
  // reads and fills it; the annotate hook persists it onto the row.
  private identity: { login?: string; teams?: string[] } = {};

  // The leg budget's size, the pagerduty leg's injection shape: the
  // composition passes none (tests do, to keep the budget observable).
  private readonly legBudgetMs: number;

  constructor(deps: { debug: Debug; legBudgetMs?: number }) {
    super(deps.debug);
    this.legBudgetMs = deps.legBudgetMs ?? GH_LEG_BUDGET_MS;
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
      this.checkLegBudget(memo, key);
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

  // The leg's budget check, run before a fresh read fires — a memo hit
  // costs nothing and reads past it free. The first fresh read of the
  // pass sets the deadline on the pass memo; a read past it refuses
  // named. The check runs before the read's try, so the refusal never
  // enters the memo — every later fresh read re-runs the check and
  // refuses its own error (the kernel prints a line per watch) — the
  // debug note is the once-per-pass word.
  private checkLegBudget(memo: Map<string, unknown>, key: string): void {
    let deadline = memo.get(GH_BUDGET_KEY);
    if (typeof deadline !== "number") {
      deadline = Date.now() + this.legBudgetMs;
      memo.set(GH_BUDGET_KEY, deadline);
      return;
    }
    if (Date.now() < deadline) return;
    if (memo.get(GH_BUDGET_NOTED_KEY) !== true) {
      memo.set(GH_BUDGET_NOTED_KEY, true);
      const label =
        this.legBudgetMs >= 1000
          ? `${Math.round(this.legBudgetMs / 1000)}s`
          : `${this.legBudgetMs}ms`;
      this.debug("github.leg.budget", {
        why: `the github leg ran out its ${label} pass budget reading ${key}; the leg reads no further this pass`,
      });
    }
    throw new Error(
      `the github read for ${key} keeps its pass: the github leg ran out its pass budget; the leg reads no further this pass`,
    );
  }

  kinds(): readonly string[] {
    return [
      GH_KIND_PR,
      GH_KIND_ISSUE,
      GH_KIND_BRANCH,
      GH_KIND_NOTIFICATIONS,
      GH_KIND_REVIEWER,
    ];
  }

  // A branch claims in its own group: a branch named "12" and pull
  // request #12 are different watches. The notifications feed claims
  // too: one owner per feed, so a second register returns the claimed
  // watch. The reviewer watch claims in its own group as well — one
  // owner per repo+number — and not github-pr's: the two kinds' wake
  // sets differ (reviews, comments, CI against requests and mentions),
  // so a session may hold both on one pull request and neither claim
  // may swallow the other.
  claimGroupOf(kind: string): string | null {
    if (kind === GH_KIND_PR) return "github-pull";
    if (kind === GH_KIND_BRANCH) return "github-branch";
    if (kind === GH_KIND_NOTIFICATIONS) return "github-notifications";
    if (kind === GH_KIND_REVIEWER) return "github-reviewer";
    return null;
  }

  // The per-pass deps the moved kinds' functions take (notifications
  // and reviewer): the reads, the debug, the pass-memo'd read one key
  // per surface (shared with the lane-mates), and the delivered map's
  // read.
  private passDeps(pass: PassContext): Omit<ReviewerDeps, "identity"> {
    return {
      reads: this.githubReads,
      debug: this.debug,
      memoRead: (key, read) => this.throughMemo(pass.memo, key, read),
      isSpent: (cursor, id) => this.isSpent(cursor, id),
    };
  }

  async normalize(req: RegisterRequest): Promise<WatchRowSeed> {
    const kind = this.checkKind(req);
    const ref = String(req.ref || "").trim();
    // The notifications feed is not a repo record: its repo is the
    // literal "github" and its ref names the one feed the kind reads
    // (notificationsSeedOf owns the shape).
    if (kind === GH_KIND_NOTIFICATIONS) {
      return {
        ...notificationsSeedOf(req, ref),
        note: this.normalizeNote(req),
      };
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
    this.checkRef(kind, ref);
    const note = this.normalizeNote(req);
    // The reviewer watch's register-time resolve: the token user's
    // login and team match keys, read once and frozen on the row (the
    // identity resolve's rules are reviewerIdentitySeed's).
    if (kind === GH_KIND_REVIEWER) {
      const identity = await reviewerIdentitySeed(
        this.githubReads,
        this.debug,
        this.identity,
      );
      return { kind, repo, ref, note, ...identity };
    }
    return { kind, repo, ref, note };
  }

  // The register's ref half, the record kinds': a branch needs a
  // name; the numbered kinds a positive integer, named by the kind.
  private checkRef(kind: string, ref: string): void {
    if (kind === GH_KIND_BRANCH) {
      if (!ref || ref.length > 200) {
        throw new Error("watcher_register: ref must be a branch name");
      }
      return;
    }
    if (!/^\d+$/.test(ref)) {
      throw new Error(
        `watcher_register: ref must be the numeric ${kind === GH_KIND_ISSUE ? "issue" : "pull request"} number (got ${JSON.stringify(ref)})`,
      );
    }
  }

  // The register-time baseline: the items the pages already carry and
  // the record's change marker are the spent backlog — the watch wakes
  // on what arrives after it, never on the page it registered against,
  // and never on a close. When the api cannot answer, the kernel stamps
  // the watch baseline-pending and the first poll pass that reads spends
  // what predates the register instead — except the record read's
  // terminal refusals (registerRecordOf): a 404, or a 403 carrying the
  // SSO challenge. The kind guard and the unread-to-pending mapping are
  // the base's template. The branch kind reads a probe and spends
  // nothing — its register-time gate is below.
  protected baselineKinds(): readonly string[] {
    return [
      GH_KIND_PR,
      GH_KIND_ISSUE,
      GH_KIND_NOTIFICATIONS,
      GH_KIND_REVIEWER,
      GH_KIND_BRANCH,
    ];
  }

  protected noteBaselineUnread(_seed: WatchRowSeed, error: unknown): void {
    const until = this.limitNoteOf(error);
    if (until !== null) this.noteRateLimit(until);
    this.debug("register.baseline.unread", { error: String(error) });
  }

  // The notifications feed's backlog: the waking rows the feed already
  // carries (a review request or a mention), spent at their own markers.
  // A row of any other reason takes no marker — it can never wake.
  private async notificationsSpendOf(): Promise<Record<
    string,
    boolean
  > | null> {
    const rows = parseNotificationRows(await this.githubReads.notifications());
    if (rows === null) return null;
    return Object.fromEntries(
      rows.map((row) => [notificationMarkerOf(row), true]),
    );
  }

  // The branch watch's register-time probe: one branch read. A 404 — the
  // api's own absence answer — refuses the register named: a branch the
  // remote does not have can never serve a head, and the poll's dissolve
  // strikes exist for branches that existed and later vanished. A read
  // that fails any other way answers null — the pending path, the github
  // register's rule. A served branch spends nothing: the first pass
  // wakes the current head's verdict, the branch kind's design.
  private async branchProbeOf(
    seed: WatchRowSeed,
  ): Promise<Record<string, boolean> | null> {
    const [owner, repo] = seed.repo.split("/");
    let answer: unknown;
    try {
      answer = await this.githubReads.branch(owner, repo, seed.ref);
    } catch (error) {
      const until = this.limitNoteOf(error);
      if (until !== null) this.noteRateLimit(until);
      return null;
    }
    if (answer === null) {
      throw new RegisterRefusalError(
        `watcher_register: ${seed.kind} ${seed.repo}@${seed.ref} — the branch read answered HTTP 404: the branch is absent on the remote — it was never pushed, or it was deleted, or the token cannot see it. No watch was registered.`,
      );
    }
    return {};
  }

  protected async readBaseline(
    seed: WatchRowSeed,
  ): Promise<Record<string, boolean> | null> {
    // The notifications feed's backlog: the waking rows the feed
    // already carries (a review request or a mention), spent at their
    // own markers — notificationsSpendOf.
    if (seed.kind === GH_KIND_NOTIFICATIONS) {
      return this.notificationsSpendOf();
    }
    // The reviewer watch's backlog: the timeline's rows, spent at
    // their markers. The record read runs first — the same refusal
    // gate the record kinds register under.
    if (seed.kind === GH_KIND_REVIEWER) {
      const [owner, repo] = seed.repo.split("/");
      await registerRecordOf(this.githubReads, seed, true);
      return reviewerBaselineSpend(
        this.githubReads,
        owner,
        repo,
        Number(seed.ref),
      );
    }
    // The branch watch's register-time probe: one branch read, the gate
    // branchProbeOf carries.
    if (seed.kind === GH_KIND_BRANCH) return this.branchProbeOf(seed);
    const [owner, repo] = seed.repo.split("/");
    const number = Number(seed.ref);
    const pr = seed.kind === GH_KIND_PR;
    const record = await registerRecordOf(this.githubReads, seed, pr);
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
      return notificationsPoll(this.passDeps(pass), watch, cursor);
    }
    // The reviewer watch: its own pass over the timeline, in
    // reviewer.ts.
    if (watch.kind === GH_KIND_REVIEWER) {
      return reviewerPoll(
        { ...this.passDeps(pass), identity: this.identity },
        watch,
        cursor,
        pass,
      );
    }
    return recordPoll(
      this.passDeps(pass),
      watch,
      cursor,
      pass,
      {
        pr: watch.kind === GH_KIND_PR,
        branch: watch.kind === GH_KIND_BRANCH,
      },
      this.branchAbsences,
    );
  }

  // The verdicts: the event's fields laid back out under the mail
  // builders' own names. A wake is a prompt, not a diff — the mail
  // names what is knowable; the woken session fetches the rest. The
  // reviewer watch's wakes render through the reviewer builders (the
  // request's and mention's own mails; the silent terminal never
  // renders — the kernel's settle skips the mail leg).
  render(watch: AdoptedWatch, event: WatchEvent): string {
    if (watch.kind === GH_KIND_REVIEWER) {
      if (event.type === "review-request")
        return reviewerRequestMail(watch, event);
      if (event.type === "mention") return reviewerMentionMail(watch, event);
      return closedMail(watch, event);
    }
    if (event.type === "review") return reviewMail(watch, event);
    if (event.type === "comment") return commentMail(watch, event);
    if (event.type === "change") return changeMail(watch, event);
    if (event.type === "ci") return ciMail(watch, event);
    if (event.type === "review-request") return reviewRequestMail(watch, event);
    return closedMail(watch, event);
  }

  // The delivery discipline's debug ops, source-named: review.* for a
  // review wake, comment.* for a comment, change.* for the record's
  // change, ci.* for a head's CI verdict, review-request.* for a
  // review request aimed at the user (the feed's and the reviewer
  // watch's), mention.* for a mention of the user, lifecycle.* for the
  // terminal close — lifecycle.silent for the reviewer watch's
  // silent dissolve, which delivers no mail. The unstamped checkpoint
  // keeps its own op even when the dissolve is silent: the marker
  // wasn't stamped and the watch dissolves again next pass — the one
  // debug filter needs to tell it apart from a healthy close, so the
  // silent flag rides the unstamped op's attrs. The poll's own notes
  // on a head's CI read are head.ci.*, so a filter on ci. sees only
  // delivery.
  debugOp(
    checkpoint: DeliverCheckpoint,
    watch: AdoptedWatch,
    event: WatchEvent,
  ) {
    if (event.terminal) {
      if (checkpoint === "unstamped") {
        return {
          op: "lifecycle.unstamped",
          attrs: {
            id: watch.id,
            ...(event.silent === true ? { silent: true } : {}),
          },
        };
      }
      if (event.silent === true) {
        return {
          op: "lifecycle.silent",
          attrs: { id: watch.id, how: eventValue(event, "how") },
        };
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
              : event.type === "mention"
                ? { id: watch.id, mention: event.id }
                : { id: watch.id, change: event.id };
    return { op: `${event.type}.${checkpoint}`, attrs };
  }

  // The row hygiene inside the mark's stamp patch: the reviewer
  // watch's lazy identity persist — a row that reached its wake
  // without a frozen cache takes the process's resolve onto the row
  // here, healing the absence on the stamp (the poll never writes
  // stamps; this hook is the one source-to-stamp channel). A row that
  // carries its own frozen set is left exactly as registered.
  annotate(watch: AdoptedWatch, event: WatchEvent, row: StampRow): void {
    // A baseline event's spend stays row-blind here: the hook served
    // only the mark patch before the spend called it, and a pending
    // spend's lazy-identity heal would freeze a cache the register
    // never answered.
    if (event.baseline === true) return;
    if (watch.kind !== GH_KIND_REVIEWER) return;
    if (!watch.login && this.identity.login) {
      row.login = this.identity.login;
      watch.login = this.identity.login;
    }
    if (!watch.teams && this.identity.teams) {
      row.teams = [...this.identity.teams];
      watch.teams = [...this.identity.teams];
    }
  }
}
