// The github-notifications kind's scenarios: the token user's own
// notifications feed (GET /notifications), waking once per review
// request aimed at that user — first request or re-request — over the
// loopback fake's notifications route.

import test from "node:test";
import assert from "node:assert/strict";
import {
  PR_SUBJECT_URL,
  envelope,
  fakeContext,
  ghRow,
  ghState,
  mkNotification,
  passesOver,
  register,
  settle,
  waitFor,
  withWatcher,
} from "./github-suite.ts";

const REGISTER = {
  kind: "github-notifications",
  repo: "github",
  ref: "notifications",
} as const;

const feedRow = (fixture: ReturnType<typeof fakeContext>) =>
  ghRow(fixture, "ses-1", "github-notifications")!;

// The delivered markers a feed's rows spent, exactly.
const markersOf = (rows: Array<Record<string, unknown>>) =>
  Object.fromEntries(rows.map((row) => [`n${row.id}@${row.updated_at}`, true]));

test("a review request on the token user's feed wakes its registering session exactly once, carrying the request and the url and never the title", async () => {
  const state = ghState();
  state.notifications = [];
  await withWatcher(state, async (fixture) => {
    const reply = await register(fixture, "ses-1", REGISTER);
    assert.equal(reply.ok, true);
    assert.equal(reply.existing, false);
    await settle(40);
    assert.equal(fixture.mails.length, 0);

    // A review request arrives after registration: it wakes, once.
    state.notifications = [
      mkNotification(910, { updated_at: new Date().toISOString() }),
    ];
    await waitFor(() => fixture.mails.length === 1);
    const mail = fixture.mails[0];
    assert.equal(mail.sessionID, "ses-1");
    const text = envelope(mail.text);
    assert.ok(text.includes("GitHub mail — review request"), text);
    assert.ok(text.includes(`watch ${reply.id} — github-notifications`), text);
    assert.ok(text.includes("review request for you on acme/widgets#12"), text);
    assert.ok(text.includes(`url ${PR_SUBJECT_URL}`), text);
    assert.ok(!text.includes("the PR title the mail must never carry"), text);
    const row = feedRow(fixture);
    assert.equal(row.repo, "github");
    assert.equal(row.ref, "notifications");
    assert.equal(
      Object.keys(row.delivered!).length,
      1,
      "one marker: the thread id and the updated_at together",
    );
    assert.ok(
      Object.keys(row.delivered!).some((key) => key.startsWith("n910@")),
    );

    // Delivered once, ever: further passes re-send nothing.
    await passesOver(state, "/notifications", 3);
    assert.equal(fixture.mails.length, 1);
  });
});

test("a request the user read in their own ui still wakes — the read asks all=true, and the feed took only GETs", async () => {
  const state = ghState();
  state.notifications = [];
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", REGISTER);
    await settle(20);
    assert.equal(fixture.mails.length, 0);

    // The token user reads the request in their own GitHub ui (the row
    // is no longer unread) before the next poll: the read's all=true
    // keeps the row in the answer, and it wakes, once.
    state.notifications = [
      mkNotification(910, {
        unread: false,
        updated_at: new Date().toISOString(),
      }),
    ];
    await waitFor(() => fixture.mails.length === 1);
    const text = envelope(fixture.mails[0].text);
    assert.ok(text.includes("review request for you on acme/widgets#12"), text);

    // The pin: the fake serves every row whatever the flag, so the
    // wake above means nothing about the real api unless the read
    // carried all=true — the flag that keeps a read thread visible.
    assert.ok(
      state.calls.some((call) =>
        call.startsWith("GET /notifications?all=true&per_page="),
      ),
      "the read asked all=true",
    );

    // And the feed took only GETs: the watcher never marks a thread
    // read — the user's unread state stays theirs.
    const feedCalls = state.calls.filter((call) =>
      call.includes("/notifications"),
    );
    assert.ok(feedCalls.length > 0);
    for (const call of feedCalls) assert.ok(call.startsWith("GET "), call);

    await passesOver(state, "/notifications", 3);
    assert.equal(fixture.mails.length, 1);
  });
});

