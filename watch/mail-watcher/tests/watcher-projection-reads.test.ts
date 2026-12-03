// The projection suite's reads scenarios, split from the
// mail-watcher-projection suite (PRJ-582).

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  boot,
  captureErrors,
  fakeContext,
  fixtureOptions,
  makePr,
  mcpState,
  newDb,
  openReader,
  plain,
  settle,
  startForgejo,
  waitFor,
} from "./projection-suite.ts";

test("forgejo_state serves the board in one call and says what staleness means", async () => {
  const state = mcpState();
  const sha = `s43${"3".repeat(36)}`;
  state.repos.set("acme/widgets", [
    makePr({
      index: 43,
      headSha: sha,
      reviews: [
        {
          id: 163,
          reviewer: "zenigata",
          state: "APPROVED",
          submittedAt: "2026-11-18T01:00:00Z",
        },
      ],
      statuses: [{ context: "ci/test", state: "success" }],
    }),
  ]);
  const forgejo = await startForgejo(state);
  const dbPath = newDb();
  try {
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      fixtureOptions(dbPath, forgejo.url),
    );
    const cleanup = await boot(fixture);
    try {
      const stateTool = fixture.tools.get("forgejo_state")!;
      // Before any pass: an empty board, still a good answer.
      const empty = JSON.parse(
        (await stateTool.execute({}, { sessionID: "ses-1" })).content,
      );
      assert.deepEqual(empty, { ok: true, prs: [], reviews: [], ci: [] });
      await fixture.tools
        .get("watcher_register")!
        .execute(
          { kind: "pr-reviews", repo: "acme/widgets", ref: "43" },
          { sessionID: "ses-1" },
        );
      const reader = openReader(dbPath);
      await waitFor(
        () => reader.rows("select count(*) as n from pr_state")[0]?.n === 1,
      );
      const whole = JSON.parse(
        (await stateTool.execute({}, { sessionID: "ses-1" })).content,
      );
      assert.equal(whole.ok, true);
      assert.equal(whole.prs.length, 1);
      assert.equal(whole.reviews.length, 1);
      assert.equal(whole.ci.length, 1);
      // The rows are the projection's own field names, stamps included.
      assert.deepEqual(
        Object.keys(whole.prs[0]).sort(),
        [
          "baseRef",
          "closedAt",
          "draft",
          "baseSha",
          "headRef",
          "headSha",
          "mergedAt",
          "pr",
          "repo",
          "state",
          "syncedAt",
          "title",
        ].sort(),
      );
      assert.ok(typeof whole.prs[0].syncedAt === "string");
      // One repo's board, by name.
      const one = JSON.parse(
        (
          await stateTool.execute(
            { repo: "acme/widgets" },
            { sessionID: "ses-1" },
          )
        ).content,
      );
      assert.equal(one.ok, true);
      assert.equal(one.repo, "acme/widgets");
      assert.equal(one.prs.length, 1);
      // A repo the projection holds nothing for answers an empty board.
      const none = JSON.parse(
        (
          await stateTool.execute(
            { repo: "acme/other" },
            { sessionID: "ses-1" },
          )
        ).content,
      );
      assert.deepEqual(none, {
        ok: true,
        repo: "acme/other",
        prs: [],
        reviews: [],
        ci: [],
      });
      // The tool's description says the staleness contract plainly.
      assert.ok(stateTool.description.includes("syncedAt"));
      assert.ok(stateTool.description.includes("live Forgejo read"));
    } finally {
      await cleanup?.();
    }
  } finally {
    await forgejo.close();
  }
});
test("an unopenable projection file costs the sync and the tool, never the watches", async () => {
  const state = mcpState();
  state.repos.set("acme/widgets", [makePr({ index: 43 })]);
  const forgejo = await startForgejo(state);
  try {
    // A directory's path that is already a file: the projection's parent
    // mkdir fails immediately (ENOTDIR), on every host.
    const blocker = join(
      mkdtempSync(join(tmpdir(), "forgejo-projection-")),
      "not-a-dir",
    );
    writeFileSync(blocker, "");
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      fixtureOptions(join(blocker, "pr-state.db"), forgejo.url),
    );
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    let cleanup: (() => Promise<void>) | undefined;
    try {
      cleanup = await boot(fixture);
      await fixture.tools
        .get("watcher_register")!
        .execute(
          { kind: "pr-reviews", repo: "acme/widgets", ref: "43" },
          { sessionID: "ses-1" },
        );
      // The watch still wakes: the projection's failure is its own.
      state.repos.set("acme/widgets", [
        makePr({
          index: 43,
          reviews: [
            {
              id: 163,
              reviewer: "zenigata",
              state: "APPROVED",
              submittedAt: "2026-11-18T01:00:00Z",
            },
          ],
        }),
      ]);
      await waitFor(() => fixture.mails.length === 1);
      const answer = JSON.parse(
        (
          await fixture.tools
            .get("forgejo_state")!
            .execute({}, { sessionID: "ses-1" })
        ).content,
      );
      assert.equal(answer.ok, false);
      assert.ok(answer.error.includes("unavailable"));
      // The failing pass says its reason once; the wake's mail may have
      // resolved the waitFor mid-pass, so the line waits too.
      await waitFor(() =>
        logged.some((line) =>
          line.includes("the pr-state projection for acme/widgets"),
        ),
      );
      const lines = logged.filter((line) =>
        line.includes("the pr-state projection for acme/widgets"),
      );
      assert.equal(lines.length, 1, logged.join("\n"));
    } finally {
      console.error = original;
      await cleanup?.();
    }
  } finally {
    await forgejo.close();
  }
});
test("a review read that fails leaves its rows; a status read that fails leaves its rows", async () => {
  const state = mcpState();
  const sha = `s43${"3".repeat(36)}`;
  state.repos.set("acme/widgets", [
    makePr({
      index: 43,
      headSha: sha,
      reviews: [
        {
          id: 163,
          reviewer: "zenigata",
          state: "APPROVED",
          submittedAt: "2026-11-18T01:00:00Z",
        },
      ],
      statuses: [{ context: "ci/test", state: "success" }],
    }),
  ]);
  const forgejo = await startForgejo(state);
  const dbPath = newDb();
  try {
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      fixtureOptions(dbPath, forgejo.url),
    );
    const cleanup = await boot(fixture);
    try {
      await fixture.tools
        .get("watcher_register")!
        .execute(
          { kind: "pr-reviews", repo: "acme/widgets", ref: "43" },
          { sessionID: "ses-1" },
        );
      const reader = openReader(dbPath);
      await waitFor(
        () => reader.rows("select count(*) as n from review_log")[0]?.n === 1,
      );
      // Forgejo drops the review and the CI goes red, but both reads
      // fail this pass: the projection keeps the last truth it read and
      // says why, once per reason.
      state.repos.set("acme/widgets", [
        makePr({
          index: 43,
          headSha: sha,
          reviews: [],
          statuses: [{ context: "ci/test", state: "failure" }],
        }),
      ]);
      state.reviewsFails = new Set([43]);
      state.statusesFails = new Set([sha]);
      const logged = await captureErrors(async () => {
        await settle(60);
      });
      assert.deepEqual(
        reader.rows("select state from review_log").map((r: any) => r.state),
        ["APPROVED"],
      );
      assert.deepEqual(
        reader.rows("select state from ci_log").map((r: any) => r.state),
        ["success"],
      );
      assert.equal(
        logged.filter((line) =>
          line.includes("the reviews read for acme/widgets#43 failed"),
        ).length,
        1,
        logged.join("\n"),
      );
      assert.equal(
        logged.filter((line) =>
          line.includes(`the commit-status read for ${sha} failed`),
        ).length,
        1,
        logged.join("\n"),
      );
      // The reads recover: the mirror catches up — the review Forgejo
      // no longer carries leaves, and the status turns red.
      state.reviewsFails = new Set();
      state.statusesFails = new Set();
      await waitFor(
        () => reader.rows("select count(*) as n from review_log")[0]?.n === 0,
      );
      await waitFor(
        () =>
          (reader.rows("select state from ci_log")[0] as any)?.state ===
          "failure",
      );
    } finally {
      await cleanup?.();
    }
  } finally {
    await forgejo.close();
  }
});
test("open prs sitting past a filled first page survive the sync", async () => {
  const state = mcpState();
  // Fifty-five open prs: the list's first page fills at fifty, and the
  // five beyond it are the ones a page applied as the whole open set
  // would delete.
  const many = Array.from({ length: 55 }, (_, i) =>
    makePr({ index: i + 1, title: `pr ${i + 1}` }),
  );
  state.repos.set("acme/widgets", many);
  const forgejo = await startForgejo(state);
  const dbPath = newDb();
  try {
    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      fixtureOptions(dbPath, forgejo.url),
    );
    const cleanup = await boot(fixture);
    try {
      await fixture.tools
        .get("watcher_register")!
        .execute(
          { kind: "pr-reviews", repo: "acme/widgets", ref: "1" },
          { sessionID: "ses-1" },
        );
      const reader = openReader(dbPath);
      await waitFor(
        () => reader.rows("select count(*) as n from pr_state")[0]?.n === 55,
      );
      // The walk brought page 2's rows in: the prs past the filled page
      // are projected, not deleted.
      assert.deepEqual(
        plain(reader.rows("select pr from pr_state where pr > 50 order by pr")),
        [{ pr: 51 }, { pr: 52 }, { pr: 53 }, { pr: 54 }, { pr: 55 }],
      );
    } finally {
      await cleanup?.();
    }
  } finally {
    await forgejo.close();
  }
});
