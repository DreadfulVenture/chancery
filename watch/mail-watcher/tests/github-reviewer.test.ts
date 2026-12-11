// The github-reviewer kind's scenarios: one pull request's timeline
// (GET .../issues/N/timeline), waking on the review requests and
// mentions aimed at the token user — over the loopback fake's
// timeline, /user, and /user/teams routes.

import test from "node:test";
import assert from "node:assert/strict";
import {
  PULL_URL,
  REPO,
  USER_LOGIN,
  type GhState,
  boot,
  envelope,
  fakeContext,
  ghRow,
  ghState,
  githubOptions,
  mkMentionRow,
  mkPull,
  mkRequestRow,
  mkReview,
  mkTeam,
  mkTimelineRow,
  mkUser,
  optionsWith,
  passesOver,
  register,
  settle,
  startForgejoFake,
  startGithub,
  waitFor,
  withEnv,
} from "./github-suite.ts";
import { GitHubSource } from "../github/source.ts";
import type { AdoptedWatch, WatchEvent } from "../kernel/kernel.ts";

const REGISTER = {
  kind: "github-reviewer",
  repo: REPO,
  ref: "12",
} as const;

type Fixture = ReturnType<typeof fakeContext>;

// The booted watcher over a reviewer watch's fixtures: the token
// user's identity reads answer, the pull request is open. The state
// rides to the body so tests drive the fake's surfaces live.
async function reviewerWatcher(
  body: (fixture: Fixture, state: GhState) => Promise<void>,
  over: { userTeams?: Array<Record<string, unknown>> } = {},
) {
  const state = ghState();
  state.pull = mkPull();
  state.user = mkUser();
  state.userTeams = over.userTeams ?? [mkTeam(42)];
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await body(fixture, state);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await gh.close();
    await forgejo.close();
  }
}

const row = (fixture: Fixture) => ghRow(fixture, "ses-1", "github-reviewer")!;

test("a review request aimed at the token user wakes with the requester, the round, and the url — and a re-request reads as one when the review is already on record", async () => {
  await reviewerWatcher(async (fixture, state) => {
    const reply = await register(fixture, "ses-1", REGISTER);
    assert.equal(reply.ok, true);
    assert.equal(reply.existing, false);
    await settle(40);
    assert.equal(fixture.mails.length, 0);

    // A first request arrives after registration: it wakes, once,
    // carrying who asked and the first round.
    state.timeline = [
      mkRequestRow(9001, { created_at: new Date().toISOString() }),
    ];
    await waitFor(() => fixture.mails.length === 1);
    const mail = fixture.mails[0];
    assert.equal(mail.sessionID, "ses-1");
    const text = envelope(mail.text);
    assert.ok(text.includes("GitHub mail — review request"), text);
    assert.ok(
      text.includes(`watch ${reply.id} — github-reviewer ${REPO}#12`),
      text,
    );
    assert.ok(text.includes("review request for you on acme/widgets#12"), text);
    assert.ok(text.includes("asked by grace"), text);
    assert.ok(text.includes("round first"), text);
    assert.ok(text.includes(`url ${PULL_URL}`), text);
    assert.ok(
      !text.includes("the comment text the mail must never carry"),
      text,
    );
    assert.deepEqual(Object.keys(row(fixture).delivered!), ["t9001"]);

    // The re-request: a second event, and the requested reviewer's
    // review already on record — the round settles on re-request.
    state.reviews = [mkReview(101, { user: { login: USER_LOGIN } })];
    state.timeline = [
      ...state.timeline,
      mkRequestRow(9002, {
        review_requester: { login: "grace" },
        created_at: new Date().toISOString(),
      }),
    ];
    await waitFor(() => fixture.mails.length === 2);
    const second = envelope(fixture.mails[1].text);
    assert.ok(
      second.includes("review re-request for you on acme/widgets#12"),
      second,
    );
    assert.ok(second.includes("round re-request"), second);
    assert.deepEqual(Object.keys(row(fixture).delivered!), ["t9001", "t9002"]);

    await passesOver(state, "/timeline", 3);
    assert.equal(fixture.mails.length, 2, "delivered once, ever");
  });
});

