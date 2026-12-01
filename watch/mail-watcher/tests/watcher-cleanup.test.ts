// The watcher suite's cleanup scenarios, split from the mail-watcher
// suite (PRJ-582).

import test from "node:test";
import assert from "node:assert/strict";
import {
  NAMED,
  boot,
  fakeContext,
  forgejoState,
  gated,
  makeRun,
  routeCount,
  settle,
  stampedWatches,
  startForgejo,
  tool,
  waitFor,
  withEnv,
} from "./watcher-suite.ts";
test("a failing job beyond the read cap keeps its log tail out of the mail, and the cut is said", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const jobs = Array.from({ length: 1005 }, (_, index) => ({
      id: 120000 + index,
      name: `job-${index}`,
      status: "success",
    }));
    state.runs.set(18199, makeRun({ id: 18199, status: "success" }));
    state.jobs.set(18199, jobs);
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "run", repo: "acme/widgets", ref: "18199" },
          { sessionID: "ses-1" },
        );
        await waitFor(() => fixture.mails.length === 1);
        assert.equal(routeCount(state, /\/jobs$/), 1);
        assert.ok(
          logged.some((line) =>
            line.includes(
              "run 18199 of acme/widgets lists 1005 jobs; its verdict reads the first 1000",
            ),
          ),
          logged.join("\n"),
        );
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    console.error = original;
    await forgejo.close();
  }
});
test("a missing run answers as a 404; the watch waits and delivers once the run exists", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "run", repo: "acme/widgets", ref: "18197" },
          { sessionID: "ses-1" },
        );
        await waitFor(() => routeCount(state, /\/actions\/runs\/18197$/) > 0);
        await settle(30);
        assert.equal(fixture.mails.length, 0, "a missing run delivers nothing");
        assert.equal(stampedWatches(fixture, "ses-1").length, 1);

        state.runs.set(18197, makeRun({ id: 18197, status: "success" }));
        await waitFor(() => fixture.mails.length === 1);
        assert.ok(fixture.mails[0].text.includes("run 18197 (#62) — success"));
      } finally {
        await cleanup?.();
      }
    });
  } finally {
    await forgejo.close();
  }
});
test("Forgejo's own error text never carries the token, and the log's route names no credential", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    // An outage whose body echoes a secret-looking string: the watcher's
    // failures name the route and the status only.
    state.echo = " (upstream hunter2)";
    state.outage = true;
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "run", repo: "acme/widgets", ref: "18197" },
          { sessionID: "ses-1" },
        );
        await waitFor(() =>
          logged.some(
            (line) =>
              line.includes("watch 0x poll failed") ||
              line.includes("poll failed"),
          ),
        );
        await settle(20);
      } finally {
        await cleanup?.();
      }
    });
    const failure = logged.find((line) => line.includes("poll failed"))!;
    assert.ok(
      failure.includes("GET /repos/acme/widgets/actions/runs/18197"),
      failure,
    );
    assert.ok(!failure.includes("forgejo-token"), failure);
    assert.ok(!failure.includes("hunter2"), failure);
  } finally {
    console.error = original;
    await forgejo.close();
  }
});
test("cleanup waits for a poll pass in flight, and a pass that outlasts the wait writes nothing after", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    state.runs.set(18197, makeRun({ id: 18197, status: "success" }));
    const run = async (openAfterMs: number | null) => {
      const fixture = fakeContext(
        [{ id: "ses-1", metadata: {} }],
        NAMED(forgejo.url),
      );
      let writes = 0;
      const update = fixture.ctx.session.update;
      fixture.ctx.session.update = async (input: any) => {
        writes += 1;
        return update(input);
      };
      const read = gated();
      let after = { writes: 0, mails: 0 };
      await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
        const cleanup = await boot(fixture);
        state.gates.set("/actions/runs/18197", read.gate);
        const reads = state.calls.length;
        await tool(fixture, "watcher_register").execute(
          { kind: "run", repo: "acme/widgets", ref: "18197" },
          { sessionID: "ses-1" },
        );
        const registered = writes;
        await waitFor(() =>
          state.calls
            .slice(reads)
            .some((call) => call.path.endsWith("/actions/runs/18197")),
        );
        if (openAfterMs !== null) setTimeout(read.open, openAfterMs);
        await cleanup?.();
        after = { writes: writes - registered, mails: fixture.mails.length };
      });
      read.open();
      state.gates.delete("/actions/runs/18197");
      await settle(40);
      return { after, end: { writes, mails: fixture.mails.length }, fixture };
    };

    // The pass finishes inside the wait: its verdict lands before cleanup
    // resolves.
    const quick = await run(30);
    assert.deepEqual(quick.after, { writes: 1, mails: 1 });
    assert.equal(quick.end.mails, 1);

    // The pass outlasts the wait: nothing lands once cleanup has resolved.
    const slow = await run(null);
    assert.deepEqual(slow.after, { writes: 0, mails: 0 });
    assert.equal(slow.end.mails, 0, JSON.stringify({ slow, logged }));
    assert.equal(slow.end.writes, slow.after.writes + 1);
  } finally {
    console.error = original;
    await forgejo.close();
  }
});
test("a stamp write in flight at cleanup still sends its verdict's mail", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.runs.set(18201, makeRun({ id: 18201, status: "failure" }));
    state.jobs.set(18201, [{ id: 140001, name: "test", status: "failure" }]);
    state.logs.set(140001, "the failing line");
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      await tool(fixture, "watcher_register").execute(
        { kind: "run", repo: "acme/widgets", ref: "18201" },
        { sessionID: "ses-1" },
      );
      // The verdict's stamp write is held past cleanup's wait.
      const write = gated();
      let entered = false;
      const update = fixture.ctx.session.update;
      fixture.ctx.session.update = async (input: any) => {
        entered = true;
        await write.gate;
        return update(input);
      };
      try {
        await waitFor(() => entered);
      } finally {
        await cleanup?.();
      }
      assert.equal(fixture.mails.length, 0);
      write.open();
      await waitFor(() => fixture.mails.length === 1);
    });
    // The detail was read before the stamp, so the mail carries it.
    assert.ok(fixture.mails[0].text.includes("the failing line"));
    assert.deepEqual(stampedWatches(fixture, "ses-1")[0].delivered, {
      18201: true,
    });
  } finally {
    await forgejo.close();
  }
});
test("a verdict read still in flight at cleanup writes no stamp, leaving it for the next load", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.runs.set(18202, makeRun({ id: 18202, status: "failure" }));
    state.jobs.set(18202, [{ id: 140002, name: "test", status: "failure" }]);
    state.logs.set(140002, "the failing line");
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    const log = gated();
    // The debug line the stopped pass leaves is the signal it finished.
    const logged: string[] = [];
    const original = console.error;
    const level = process.env.MEMORY_SPAN_LOG;
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    process.env.MEMORY_SPAN_LOG = "debug";
    try {
      await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
        const cleanup = await boot(fixture);
        state.gates.set("/logs", log.gate);
        await tool(fixture, "watcher_register").execute(
          { kind: "run", repo: "acme/widgets", ref: "18202" },
          { sessionID: "ses-1" },
        );
        try {
          await waitFor(() => state.held.includes("/logs"));
        } finally {
          await cleanup?.();
        }
      });
      log.open();
      await waitFor(() =>
        logged.some((line) => /verdict\.unstamped id=\S+ run=18202/.test(line)),
      );
    } finally {
      console.error = original;
      if (level === undefined) delete process.env.MEMORY_SPAN_LOG;
      else process.env.MEMORY_SPAN_LOG = level;
    }
    assert.ok(routeCount(state, /\/logs$/) > 0);
    assert.equal(fixture.mails.length, 0);
    const delivered = stampedWatches(fixture, "ses-1")[0].delivered ?? {};
    assert.deepEqual(Object.keys(delivered), []);
  } finally {
    await forgejo.close();
  }
});
test("a stamp an old instance writes after a new one adopted keeps the verdict to one mail", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  try {
    state.runs.set(18203, makeRun({ id: 18203, status: "success" }));
    const listRows: SessionRow[] = [{ id: "ses-1", metadata: {} }];
    const fixture = fakeContext(listRows, NAMED(forgejo.url));
    const update = fixture.ctx.session.update;
    let writes = 0;
    const logged: string[] = [];
    const original = console.error;
    const level = process.env.MEMORY_SPAN_LOG;
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    process.env.MEMORY_SPAN_LOG = "debug";
    try {
      await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
        // The old instance registers, then its verdict's stamp write is
        // held past its cleanup.
        const oldCleanup = await boot(fixture);
        await tool(fixture, "watcher_register").execute(
          { kind: "run", repo: "acme/widgets", ref: "18203" },
          { sessionID: "ses-1" },
        );
        const write = gated();
        let entered = false;
        fixture.ctx.session.update = async (input: any) => {
          writes += 1;
          if (!entered) {
            entered = true;
            await write.gate;
          }
          return update(input);
        };
        try {
          await waitFor(() => entered);
        } finally {
          await oldCleanup?.();
        }

        // The new instance adopts the stamp as it reads before that write
        // lands, and its first run read is held.
        listRows[0].metadata = structuredClone(
          fixture.sessions.get("ses-1")!.metadata,
        );
        const read = gated();
        state.gates.set("/actions/runs/18203", read.gate);
        const newCleanup = await boot(fixture);
        try {
          await waitFor(() => state.held.includes("/actions/runs/18203"));

          // The old write lands and the old instance mails.
          write.open();
          await waitFor(() => fixture.mails.length === 1);

          read.open();
          state.gates.delete("/actions/runs/18203");
          const before = routeCount(state, /\/actions\/runs\/18203$/);
          await waitFor(
            () => routeCount(state, /\/actions\/runs\/18203$/) >= before + 3,
          );
        } finally {
          await newCleanup?.();
        }
      });
    } finally {
      console.error = original;
      if (level === undefined) delete process.env.MEMORY_SPAN_LOG;
      else process.env.MEMORY_SPAN_LOG = level;
    }
    assert.equal(fixture.mails.length, 1);
    // The old instance's stamp write is the only verdict write.
    assert.equal(writes, 1);
    // The new instance found the marker in the fresh stamp.
    assert.ok(
      logged.some((line) => /verdict\.already id=\S+ run=18203/.test(line)),
      logged.join("\n"),
    );
    assert.deepEqual(stampedWatches(fixture, "ses-1")[0].delivered, {
      18203: true,
    });
  } finally {
    await forgejo.close();
  }
});
test("a stamp write that throws after it was applied still mails the verdict once", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  const original = console.error;
  console.error = () => {};
  try {
    state.runs.set(18204, makeRun({ id: 18204, status: "success" }));
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      NAMED(forgejo.url),
    );
    const update = fixture.ctx.session.update;
    let writes = 0;
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      try {
        await tool(fixture, "watcher_register").execute(
          { kind: "run", repo: "acme/widgets", ref: "18204" },
          { sessionID: "ses-1" },
        );
        fixture.ctx.session.update = async (input: any) => {
          writes += 1;
          const result = await update(input);
          if (writes === 1) throw new Error("the response was lost");
          return result;
        };
        await waitFor(() => fixture.mails.length === 1);
        const before = state.calls.length;
        await waitFor(() => state.calls.length >= before + 3);
      } finally {
        await cleanup?.();
      }
    });
    assert.equal(fixture.mails.length, 1);
    assert.deepEqual(stampedWatches(fixture, "ses-1")[0].delivered, {
      18204: true,
    });
  } finally {
    console.error = original;
    await forgejo.close();
  }
});
test("a registration dispose that throws still lets cleanup finish its steps", async () => {
  const state = forgejoState();
  const forgejo = await startForgejo(state);
  const original = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    const fixture = fakeContext([], NAMED(forgejo.url));
    fixture.ctx.tool.transform = async (fn: any) => {
      fn({ add: () => {} });
      return {
        dispose: () => {
          throw new Error("dispose broke");
        },
      };
    };
    await withEnv({ WATCHER_POLL_SECONDS: "0.05" }, async () => {
      const cleanup = await boot(fixture);
      await settle(30);
      await cleanup?.();
    });
    assert.ok(
      logged.some((line) =>
        line.includes(
          "cleanup: tool registration failed: Error: dispose broke",
        ),
      ),
      logged.join("\n"),
    );
    assert.ok(
      logged.every((line) => !line.includes("cleanup: projection failed")),
      logged.join("\n"),
    );
  } finally {
    console.error = original;
    await forgejo.close();
  }
});
