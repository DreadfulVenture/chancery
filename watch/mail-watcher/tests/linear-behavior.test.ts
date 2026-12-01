// The linear watcher suite's scenarios, split from the
// linear-watcher suite (PRJ-582).

import test from "node:test";
import assert from "node:assert/strict";
import {
  LN_TOKEN,
  LinearSource,
  PROJECT_ID,
  boot,
  envelope,
  fakeContext,
  issueCalls,
  linearRow,
  lnState,
  mkIssue,
  optionsWith,
  settle,
  startForgejoFake,
  startLinear,
  waitFor,
  withEnv,
} from "./linear-suite.ts";
test("readConfig drops malformed and duplicate project entries and keeps the survivors", async () => {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const ctx = {
      options: {
        watcher: {
          linear: {
            token: LN_TOKEN,
            projects: [
              { project: PROJECT_ID, wake: "ses-1", note: "kept" },
              { project: "", wake: "ses-1" },
              { project: "second-id", wake: "" },
              { project: PROJECT_ID, wake: "ses-9" },
            ],
          },
        },
      },
    };
    const config = LinearSource.readConfig(ctx)!;
    assert.deepEqual(config.projects, [
      { project: PROJECT_ID, wake: "ses-1", note: "kept" },
    ]);
    assert.ok(
      logged.some((line) =>
        line.includes("a linear projects entry is dropped"),
      ),
      logged.join("\n"),
    );
    assert.ok(
      logged.some((line) =>
        line.includes(`the linear project ${PROJECT_ID} is watched twice`),
      ),
      logged.join("\n"),
    );

    // No block at all: the source is opt-in, and the absence is silent.
    assert.equal(LinearSource.readConfig({ options: { watcher: {} } }), null);
    assert.deepEqual(LinearSource.readConfig({}), null);
  } finally {
    console.error = original;
  }
});
test("a window wider than the page cap: the served set wakes once, the cursor holds, and the tail waits for a later pass", async () => {
  const state = lnState();
  const bootAt = Date.now();
  state.issues = Array.from({ length: 501 }, (_, index) =>
    mkIssue({
      id: `9f1b2c3d-0000-4000-8000-${String(index).padStart(12, "0")}`,
      identifier: index === 500 ? "PRJ-TAIL" : `PRJ-${index}`,
    }),
  );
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
        // The watch registers; the whole backlog then changes at once,
        // stamped after the registration cursor.
        await waitFor(() => issueCalls(state).length > 0);
        await settle(20);
        assert.equal(fixture.mails.length, 0);
        const now = new Date().toISOString();
        state.issues = state.issues.map((issue) => ({
          ...issue,
          updatedAt: now,
        }));
        // The walk reads ten pages of fifty and stops at its cap: the
        // five hundred it served wake — once each — and the tail
        // (the 501st change) waits for the window to shrink.
        await waitFor(() => fixture.mails.length === 500, 6000);
        const woken = new Set(
          fixture.mails
            .map((mail) => /PRJ-(\d+|TAIL)/.exec(mail.text)?.[0])
            .filter(Boolean),
        );
        assert.equal(woken.size, 500);
        assert.ok(!woken.has("PRJ-TAIL"), [...woken].join(","));
        // The trade, said on its line: the cap, the hold, the re-read.
        assert.ok(
          logged.some((line) =>
            line.includes(
              `the changed issues ran past ${10} pages of ${50}; the window is re-read whole next pass`,
            ),
          ),
          logged.join("\n"),
        );
        // The cursor holds at the registration moment: the api's
        // ordering direction is not documented, so the pass never
        // assumes the served set precedes the tail it never reached.
        const row = linearRow(fixture, "ses-1", PROJECT_ID)!;
        const registered = Date.parse(row.since!);
        assert.ok(
          Math.abs(registered - bootAt) < 5_000,
          `the cursor holds: ${row.since}`,
        );
        // Further passes re-read the same window: the markers keep it
        // to once, and the tail stays unread.
        await settle(80);
        assert.equal(fixture.mails.length, 500);
        assert.ok(!woken.has("PRJ-TAIL"));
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
test("a bump whose comment window is full of fresh comments falls back to the ticket's change wake, spending every fresh id", async () => {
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
        await settle(20);
        // Five fresh comments land in one bump — the read's whole
        // comment window, and possibly more behind them.
        const createdAt = new Date().toISOString();
        const bumped = new Date(Date.parse(createdAt) + 1_000).toISOString();
        state.issues = state.issues.map((issue) => ({
          ...issue,
          updatedAt: bumped,
          comments: [1, 2, 3, 4, 5].map((n) => ({
            id: `comment-${n}`,
            createdAt,
            author: `Author ${n}`,
            body: `body ${n}`,
          })),
        }));
        await waitFor(() => fixture.mails.length === 1);
        const text = envelope(fixture.mails[0].text);
        // One wake, the ticket's own change — not five comment mails.
        assert.ok(text.includes("Linear mail — ticket change"), text);
        assert.ok(text.includes("PRJ-475 — changed"), text);
        assert.ok(!text.includes("comment comment-"), text);
        // The change marker and every fresh id spent beside it.
        assert.deepEqual(linearRow(fixture, "ses-1", PROJECT_ID)!.delivered, {
          [`${issueId}:${bumped}`]: true,
          "comment-1": true,
          "comment-2": true,
          "comment-3": true,
          "comment-4": true,
          "comment-5": true,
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
test("a stamp write that reports failure after applying owes its mail, and the next pass delivers it once", async () => {
  const state = lnState();
  const issueId = "9f1b2c3d-0000-4000-8000-000000000abc";
  state.issues = [mkIssue({ id: issueId })];
  const ln = await startLinear(state);
  const forgejo = await startForgejoFake();
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    const realUpdate = fixture.ctx.session.update;
    let failOn = 0;
    let updateCalls = 0;
    // The apply-then-throw shape: the write lands on the host's record
    // and only then reports failure — patchStamps answers false while
    // the marker it wrote is already spent.
    fixture.ctx.session.update = async (input: {
      sessionID: string;
      metadata: Record<string, unknown>;
    }) => {
      updateCalls += 1;
      if (updateCalls === failOn) {
        await realUpdate(input);
        throw new Error("stamp write exploded");
      }
      return realUpdate(input);
    };
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: LN_TOKEN,
      url: ln.url,
      projects: [{ project: PROJECT_ID, wake: "ses-1" }],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      // The writes: the ensure's create, then the settle's mark. The
      // mark is the one that applies and then reports failure.
      failOn = 2;
      const cleanup = await boot(fixture);
      try {
        await waitFor(() => issueCalls(state).length > 0);
        await settle(20);
        // The change lands; the settle's mark write applies then
        // reports failed — the marker is spent, the mail is owed, and
        // nothing is delivered this pass.
        const now = new Date().toISOString();
        state.issues = state.issues.map((issue) => ({
          ...issue,
          updatedAt: now,
        }));
        await waitFor(() => {
          const row = linearRow(fixture, "ses-1", PROJECT_ID);
          return !!row && !!(row.delivered ?? {})[`${issueId}:${now}`];
        });
        // The next pass finds the spent marker under a failed write and
        // delivers the owed mail — once. (The failed pass and the
        // recovery pass can interleave with this wait, so the proof is
        // the mail's single arrival over three writes: the ensure, the
        // settle that applied then reported failure, and the recovery.)
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(updateCalls >= 3, `update calls: ${updateCalls}`);
        assert.ok(
          fixture.mails[0].text.includes("PRJ-475 — changed"),
          fixture.mails[0].text,
        );
        await settle(60);
        assert.equal(fixture.mails.length, 1, "no double wake");
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await ln.close();
    await forgejo.close();
  }
});
test("a gone wake target is said once, reads nothing, and stamps nothing", async () => {
  const state = lnState();
  state.issues = [mkIssue({ updatedAt: new Date().toISOString() })];
  const ln = await startLinear(state);
  const forgejo = await startForgejoFake();
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    // No session at all: the wake target is not a live session.
    const fixture = fakeContext([]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: LN_TOKEN,
      url: ln.url,
      projects: [{ project: PROJECT_ID, wake: "ses-gone" }],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await waitFor(() =>
          logged.some((line) =>
            line.includes(
              "the linear wake target ses-gone for project " +
                `${PROJECT_ID} is not a live session; nothing is delivered to it while it is gone`,
            ),
          ),
        );
        await settle(60);
        // Said once per state change, not once per pass.
        const goneLines = logged.filter((line) =>
          line.includes("is not a live session"),
        );
        assert.equal(goneLines.length, 1);
        // The pass read nothing and stamped nothing: the claims row
        // never existed anywhere.
        assert.equal(issueCalls(state).length, 0);
        assert.equal(fixture.mails.length, 0);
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
test("a page that claims more without a cursor to walk with keeps its pass and holds its window", async () => {
  const state = lnState();
  state.pageSize = 1;
  state.noEndCursor = true;
  state.issues = [
    mkIssue({ identifier: "PRJ-1", updatedAt: new Date().toISOString() }),
    mkIssue({
      id: "9f1b2c3d-0000-4000-8000-000000000002",
      identifier: "PRJ-2",
      updatedAt: new Date().toISOString(),
    }),
  ];
  const ln = await startLinear(state);
  const forgejo = await startForgejoFake();
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    const bootAt = Date.now();
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: LN_TOKEN,
      url: ln.url,
      projects: [{ project: PROJECT_ID, wake: "ses-1" }],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        // The issues carry post-registration stamps only after the
        // watch registers (the walk's first pass may predate them).
        await waitFor(() => issueCalls(state).length > 0);
        await settle(20);
        const now = new Date().toISOString();
        state.issues = state.issues.map((issue) => ({
          ...issue,
          updatedAt: now,
        }));
        await waitFor(() =>
          logged.some((line) =>
            line.includes("the issues answer did not parse as an issues page"),
          ),
        );
        await settle(60);
        assert.equal(fixture.mails.length, 0);
        assert.deepEqual(
          linearRow(fixture, "ses-1", PROJECT_ID)!.delivered,
          {},
        );
        const registered = Date.parse(
          linearRow(fixture, "ses-1", PROJECT_ID)!.since!,
        );
        assert.ok(
          Math.abs(registered - bootAt) < 5_000,
          `the cursor holds: ${registered}`,
        );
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
test("a node the boundary cannot name holds the window, and the set it did name still wakes", async () => {
  const state = lnState();
  state.dropOne = true;
  state.issues = [
    mkIssue({ identifier: "PRJ-BROKEN", updatedAt: new Date().toISOString() }),
    mkIssue({
      id: "9f1b2c3d-0000-4000-8000-000000000002",
      identifier: "PRJ-GOOD",
      updatedAt: new Date().toISOString(),
    }),
  ];
  const ln = await startLinear(state);
  const forgejo = await startForgejoFake();
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const fixture = fakeContext([{ id: "ses-1", metadata: {} }]);
    const bootAt = Date.now();
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: LN_TOKEN,
      url: ln.url,
      projects: [{ project: PROJECT_ID, wake: "ses-1" }],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await waitFor(() => issueCalls(state).length > 0);
        await settle(20);
        const now = new Date().toISOString();
        state.issues = state.issues.map((issue) => ({
          ...issue,
          updatedAt: now,
        }));
        // The named node wakes; the window holds for the drop, said on
        // its line.
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("PRJ-GOOD"));
        await waitFor(() =>
          logged.some((line) =>
            line.includes("left 1 nodes it could not name"),
          ),
        );
        const registered = Date.parse(
          linearRow(fixture, "ses-1", PROJECT_ID)!.since!,
        );
        assert.ok(
          Math.abs(registered - bootAt) < 5_000,
          `the cursor holds: ${registered}`,
        );
        await settle(60);
        assert.equal(fixture.mails.length, 1);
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
test("a claims row whose cursor does not parse keeps its pass, said once, and heals when the cursor is repaired", async () => {
  const state = lnState();
  state.issues = [mkIssue({})];
  const ln = await startLinear(state);
  const forgejo = await startForgejoFake();
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const fixture = fakeContext([
      {
        id: "ses-1",
        metadata: {
          chancery: {
            watches: [
              {
                id: `lin-${PROJECT_ID}`,
                session: "ses-1",
                kind: "linear",
                ref: PROJECT_ID,
                since: "not-a-date",
                delivered: {},
                markedAt: {},
              },
            ],
          },
        },
      },
    ]);
    fixture.ctx.options = optionsWith(forgejo.url, {
      token: LN_TOKEN,
      url: ln.url,
      projects: [{ project: PROJECT_ID, wake: "ses-1" }],
    });
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        // The fault is named, once, and the pass reads nothing.
        await waitFor(() =>
          logged.some((line) => line.includes("does not parse as a timestamp")),
        );
        await settle(60);
        const faultLines = logged.filter((line) =>
          line.includes("does not parse as a timestamp"),
        );
        assert.equal(faultLines.length, 1, logged.join("\n"));
        assert.equal(issueCalls(state).length, 0);
        assert.equal(fixture.mails.length, 0);

        // The cursor is repaired: the pass reads again. The fixture's
        // change predates the repaired-by-hand cursor, so nothing
        // wakes — but the read is live.
        const healed = new Date().toISOString();
        const row = (
          fixture.sessions.get("ses-1")!.metadata as Record<string, any>
        ).chancery.watches.find((r: any) => r.kind === "linear");
        row.since = healed;
        await waitFor(() => issueCalls(state).length > 0);
        await settle(60);
        assert.equal(fixture.mails.length, 0);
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
test("a claims row without a cursor re-bases to the read moment, said on its line, and the re-base persists", async () => {
  const state = lnState();
  state.issues = [mkIssue({})];
  const ln = await startLinear(state);
  const forgejo = await startForgejoFake();
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const fixture = fakeContext([
      {
        id: "ses-1",
        metadata: {
          chancery: {
            watches: [
              {
                id: `lin-${PROJECT_ID}`,
                session: "ses-1",
                kind: "linear",
                ref: PROJECT_ID,
                delivered: {},
                markedAt: {},
              },
            ],
          },
        },
      },
    ]);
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
            line.includes("carries no cursor; it re-bases to the read moment"),
          ),
        );
        // The re-base persisted on the stamp: the row now carries a
        // readable cursor at the re-base moment.
        await waitFor(() => {
          const row = linearRow(fixture, "ses-1", PROJECT_ID);
          return !!row && Number.isFinite(Date.parse(row.since ?? ""));
        });
        // The read is live again; the fixture's change predates the
        // re-base, so nothing wakes — the policy's documented cost.
        await waitFor(() => issueCalls(state).length > 0);
        await settle(60);
        assert.equal(fixture.mails.length, 0);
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
test("a config url carrying a query or a fragment turns the source off, said on its line", async () => {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const config = LinearSource.readConfig({
      options: {
        watcher: {
          linear: {
            token: LN_TOKEN,
            url: "https://api.example.com/graphql?key=hunter2",
            projects: [{ project: PROJECT_ID, wake: "ses-1" }],
          },
        },
      },
    });
    assert.equal(config, null);
    assert.ok(
      logged.some((line) =>
        line.includes(
          "the linear source is off: url must be the Linear api's http(s) base without a query or a fragment",
        ),
      ),
      logged.join("\n"),
    );
    // No credential reaches the line.
    for (const line of logged) {
      assert.ok(!line.includes("hunter2"), line);
    }
  } finally {
    console.error = original;
  }
});
