// The director suite's steer, worker_status, the dispatch failure narration, and the model pin.
import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../director.ts";
import {
  dispatchWorker,
  fakeContext,
  readReports,
  settleOnce,
  storedRows,
  type SessionRow,
  waitFor,
} from "./fakes.ts";

test("a turn that ends with no text still answers the director", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const dispatched = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    await fixture.emit("session.execution.succeeded", {
      sessionID: dispatched.sessionID,
    });
    await waitFor(() => fixture.mails.length === 1);
    const pulled = await readReports(fixture, "ses-director");
    assert.ok(
      pulled.reports[0].body.includes(
        "(no final text from this turn reached the report)",
      ),
    );
  } finally {
    await cleanup?.();
  }
});

test("steer re-prompts a dispatched worker and reports where mail flows", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const dispatched = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    const steer = fixture.tools.get("director_steer")!;
    const steered = JSON.parse(
      (
        await steer.execute(
          {
            sessionID: dispatched.sessionID,
            instruction: "check the worktree",
          },
          { sessionID: "ses-director" },
        )
      ).content,
    );
    assert.equal(steered.ok, true);
    assert.equal(steered.turnMail, "ses-director");
    assert.equal(fixture.prompts.at(-1)!.sessionID, dispatched.sessionID);
    assert.equal(fixture.prompts.at(-1)!.text, "check the worktree");

    // An un-stamped session still takes the waking prompt; the result says
    // no mail will flow for it.
    fixture.sessions.set("ses-handmade", {
      id: "ses-handmade",
      title: "somewhere else",
    });
    const foreign = JSON.parse(
      (
        await steer.execute(
          { sessionID: "ses-handmade", instruction: "carry on" },
          { sessionID: "ses-director" },
        )
      ).content,
    );
    assert.equal(foreign.ok, true);
    assert.equal(foreign.turnMail, null);
    assert.match(foreign.note, /no turn report/);

    // A dead target is refused at the tool, not discovered by silence.
    await assert.rejects(
      steer.execute(
        { sessionID: "ses-missing", instruction: "hello?" },
        { sessionID: "ses-director" },
      ),
      /No live session with id ses-missing/,
    );

    // An archived target is refused named too (DV-806): the host admits
    // a prompt into an archived session without a guard, so the gate
    // lives here — nothing enqueues into the closed lane.
    const promptsBefore = fixture.prompts.length;
    fixture.sessions.set("ses-archived", {
      id: "ses-archived",
      title: "closed lane",
      time: { created: 1, updated: 2, archived: 1750000000000 },
    });
    await assert.rejects(
      steer.execute(
        { sessionID: "ses-archived", instruction: "hello?" },
        { sessionID: "ses-director" },
      ),
      /Session ses-archived is archived/,
    );
    assert.equal(fixture.prompts.length, promptsBefore);
  } finally {
    await cleanup?.();
  }
});

test("worker_status reads the live session record and names the dispatch stamp", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const dispatched = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    const status = fixture.tools.get("director_worker_status")!;
    const busy = JSON.parse(
      (
        await status.execute(
          { sessionID: dispatched.sessionID },
          { sessionID: "ses-director" },
        )
      ).content,
    );
    assert.equal(busy.state, "idle");
    assert.equal(busy.watched, true);
    assert.equal(busy.dispatchedBy, "ses-director");
    assert.equal(busy.directory, "/tmp/worktree-a");

    fixture.sessions.set(dispatched.sessionID, {
      ...dispatched,
      time: { created: 1, updated: 3, busy: 100, idle: 90 },
      outcome: "succeeded",
    });
    const midTurn = JSON.parse(
      (
        await status.execute(
          { sessionID: dispatched.sessionID },
          { sessionID: "ses-director" },
        )
      ).content,
    );
    assert.equal(midTurn.state, "busy");

    fixture.sessions.set(dispatched.sessionID, {
      ...dispatched,
      time: { created: 1, updated: 3, busy: 100, idle: 110 },
      outcome: "succeeded",
    });
    const idle = JSON.parse(
      (
        await status.execute(
          { sessionID: dispatched.sessionID },
          { sessionID: "ses-director" },
        )
      ).content,
    );
    assert.equal(idle.state, "idle");
    assert.equal(idle.outcome, "succeeded");

    // The archive stamp rides the status (DV-806): a live row carries no
    // archived field, an archived one carries archived: true.
    assert.equal("archived" in idle, false);
    fixture.sessions.set(dispatched.sessionID, {
      ...dispatched,
      time: {
        created: 1,
        updated: 3,
        idle: 110,
        archived: 1750000000000,
      },
      outcome: "succeeded",
    });
    const archived = JSON.parse(
      (
        await status.execute(
          { sessionID: dispatched.sessionID },
          { sessionID: "ses-director" },
        )
      ).content,
    );
    assert.equal(archived.archived, true);

    await assert.rejects(
      status.execute(
        { sessionID: "ses-missing" },
        { sessionID: "ses-director" },
      ),
      /No live session/,
    );
  } finally {
    await cleanup?.();
  }
});