test("a review request aimed at a team the token user belongs to wakes and names the team — coverage by membership alone", async () => {
  await reviewerWatcher(
    async (fixture, state) => {
      await register(fixture, "ses-1", REGISTER);
      await settle(40);
      assert.equal(fixture.mails.length, 0);

      // The team-aimed request: it names no individual — the
      // membership is the coverage.
      state.timeline = [
        mkRequestRow(9001, {
          requested_reviewer: undefined,
          requested_team: { id: 42, name: "core team", slug: "core" },
          created_at: new Date().toISOString(),
        }),
      ];
      await waitFor(() => fixture.mails.length === 1);
      const text = envelope(fixture.mails[0].text);
      assert.ok(text.includes("GitHub mail — review request"), text);
      assert.ok(
        text.includes("review request for your team core on acme/widgets#12"),
        text,
      );
      assert.ok(text.includes("asked by grace"), text);
      assert.ok(!text.includes("round"), text);

      // The register froze the identity on the row: the login and the
      // team match keys, prefixed per key type.
      const stamp = row(fixture);
      assert.equal(stamp.login, USER_LOGIN);
      assert.deepEqual(stamp.teams, ["t:42", "s:core", "n:core team"]);
    },
    { userTeams: [mkTeam(42, { name: "core team", slug: "core" })] },
  );
});

test("the reviewer mail's team name and url take the control-character fold", async () => {
  await reviewerWatcher(
    async (fixture, state) => {
      // The pull's url carries a format character and the team name a
      // vertical tab — org-set text off the timeline row and an
      // api-served pointer, both printed onto one mail line.
      state.pull = mkPull({
        html_url: `https://github.example.invalid/ac${"\u202E"}me/widgets/pull/12`,
      });
      await register(fixture, "ses-1", REGISTER);
      await settle(40);
      assert.equal(fixture.mails.length, 0);

      state.timeline = [
        mkRequestRow(9001, {
          requested_reviewer: undefined,
          // No slug: the name is the leg that renders, and it carries
          // the control character the mail must fold.
          requested_team: { id: 42, name: `core${"\u000B"}team` },
          created_at: new Date().toISOString(),
        }),
      ];
      await waitFor(() => fixture.mails.length === 1);
      const text = envelope(fixture.mails[0].text);
      assert.ok(
        text.includes(
          "review request for your team core team on acme/widgets#12",
        ),
        text,
      );
      assert.ok(
        text.includes(
          "url https://github.example.invalid/ac me/widgets/pull/12",
        ),
        text,
      );
      assert.equal(
        /[\p{Cc}\p{Cf}]/u.test(text.replaceAll("\n", "")),
        false,
        "the mail carries no control or format character beyond the envelope's newlines",
      );
    },
    { userTeams: [mkTeam(42, { name: "core team", slug: "core" })] },
  );
});

test("a request aimed at someone else stays silent and takes no marker", async () => {
  await reviewerWatcher(async (fixture, state) => {
    await register(fixture, "ses-1", REGISTER);
    await settle(40);
    assert.equal(fixture.mails.length, 0);

    state.timeline = [
      mkRequestRow(9001, {
        requested_reviewer: { login: "grace" },
        created_at: new Date().toISOString(),
      }),
    ];
    await passesOver(state, "/timeline", 3);
    assert.equal(fixture.mails.length, 0, "someone else's request never wakes");
    assert.deepEqual(row(fixture).delivered, {}, "no marker taken");
  });
});

test("a mention of the token user wakes; a mention of someone else stays silent and takes no marker", async () => {
  await reviewerWatcher(async (fixture, state) => {
    await register(fixture, "ses-1", REGISTER);
    await settle(40);
    assert.equal(fixture.mails.length, 0);

    // Someone else's mention first: silent, no marker.
    state.timeline = [
      mkTimelineRow(9001, "mentioned", {
        actor: { login: "grace" },
        created_at: new Date().toISOString(),
      }),
    ];
    await passesOver(state, "/timeline", 2);
    assert.equal(fixture.mails.length, 0);
    assert.deepEqual(row(fixture).delivered, {});

    // The token user's mention: it wakes, once, saying the mention and
    // never the comment that did it.
    state.timeline = [
      ...state.timeline,
      mkMentionRow(9002, { created_at: new Date().toISOString() }),
    ];
    await waitFor(() => fixture.mails.length === 1);
    const text = envelope(fixture.mails[0].text);
    assert.ok(text.includes("GitHub mail — mention"), text);
    assert.ok(text.includes("mention of you on acme/widgets#12"), text);
    assert.ok(text.includes(`url ${PULL_URL}`), text);
    assert.ok(
      !text.includes("the comment text the mail must never carry"),
      text,
    );
    assert.ok(!text.includes("asked by"), text, "a mention names no asker");
    assert.deepEqual(Object.keys(row(fixture).delivered!), ["t9002"]);
    await passesOver(state, "/timeline", 3);
    assert.equal(fixture.mails.length, 1, "delivered once, ever");
  });
});

