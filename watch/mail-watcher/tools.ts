// The family's tool surface: one tool surface with a source
// discriminator; a source does not mint its own tools:
// watcher_register / watcher_list / watcher_forget, the batched
// reviewer's wait (watcher_wait_reviews, PRJ-403), and the projection's
// forgejo_state. Since the split (PRJ-540) the tools hold no kernel and
// no credential: the schemas and the result strings are the tool
// surface's own — the inputs' JSON Schema is emitted from the zod
// contracts beside them, and the register and wait arguments' runtime
// errors stay the kernel's (the source's normalize owns them; the
// schema is the host's read of the same shape). The execute handlers
// proxy to the watcher daemon's local route with the calling session's
// id.

// The batched wait's kind: the one the tool arms, served in the Forgejo
// source's waitKinds and refused by watcher_register.
import { WAIT_REVIEW_KIND } from "./forgejo/wait.ts";
import { z } from "zod";

// The tool inputs' contracts, beside the schemas the host reads.
const ZRegisterInput = z.strictObject({
  kind: z
    .enum([
      "run",
      "pr",
      "branch",
      "pr-reviews",
      "pr-ci",
      "slack-channel",
      "github-pr",
      "github-issue",
      "github-branch",
      "github-notifications",
      "pagerduty",
    ])
    .describe(
      "What is watched: run (one Actions run by id), pr (one PR index, followed to its close), branch (one branch name), pr-reviews (one PR's reviews — one wake per review that arrives after the watch, never the backlog, never an unsubmitted draft), pr-ci (one Forgejo PR index — the composite: one wake per new review and one CI-verdict wake per terminal Actions run of the PR's head, and again for each new head pushed; the verdict carries the run's number and status, every job's state, and the failing job's log tail; the head's in-flight run at register is followed, earlier runs and the reviews the PR already carries are the spent backlog; the watch ends itself at the PR's close), slack-channel (one Slack channel's messages — one wake per message that arrives after the watch, content, sender, and timestamp in the wake; bot messages included, the channel's history at register is the spent backlog), github-pr (one GitHub pull request by number — one wake per new review, comment, or state change, one wake when its head commit's CI reaches a verdict and again for each new head pushed, ending at the PR's close; the verdict reads the base repo's GitHub Actions workflow runs, the check runs other apps post (such as a review bot), and commit statuses, so commit statuses that external CI posts to a fork's repo never count), github-issue (one GitHub issue by number — one wake per new comment or state change), github-branch (one GitHub branch by name, for a pushed head with no PR yet — one wake when the branch head's CI reaches a verdict, and again for each new head pushed; the same verdict as github-pr, from Actions workflow runs, other apps' check runs, and commit statuses), github-notifications (the GitHub token user's own notifications feed — one wake per review request aimed at that user, a first request or a re-request; a mention or any other reason never wakes, the feed's review requests at register are the spent backlog, and the read includes read threads, so a request the user reads in their own GitHub ui still wakes while the watcher never marks a thread read), or pagerduty (one PagerDuty service by its service id — one wake per triggered incident, including one already triggered at register; the register confirms the service exists, and later passes never re-wake an incident id). The slack-channel, github-pr, github-issue, github-branch, github-notifications, and pagerduty kinds are opt-in per watcher — they need their watcher config blocks, and a register of one on a watcher without the block throws. The pr-review-wait kind is the batched wait's: watcher_wait_reviews arms it, not this tool.",
    ),
  repo: z
    .string()
    .describe(
      'The repository as owner/name, e.g. acme/widgets. For kind slack-channel: the literal "slack". For kind github-notifications: the literal "github". For kind pagerduty: the literal "pagerduty".',
    ),
  ref: z
    .string()
    .describe(
      "For kind run: the Actions run id. For kind pr, pr-reviews, or pr-ci: the PR index. For kind branch: the branch name. For kind slack-channel: the channel's id, e.g. C0123456789. For kind github-pr or github-issue: the pull request or issue number. For kind github-branch: the branch name. For kind github-notifications: the feed's name — \"notifications\". For kind pagerduty: the PagerDuty service id.",
    ),
  note: z
    .string()
    .describe("Optional free text carried on the watch and in its mail.")
    .optional(),
});

const ZForgetInput = z.strictObject({
  id: z.string().describe("The watch id from watcher_register."),
});

const ZListInput = z.strictObject({});

const ZStateInput = z.strictObject({
  repo: z
    .string()
    .describe(
      "Optional repository as owner/name; omit it for every watched repo's board.",
    )
    .optional(),
});

const ZWaitInput = z.strictObject({
  prs: z
    .array(
      z.strictObject({
        repo: z
          .string()
          .describe(
            "The repository as owner/name on the forge host this watcher serves, e.g. acme/widgets — the batched wait reads that host only, so a GitHub pull request is not servable here (register a github-pr watch instead).",
          ),
        pr: z
          .union([z.string(), z.number()])
          .describe("The pull request's index."),
      }),
    )
    .min(1)
    .max(20)
    .describe(
      "The pull requests to wait on, at most 20 per call — each entry is independent and arms, refuses, or answers nothing-pending on its own.",
    ),
});

