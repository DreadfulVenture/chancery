// The github watcher suite's scenarios, split from the
// github-watcher suite (PRJ-582).

import test from "node:test";
import assert from "node:assert/strict";
import {
  GH_TOKEN,
  PULL_URL,
  REPO,
  boot,
  envelope,
  fakeContext,
  ghRow,
  ghState,
  githubOptions,
  mkComment,
  mkIssue,
  mkPull,
  mkReview,
  optionsWith,
  register,
  settle,
  startForgejoFake,
  startGithub,
  waitFor,
  withEnv,
} from "./github-suite.ts";
test("a post-registration review wakes its registering session exactly once, with the watch row and its spent baseline on the session's stamp", async () => {
  const state = ghState();
  // The pre-registration history: one review and one comment the PR
  // already carries. They must never wake, however often the pass
  // re-reads them.
  state.pull = mkPull();
  state.reviews = [mkReview(101)];
  state.comments = [mkComment(501)];
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        // The register's own baseline read is the github api's first
        // read: it spends the backlog at creation.
        const reply = await register(fixture, "ses-1", {
          kind: "github-pr",
          repo: REPO,
          ref: "12",
        });
        assert.equal(reply.ok, true);
        assert.equal(reply.existing, false);
        assert.ok(state.calls.length > 0, "the baseline read the api");

        await settle(40);
        assert.equal(fixture.mails.length, 0, "the backlog never wakes");
        const row = ghRow(fixture, "ses-1", "github-pr")!;
        assert.equal(row.id, reply.id);
        assert.equal(row.repo, REPO);
        assert.equal(row.ref, "12");
        const bootUpdatedAt = state.pull.updated_at as string;
        assert.deepEqual(row.delivered, {
          r101: true,
          c501: true,
          [`chg@${bootUpdatedAt}`]: true,
        });

        // Every read rode the token in the header, in the api's scheme.
        assert.ok(state.auth.length > 0);
        assert.deepEqual(
          [...new Set(state.auth.filter(Boolean))],
          [`Bearer ${GH_TOKEN}`],
        );

        // A review arrives after registration: it wakes, once, carried
        // by reviewer, state, id, and url.
        state.reviews = [
          ...state.reviews,
          mkReview(102, {
            submitted_at: new Date().toISOString(),
          }),
        ];
        await waitFor(() => fixture.mails.length === 1);
        const mail = fixture.mails[0];
        assert.equal(mail.sessionID, "ses-1");
        const text = envelope(mail.text);
        assert.ok(text.includes("GitHub mail — PR review"), text);
        assert.ok(
          text.includes(`watch ${reply.id} — github-pr ${REPO}#12`),
          text,
        );
        assert.ok(
          text.includes("review 102 by ada — APPROVED on acme/widgets#12"),
          text,
        );
        assert.ok(
          text.includes(
            "url https://github.example.invalid/acme/widgets/pull/12#review-102",
          ),
          text,
        );
        assert.deepEqual(ghRow(fixture, "ses-1", "github-pr")!.delivered, {
          r101: true,
          c501: true,
          r102: true,
          [`chg@${bootUpdatedAt}`]: true,
        });

        // Delivered once, ever: further passes re-send nothing.
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await gh.close();
    await forgejo.close();
  }
});