test("timeline rows other than requests and mentions never wake and take no marker; the marker dedups by event id", async () => {
  await reviewerWatcher(async (fixture, state) => {
    await register(fixture, "ses-1", REGISTER);
    await settle(40);

    const commented = mkTimelineRow(9001, "commented", {
      created_at: new Date().toISOString(),
    });
    const request = mkRequestRow(9002, {
      created_at: new Date().toISOString(),
    });
    state.timeline = [commented, request];
    await waitFor(() => fixture.mails.length === 1);
    assert.deepEqual(
      Object.keys(row(fixture).delivered!),
      ["t9002"],
      "only the request took a marker",
    );

    // The same rows re-served pass after pass never re-wake: the
    // marker dedups by the timeline event's server id.
    await passesOver(state, "/timeline", 3);
    assert.equal(fixture.mails.length, 1);
  });
});

test("the merged pull request dissolves the watch silently: no mail, the row left the stamp, no forget owed", async () => {
  await reviewerWatcher(async (fixture, state) => {
    await register(fixture, "ses-1", REGISTER);
    await settle(40);

    const mergedAt = new Date().toISOString();
    state.pull = {
      ...state.pull,
      state: "closed",
      merged: true,
      merged_at: mergedAt,
      closed_at: mergedAt,
      updated_at: mergedAt,
    };
    await waitFor(() => row(fixture) === undefined);
    await settle(60);
    assert.equal(fixture.mails.length, 0, "no terminal mail");
  });
});

test("the closed pull request dissolves the watch silently, whatever the merge state", async () => {
  await reviewerWatcher(async (fixture, state) => {
    await register(fixture, "ses-1", REGISTER);
    await settle(40);

    const closedAt = new Date().toISOString();
    state.pull = {
      ...state.pull!,
      state: "closed",
      merged: false,
      merged_at: null,
      closed_at: closedAt,
      updated_at: closedAt,
    };
    await waitFor(() => row(fixture) === undefined);
    await settle(60);
    assert.equal(fixture.mails.length, 0, "no terminal mail");
  });
});

test("a watch registered on an already-closed pull request dissolves silently on the first pass", async () => {
  const state = ghState();
  const closedAt = new Date(Date.now() - 60_000).toISOString();
  state.pull = mkPull({
    state: "closed",
    merged: false,
    merged_at: null,
    closed_at: closedAt,
    updated_at: closedAt,
  });
  state.user = mkUser();
  state.userTeams = [mkTeam(42)];
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await register(fixture, "ses-1", REGISTER);
        await waitFor(() => row(fixture) === undefined);
        await settle(60);
        assert.equal(fixture.mails.length, 0, "no terminal mail");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await gh.close();
    await forgejo.close();
  }
});

