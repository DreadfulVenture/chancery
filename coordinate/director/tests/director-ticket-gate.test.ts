// The director suite's branch-name ticket gate (PRJ-576, ported from the
// pre-decomposition suite): the contract faked at the resolver surface,
// the git legs real against throwaway repos, so the branch names the
// gate reads are git's own answers.

import assert from "node:assert/strict";
import test, { after } from "node:test";
import { existsSync, rmSync } from "node:fs";
import plugin, {
  BranchTicketId,
  branchTicketRefusal,
  TicketResolveReply,
} from "../director.ts";
import {
  captureErrorLogs,
  dispatchWorker,
  fakeContext,
  gitIn,
  removeRepoRoots,
  runTool,
  seedRepo,
  sibling,
  trackedWorktrees,
  type ToolDef,
} from "./fakes.ts";

after(() => {
  removeRepoRoots();
});

// The fakes below are the adopter shapes, not a Linear fake: a fictional
// tracker's resolver through a namespaced registration, the same
// contract through a direct MCP server's bare name, a deployment with no
// resolver injected, and a resolver whose reply is off-contract. The one
// real row the "found" fakes carry is PRJ-576's own, read live from
// Linear (this deployment's tracker) when the test was written — the
// data is real, the resolver under test is the contract.
const REAL_PRJ_576 = {
  id: "PRJ-576",
  title:
    "director: dispatch and worktree creation validate a prj-### branch name's ticket id against Linear and refuse invented ids",
};

function contractResolver(
  known: Record<string, { title?: string }>,
  options: { name?: string; reply?: unknown } = {},
  calls: string[] = [],
): ToolDef {
  return {
    name: options.name ?? "acme-tracker_ticket_resolve",
    description:
      "the deployment's injected ticket resolver (contract: ticket_resolve)",
    input: {},
    execute: async (input: any) => {
      const id = String(input?.id ?? "").toUpperCase();
      calls.push(id);
      if (options.reply !== undefined)
        return { content: "", output: options.reply };
      const row = known[id];
      if (!row) return { content: "", output: { status: "not-found" } };
      return {
        content: JSON.stringify({ status: "found", title: row.title ?? null }),
        output: { status: "found", title: row.title ?? null },
      };
    },
  };
}

test("the branch shape is a zod schema: it validates the prj-### name wherever the tracker would link it and extracts the id", () => {
  assert.deepEqual(BranchTicketId.safeParse("prj-576-slug"), {
    success: true,
    data: "PRJ-576",
  });
  assert.deepEqual(BranchTicketId.safeParse("PRJ-576-slug"), {
    success: true,
    data: "PRJ-576",
  });
  assert.deepEqual(BranchTicketId.safeParse("prj-576"), {
    success: true,
    data: "PRJ-576",
  });
  // The identifier anywhere a boundary precedes it: a tracker links
  // fix/prj-999-typo the same way it links prj-999-x.
  assert.deepEqual(BranchTicketId.safeParse("fix/prj-999-typo"), {
    success: true,
    data: "PRJ-999",
  });
  assert.deepEqual(BranchTicketId.safeParse("feat_prj-576-a"), {
    success: true,
    data: "PRJ-576",
  });
  // The tail boundary set mirrors the head's: an underscore tail binds
  // the same way a dash does.
  assert.deepEqual(BranchTicketId.safeParse("prj-576_lint"), {
    success: true,
    data: "PRJ-576",
  });
  for (const offShape of [
    "feat/x",
    "prj-slug",
    "prj-576x-slug",
    "xprj-576-slug",
  ])
    assert.equal(BranchTicketId.safeParse(offShape).success, false, offShape);
});

test("the resolver contract is zod-typed: the reply parses, extra fields ride through, and off-contract replies do not", () => {
  const found = TicketResolveReply.safeParse({
    status: "found",
    title: "the slice",
    extra: 1,
  });
  assert.equal(found.success, true);
  assert.deepEqual(found.data, { status: "found", title: "the slice" });
  const bare = TicketResolveReply.safeParse({ status: "found" });
  assert.equal(bare.success, true);
  const absent = TicketResolveReply.safeParse({ status: "not-found" });
  assert.equal(absent.success, true);
  assert.deepEqual(absent.data, { status: "not-found" });
  for (const off of [
    null,
    "found",
    {},
    { title: "no status" },
    { status: "unknown" },
  ]) {
    assert.equal(
      TicketResolveReply.safeParse(off).success,
      false,
      JSON.stringify(off),
    );
  }
});