test("a review url carrying a control or format character prints folded — one clean mail line", async () => {
  const state = ghState();
  state.pull = mkPull();
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await register(fixture, "ses-1", {
          kind: "github-pr",
          repo: REPO,
          ref: "12",
        });
        await settle(40);
        assert.equal(fixture.mails.length, 0);

        state.reviews = [
          mkReview(102, {
            submitted_at: new Date().toISOString(),
            html_url: `https://github.example.invalid/acme/widgets/pull/12${"\u202E"}#review-102`,
          }),
        ];
        await waitFor(() => fixture.mails.length === 1);
        const text = envelope(fixture.mails[0].text);
        assert.ok(
          text.includes(
            "url https://github.example.invalid/acme/widgets/pull/12 #review-102",
          ),
          text,
        );
        assert.equal(
          /[\p{Cc}\p{Cf}]/u.test(text.replaceAll("\n", "")),
          false,
          "the mail carries no control or format character beyond the envelope's newlines",
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await gh.close();
    await forgejo.close();
  }
});
test("a new comment wakes once by its own id, and the comment body never rides the mail", async () => {
  const state = ghState();
  state.pull = mkPull();
  state.comments = [mkComment(501)];
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await register(fixture, "ses-1", {
          kind: "github-pr",
          repo: REPO,
          ref: "12",
        });
        await settle(40);
        assert.equal(fixture.mails.length, 0, "the old comment is the backlog");

        state.comments = [
          ...state.comments,
          mkComment(502, { created_at: new Date().toISOString() }),
        ];
        await waitFor(() => fixture.mails.length === 1);
        const text = envelope(fixture.mails[0].text);
        assert.ok(text.includes("GitHub mail — PR comment"), text);
        assert.ok(text.includes("acme/widgets#12 — comment 502"), text);
        assert.ok(text.includes("by grace"), text);
        assert.ok(
          text.includes(
            "url https://github.example.invalid/acme/widgets#comment-502",
          ),
          text,
        );
        // The body never rides the mail.
        assert.ok(!text.includes("body"), text);
        assert.ok(!text.includes("the body text"), text);
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await gh.close();
    await forgejo.close();
  }
});
test("a state change with no item wakes once as the record's change, carrying the state and the draft line", async () => {
  const state = ghState();
  state.pull = mkPull();
  state.reviews = [mkReview(101)];
  state.comments = [mkComment(501)];
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await register(fixture, "ses-1", {
          kind: "github-pr",
          repo: REPO,
          ref: "12",
        });
        await settle(40);
        assert.equal(fixture.mails.length, 0);
        const bootUpdatedAt = state.pull.updated_at as string;

        // The record changes with no item to account for the bump: a
        // draft flip. The change wake fires once, carrying the state the
        // record names now.
        const changedAt = new Date().toISOString();
        state.pull = { ...state.pull, updated_at: changedAt, draft: true };
        await waitFor(() => fixture.mails.length === 1);
        const text = envelope(fixture.mails[0].text);
        assert.ok(text.includes("GitHub mail — PR change"), text);
        assert.ok(text.includes("acme/widgets#12 — changed"), text);
        assert.ok(text.includes("state open"), text);
        assert.ok(text.includes("draft"), text);
        assert.ok(text.includes(`updated at ${changedAt}`), text);
        assert.ok(text.includes(`url ${PULL_URL}`), text);
        assert.deepEqual(ghRow(fixture, "ses-1", "github-pr")!.delivered, {
          r101: true,
          c501: true,
          [`chg@${bootUpdatedAt}`]: true,
          [`chg@${changedAt}`]: true,
        });
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await gh.close();
    await forgejo.close();
  }
});
test("a comment's arrival is the bump's one wake: no change wake beside it, and no second one on the next pass", async () => {
  const state = ghState();
  state.pull = mkPull();
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await register(fixture, "ses-1", {
          kind: "github-pr",
          repo: REPO,
          ref: "12",
        });
        await settle(40);
        assert.equal(fixture.mails.length, 0);

        // The comment's arrival bumps the record at the same moment:
        // one mail — the comment's — and the change stays silent, this
        // pass and every later one (the item the page still carries is
        // the bump's account, the source's own stateless memory).
        const arrivedAt = new Date().toISOString();
        state.comments = [mkComment(502, { created_at: arrivedAt })];
        state.pull = { ...state.pull, updated_at: arrivedAt };
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("comment 502"));
        await settle(80);
        assert.equal(fixture.mails.length, 1, "the bump never wakes twice");

        // A later edit the record carries alone wakes as the change.
        const editedAt = new Date(Date.parse(arrivedAt) + 2_000).toISOString();
        state.pull = { ...state.pull, updated_at: editedAt, draft: true };
        await waitFor(() => fixture.mails.length === 2);
        const text = envelope(fixture.mails[1].text);
        assert.ok(text.includes("GitHub mail — PR change"), text);
        assert.ok(text.includes("state open"), text);
        await settle(60);
        assert.equal(fixture.mails.length, 2);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await gh.close();
    await forgejo.close();
  }
});
test("a closed pull request ends the watch: one terminal mail, the row dissolves, no forget needed", async () => {
  const state = ghState();
  state.pull = mkPull();
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await register(fixture, "ses-1", {
          kind: "github-pr",
          repo: REPO,
          ref: "12",
        });
        await settle(40);
        assert.equal(fixture.mails.length, 0);

        const closedAt = new Date().toISOString();
        state.pull = {
          ...state.pull,
          state: "closed",
          merged: true,
          merged_at: closedAt,
          closed_at: closedAt,
          updated_at: closedAt,
        };
        await waitFor(() => fixture.mails.length === 1);
        const text = envelope(fixture.mails[0].text);
        assert.ok(text.includes("GitHub mail — watch closed"), text);
        assert.ok(
          text.includes(`PR ${REPO}#12 closed: merged at ${closedAt}`),
          text,
        );
        // The watch dissolved itself: the row left the stamp.
        await waitFor(() => ghRow(fixture, "ses-1", "github-pr") === undefined);
        await settle(60);
        assert.equal(fixture.mails.length, 1, "no second terminal, no forget");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await gh.close();
    await forgejo.close();
  }
});
test("a watch registered on an already-closed pull request still delivers the close", async () => {
  const state = ghState();
  const closedAt = new Date(Date.now() - 60_000).toISOString();
  state.pull = mkPull({
    state: "closed",
    merged: false,
    merged_at: null,
    closed_at: closedAt,
    updated_at: closedAt,
  });
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await register(fixture, "ses-1", {
          kind: "github-pr",
          repo: REPO,
          ref: "12",
        });
        // The first-terminal rule: a watch created after a fast pipeline
        // reports the finished result — the close wakes, once.
        await waitFor(() => fixture.mails.length === 1);
        const text = envelope(fixture.mails[0].text);
        assert.ok(
          text.includes(`PR ${REPO}#12 closed: closed unmerged at ${closedAt}`),
          text,
        );
        await waitFor(() => ghRow(fixture, "ses-1", "github-pr") === undefined);
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await gh.close();
    await forgejo.close();
  }
});
test("a github-issue watch follows state changes without ever dissolving", async () => {
  const state = ghState();
  state.issue = mkIssue();
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await register(fixture, "ses-1", {
          kind: "github-issue",
          repo: REPO,
          ref: "7",
        });
        await settle(40);
        assert.equal(fixture.mails.length, 0);

        const closedAt = new Date().toISOString();
        state.issue = {
          ...state.issue,
          state: "closed",
          closed_at: closedAt,
          updated_at: closedAt,
        };
        await waitFor(() => fixture.mails.length === 1);
        const closedText = envelope(fixture.mails[0].text);
        assert.ok(
          closedText.includes("GitHub mail — issue change"),
          closedText,
        );
        assert.ok(closedText.includes("acme/widgets#7 — changed"), closedText);
        assert.ok(closedText.includes("state closed"), closedText);

        // The watch survives the close — an issue reopens casually.
        assert.ok(ghRow(fixture, "ses-1", "github-issue"), "the row stays");

        const reopenedAt = new Date(Date.parse(closedAt) + 2_000).toISOString();
        state.issue = {
          ...state.issue,
          state: "open",
          closed_at: null,
          updated_at: reopenedAt,
        };
        await waitFor(() => fixture.mails.length === 2);
        const reopenText = envelope(fixture.mails[1].text);
        assert.ok(reopenText.includes("state open"), reopenText);
        await settle(60);
        assert.equal(fixture.mails.length, 2);
        assert.ok(ghRow(fixture, "ses-1", "github-issue"), "the row stays");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await gh.close();
    await forgejo.close();
  }
});