test("a feed answer that is not a page of rows skips the pass and keeps the pending flag", async () => {
  const state = ghState();
  state.notificationsBad = true;
  await withWatcher(state, async (fixture) => {
    // The register's baseline read gets the non-page answer: null
    // parses to a pending stamp.
    await register(fixture, "ses-1", REGISTER);
    await waitFor(() => ghRow(fixture, "ses-1", "github-notifications"));
    const pending = feedRow(fixture);
    assert.equal(pending.baseline, "pending");
    assert.equal(typeof pending.baselineAt, "number");

    // Passes read and parse null: the pass skips, the flag stays, and
    // the watched row is named, not invented.
    await passesOver(state, "/notifications", 3);
    assert.equal(feedRow(fixture).baseline, "pending");
    assert.equal(fixture.mails.length, 0);

    // A good answer splits at the register time: the post-register row
    // wakes, the flag clears.
    state.notificationsBad = false;
    const later = new Date(Date.now() + 1000).toISOString();
    state.notifications = [mkNotification(911, { updated_at: later })];
    await waitFor(() => feedRow(fixture).baseline === undefined);
    await waitFor(() => fixture.mails.length === 1);
    const text = envelope(fixture.mails[0].text);
    assert.ok(text.includes("review request for you on acme/widgets#12"), text);
  });
});

test("the feed's review requests at register are the spent backlog — none of them wakes", async () => {
  const state = ghState();
  // The live feed's shape the kind shipped against: seven review
  // requests sitting in the feed, beside a mention and an issue row.
  const backlog = Array.from({ length: 7 }, (_, i) => mkNotification(901 + i));
  state.notifications = [
    ...backlog,
    mkNotification(908, { reason: "mention" }),
    mkNotification(909, {
      subject: {
        title: "the issue title the mail must never carry",
        url: "https://api.github.example.invalid/repos/acme/widgets/issues/7",
        type: "Issue",
      },
    }),
  ];
  await withWatcher(state, async (fixture) => {
    // The register's own baseline read is the api's first read: it
    // spends the backlog at creation.
    const reply = await register(fixture, "ses-1", REGISTER);
    assert.equal(reply.ok, true);
    await settle(40);
    assert.equal(fixture.mails.length, 0, "the backlog never wakes");
    const row = feedRow(fixture);
    assert.deepEqual(row.delivered, markersOf(backlog));
    assert.equal(
      Object.keys(row.delivered!).length,
      7,
      "only the review requests took markers",
    );
  });
});

test("a feed row whose updated_at bumps wakes again — the re-request case — and an unchanged row never re-wakes", async () => {
  const state = ghState();
  const first = mkNotification(901);
  state.notifications = [first];
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", REGISTER);
    await settle(40);
    assert.equal(fixture.mails.length, 0, "the row at register is the backlog");
    assert.deepEqual(feedRow(fixture).delivered, markersOf([first]));

    // The re-request: the same thread, its updated_at bumped — a new
    // marker and a new wake.
    const rerequested = new Date().toISOString();
    state.notifications = [mkNotification(901, { updated_at: rerequested })];
    await waitFor(() => fixture.mails.length === 1);
    const text = envelope(fixture.mails[0].text);
    assert.ok(text.includes("review request for you on acme/widgets#12"), text);

    // The bumped marker is spent; the unchanged row never re-wakes.
    await passesOver(state, "/notifications", 3);
    assert.equal(fixture.mails.length, 1);
    assert.deepEqual(feedRow(fixture).delivered, {
      ...markersOf([first]),
      [`n901@${rerequested}`]: true,
    });
  });
});

