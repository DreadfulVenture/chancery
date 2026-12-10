// The linear watcher suite's scenarios, split from the
// linear-watcher suite (PRJ-582).

import test from "node:test";
import assert from "node:assert/strict";
import {
  LN_TOKEN,
  LinearSource,
  PROJECT_ID,
  boot,
  classifyWakes,
  envelope,
  fakeContext,
  issueCalls,
  linearRow,
  lnState,
  mkIssue,
  optionsWith,
  patchStamps,
  readStamps,
  settle,
  stampedWatches,
  startForgejoFake,
  startLinear,
  tool,
  waitFor,
  withEnv,
} from "./linear-suite.ts";
test("a post-registration ticket change wakes its mapped target exactly once, with the claims row and its registration cursor on the target's stamp", async () => {
  const state = lnState();
  // The pre-registration history: an issue last changed a minute before
  // the watch comes into being. It must never wake, however often the
  // pass re-reads it.
  state.issues = [mkIssue({ identifier: "PRJ-100" })];
  const ln = await startLinear(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-director", metadata: {} }]);
    const bootAt = Date.now();
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: LN_TOKEN,
      url: ln.url,
      projects: [
        {
          project: PROJECT_ID,
          wake: "ses-director",
          note: "the chancery lane",
        },
      ],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        // The first pass registers the watch, reads the pre-registration
        // issue, and wakes nobody: the temporal filter spends nothing on
        // the backlog.
        await waitFor(() => issueCalls(state).length > 0);
        await settle(40);
        assert.equal(fixture.mails.length, 0, "the backlog never wakes");

        const row = linearRow(fixture, "ses-director", PROJECT_ID)!;
        assert.equal(row.id, `lin-${PROJECT_ID}`);
        assert.equal(row.session, "ses-director");
        assert.equal(row.note, "the chancery lane");
        assert.deepEqual(row.delivered, {});
        // The cursor is the registration moment: the whole window the
        // read can ever serve starts there.
        const registered = Date.parse(row.since!);
        assert.ok(
          Math.abs(registered - bootAt) < 5_000,
          `since is the registration moment: ${row.since}`,
        );

        // Every read rode the api key in the header, unadorned.
        assert.ok(state.auth.length > 0);
        assert.deepEqual([...new Set(state.auth.filter(Boolean))], [LN_TOKEN]);
        // Every read asked the wire for this project's issues at or
        // after the registration cursor.
        for (const call of issueCalls(state)) {
          const filter = call.variables?.filter as any;
          assert.equal(filter?.project?.id?.eq, PROJECT_ID);
          const since = Date.parse(filter?.updatedAt?.gte ?? "");
          assert.ok(
            Math.abs(since - registered) < 5_000,
            `the wire carried the cursor: ${filter?.updatedAt?.gte}`,
          );
        }

        // The ticket changes after registration: it wakes, once.
        const now = new Date().toISOString();
        state.issues = state.issues.map((issue) =>
          issue.identifier === "PRJ-100"
            ? { ...issue, updatedAt: now, stateName: "In Progress" }
            : issue,
        );
        await waitFor(() => fixture.mails.length === 1);
        const mail = fixture.mails[0];
        assert.equal(mail.sessionID, "ses-director");
        const text = envelope(mail.text);
        assert.ok(text.includes("Linear mail — ticket change"), text);
        assert.ok(
          text.includes(
            `watch lin-${PROJECT_ID} — linear ${PROJECT_ID} — the chancery lane`,
          ),
          text,
        );
        assert.ok(text.includes("PRJ-100 — changed"), text);
        assert.ok(text.includes("state In Progress"), text);
        assert.ok(text.includes(`updated at ${now}`), text);

        assert.deepEqual(
          linearRow(fixture, "ses-director", PROJECT_ID)!.delivered,
          {
            [`9f1b2c3d-0000-4000-8000-000000000abc:${now}`]: true,
          },
        );

        // Delivered once, ever: further passes re-send nothing.
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await ln.close();
    await forgejo.close();
  }
});
test("a change whose timestamp predates the registration cursor wakes nothing, even served past the wire filter", async () => {
  const state = lnState();
  const ln = await startLinear(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: LN_TOKEN,
      url: ln.url,
      projects: [{ project: PROJECT_ID, wake: "ses-1" }],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        // The watch registers; the fake serves the issues list with the
        // temporal filter ignored (the live api's answer is never leaned
        // on alone).
        await waitFor(() => issueCalls(state).length > 0);
        await settle(40);
        assert.equal(fixture.mails.length, 0);

        // The ticket "changes" now, but its updatedAt reads as a moment
        // before the registration cursor — a host-and-Linear clock
        // disagreement in the pre-registration past. The post-read
        // re-check drops it: no wake, no marker.
        state.issues = [
          mkIssue({
            identifier: "PRJ-200",
            updatedAt: new Date(Date.now() - 60_000).toISOString(),
            stateName: "Todo",
          }),
        ];
        await settle(60);
        assert.equal(fixture.mails.length, 0, "an old stamp never wakes");
        assert.deepEqual(
          linearRow(fixture, "ses-1", PROJECT_ID)!.delivered,
          {},
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await ln.close();
    await forgejo.close();
  }
});
test("a new comment wakes once by its own id, spends the bump's change marker, and the comment body never rides the mail", async () => {
  const state = lnState();
  const issueId = "9f1b2c3d-0000-4000-8000-000000000abc";
  const old = new Date(Date.now() - 60_000).toISOString();
  state.issues = [
    mkIssue({
      id: issueId,
      comments: [
        {
          id: "comment-old",
          createdAt: old,
          author: "Grace Hopper",
          body: "an old comment's body",
        },
      ],
    }),
  ];
  const ln = await startLinear(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: LN_TOKEN,
      url: ln.url,
      projects: [{ project: PROJECT_ID, wake: "ses-1" }],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await waitFor(() => issueCalls(state).length > 0);
        await settle(40);
        assert.equal(fixture.mails.length, 0, "the old comment is the backlog");

        // The new comment: its createdAt lands after the registration
        // cursor, and it is the issue's bump.
        const createdAt = new Date().toISOString();
        const bumped = new Date(Date.parse(createdAt) + 1_000).toISOString();
        state.issues = state.issues.map((issue) => ({
          ...issue,
          updatedAt: bumped,
          comments: [
            ...(issue.comments ?? []),
            {
              id: "comment-new",
              createdAt,
              author: "Ada Lovelace",
              body: "the body text the mail must never carry",
            },
          ],
        }));
        await waitFor(() => fixture.mails.length === 1);
        const mail = fixture.mails[0];
        assert.equal(mail.sessionID, "ses-1");
        const text = envelope(mail.text);
        assert.ok(text.includes("Linear mail — ticket comment"), text);
        assert.ok(text.includes("PRJ-475 — comment comment-new"), text);
        assert.ok(text.includes("by Ada Lovelace at"), text);
        assert.ok(
          text.includes("url https://example.invalid/ticket/PRJ-475"),
          text,
        );
        // The body never rides the mail — not the old one, not the new.
        assert.ok(!text.includes("body"), text);
        assert.ok(!text.includes("the body text"), text);

        // The comment wake spent its own id and the bump's change
        // marker, so the same bump never wakes twice.
        assert.deepEqual(linearRow(fixture, "ses-1", PROJECT_ID)!.delivered, {
          "comment-new": true,
          [`${issueId}:${bumped}`]: true,
        });
        await settle(60);
        assert.equal(fixture.mails.length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await ln.close();
    await forgejo.close();
  }
});
test("an already-spent comment's later bump wakes as the ticket's own change, not a second comment wake", async () => {
  const state = lnState();
  const issueId = "9f1b2c3d-0000-4000-8000-000000000abc";
  state.issues = [mkIssue({ id: issueId })];
  const ln = await startLinear(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: LN_TOKEN,
      url: ln.url,
      projects: [{ project: PROJECT_ID, wake: "ses-1" }],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await waitFor(() => issueCalls(state).length > 0);
        await settle(40);

        // The comment arrives and wakes.
        const createdAt = new Date().toISOString();
        state.issues = state.issues.map((issue) => ({
          ...issue,
          updatedAt: createdAt,
          comments: [{ id: "comment-1", createdAt, author: "Ada", body: "hi" }],
        }));
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("ticket comment"));

        // The comment is edited: the issue bumps again, the comment's
        // createdAt does not. No second comment wake — the bump is the
        // ticket's own change, waking once with the new state.
        const edited = new Date(Date.parse(createdAt) + 2_000).toISOString();
        state.issues = state.issues.map((issue) => ({
          ...issue,
          updatedAt: edited,
          stateName: "In Review",
        }));
        await waitFor(() => fixture.mails.length === 2);
        const text = envelope(fixture.mails[1].text);
        assert.ok(text.includes("Linear mail — ticket change"), text);
        assert.ok(text.includes("PRJ-475 — changed"), text);
        assert.ok(text.includes("state In Review"), text);
        await settle(60);
        assert.equal(fixture.mails.length, 2);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await ln.close();
    await forgejo.close();
  }
});
test("the walk pages around the fake's clamp, and a complete read ratchets the cursor forward", async () => {
  const state = lnState();
  state.pageSize = 2;
  state.issues = [
    mkIssue({ identifier: "PRJ-1" }),
    mkIssue({
      id: "9f1b2c3d-0000-4000-8000-000000000002",
      identifier: "PRJ-2",
    }),
    mkIssue({
      id: "9f1b2c3d-0000-4000-8000-000000000003",
      identifier: "PRJ-3",
    }),
  ];
  const ln = await startLinear(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: LN_TOKEN,
      url: ln.url,
      projects: [{ project: PROJECT_ID, wake: "ses-1" }],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        // The watch registers; the fixture's changes then land, each
        // stamped after the registration cursor.
        await waitFor(() => issueCalls(state).length > 0);
        await settle(20);
        assert.equal(fixture.mails.length, 0);
        const now = new Date().toISOString();
        state.issues = state.issues.map((issue) => ({
          ...issue,
          updatedAt: now,
        }));
        // Three issues wake across three reads of the clamp's two-per-
        // page: the walk pages on the answer's own cursor.
        await waitFor(() => fixture.mails.length === 3);
        const identifiers = fixture.mails
          .map((mail) => mail.text)
          .map((text) => /PRJ-\d+/.exec(text)?.[0])
          .sort();
        assert.deepEqual(identifiers, ["PRJ-1", "PRJ-2", "PRJ-3"]);
        await settle(60);
        assert.equal(fixture.mails.length, 3);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await ln.close();
    await forgejo.close();
  }
});
test("composed directly: the leg's pass budget stops the walk after its in-flight read; what it read still settles and the cursor holds", async () => {
  const state = lnState();
  state.pageSize = 1;
  state.delayMs = 80;
  const bootAt = Date.now();
  // The changes carry post-registration timestamps: the budget test's
  // subject is the walk's budget, not the temporal filter.
  const late = new Date(bootAt + 60_000).toISOString();
  state.issues = [
    mkIssue({ identifier: "PRJ-1", updatedAt: late }),
    mkIssue({
      id: "9f1b2c3d-0000-4000-8000-000000000002",
      identifier: "PRJ-2",
      updatedAt: late,
    }),
  ];
  const ln = await startLinear(state);
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    const source = new LinearSource({
      config: {
        token: LN_TOKEN,
        url: ln.url,
        projects: [{ project: PROJECT_ID, wake: "ses-1" }],
      },
      ctx: fixture.ctx,
      debug: () => {},
      patchStamps,
      readStamps,
      isStopped: () => false,
      failedWrites: new Set(),
      legBudgetMs: 50,
    });
    await source.poll();
    // The first page's read started inside the budget and landed after
    // it: its issue wakes. The walk then stopped before the second
    // page, so PRJ-2 never read.
    await waitFor(() => fixture.mails.length === 1);
    assert.ok(fixture.mails[0].text.includes("PRJ-1"), fixture.mails[0].text);

    // The cursor holds at the registration moment: an incomplete read
    // advances nothing, so nothing the budget left unread is lost.
    const row = linearRow(fixture, "ses-1", PROJECT_ID)!;
    const registered = Date.parse(row.since!);
    assert.ok(
      Math.abs(registered - bootAt) < 5_000,
      `the cursor holds: ${row.since}`,
    );
    await settle(30);
    assert.equal(fixture.mails.length, 1);
  } finally {
    await ln.close();
  }
});
test("composed directly: a complete read ratchets the cursor forward, and the overlap re-serving wakes nothing twice", async () => {
  const state = lnState();
  const bootAt = Date.now();
  // The change carries a post-registration timestamp: this test's
  // subject is the cursor's ratchet, not the temporal filter.
  const late = new Date(bootAt + 60_000).toISOString();
  state.issues = [mkIssue({ identifier: "PRJ-1", updatedAt: late })];
  const ln = await startLinear(state);
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    const bootAt = Date.now();
    const source = new LinearSource({
      config: {
        token: LN_TOKEN,
        url: ln.url,
        projects: [{ project: PROJECT_ID, wake: "ses-1" }],
      },
      ctx: fixture.ctx,
      debug: () => {},
      patchStamps,
      readStamps,
      isStopped: () => false,
      failedWrites: new Set(),
      // A zero skew margin: each complete read ratchets the cursor to
      // its own start moment, instead of holding it at the
      // registration floor for the margin's span.
      skewMs: 0,
    });
    await source.poll();
    await waitFor(() => fixture.mails.length === 1);
    await settle(10);
    // The next read ratchets the cursor to a moment past the first
    // read's start: the ratchet only climbs.
    await source.poll();
    await settle(10);
    const row = linearRow(fixture, "ses-1", PROJECT_ID)!;
    const advanced = Date.parse(row.since!);
    assert.ok(advanced > bootAt, `the cursor ratcheted forward: ${row.since}`);

    // The overlap: the issue's change re-serves inside no future
    // window (its updatedAt now sits behind the ratcheted cursor), and
    // even where a window would carry it the marker holds. No second
    // wake, and the cursor never moves back.
    await source.poll();
    await settle(30);
    assert.equal(fixture.mails.length, 1);
    const after = linearRow(fixture, "ses-1", PROJECT_ID)!;
    assert.ok(Date.parse(after.since!) >= advanced, after.since);
  } finally {
    await ln.close();
  }
});
test("composed directly: classifyWakes applies the temporal re-check, the taxonomy, and the overflow fallback", async () => {
  const now = Date.now();
  const freshUpdatedAt = new Date(now).toISOString();
  const fresh: any = mkIssue({
    id: "i-1",
    identifier: "PRJ-1",
    updatedAt: freshUpdatedAt,
    comments: [
      {
        id: "c-1",
        createdAt: new Date(now - 1_000).toISOString(),
        author: "A",
      },
    ],
  });
  const stale: any = mkIssue({
    id: "i-2",
    identifier: "PRJ-9",
    updatedAt: new Date(now - 60_000).toISOString(),
    comments: [
      {
        id: "c-2",
        createdAt: new Date(now - 61_000).toISOString(),
        author: "B",
      },
    ],
  });
  // A fresh issue with a fresh comment carries the comment candidate
  // (the bump's change marker riding in alsoMark) and the ticket's own
  // change candidate behind it; a stale issue carries nothing. The
  // candidates carry no delivered-marker filter — the settle loop owns
  // at-most-once, and a spent id must stay a candidate for the
  // failed-write recovery to find.
  const first = classifyWakes([fresh, stale], now - 5_000);
  assert.deepEqual(
    first.map((wake) => [wake.kind, wake.id, wake.alsoMark]),
    [
      ["comment", "c-1", [`i-1:${freshUpdatedAt}`]],
      ["change", `i-1:${freshUpdatedAt}`, []],
    ],
  );
  // The same spent id is still a candidate on the next pass.
  const again = classifyWakes([fresh], now - 5_000);
  assert.deepEqual(
    again.map((wake) => wake.id),
    ["c-1", `i-1:${freshUpdatedAt}`],
  );
  // A window full of fresh comments falls back to the ticket's change
  // wake, carrying every fresh id in alsoMark.
  const burst: any = mkIssue({
    id: "i-3",
    identifier: "PRJ-3",
    updatedAt: freshUpdatedAt,
    comments: [1, 2, 3, 4, 5].map((n) => ({
      id: `b-${n}`,
      createdAt: new Date(now - 500).toISOString(),
      author: "B",
    })),
  });
  const fallback = classifyWakes([burst], now - 5_000);
  assert.deepEqual(
    fallback.map((wake) => [wake.kind, wake.id, wake.alsoMark]),
    [["change", `i-3:${freshUpdatedAt}`, ["b-1", "b-2", "b-3", "b-4", "b-5"]]],
  );
});
test("a query-level api error or an outage keeps its pass, names the route, and leaks no credential", async () => {
  for (const flavor of ["gql", "outage"] as const) {
    const state = lnState();
    if (flavor === "outage") {
      state.outage = true;
      state.echo = " (upstream hunter2)";
    } else {
      state.gqlError = true;
    }
    state.issues = [mkIssue({ updatedAt: new Date().toISOString() })];
    const ln = await startLinear(state);
    const forgejo = await startForgejoFake();
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    try {
      const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
      fixture.ctx.options = optionsWith(forgejo.url, {
        token: LN_TOKEN,
        url: ln.url,
        projects: [{ project: PROJECT_ID, wake: "ses-1" }],
      });
      await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
        const cleanup = await boot(fixture);
        try {
          await waitFor(() =>
            logged.some((line) =>
              line.includes(
                `the linear read for project ${PROJECT_ID} keeps its pass`,
              ),
            ),
          );
          await settle(30);
        } finally {
          await cleanup?.();
        }
      });
      const failure = logged.find((line) =>
        line.includes(
          `the linear read for project ${PROJECT_ID} keeps its pass`,
        ),
      )!;
      if (flavor === "outage") {
        assert.ok(failure.includes("POST /graphql"), failure);
        assert.ok(failure.includes("HTTP 500"), failure);
      } else {
        assert.ok(failure.includes("did not parse as an issues page"), failure);
      }
      for (const line of logged) {
        assert.ok(!line.includes(LN_TOKEN), line);
        assert.ok(!line.includes("hunter2"), line);
      }
      assert.equal(fixture.mails.length, 0);
      assert.deepEqual(linearRow(fixture, "ses-1", PROJECT_ID)!.delivered, {});
    } finally {
      console.error = original;
      await ln.close();
      await forgejo.close();
    }
  }
});
test("a missing token disables the linear source with its named line; the Forgejo source still stands", async () => {
  const state = lnState();
  const ln = await startLinear(state);
  const forgejo = await startForgejoFake();
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: undefined,
      url: ln.url,
      projects: [{ project: PROJECT_ID, wake: "ses-1" }],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        assert.ok(
          logged.some((line) =>
            line.includes(
              "the linear source is off: no api token — set options.watcher.linear.token on the watcher's plugins entry, or LINEAR_TOKEN in the host's environment",
            ),
          ),
          logged.join("\n"),
        );
        // The Forgejo source stands: its tools are registered and a watch
        // registers against them.
        assert.ok(tool(fixture, "watcher_register"));
        const reply = JSON.parse(
          (
            await tool(fixture, "watcher_register").execute(
              { kind: "run", repo: "acme/widgets", ref: "18197" },
              { sessionID: "ses-1" },
            )
          ).content,
        );
        assert.equal(reply.ok, true);
        await settle(60);
        // The linear source made no read and stamped no claims row.
        assert.equal(issueCalls(state).length, 0);
        assert.equal(stampedWatches(fixture, "ses-1").length, 1);
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    console.error = original;
    await ln.close();
    await forgejo.close();
  }
});