test("the gate is the contract: a minimal host context with an injected resolver is the whole check", async () => {
  const calls: string[] = [];
  const refusal = await branchTicketRefusal(
    {
      tool: {
        list: async () =>
          [contractResolver({}, { name: "ticket_resolve" }, calls)] as never,
      },
    } as never,
    "ses-director",
    "prj-999999-invented",
  );
  assert.equal(refusal.gate, "refuse");
  assert.equal(refusal.ticket, "PRJ-999999");
  assert.match(refusal.reason, /reported as not-found/);
  assert.deepEqual(calls, ["PRJ-999999"]);
});

test("a dispatch on a prj-### branch whose ticket id does not resolve refuses named, and creates nothing", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-prj-invented");
  try {
    const calls: string[] = [];
    const fixture = fakeContext([], {
      directory: repo,
      registry: [contractResolver({}, {}, calls)],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await gitIn(repo, [
        "worktree",
        "add",
        "-b",
        "prj-999999-invented",
        path,
        "main",
      ]);
      await assert.rejects(
        dispatchWorker(fixture, {
          directory: path,
          brief: "do the slice work",
        }),
        (error: Error) => {
          assert.match(
            error.message,
            /branch "prj-999999-invented" names ticket PRJ-999999/,
          );
          assert.match(error.message, /reported as not-found/);
          assert.match(
            error.message,
            /Create the ticket or fix the branch name/,
          );
          return true;
        },
      );
      // Nothing was created and the brief never went out.
      assert.equal(fixture.created.length, 0);
      assert.equal(fixture.prompts.length, 0);
      // The lookup asked the resolver about exactly the branch's id.
      assert.deepEqual(calls, ["PRJ-999999"]);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a dispatch on a prj-### branch whose ticket id resolves proceeds, and carries the ticket", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-prj-real");
  try {
    const fixture = fakeContext([], {
      directory: repo,
      registry: [
        contractResolver({ "PRJ-576": { title: REAL_PRJ_576.title } }),
      ],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await gitIn(repo, [
        "worktree",
        "add",
        "-b",
        "prj-576-gate",
        path,
        "main",
      ]);
      const dispatch = await dispatchWorker(fixture, {
        directory: path,
        brief: "do the slice work",
      });
      assert.equal(dispatch.ok, true);
      assert.deepEqual(dispatch.ticket, {
        id: "PRJ-576",
        checked: true,
        title: REAL_PRJ_576.title,
      });
      assert.equal(fixture.created.length, 1);
      assert.equal(fixture.prompts.length, 1);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a session whose tools arrive by direct MCP, not a namespaced proxy, matches the contract by the bare name", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-prj-direct");
  try {
    const calls: string[] = [];
    const fixture = fakeContext([], {
      directory: repo,
      registry: [
        contractResolver(
          { "PRJ-576": { title: REAL_PRJ_576.title } },
          { name: "ticket_resolve" },
          calls,
        ),
      ],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await gitIn(repo, [
        "worktree",
        "add",
        "-b",
        "prj-576-direct",
        path,
        "main",
      ]);
      const dispatch = await dispatchWorker(fixture, {
        directory: path,
        brief: "do the slice work",
      });
      assert.equal(dispatch.ok, true);
      assert.deepEqual(dispatch.ticket, {
        id: "PRJ-576",
        checked: true,
        title: REAL_PRJ_576.title,
      });
      assert.deepEqual(calls, ["PRJ-576"]);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a branch with no prj-### name is ungated — the resolver is never asked", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-prj-unprefixed");
  try {
    const calls: string[] = [];
    const fixture = fakeContext([], {
      directory: repo,
      registry: [contractResolver({}, {}, calls)],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await gitIn(repo, ["worktree", "add", "-b", "feat/u", path, "main"]);
      const dispatch = await dispatchWorker(fixture, {
        directory: path,
        brief: "do the slice work",
      });
      assert.equal(dispatch.ok, true);
      assert.equal(dispatch.ticket, undefined);
      assert.deepEqual(calls, []);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a deployment with no resolver injected degrades the gate: the dispatch proceeds, named as unchecked", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-prj-degraded");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await gitIn(repo, [
        "worktree",
        "add",
        "-b",
        "prj-999999-invented",
        path,
        "main",
      ]);
      let dispatch: any;
      await captureErrorLogs(async (logs) => {
        dispatch = await dispatchWorker(fixture, {
          directory: path,
          brief: "do the slice work",
        });
        assert.match(logs.join("\n"), /no ticket resolver is injected/);
      });
      assert.equal(dispatch.ok, true);
      assert.deepEqual(dispatch.ticket, {
        id: "PRJ-999999",
        checked: false,
        note: "no ticket resolver is injected on this host",
      });
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a resolver whose reply is off-contract cannot rule on the id: the gate degrades, named as unchecked", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-prj-offcontract");
  try {
    const fixture = fakeContext([], {
      directory: repo,
      registry: [contractResolver({}, { reply: { ok: true } })],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await gitIn(repo, [
        "worktree",
        "add",
        "-b",
        "prj-576-gate",
        path,
        "main",
      ]);
      let dispatch: any;
      await captureErrorLogs(async (logs) => {
        dispatch = await dispatchWorker(fixture, {
          directory: path,
          brief: "do the slice work",
        });
        assert.match(logs.join("\n"), /the ticket resolver lookup failed/);
        assert.match(
          logs.join("\n"),
          /did not match the ticket_resolve contract/,
        );
      });
      assert.equal(dispatch.ok, true);
      assert.equal(dispatch.ticket.checked, false);
      assert.match(
        dispatch.ticket.note,
        /ticket resolver lookup failed: the injected ticket resolver's reply did not match the ticket_resolve contract/,
      );
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a resolver whose execute throws cannot rule on the id: the gate degrades, named with the fault", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-prj-throws");
  try {
    const fixture = fakeContext([], {
      directory: repo,
      registry: [
        {
          name: "acme-tracker_ticket_resolve",
          description: "a resolver whose server is unreachable",
          input: {},
          execute: async () => {
            throw new Error("the connection dropped");
          },
        },
      ],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await gitIn(repo, [
        "worktree",
        "add",
        "-b",
        "prj-576-gate",
        path,
        "main",
      ]);
      let dispatch: any;
      await captureErrorLogs(async (logs) => {
        dispatch = await dispatchWorker(fixture, {
          directory: path,
          brief: "do the slice work",
        });
        assert.match(logs.join("\n"), /the ticket resolver lookup failed/);
      });
      assert.equal(dispatch.ok, true);
      assert.equal(dispatch.ticket.checked, false);
      assert.match(
        dispatch.ticket.note,
        /ticket resolver lookup failed: the connection dropped/,
      );
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a throwing registry read reports itself, not a missing resolver", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-prj-listthrows");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      fixture.ctx.tool.list = async () => {
        throw new Error("the registry is wedged");
      };
      await gitIn(repo, [
        "worktree",
        "add",
        "-b",
        "prj-576-gate",
        path,
        "main",
      ]);
      let dispatch: any;
      await captureErrorLogs(async (logs) => {
        dispatch = await dispatchWorker(fixture, {
          directory: path,
          brief: "do the slice work",
        });
        assert.match(logs.join("\n"), /the tool registry read failed/);
      });
      assert.equal(dispatch.ok, true);
      assert.equal(dispatch.ticket.checked, false);
      assert.match(
        dispatch.ticket.note,
        /the tool registry read failed: the registry is wedged/,
      );
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a non-array registry read reports itself, not a missing resolver", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-prj-nonarray");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      fixture.ctx.tool.list = async () => "no list" as never;
      await gitIn(repo, [
        "worktree",
        "add",
        "-b",
        "prj-576-gate",
        path,
        "main",
      ]);
      let dispatch: any;
      await captureErrorLogs(async (logs) => {
        dispatch = await dispatchWorker(fixture, {
          directory: path,
          brief: "do the slice work",
        });
        assert.match(
          logs.join("\n"),
          /the tool registry read returned no list of tools/,
        );
      });
      assert.equal(dispatch.ok, true);
      assert.equal(dispatch.ticket.checked, false);
      assert.match(
        dispatch.ticket.note,
        /the tool registry read returned no list of tools/,
      );
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a host without a tool registry list reports itself, not a missing resolver", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-prj-nolist");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      fixture.ctx.tool.list = undefined;
      await gitIn(repo, [
        "worktree",
        "add",
        "-b",
        "prj-576-gate",
        path,
        "main",
      ]);
      let dispatch: any;
      await captureErrorLogs(async (logs) => {
        dispatch = await dispatchWorker(fixture, {
          directory: path,
          brief: "do the slice work",
        });
        assert.match(logs.join("\n"), /the host exposes no tool registry list/);
      });
      assert.equal(dispatch.ok, true);
      assert.equal(dispatch.ticket.checked, false);
      assert.match(
        dispatch.ticket.note,
        /the host exposes no tool registry list, so no resolver can be looked up/,
      );
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an unserializable reply degrades on the contract parse, not on the shape summary's stringify", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-prj-circular");
  try {
    const circular: Record<string, unknown> = { status: "bogus" };
    circular.self = circular;
    const fixture = fakeContext([], {
      directory: repo,
      registry: [contractResolver({}, { reply: circular })],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await gitIn(repo, [
        "worktree",
        "add",
        "-b",
        "prj-576-gate",
        path,
        "main",
      ]);
      let dispatch: any;
      await captureErrorLogs(async (logs) => {
        dispatch = await dispatchWorker(fixture, {
          directory: path,
          brief: "do the slice work",
        });
        assert.match(logs.join("\n"), /the ticket resolver lookup failed/);
      });
      assert.equal(dispatch.ok, true);
      assert.equal(dispatch.ticket.checked, false);
      assert.match(
        dispatch.ticket.note,
        /did not match the ticket_resolve contract: <unserializable reply>/,
      );
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an unreadable worktree's branch read reports itself, then the dispatch proceeds ungated", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-prj-norepo");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      // A directory with no git repository carries no readable HEAD:
      // the gate names the failed read and passes, the base validation
      // refusing these only when a base was given.
      let dispatch: any;
      await captureErrorLogs(async (logs) => {
        dispatch = await dispatchWorker(fixture, {
          directory: path,
          brief: "do the slice work",
        });
        assert.match(
          logs.join("\n"),
          /the dispatch's branch read for .* failed .*no branch to gate/,
        );
      });
      assert.equal(dispatch.ok, true);
      assert.equal(dispatch.ticket, undefined);
      assert.equal(fixture.created.length, 1);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("worktree_add refuses a prj-### branch name whose ticket id does not resolve, and creates nothing", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-prj-add-invented");
  try {
    const fixture = fakeContext([], {
      directory: repo,
      registry: [contractResolver({})],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await assert.rejects(
        runTool(fixture, "worktree_add", {
          path,
          branch: "prj-999999-invented",
          base: "main",
        }),
        (error: Error) => {
          assert.match(
            error.message,
            /worktree_add: branch "prj-999999-invented" names ticket PRJ-999999/,
          );
          assert.match(error.message, /reported as not-found/);
          return true;
        },
      );
      assert.equal(existsSync(path), false);
      assert.deepEqual(trackedWorktrees(fixture), []);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("worktree_add with a prj-### branch name whose ticket id resolves proceeds", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-prj-add-real");
  try {
    const fixture = fakeContext([], {
      directory: repo,
      registry: [
        contractResolver({ "PRJ-576": { title: REAL_PRJ_576.title } }),
      ],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      const added = await runTool(fixture, "worktree_add", {
        path,
        branch: "prj-576-gate",
        base: "main",
      });
      assert.equal(added.ok, true);
      assert.deepEqual(added.ticket, {
        id: "PRJ-576",
        checked: true,
        title: REAL_PRJ_576.title,
      });
      assert.equal(existsSync(path), true);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("worktree_add gates an invented id the tracker would link mid-branch", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-prj-midbranch");
  try {
    const fixture = fakeContext([], {
      directory: repo,
      registry: [contractResolver({})],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await assert.rejects(
        runTool(fixture, "worktree_add", {
          path,
          branch: "fix/prj-999999-typo",
          base: "main",
        }),
        (error: Error) => {
          assert.match(
            error.message,
            /branch "fix\/prj-999999-typo" names ticket PRJ-999999/,
          );
          assert.match(error.message, /reported as not-found/);
          return true;
        },
      );
      assert.equal(existsSync(path), false);
      assert.deepEqual(trackedWorktrees(fixture), []);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