test("the timeline at register is the spent backlog: none of it wakes, and a failed register read stamps pending and splits at the register time", async () => {
  const state = ghState();
  state.pull = mkPull();
  state.user = mkUser();
  state.userTeams = [mkTeam(42)];
  // The backlog: a request and a mention already on the timeline.
  const backlog = [mkRequestRow(9001), mkMentionRow(9002)];
  state.timeline = backlog;
  state.outage = true;
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        // The register's own reads fail: the row stamps
        // baseline-pending with the register time. The identity reads
        // rode the same outage, so the row carries no frozen login —
        // the first good pass re-resolves it lazily.
        await register(fixture, "ses-1", REGISTER);
        await waitFor(() => ghRow(fixture, "ses-1", "github-reviewer"));
        const pending = row(fixture);
        assert.equal(pending.baseline, "pending");
        assert.equal(typeof pending.baselineAt, "number");
        assert.equal(pending.login, undefined);

        // A request lands while the outage holds, past the register
        // stamp: on recovery it is on the waking side of the split.
        const later = new Date(Date.now() + 1000).toISOString();
        state.timeline = [
          ...state.timeline,
          mkRequestRow(9010, {
            created_at: later,
          }),
        ];
        await settle(10);
        assert.equal(fixture.mails.length, 0);

        state.outage = false;
        await waitFor(() => row(fixture).baseline === undefined);
        await waitFor(() => fixture.mails.length === 1);
        const text = envelope(fixture.mails[0].text);
        assert.ok(
          text.includes("review request for you on acme/widgets#12"),
          text,
        );
        assert.equal(row(fixture).baselineAt, undefined);
        assert.deepEqual(row(fixture).delivered!, {
          t9001: true,
          t9002: true,
          t9010: true,
        });
        await settle(60);
        assert.equal(fixture.mails.length, 1, "the backlog never wakes");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await gh.close();
    await forgejo.close();
  }
});

test("a timeline the register read cleanly spends its whole backlog", async () => {
  await reviewerWatcher(async (fixture, state) => {
    state.timeline = [mkRequestRow(9001), mkMentionRow(9002)];
    await register(fixture, "ses-1", REGISTER);
    await settle(40);
    assert.equal(fixture.mails.length, 0, "the backlog never wakes");
    assert.deepEqual(row(fixture).delivered!, { t9001: true, t9002: true });
  });
});

test("a second register returns the claimed watch, and a bad ref is named", async () => {
  await reviewerWatcher(async (fixture) => {
    const first = await register(fixture, "ses-1", REGISTER);
    assert.equal(first.existing, false);
    const second = await register(fixture, "ses-2", REGISTER);
    assert.equal(second.ok, true);
    assert.equal(second.existing, true);
    assert.equal(second.id, first.id);
    assert.equal(second.claimedBy, "ses-1");

    await assert.rejects(
      register(fixture, "ses-2", { ...REGISTER, ref: "main" }),
      /ref must be the numeric pull request number/,
    );
    await assert.rejects(
      register(fixture, "ses-2", { ...REGISTER, repo: "acme" }),
      /repo must be owner\/name/,
    );
  });
});

test("a row stamped without the identity re-resolves it lazily: the wake still fires", async () => {
  const state = ghState();
  state.pull = mkPull();
  state.user = mkUser();
  state.userTeams = [mkTeam(42)];
  state.timeline = [];
  const gh = await startGithub(state);
  const forgejo = await startForgejoFake();
  try {
    // The session's stamp carries a reviewer watch row with no login
    // and no teams — the shape a register whose identity reads failed
    // leaves, or an older build's row. The boot adopts it.
    const fixture = fakeContext([
      {
        id: "ses-1",
        metadata: {
          chancery: {
            watches: [
              {
                id: "w-reviewer",
                session: "ses-1",
                kind: "github-reviewer",
                repo: REPO,
                ref: "12",
                delivered: {},
              },
            ],
          },
        },
      },
    ]);
    fixture.ctx.options = optionsWith(forgejo.url, githubOptions(gh));
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await settle(20);
        assert.equal(fixture.mails.length, 0);

        state.timeline = [
          mkRequestRow(9001, { created_at: new Date().toISOString() }),
        ];
        await waitFor(() => fixture.mails.length === 1);
        const text = envelope(fixture.mails[0].text);
        assert.ok(
          text.includes("review request for you on acme/widgets#12"),
          text,
        );

        // The lazy resolve healed the row: the identity rides the
        // stamp after the wake's mark.
        assert.equal(row(fixture)!.login, USER_LOGIN);
        assert.deepEqual(row(fixture)!.teams, [
          "t:42",
          "s:team-42-slug",
          "n:team-42",
        ]);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await gh.close();
    await forgejo.close();
  }
});