test("a fresh activation adopts stamped workers in its own location lazily, from the stamp", async () => {
  const fixture = fakeContext([], { directory: "/tmp/worktree-old" });
  // Sessions that predate this activation: no dispatch, no created event,
  // and no session.list walk, only the rows session.get serves.
  fixture.sessions.set("ses-pre-existing", {
    id: "ses-pre-existing",
    title: "old slice",
    agent: "build",
    metadata: {
      chancery: { coordinatedBy: "ses-director-reload", slice: "old slice" },
    },
    location: { directory: "/tmp/worktree-old" },
  });
  fixture.sessions.set("ses-elsewhere", {
    id: "ses-elsewhere",
    title: "other location's slice",
    metadata: { chancery: { coordinatedBy: "ses-director-other" } },
    location: { directory: "/tmp/worktree-other" },
  });
  fixture.sessions.set("ses-plain", {
    id: "ses-plain",
    title: "no stamp",
    location: { directory: "/tmp/worktree-old" },
  });
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    await fixture.emit("session.execution.succeeded", {
      sessionID: "ses-pre-existing",
    });
    await waitFor(() => fixture.mails.length === 1);
    assert.equal(fixture.mails[0].sessionID, "ses-director-reload");
    assert.ok(fixture.mails[0].text.includes("session ses-pre-existing"));

    // Another location's worker is that location's activation to deliver,
    // and a session with no stamp is nobody's child.
    await fixture.emit("session.execution.succeeded", {
      sessionID: "ses-elsewhere",
    });
    await fixture.emit("session.execution.succeeded", {
      sessionID: "ses-plain",
    });
    await settleOnce();
    await settleOnce();
    assert.equal(fixture.mails.length, 1);
  } finally {
    await cleanup?.();
  }
});

test("a deleted session stops delivering mail", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const dispatched = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    await fixture.emit("session.deleted", { sessionID: dispatched.sessionID });
    await fixture.emit("session.text.ended", {
      sessionID: dispatched.sessionID,
      text: "late text",
    });
    await fixture.emit("session.execution.succeeded", {
      sessionID: dispatched.sessionID,
    });
    await settleOnce();
    assert.equal(fixture.mails.length, 0);
    assert.equal(storedRows(fixture).length, 0);
  } finally {
    await cleanup?.();
  }
});

test("a throw inside one event handler does not stop later deliveries", async () => {
  const logs: string[] = [];
  const originalError = console.error;
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    // Installed after setup returns, inside the try the finally restores
    // from: a throw in setup strands nothing.
    console.error = (...args: unknown[]) =>
      logs.push(args.map(String).join(" "));
    const dispatched = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    const worker = dispatched.sessionID;

    // A poisoned payload makes the failed-turn handler itself blow up while
    // reading `error` off the event. Per-event isolation answers with a
    // logged failure and a pump that keeps running.
    await fixture.emit("session.execution.failed", {
      sessionID: worker,
      get error(): unknown {
        throw new Error("payload poisoned");
      },
    });
    await waitFor(() =>
      logs.some((line) => line.includes("event handler failed")),
    );
    assert.equal(fixture.mails.length, 0);

    // The pump survived the dead handler: the next turn's report lands.
    await fixture.emit("session.execution.started", { sessionID: worker });
    await fixture.emit("session.text.ended", {
      sessionID: worker,
      text: "next turn",
    });
    await fixture.emit("session.execution.succeeded", { sessionID: worker });
    await waitFor(() => fixture.mails.length === 1);
    const pulled = await readReports(fixture, "ses-director");
    assert.ok(pulled.reports[0].body.includes("next turn"));
    assert.ok(logs.some((line) => line.includes("session.execution.failed")));
  } finally {
    console.error = originalError;
    await cleanup?.();
  }
});