// The JSON Schema the host reads, emitted from a contract. The banner
// drops off: the tool's schema carries no dialect declaration the
// others didn't.
const inputSchemaOf = (contract: z.ZodType) => {
  const { $schema: _banner, ...schema } = z.toJSONSchema(contract);
  return schema;
};

const registerSchema = inputSchemaOf(ZRegisterInput);
const forgetSchema = inputSchemaOf(ZForgetInput);
const listSchema = inputSchemaOf(ZListInput);
const stateSchema = inputSchemaOf(ZStateInput);
const waitSchema = inputSchemaOf(ZWaitInput);

export const createTools = ({ route }) => ({
  registerTool: registerToolOf(route),
  listTool: listToolOf(route),
  forgetTool: forgetToolOf(route),
  waitTool: waitToolOf(route),
  stateTool: stateToolOf(route),
});

const registerToolOf = (route) => ({
  name: "watcher_register",
  description: `Watch a Forgejo run, PR, branch, a PR's reviews, or a PR's composite review-plus-CI stream and report into this session as chat mail. Watches ride this session's metadata, survive plugin reloads and host restarts, and live until watcher_forget — no expiry. A pr watch ends itself at the pull request's close: one terminal mail (merged, or closed unmerged) and the watch dissolves, no forget needed. A pr-reviews watch delivers one wake per new review on the pull request — every reviewer's, this session's own included; the reviews the PR already carries at register are the spent backlog, and an unsubmitted draft never wakes. A pr-ci watch is the composite: one watch on a Forgejo pull request carrying the review wakes (as pr-reviews) and one CI-verdict wake per terminal Actions run of the pull request's head — the head's in-flight run at register is followed to its verdict, earlier runs are the spent backlog, each new head push starts the next round of verdict wakes, and the watch ends itself at the close like a pr watch; a session holding both a pr watch and a pr-ci watch on the same pull request gets one wake per event, not two. A slack-channel watch delivers one wake per new message on the Slack channel — the message's content, sender, and timestamp in the wake; bot messages included, the subscriber filters, and the channel's history at register is the spent backlog. A pagerduty watch follows one PagerDuty service: one wake per triggered incident — an incident already triggered at register wakes with the first pass, whatever its age, and later passes never re-wake an incident id; the register confirms the service exists at the configured api. A github-pr or github-issue watch follows one GitHub pull request or issue: one wake per new review, comment, or state change — the reviews and comments it already carries at register are the spent backlog — and a github-pr watch ends itself at the PR's close with one terminal mail (merged, or closed unmerged). The register reads the record once and refuses named when it answers 404: the pull request or issue is absent for this credential — it does not exist, or the token cannot see it (GitHub answers 404 for an unauthorized private repo; an org with SAML SSO enforcement needs the token's SSO authorization for the org) — and no watch is registered. A github-notifications watch reads the GitHub token user's own notifications feed and wakes once per review request aimed at that user — a first request or a re-request; a mention or any other reason never wakes, the feed's review requests at register are the spent backlog, the read includes read threads so a request the user reads in their own GitHub ui still wakes, and the watcher never marks a thread read — the user's unread state stays theirs. A github-pr or github-branch watch also wakes once when its head commit's CI reaches a verdict, reading the GitHub Actions workflow runs, the check runs that apps other than Actions post (such as a review bot), and the combined commit status: success when nothing failed, failure when any workflow run, check run, or status did; a new head pushed arms a fresh verdict. The verdict waits while any of those checks is unfinished, and the GitHub token has to be able to read check runs (a fine-grained personal access token cannot), or no verdict arrives. The verdict also waits while a GitHub Actions workflow on the head is still queued or awaiting a maintainer's approval (a fork's pull request), even when every other check has finished. The verdict reads the watched repo's view of the head commit only: Actions runs for a fork's pull request count, but commit statuses that external CI posts to the fork's repo do not, and neither does anything posted to the pull request's test merge commit instead of its head. Re-registering the same pr or branch returns the existing claimed watch instead of a second owner; github-pr, github-branch, and github-notifications watches claim the same way, a github-issue or pagerduty watch does not.`,
  input: registerSchema,
  execute: async (raw, context) => {
    const input = raw || {};
    const caller = context?.sessionID;
    if (!caller)
      throw new Error("watcher_register: tool context carried no session id");
    const parsed = await route.register(input, caller);
    if (parsed.outcome === "claimed") {
      return {
        content: JSON.stringify({
          ok: true,
          existing: true,
          id: parsed.id,
          claimedBy: parsed.claimedBy,
          delivery: `the watch is claimed: its verdict rides mail to ${parsed.claimedBy}`,
        }),
      };
    }
    if (parsed.outcome === "existing") {
      return {
        content: JSON.stringify({
          ok: true,
          existing: true,
          id: parsed.id,
          delivery: "already watching (this session owns the watch)",
        }),
      };
    }
    return {
      content: JSON.stringify({
        ok: true,
        existing: false,
        id: parsed.id,
        delivery: `watching ${parsed.kind} ${parsed.ref} on ${parsed.repo}; the verdict rides mail`,
      }),
    };
  },
});

