// The director suite's branch-name ticket gate (DV-576, redesigned in
// DV-607): the contract faked at the surface, the git legs real against
// throwaway repos, so the branch names the gate reads are git's own
// answers.

import assert from "node:assert/strict";
import test, { after } from "node:test";
import { existsSync, rmSync } from "node:fs";
import plugin, {
  branchTicketRefusal,
  TicketResolveInput,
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

// The fakes below are deployment-provided surfaces, not one tracker's
// fake: a Jira-style deployment's surface whose convention binds
// WEB-<digits> branch names, and a Linear deployment of another team's
// whose convention binds ENG-<digits>, both answering the gate's one
// contract (namespaced and bare registrations both). Each surface
// carries its own branch convention — the boundary regex is that
// deployment's, not the director's — and the gate under test reads only
// the reply.
const WEB_BOUNDARY = /(?:^|(?<=[/_-]))web-(\d+)(?=[-_/]|$)/i;
const ENG_BOUNDARY = /(?:^|(?<=[/_-]))eng-(\d+)(?=[-_/]|$)/i;

function conventionSurface(
  tag: "web" | "eng",
  known: Record<string, { title?: string }>,
  options: { name?: string; reply?: unknown } = {},
  calls: string[] = [],
): ToolDef {
  const prefix = tag === "web" ? "WEB" : "ENG";
  return {
    name: options.name ?? `acme-${tag}_ticket_resolve`,
    description: "the deployment's ticket surface (contract: ticket_resolve)",
    input: {},
    execute: async (input: any) => {
      const branch = String(input?.branch ?? "");
      calls.push(branch);
      if (options.reply !== undefined)
        return { content: "", output: options.reply };
      const digits = (tag === "web" ? WEB_BOUNDARY : ENG_BOUNDARY).exec(
        branch,
      )?.[1];
      if (digits === undefined)
        return { content: "", output: { status: "no-ticket" } };
      const id = `${prefix}-${digits}`;
      const row = known[id];
      if (!row) return { content: "", output: { status: "not-found", id } };
      return {
        content: JSON.stringify({
          status: "found",
          id,
          title: row.title ?? null,
        }),
        output: { status: "found", id, title: row.title ?? null },
      };
    },
  };
}

const WEB_456 = {
  title: "director: dispatch refuses invented ticket ids in branch names",
};

test("the contract's input is the branch name and the reply names what the convention ruled", () => {
  assert.deepEqual(
    TicketResolveInput.safeParse({ branch: "jody/eng-123-slug" }),
    {
      success: true,
      data: { branch: "jody/eng-123-slug" },
    },
  );
  for (const offInput of [
    {},
    { id: "ENG-123" },
    { branch: "" },
    { branch: "eng-123", extra: 1 },
    { branch: 42 },
    undefined,
  ])
    assert.equal(
      TicketResolveInput.safeParse(offInput as never).success,
      false,
      JSON.stringify(offInput),
    );
  const found = TicketResolveReply.safeParse({
    status: "found",
    id: "ENG-123",
    title: "the slice",
    extra: 1,
  });
  assert.equal(found.success, true);
  assert.deepEqual(found.data, {
    status: "found",
    id: "ENG-123",
    title: "the slice",
  });
  assert.equal(
    TicketResolveReply.safeParse({ status: "found", id: "ENG-123" }).success,
    true,
  );
  assert.equal(
    TicketResolveReply.safeParse({
      status: "found",
      id: "ENG-123",
      title: null,
    }).success,
    true,
  );
  const absent = TicketResolveReply.safeParse({
    status: "not-found",
    id: "WEB-456",
  });
  assert.equal(absent.success, true);
  assert.deepEqual(absent.data, { status: "not-found", id: "WEB-456" });
  assert.equal(
    TicketResolveReply.safeParse({ status: "no-ticket" }).success,
    true,
  );
  for (const off of [
    null,
    "found",
    {},
    { title: "no status" },
    { status: "unknown" },
    { status: "found", title: "no id" },
    { status: "found", id: "" },
    { status: "not-found" },
  ])
    assert.equal(
      TicketResolveReply.safeParse(off as never).success,
      false,
      JSON.stringify(off),
    );
});

test("the gate is the contract: a minimal host context with a wired surface is the whole check", async () => {
  const calls: string[] = [];
  const refusal = await branchTicketRefusal(
    {
      tool: {
        list: async () =>
          [
            conventionSurface("web", {}, { name: "ticket_resolve" }, calls),
          ] as never,
      },
    } as never,
    "ses-director",
    "web-999999-invented",
  );
  assert.equal(refusal.gate, "refuse");
  assert.equal(refusal.ticket, "WEB-999999");
  assert.match(refusal.reason, /reported as not-found/);
  // The gate handed the whole branch name over; the id in the refusal is
  // the surface's own extraction.
  assert.deepEqual(calls, ["web-999999-invented"]);
});

test("a dispatch on a branch binding an id the surface rules out refuses named, and creates nothing", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-web-invented");
  try {
    const calls: string[] = [];
    const fixture = fakeContext([], {
      directory: repo,
      registry: [conventionSurface("web", {}, {}, calls)],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await gitIn(repo, [
        "worktree",
        "add",
        "-b",
        "web-999999-invented",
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
            /branch "web-999999-invented" names ticket WEB-999999/,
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
      // The lookup asked the surface about exactly the branch name.
      assert.deepEqual(calls, ["web-999999-invented"]);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a dispatch on a branch whose bound id resolves proceeds, and carries the ticket", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-web-real");
  try {
    const fixture = fakeContext([], {
      directory: repo,
      registry: [conventionSurface("web", { "WEB-456": WEB_456 })],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await gitIn(repo, [
        "worktree",
        "add",
        "-b",
        "web-456-gate",
        path,
        "main",
      ]);
      const dispatch = await dispatchWorker(fixture, {
        directory: path,
        brief: "do the slice work",
      });
      assert.equal(dispatch.ok, true);
      assert.deepEqual(dispatch.ticket, {
        id: "WEB-456",
        checked: true,
        title: WEB_456.title,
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

test("a second convention through a bare-name registration: the same gate binds ENG ids", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-eng-direct");
  try {
    const calls: string[] = [];
    const fixture = fakeContext([], {
      directory: repo,
      registry: [
        conventionSurface(
          "eng",
          { "ENG-123": { title: "the other team's live slice" } },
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
        "eng-123-direct",
        path,
        "main",
      ]);
      const dispatch = await dispatchWorker(fixture, {
        directory: path,
        brief: "do the slice work",
      });
      assert.equal(dispatch.ok, true);
      assert.deepEqual(dispatch.ticket, {
        id: "ENG-123",
        checked: true,
        title: "the other team's live slice",
      });
      assert.deepEqual(calls, ["eng-123-direct"]);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a branch binding no ticket under the wired convention stays ungated, silently", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-no-binding");
  try {
    const calls: string[] = [];
    const fixture = fakeContext([], {
      directory: repo,
      registry: [conventionSurface("web", {}, {}, calls)],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await gitIn(repo, ["worktree", "add", "-b", "feat/u", path, "main"]);
      let dispatch: any;
      await captureErrorLogs(async (logs) => {
        dispatch = await dispatchWorker(fixture, {
          directory: path,
          brief: "do the slice work",
        });
        // The surface was consulted, ruled no-ticket, and the gate
        // passed silently: no named-skip line on a definitive ruling.
        assert.doesNotMatch(logs.join("\n"), /ticket resolver|is ungated/);
      });
      assert.equal(dispatch.ok, true);
      assert.equal(dispatch.ticket, undefined);
      assert.deepEqual(calls, ["feat/u"]);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a deployment with no resolver wired: the gate does not fire, and the skip names it", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-no-surface");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await gitIn(repo, ["worktree", "add", "-b", "feat/u", path, "main"]);
      let dispatch: any;
      await captureErrorLogs(async (logs) => {
        dispatch = await dispatchWorker(fixture, {
          directory: path,
          brief: "do the slice work",
        });
        assert.match(
          logs.join("\n"),
          /feat\/u" is ungated: no ticket resolver is wired/,
        );
      });
      assert.equal(dispatch.ok, true);
      // A consult that could not rule logs its degrade and carries no
      // ticket record.
      assert.equal(dispatch.ticket, undefined);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a resolver whose reply is off-contract cannot rule on the branch: the gate degrades, named with the surface", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-web-offcontract");
  try {
    const fixture = fakeContext([], {
      directory: repo,
      registry: [conventionSurface("web", {}, { reply: { ok: true } })],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await gitIn(repo, [
        "worktree",
        "add",
        "-b",
        "web-456-gate",
        path,
        "main",
      ]);
      let dispatch: any;
      await captureErrorLogs(async (logs) => {
        dispatch = await dispatchWorker(fixture, {
          directory: path,
          brief: "do the slice work",
        });
        // The skip names the consulted surface, not just the fault.
        assert.match(logs.join("\n"), /acme-web_ticket_resolve/);
        assert.match(
          logs.join("\n"),
          /the ticket resolver's reply did not match the ticket_resolve contract/,
        );
      });
      assert.equal(dispatch.ok, true);
      assert.equal(dispatch.ticket, undefined);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a resolver whose execute throws cannot rule on the branch: the gate degrades, named with the fault", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-web-throws");
  try {
    const fixture = fakeContext([], {
      directory: repo,
      registry: [
        {
          name: "acme-web_ticket_resolve",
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
        "web-456-gate",
        path,
        "main",
      ]);
      let dispatch: any;
      await captureErrorLogs(async (logs) => {
        dispatch = await dispatchWorker(fixture, {
          directory: path,
          brief: "do the slice work",
        });
        assert.match(logs.join("\n"), /the connection dropped/);
      });
      assert.equal(dispatch.ok, true);
      assert.equal(dispatch.ticket, undefined);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a throwing registry read reports itself, not a missing resolver", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-web-listthrows");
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
        "web-456-gate",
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
      assert.equal(dispatch.ticket, undefined);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a non-array registry read reports itself, not a missing resolver", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-web-nonarray");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      fixture.ctx.tool.list = async () => "no list" as never;
      await gitIn(repo, [
        "worktree",
        "add",
        "-b",
        "web-456-gate",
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
      assert.equal(dispatch.ticket, undefined);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a host without a tool registry list reports itself, not a missing resolver", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-web-nolist");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      fixture.ctx.tool.list = undefined;
      await gitIn(repo, [
        "worktree",
        "add",
        "-b",
        "web-456-gate",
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
      assert.equal(dispatch.ticket, undefined);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an unserializable reply degrades on the contract parse, not on the shape summary's stringify", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-web-circular");
  try {
    const circular: Record<string, unknown> = { status: "bogus" };
    circular.self = circular;
    const fixture = fakeContext([], {
      directory: repo,
      registry: [conventionSurface("web", {}, { reply: circular })],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await gitIn(repo, [
        "worktree",
        "add",
        "-b",
        "web-456-gate",
        path,
        "main",
      ]);
      let dispatch: any;
      await captureErrorLogs(async (logs) => {
        dispatch = await dispatchWorker(fixture, {
          directory: path,
          brief: "do the slice work",
        });
        // The skip names the consulted surface and carries the
        // unserializable shape's own wording.
        assert.match(logs.join("\n"), /acme-web_ticket_resolve/);
        assert.match(logs.join("\n"), /<unserializable reply>/);
      });
      assert.equal(dispatch.ok, true);
      assert.equal(dispatch.ticket, undefined);
    } finally {
      await cleanup?.();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an unreadable worktree's branch read reports itself, then the dispatch proceeds ungated without consulting", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-web-norepo");
  try {
    const fixture = fakeContext([], { directory: repo });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      // A directory with no git repository carries no readable HEAD:
      // the gate names the failed read and passes, the base validation
      // refusing these only when a base was given. No branch means no
      // name for any convention to interpret, so the gate itself stays
      // silent behind the branch-read report.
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
        assert.doesNotMatch(logs.join("\n"), /is ungated|ticket resolver/);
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

test("worktree_add refuses a branch name whose bound id does not resolve, and creates nothing", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-web-add-invented");
  try {
    const fixture = fakeContext([], {
      directory: repo,
      registry: [conventionSurface("web", {})],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await assert.rejects(
        runTool(fixture, "worktree_add", {
          path,
          branch: "web-999999-invented",
          base: "main",
        }),
        (error: Error) => {
          assert.match(
            error.message,
            /worktree_add: branch "web-999999-invented" names ticket WEB-999999/,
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

test("worktree_add with a branch name whose bound id resolves proceeds", async () => {
  const repo = await seedRepo();
  const path = sibling(repo, "wt-web-add-real");
  try {
    const fixture = fakeContext([], {
      directory: repo,
      registry: [conventionSurface("web", { "WEB-456": WEB_456 })],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      const added = await runTool(fixture, "worktree_add", {
        path,
        branch: "web-456-gate",
        base: "main",
      });
      assert.equal(added.ok, true);
      assert.deepEqual(added.ticket, {
        id: "WEB-456",
        checked: true,
        title: WEB_456.title,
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
  const path = sibling(repo, "wt-web-midbranch");
  try {
    const fixture = fakeContext([], {
      directory: repo,
      registry: [conventionSurface("web", {})],
    });
    const cleanup = await plugin.setup(fixture.ctx);
    try {
      await assert.rejects(
        runTool(fixture, "worktree_add", {
          path,
          branch: "fix/web-999999-typo",
          base: "main",
        }),
        (error: Error) => {
          assert.match(
            error.message,
            /branch "fix\/web-999999-typo" names ticket WEB-999999/,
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