// DV-806, review 1760: the Linear wake posts synthetic mail directly, so
// its post site reads the target's archive state fresh — the claim rows
// never join the registry, so the parked flag cannot reach them. An
// archived target takes no wake (the wake is spent — the marker wrote —
// so the suppressed wake is consumed, not held), and a reopened target
// wakes again on the next change.
test("a linear wake to an archived target is suppressed, and the lane resumes when it reopens", async () => {
  const state = lnState();
  state.issues = [mkIssue({ identifier: "PRJ-100" })];
  const ln = await startLinear(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-director", metadata: {} }]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: LN_TOKEN,
      url: ln.url,
      projects: [
        {
          project: PROJECT_ID,
          wake: "ses-director",
          note: "the chancery lane",
        },
      ],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await waitFor(() => issueCalls(state).length > 0);
        await settle(40);
        assert.equal(fixture.mails.length, 0, "the backlog never wakes");

        // The target is archived on its row; the event never arrives.
        // The row merges — replacing it would wipe the claims row's
        // stamp, and the config re-ensure would re-base the cursor.
        fixture.sessions.set("ses-director", {
          ...fixture.sessions.get("ses-director")!,
          time: { created: 1, updated: 2, archived: 1750000000000 },
        });
        const now = new Date().toISOString();
        state.issues = state.issues.map((issue) =>
          issue.identifier === "PRJ-100"
            ? { ...issue, updatedAt: now, stateName: "In Progress" }
            : issue,
        );
        await waitFor(
          () =>
            linearRow(fixture, "ses-director", PROJECT_ID)!.delivered[
              `9f1b2c3d-0000-4000-8000-000000000abc:${now}`
            ],
        );
        await settle(60);
        assert.equal(
          fixture.mails.length,
          0,
          "an archived target takes no linear wake",
        );

        // The lane reopens: the next change wakes it.
        fixture.sessions.set("ses-director", {
          ...fixture.sessions.get("ses-director")!,
          time: { created: 1, updated: 3 },
        });
        const reopened = new Date(Date.now() + 1_000).toISOString();
        state.issues = state.issues.map((issue) =>
          issue.identifier === "PRJ-100"
            ? { ...issue, updatedAt: reopened, stateName: "Done" }
            : issue,
        );
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("state Done"));
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await ln.close();
    await forgejo.close();
  }
});