test("a dispatch failure names the steps it completed and any session it created", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    // The fake host answers create requests only for directories it knows;
    // anything else throws beneath the tool, which must wrap the failure
    // with what it reached.
    fixture.ctx.session.create = async (input: {
      location?: { directory: string };
    }) => {
      if (input.location?.directory !== "known-directory") {
        throw new Error("Location not found");
      }
      const row: SessionRow = {
        id: "ses-known",
        location: { directory: "known-directory" },
      };
      fixture.sessions.set(row.id, row);
      return row;
    };
    fixture.ctx.session.prompt = async (input: {
      sessionID: string;
      text?: string;
    }) => {
      if (input.sessionID === "ses-known") {
        throw new Error("prompt refused");
      }
      fixture.prompts.push({
        sessionID: input.sessionID,
        text: input.text ?? "",
      });
      return { id: "msg" };
    };
    const dispatch = fixture.tools.get("director_dispatch")!;

    await assert.rejects(
      dispatch.execute(
        { directory: "unknown-directory", brief: "brief text" },
        { sessionID: "ses-director" },
      ),
      (error: Error) => {
        assert.match(
          error.message,
          /director_dispatch failed: Location not found\. Completed steps: none\./,
        );
        assert.match(error.message, /No session was created/);
        return true;
      },
    );

    await assert.rejects(
      dispatch.execute(
        { directory: "known-directory", brief: "brief text" },
        { sessionID: "ses-director" },
      ),
      (error: Error) => {
        assert.match(error.message, /director_dispatch failed: prompt refused/);
        assert.match(
          error.message,
          /created session ses-known in known-directory \(agent build\)/,
        );
        assert.match(
          error.message,
          /The session ses-known exists and is watched/,
        );
        return true;
      },
    );
  } finally {
    await cleanup?.();
  }
});

// PRJ-523 regression. The incident's swallowed path was a script (CodeMode)
// caller reading `.sessionID` off the tool's content text: the host's
// CodeMode bridge (packages/core/src/codemode/tool.ts, resultValue) hands a
// script caller a tool's structured output only when the tool declares an
// output schema, and the raw content text otherwise — text that reads as
// object-less and made three coordinators see an "empty" dispatch. The
// reply contract this test pins: the session id arrives as a value in the
// structured half, the two halves are the same reply, every tool in the
// family makes the declaration, and a post-create failure is a named error
// carrying the stranded session id — never a silent empty.
test("the dispatch reply carries the session id as structured output, and a post-create failure is named", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const dispatch = fixture.tools.get("director_dispatch")!;
    const result = await dispatch.execute(
      { directory: "/tmp/worktree-a", brief: "do the slice work" },
      { sessionID: "ses-director" },
    );
    const structured = result.output as Record<string, unknown>;
    assert.equal(typeof structured, "object");
    assert.equal(structured.ok, true);
    assert.equal(structured.sessionID, "ses-worker-1");
    // The content text and the structured half are one reply, so a native
    // tool-call caller and a script caller read the same outcome.
    assert.deepEqual(JSON.parse(result.content), structured);
    // The declaration is what makes the structured half reach a script
    // caller; every tool in the family carries it.
    for (const tool of fixture.tools.values()) {
      assert.deepEqual(tool.output, {
        type: "object",
        additionalProperties: true,
      });
    }

    // The failing stage's leg: after the create side effect, a failure is
    // the named error with the stranded session id in it, not a resolved
    // empty.
    fixture.ctx.session.prompt = async () => {
      throw new Error("prompt refused");
    };
    await assert.rejects(
      dispatch.execute(
        { directory: "/tmp/worktree-a", brief: "do the slice work" },
        { sessionID: "ses-director" },
      ),
      (error: Error) => {
        assert.match(error.message, /director_dispatch failed: prompt refused/);
        assert.match(
          error.message,
          /created session ses-worker-2 in \/tmp\/worktree-a/,
        );
        assert.match(
          error.message,
          /The session ses-worker-2 exists and is watched/,
        );
        return true;
      },
    );
  } finally {
    await cleanup?.();
  }
});