test("a mention row never wakes and takes no marker; neither does a subject that is not a pull request", async () => {
  const state = ghState();
  state.notifications = [];
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", REGISTER);
    await settle(40);
    assert.equal(fixture.mails.length, 0);
    assert.deepEqual(feedRow(fixture).delivered, {});

    state.notifications = [
      mkNotification(901, { reason: "mention" }),
      mkNotification(902, {
        subject: {
          title: "the issue title the mail must never carry",
          url: "https://api.github.example.invalid/repos/acme/widgets/issues/7",
          type: "Issue",
        },
      }),
      mkNotification(903, {
        subject: {
          title: "the unnamable subject's title",
          url: "https://api.github.example.invalid/repos/acme/widgets/pulls/none",
          type: "PullRequest",
        },
      }),
    ];
    await passesOver(state, "/notifications", 3);
    assert.equal(fixture.mails.length, 0, "other reasons never wake");
    assert.deepEqual(
      feedRow(fixture).delivered,
      {},
      "a row that can never wake takes no marker",
    );
  });
});

test("a review request that arrived while the register's baseline read was down wakes when the api recovers; the backlog never does", async () => {
  const state = ghState();
  const backlog = [mkNotification(901), mkNotification(902)];
  state.notifications = [...backlog];
  state.outage = true;
  await withWatcher(state, async (fixture) => {
    // The register's baseline read fails: the row stamps
    // baseline-pending with the register time.
    await register(fixture, "ses-1", REGISTER);
    await waitFor(() => ghRow(fixture, "ses-1", "github-notifications"));
    const pending = feedRow(fixture);
    assert.equal(pending.baseline, "pending");
    assert.equal(typeof pending.baselineAt, "number");

    // A review request lands while the outage holds, past the register
    // stamp: on recovery it is on the waking side of the split.
    const later = new Date(Date.now() + 1000).toISOString();
    state.notifications = [
      ...state.notifications,
      mkNotification(910, { updated_at: later }),
    ];
    await settle(10);
    assert.equal(fixture.mails.length, 0);

    state.outage = false;
    await waitFor(() => feedRow(fixture).baseline === undefined);
    await waitFor(() => fixture.mails.length === 1);
    const text = envelope(fixture.mails[0].text);
    assert.ok(text.includes("review request for you on acme/widgets#12"), text);
    const row = feedRow(fixture);
    assert.equal(row.baselineAt, undefined);
    assert.deepEqual(row.delivered, {
      ...markersOf(backlog),
      [`n910@${later}`]: true,
    });
    await settle(60);
    assert.equal(fixture.mails.length, 1);
  });
});

test("a register whose notifications read fails stamps the watch baseline-pending with the register time", async () => {
  const state = ghState();
  state.notifications = [mkNotification(901)];
  state.outage = true;
  await withWatcher(state, async (fixture) => {
    await register(fixture, "ses-1", REGISTER);
    await waitFor(() => ghRow(fixture, "ses-1", "github-notifications"));
    const row = feedRow(fixture);
    assert.equal(row.baseline, "pending");
    assert.equal(typeof row.baselineAt, "number");
    await settle(40);
    assert.equal(fixture.mails.length, 0);
  });
});

test("a second register of the notifications feed returns the claimed watch", async () => {
  const state = ghState();
  state.notifications = [mkNotification(901)];
  await withWatcher(state, async (fixture) => {
    const first = await register(fixture, "ses-1", REGISTER);
    assert.equal(first.existing, false);
    const second = await register(fixture, "ses-2", REGISTER);
    assert.equal(second.ok, true);
    assert.equal(second.existing, true);
    assert.equal(second.id, first.id);
    assert.equal(second.claimedBy, "ses-1");

    // The feed's register shape: the repo is the literal "github" and
    // the ref the feed's name — anything else is named as a bad request.
    await assert.rejects(
      register(fixture, "ses-2", { ...REGISTER, repo: "acme/widgets" }),
      /repo must be "github"/,
    );
    await assert.rejects(
      register(fixture, "ses-2", { ...REGISTER, ref: "timeline" }),
      /ref must name the feed/,
    );
  });
});