test("the timeline read walks the Link header's tail page: a wake past page one still fires", async () => {
  await reviewerWatcher(async (fixture, state) => {
    await register(fixture, "ses-1", REGISTER);
    await settle(40);
    assert.equal(fixture.mails.length, 0);

    // 150 commented rows fill two pages (the api honors per_page 100
    // here, verified live); the waking request rides the newest
    // window — the tail.
    const old = Array.from({ length: 150 }, (_, i) =>
      mkTimelineRow(i + 1, "commented", {
        created_at: new Date(Date.now() - (200 - i) * 60_000).toISOString(),
      }),
    );
    state.timeline = [
      ...old,
      mkRequestRow(9001, { created_at: new Date().toISOString() }),
    ];
    await waitFor(() => fixture.mails.length === 1);
    assert.ok(
      state.calls.some(
        (call) => call.includes("timeline") && call.includes("page=2"),
      ),
      "the walk reached the tail page",
    );
    assert.deepEqual(Object.keys(row(fixture).delivered!), ["t9001"]);
  });
});

test("a drifted user-teams wire freezes no empty set: the row stays unfrozen and the read heals once the wire answers", async () => {
  await reviewerWatcher(
    async (fixture, state) => {
      const reply = await register(fixture, "ses-1", REGISTER);
      assert.equal(reply.ok, true);
      // The register's team read rode a wire whose rows name none of
      // the three keys. The row carries no frozen team set: a user
      // with no teams is a settled answer, and a drifted page is a
      // failed read the poll re-resolves on later passes.
      assert.equal(row(fixture).teams, undefined);
      assert.equal(row(fixture).login, USER_LOGIN, "the login still freezes");
      await settle(40);
      assert.equal(fixture.mails.length, 0);

      // The wire answers and a team-aimed request lands: the retrying
      // read resolves the team set, and the wake fires through it.
      state.userTeams = [mkTeam(42, { name: "core team", slug: "core" })];
      state.timeline = [
        mkRequestRow(9001, {
          requested_reviewer: undefined,
          requested_team: { id: 42, name: "core team", slug: "core" },
          created_at: new Date().toISOString(),
        }),
      ];
      await waitFor(() => fixture.mails.length === 1);
      const text = envelope(fixture.mails[0].text);
      assert.ok(
        text.includes("review request for your team core on acme/widgets#12"),
        text,
      );
      // The first marked event persists the resolve onto the row.
      assert.deepEqual(row(fixture).teams, ["t:42", "s:core", "n:core team"]);
    },
    { userTeams: [{ gone: "a drifted row" }] },
  );
});

test("a genuinely empty teams page freezes []: the settled zero-teams answer", async () => {
  await reviewerWatcher(
    async (fixture) => {
      const reply = await register(fixture, "ses-1", REGISTER);
      assert.equal(reply.ok, true);
      assert.equal(row(fixture).login, USER_LOGIN);
      assert.deepEqual(row(fixture).teams, []);
      await settle(40);
      assert.equal(fixture.mails.length, 0);
    },
    { userTeams: [] },
  );
});

test("an unstamped dissolve keeps its own debug op, silent only as a flag beside it", () => {
  const source = new GitHubSource({ debug: () => {} });
  const watch = { id: "w-nitpick" } as unknown as AdoptedWatch;
  const silent = {
    id: "closed",
    type: "closed",
    terminal: true,
    silent: true,
    fields: [
      { kind: "id", name: "lifecycle", value: "closed" },
      { kind: "status", name: "how", value: "closed unmerged" },
    ],
  } as unknown as WatchEvent;
  const loud = {
    id: "closed",
    type: "closed",
    terminal: true,
    fields: [
      { kind: "id", name: "lifecycle", value: "closed" },
      { kind: "status", name: "how", value: "merged" },
    ],
  } as unknown as WatchEvent;

  // The unstamped checkpoint's marker write failed: the filter needs
  // the op that says so, whether the dissolve delivers a mail or not.
  assert.deepEqual(source.debugOp?.("unstamped", watch, silent), {
    op: "lifecycle.unstamped",
    attrs: { id: "w-nitpick", silent: true },
  });
  assert.deepEqual(source.debugOp?.("unstamped", watch, loud), {
    op: "lifecycle.unstamped",
    attrs: { id: "w-nitpick" },
  });
  // A stamped healthy close still reads lifecycle.silent.
  assert.deepEqual(source.debugOp?.("delivered", watch, silent), {
    op: "lifecycle.silent",
    attrs: { id: "w-nitpick", how: "closed unmerged" },
  });
});