const listToolOf = (route) => ({
  name: "watcher_list",
  description:
    'List this session\'s Forgejo watches, with their delivered verdicts. A watch stamped baseline-pending carries baseline: "pending" — with baselineAt null when it has no register time, which means it is held: it neither spends nor wakes until it is forgotten and registered again.',
  input: listSchema,
  execute: async (_raw, context) => {
    const caller = context?.sessionID;
    if (!caller)
      throw new Error("watcher_list: tool context carried no session id");
    const answer = await route.list(caller);
    const rows = Array.isArray(answer.rows) ? answer.rows : [];
    return {
      content: JSON.stringify({
        ok: true,
        watches: rows.map((row) => ({
          id: row?.id,
          kind: row?.kind,
          repo: row?.repo,
          ref: row?.ref,
          note: row?.note ?? null,
          delivered: Object.keys(row?.delivered ?? {}),
          ...(row?.baseline === "pending"
            ? {
                baseline: "pending",
                baselineAt:
                  typeof row?.baselineAt === "number" ? row.baselineAt : null,
              }
            : {}),
        })),
      }),
    };
  },
});

const forgetToolOf = (route) => ({
  name: "watcher_forget",
  description:
    "Forget a Forgejo watch registered by this session. A watch another session claimed is its owner's to forget.",
  input: forgetSchema,
  execute: async (raw, context) => {
    const input = raw || {};
    const caller = context?.sessionID;
    if (!caller)
      throw new Error("watcher_forget: tool context carried no session id");
    const id = String(input.id || "").trim();
    if (!id) throw new Error("watcher_forget: id is required");
    await route.forget(id, caller);
    return { content: JSON.stringify({ ok: true, id }) };
  },
});

// The projection's agent surface (PRJ-406): the whole board in one
// call, rows exactly as the poll pass mapped them, staleness carried
// by each row's syncedAt and said plainly in the description. The
// board lives behind the daemon's route now; the answer's shape is
// today's.
const stateToolOf = (route) => ({
  name: "forgejo_state",
  description:
    "The forgejo watcher's PR-state projection: for each watched repo, every open pull request, its reviews, and its head's CI statuses, as the last poll pass read them — the whole board in one call instead of a scour of Forgejo reads. This is a mirror, not Forgejo itself: every row is exactly as stale as its syncedAt says, and a decision that needs point-truth takes a live Forgejo read, not this projection.",
  input: stateSchema,
  execute: async (raw) => {
    const repo = String(raw?.repo ?? "").trim();
    const answer = await route.state(repo || null);
    return { content: JSON.stringify(answer) };
  },
});

// The batched wait (PRJ-403): one call takes a batch of pull requests;
// each fans into its own watch row when a review is pending right now —
// an unanswered review request Forgejo owes a verdict on — and each is
// answered immediately, armed or nothing-pending, never blocking. The
// armed rows mail once on the verdict landing (the requested reviewer's
// answer, one mail per row, then the row dissolves); nothing-pending
// entries carry the latest verdict (or none) so the agent sees why. The
// per-PR semantics are decided at arm time: the tool result is today's
// answer; the mail is the futures'.
const waitToolOf = (route) => ({
  name: "watcher_wait_reviews",
  description: `Wait for pending reviews on a batch of pull requests and report into this session as chat mail — the call never blocks. Per pull request the watcher reads its reviews once and answers immediately: a pending review (a review request Forgejo still owes a verdict — a REQUEST_REVIEW marker with no verdict after it) arms its own watch row, answered here with the row id; the requested reviewer's verdict mails once, one mail per row carrying reviewer, state, id, and url, and the row dissolves. Nothing pending (the latest interaction is already a verdict, or the pull request carries no reviews at all) creates no row and answers here with that latest verdict's reviewer, state, and id — or null when there is none — so the why is said in the result. A pull request that closes while its row is armed mails the close (merged, or closed unmerged) the same way. Entries are independent: a Forgejo read that cannot run refuses that entry named and arms nothing, never spending the batch; re-calling an armed pull request returns its existing row; at most 20 pull requests per call.`,
  input: waitSchema,
  execute: async (raw, context) => {
    const input = raw || {};
    const caller = context?.sessionID;
    if (!caller)
      throw new Error(
        "watcher_wait_reviews: tool context carried no session id",
      );
    const prs = Array.isArray(input.prs) ? input.prs : [];
    if (prs.length === 0)
      throw new Error(
        "watcher_wait_reviews: prs must carry at least one {repo, pr}",
      );
    const answer = await route.wait({ kind: WAIT_REVIEW_KIND, prs }, caller);
    const rows = Array.isArray(answer.prs) ? answer.prs : [];
    return {
      content: JSON.stringify({
        ok: true,
        prs: prs.map((entry, index) => ({
          repo: (entry ?? {})?.repo ?? null,
          pr: (entry ?? {})?.pr ?? null,
          ...(rows[index] ?? {
            ok: false,
            error: "the watcher daemon answered a short batch",
          }),
        })),
      }),
    };
  },
});