test("a pinned dispatch switches the model between create and the waking prompt", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const result = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
      model: "example-proxy/auto/example-model",
    });
    assert.equal(result.ok, true);
    assert.equal(result.model, "example-proxy/auto/example-model");
    // The pin lands as a parsed provider/model ref, after the create+stamp
    // and before the waking prompt.
    assert.deepEqual(fixture.order, ["create", "switchModel", "prompt"]);
    assert.equal(fixture.switched[0].sessionID, result.sessionID);
    assert.deepEqual(fixture.switched[0].model, {
      providerID: "example-proxy",
      id: "auto/example-model",
    });
    // The dispatch stamp carries the pin exactly as given.
    assert.equal(
      fixture.created[0].metadata.chancery.model,
      "example-proxy/auto/example-model",
    );
  } finally {
    await cleanup?.();
  }
});

test("a malformed model pin is refused at the tool boundary, creating nothing", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const dispatch = fixture.tools.get("director_dispatch")!;
    // Empty/whitespace and no-provider-prefix inputs are refused outright;
    // the empty-variant, double-variant, and variant-in-provider cases are
    // the schema grammar's own rejects, mirrored.
    for (const model of [
      "no-separator",
      "example-proxy/",
      "/example-model",
      "example-proxy/example-model#",
      "example-proxy/example-model#high#extra",
      "llm#high/example-model",
      "",
      "   ",
    ]) {
      await assert.rejects(
        dispatch.execute(
          { directory: "/tmp/worktree-a", brief: "do the slice work", model },
          { sessionID: "ses-director" },
        ),
        (error: Error) => {
          assert.ok(error.message, "the refusal carries a message");
          assert.match(error.message, /^director_dispatch: model /);
          assert.match(error.message, /must be an opencode model reference/);
          assert.match(error.message, /may carry slashes and colons/);
          assert.match(
            error.message,
            /"example-proxy\/auto\/example-model", "kilo\/baidu\/ernie-5\.5-preview:free"/,
          );
          return true;
        },
      );
    }
    assert.equal(fixture.created.length, 0);
    assert.equal(fixture.switched.length, 0);
    assert.equal(fixture.prompts.length, 0);
  } finally {
    await cleanup?.();
  }
});

test("a failing model switch surfaces as a dispatch failure with no waking prompt", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    fixture.ctx.session.switchModel = async () => {
      throw new Error("model not available");
    };
    const dispatch = fixture.tools.get("director_dispatch")!;
    await assert.rejects(
      dispatch.execute(
        {
          directory: "/tmp/worktree-a",
          brief: "do the slice work",
          model: "example-proxy/auto/example-model",
        },
        { sessionID: "ses-director" },
      ),
      (error: Error) => {
        assert.match(
          error.message,
          /^director_dispatch failed: model not available\./,
        );
        assert.match(error.message, /created session ses-worker-1 /);
        assert.match(
          error.message,
          /The session ses-worker-1 exists and is watched/,
        );
        assert.match(
          error.message,
          /The model pin "example-proxy\/auto\/example-model" did not resolve; the waking prompt was not delivered\./,
        );
        return true;
      },
    );
    // The brief never fires on an unresolved pin — that is the accident
    // the pin exists to prevent.
    assert.equal(fixture.prompts.length, 0);
  } finally {
    await cleanup?.();
  }
});

test("a dispatch without model keeps exactly today's shape", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const result = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
    });
    assert.equal(fixture.switched.length, 0);
    assert.deepEqual(fixture.order, ["create", "prompt"]);
    // No pin anywhere: not in the result, not in the stamp.
    assert.equal("model" in result, false);
    assert.equal("model" in fixture.created[0].metadata.chancery, false);
    assert.equal(fixture.prompts[0].text, "do the slice work");
  } finally {
    await cleanup?.();
  }
});

test("a shaped model id parses cleanly: multi-slash provider chains and colon ids", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const result = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
      model: "kilo/baidu/ernie-5.5-preview:free",
    });
    assert.equal(result.ok, true);
    // Everything after the first "/" is the model id, exactly as
    // Model.Ref.parse reads it.
    assert.deepEqual(fixture.switched[0].model, {
      providerID: "kilo",
      id: "baidu/ernie-5.5-preview:free",
    });
    assert.equal(fixture.switched[0].sessionID, result.sessionID);
    assert.equal(result.model, "kilo/baidu/ernie-5.5-preview:free");
    assert.equal(
      fixture.created[0].metadata.chancery.model,
      "kilo/baidu/ernie-5.5-preview:free",
    );
  } finally {
    await cleanup?.();
  }
});

test("a variant pin parses and pins through switchModel with the variant", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const result = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
      model: "example-proxy/auto/example-model#high",
    });
    assert.equal(result.ok, true);
    assert.deepEqual(fixture.order, ["create", "switchModel", "prompt"]);
    assert.deepEqual(fixture.switched[0].model, {
      providerID: "example-proxy",
      id: "auto/example-model",
      variant: "high",
    });
    // Pin, stamp, and status all speak the full reference.
    assert.equal(result.model, "example-proxy/auto/example-model#high");
    assert.equal(
      fixture.created[0].metadata.chancery.model,
      "example-proxy/auto/example-model#high",
    );
    const status = fixture.tools.get("director_worker_status")!;
    const row = JSON.parse(
      (
        await status.execute(
          { sessionID: result.sessionID },
          { sessionID: "ses-director" },
        )
      ).content,
    );
    assert.equal(row.model, "example-proxy/auto/example-model#high");
  } finally {
    await cleanup?.();
  }
});

test("worker_status records the dispatched pin, and a re-adopted worker's pin rides the stamp", async () => {
  const fixture = fakeContext();
  const cleanup = await plugin.setup(fixture.ctx);
  try {
    const pinned = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-a",
      brief: "do the slice work",
      model: "example-proxy/auto/example-model",
    });
    const plain = await dispatchWorker(fixture, {
      directory: "/tmp/worktree-b",
      brief: "plain slice",
    });
    const status = fixture.tools.get("director_worker_status")!;
    const pinnedRow = JSON.parse(
      (
        await status.execute(
          { sessionID: pinned.sessionID },
          { sessionID: "ses-director" },
        )
      ).content,
    );
    assert.equal(pinnedRow.model, "example-proxy/auto/example-model");
    const plainRow = JSON.parse(
      (
        await status.execute(
          { sessionID: plain.sessionID },
          { sessionID: "ses-director" },
        )
      ).content,
    );
    assert.equal(plainRow.model, null);
  } finally {
    await cleanup?.();
  }

  // Re-adoption legibility: the stamp carries the pin, so a session this
  // activation never dispatched reports it even though the host row
  // carries no model.
  const reloaded = fakeContext();
  reloaded.sessions.set("ses-stamped", {
    id: "ses-stamped",
    title: "earlier slice",
    agent: "build",
    metadata: {
      chancery: {
        coordinatedBy: "ses-director",
        model: "example-proxy/auto/example-model",
      },
    },
    location: { directory: "/tmp/worktree-old" },
  });
  const reloadedClean = await plugin.setup(reloaded.ctx);
  try {
    const status = reloaded.tools.get("director_worker_status")!;
    const row = JSON.parse(
      (
        await status.execute(
          { sessionID: "ses-stamped" },
          { sessionID: "ses-director" },
        )
      ).content,
    );
    assert.equal(row.model, "example-proxy/auto/example-model");
  } finally {
    await reloadedClean?.();
  }
});

// PRJ-444: worktree lifecycle. The tools run real `git worktree` against
// real repositories, so this section seeds throwaway repos under the OS
// tmpdir — init, config, one commit on main — and drives the three tools
// through their round-trips and refusals over the same fake host the module
// suite uses above. The imports these tests need ride the file's header.
