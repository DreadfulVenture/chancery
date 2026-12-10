import assert from "node:assert/strict";
import test from "node:test";
import { ForgejoSource } from "../forgejo/source.ts";
import { repoPollOf, repoBaselineOf } from "../forgejo/repo.ts";
import { parseOpenPrRows } from "../forgejo/parse.ts";
import { adoptedWatchOf } from "../kernel/registry.ts";
import { stampRowOf } from "../kernel/stamps.ts";
import type { AdoptedWatch } from "../kernel/kernel.ts";
import {
  type PrRow,
  cursor,
  fakeReads,
  prRow,
  repo,
  watch,
} from "./repo-suite.ts";

// The repo watch (DV-796), the diff and the baseline read at the
// source's own level: the open-PR walk and its per-PR dedupe, the
// pending pass's register-time split, the cap's journal, the register
// arguments and the refusal, and the heads map's two homes. The
// pipeline end to end rides repo-watches-e2e.test.ts; the shared rig
// lives in repo-suite.ts.

const poll = async (
  reads: { prListPage: () => Promise<unknown> },
  delivered: Record<string, boolean>,
  pending = false,
) =>
  repoPollOf(
    { debug: () => {}, reads: reads as never },
    watch(delivered),
    cursor(delivered, pending),
    { memo: new Map() },
    "acme",
    "widgets",
  );

test("a newly opened PR wakes once, naming the PR, its head sha, and its url", async () => {
  const events = await poll(fakeReads([[prRow(9, "sha-9")]]), {});
  assert.equal(events?.length, 1);
  assert.deepEqual(events?.[0], {
    id: `pr-open:${repo}:9:sha-9`,
    type: "pr-open",
    fields: [
      { kind: "id", name: "pr", value: "9" },
      { kind: "ref", name: "sha", value: "sha-9" },
      {
        kind: "url",
        name: "pr-url",
        value: "https://example.invalid/acme/widgets/pulls/9",
      },
    ],
  });
});

test("a repeat look stays silent — the delivered marker is the dedup", async () => {
  const delivered = { [`pr-open:${repo}:9:sha-9`]: true };
  assert.deepEqual(await poll(fakeReads([[prRow(9, "sha-9")]]), delivered), []);
});

test("a new head sha on an open PR wakes once, the before-value from the markers", async () => {
  const delivered = { [`pr-open:${repo}:7:sha-7`]: true };
  const events = await poll(fakeReads([[prRow(7, "sha-7b")]]), delivered);
  assert.equal(events?.length, 1);
  assert.equal(events?.[0].id, `pr-head:${repo}:7:sha-7b`);
  assert.equal(events?.[0].type, "pr-head");
  assert.deepEqual(events?.[0].fields, [
    { kind: "id", name: "pr", value: "7" },
    { kind: "ref", name: "sha", value: "sha-7b" },
    { kind: "ref", name: "prev-sha", value: "sha-7" },
    {
      kind: "url",
      name: "pr-url",
      value: "https://example.invalid/acme/widgets/pulls/7",
    },
  ]);
  // A repeat look: silent.
  delivered[`pr-head:${repo}:7:sha-7b`] = true;
  assert.deepEqual(
    await poll(fakeReads([[prRow(7, "sha-7b")]]), delivered),
    [],
  );
});

test("the before-value rides the row's heads map once a wake wrote it", async () => {
  const delivered = {
    [`pr-open:${repo}:7:sha-7`]: true,
    [`pr-head:${repo}:7:sha-7b`]: true,
  };
  const carried = watch(delivered);
  carried.heads = { "7": "sha-7b" };
  const events = await repoPollOf(
    { debug: () => {}, reads: fakeReads([[prRow(7, "sha-7c")]]) as never },
    carried,
    cursor(delivered),
    { memo: new Map() },
    "acme",
    "widgets",
  );
  assert.equal(events?.length, 1);
  assert.ok(
    (events?.[0].fields ?? []).some(
      (field) => field.name === "prev-sha" && field.value === "sha-7b",
    ),
  );
});

test("a PR the walk met at register carries no head marker of its own — the open marker covers its opening sha", async () => {
  const delivered = { [`pr-open:${repo}:7:sha-7`]: true };
  assert.deepEqual(await poll(fakeReads([[prRow(7, "sha-7")]]), delivered), []);
});

test("a walk that cannot read skips the pass and wakes nobody", async () => {
  assert.equal(
    await poll(
      fakeReads([new Error("GET /repos/acme/widgets/pulls → HTTP 502")]),
      {},
    ),
    null,
  );
});

test("a shifted list still ends at its empty page; a pager that never advances refuses at the cap", async () => {
  // The same row on both pages, then the empty one: the shift is
  // tolerated, one sighting stands, the walk ends honestly.
  const shifted = await poll(
    fakeReads([[prRow(9, "sha-9")], [prRow(9, "sha-9")]]),
    {},
  );
  assert.deepEqual(shifted, [
    {
      id: `pr-open:${repo}:9:sha-9`,
      type: "pr-open",
      fields: [
        { kind: "id", name: "pr", value: "9" },
        { kind: "ref", name: "sha", value: "sha-9" },
        {
          kind: "url",
          name: "pr-url",
          value: "https://example.invalid/acme/widgets/pulls/9",
        },
      ],
    },
  ]);
  // A pager that repeats the same full page forever burns its pages and
  // refuses at the cap — the page bound is the walk's own guard.
  assert.equal(
    await poll(
      fakeReads(
        Array.from({ length: 12 }, () => [
          prRow(9, "sha-9"),
          prRow(10, "sha-10"),
        ]),
      ),
      {},
    ),
    null,
  );
  // Pages that never empty: the cap refuses the walk.
  assert.equal(
    await poll(
      fakeReads(
        Array.from({ length: 12 }, (_, at) => [
          prRow(at * 2 + 1, `sha-page-${at}-a`),
          prRow(at * 2 + 2, `sha-page-${at}-b`),
        ]),
      ),
      {},
    ),
    null,
  );
});

test("the walk pages to its empty end and reads every open PR", async () => {
  const page = Array.from({ length: 50 }, (_, at) =>
    prRow(at + 1, `sha-${at}`),
  );
  const events = await poll(fakeReads([page, []]), {});
  assert.equal(events?.length, 50);
});

test("a baseline-pending row marks the whole board the backlog, spent silently", async () => {
  const events = await poll(
    fakeReads([[prRow(7, "sha-7"), prRow(9, "sha-9")]]),
    {},
    true,
  );
  assert.equal(events?.length, 2);
  assert.ok(events?.every((event) => event.baseline === true));
  assert.deepEqual(
    events?.map((event) => event.id),
    [`pr-open:${repo}:7:sha-7`, `pr-open:${repo}:9:sha-9`],
  );
});

test("the register baseline spends the PRs the repo already carries", async () => {
  const spent = await repoBaselineOf(
    fakeReads([[prRow(7, "sha-7"), prRow(9, "sha-9")], []]) as never,
    { kind: "repo", repo, ref: repo, note: null },
  );
  assert.deepEqual(spent, {
    [`pr-open:${repo}:7:sha-7`]: true,
    [`pr-open:${repo}:9:sha-9`]: true,
  });
  // The spent board wakes nobody; a later push does.
  assert.deepEqual(await poll(fakeReads([[prRow(7, "sha-7")]]), spent), []);
  const pushed = await poll(fakeReads([[prRow(7, "sha-7b")]]), spent);
  assert.equal(pushed?.length, 1);
  assert.equal(pushed?.[0].type, "pr-head");
});

test("the register read answering 404 refuses the register named", async () => {
  const gone = new Error("GET /repos/acme/ghost/pulls → HTTP 404 not found");
  (gone as { status?: number }).status = 404;
  await assert.rejects(
    () =>
      repoBaselineOf(fakeReads([gone]) as never, {
        kind: "repo",
        repo: "acme/ghost",
        ref: "acme/ghost",
        note: null,
      }),
    (error: Error) => {
      assert.match(error.message, /the repository is absent/);
      return true;
    },
  );
});

test("a register baseline read that cannot run rides the pending row", async () => {
  assert.equal(
    await repoBaselineOf(
      fakeReads([
        new Error("GET /repos/acme/widgets/pulls → HTTP 502"),
      ]) as never,
      { kind: "repo", repo, ref: repo, note: null },
    ),
    null,
  );
});

test("the parser keeps the open rows whole and refuses an unreadable list", () => {
  assert.deepEqual(
    parseOpenPrRows([
      {
        index: 7,
        state: "open",
        head: { sha: "sha-7" },
        created_at: "2026-12-09T10:00:00Z",
        updated_at: "2026-12-09T10:01:00Z",
      },
      {
        number: 9,
        state: "open",
        head: { sha: "sha-9" },
        html_url: "https://example.invalid/pulls/9",
      },
      { index: 11, state: "closed", head: { sha: "sha-11" } },
      { index: 13, state: "open" },
    ]),
    [
      {
        pr: 7,
        headSha: "sha-7",
        createdAt: "2026-12-09T10:00:00Z",
        updatedAt: "2026-12-09T10:01:00Z",
      },
      { pr: 9, headSha: "sha-9", url: "https://example.invalid/pulls/9" },
    ],
  );
  assert.equal(parseOpenPrRows("no"), null);
  assert.equal(parseOpenPrRows([{ state: "open", head: { sha: "x" } }]), null);
});

test("a baseline-pending pass splits at the register time: a PR created after the register wakes, the backlog is spent", async () => {
  const registerTime = Date.parse("2026-12-09T12:00:00Z");
  const before = { ...prRow(7, "sha-7"), created_at: "2026-12-09T10:00:00Z" };
  const after = { ...prRow(9, "sha-9"), created_at: "2026-12-09T14:00:00Z" };
  const events = await repoPollOf(
    { debug: () => {}, reads: fakeReads([[before, after]]) as never },
    watch(),
    { delivered: {}, baselinePending: true, baselineAt: registerTime },
    { memo: new Map() },
    "acme",
    "widgets",
  );
  assert.deepEqual(
    events?.map((event) => [event.id, event.baseline === true]),
    [
      [`pr-open:${repo}:7:sha-7`, true],
      [`pr-open:${repo}:9:sha-9`, false],
    ],
  );
});

test("a PR without a parseable created time has no honest split point and is spent", async () => {
  const events = await repoPollOf(
    { debug: () => {}, reads: fakeReads([[prRow(9, "sha-9")]]) as never },
    watch(),
    { delivered: {}, baselinePending: true, baselineAt: 1_000 },
    { memo: new Map() },
    "acme",
    "widgets",
  );
  assert.ok(events?.every((event) => event.baseline === true));
});

test("a mid-walk push cannot wake twice: the walk keeps the newest row per PR", async () => {
  // The list shifted under the walk: PR 9 rides page 1 with its
  // pre-push row and page 2 with the pushed one. The fresher row
  // stands — one sighting, the sha the push brought, whatever the
  // pages' order.
  const stale = { ...prRow(9, "sha-9a"), updated_at: "2026-12-09T10:00:00Z" };
  const fresh = { ...prRow(9, "sha-9b"), updated_at: "2026-12-09T11:00:00Z" };
  const pollWith = (watchRow: AdoptedWatch, pages: PrRow[]) =>
    repoPollOf(
      { debug: () => {}, reads: fakeReads([pages]) as never },
      watchRow,
      cursor(watchRow.delivered),
      { memo: new Map() },
      "acme",
      "widgets",
    );
  const shifted = await pollWith(watch(), [stale, fresh]);
  assert.equal(shifted?.length, 1);
  assert.equal(shifted?.[0].id, `pr-open:${repo}:9:sha-9b`);
  const reversed = await pollWith(watch(), [fresh, stale]);
  assert.equal(reversed?.length, 1);
  assert.equal(reversed?.[0].id, `pr-open:${repo}:9:sha-9b`);
  // An undated pair keeps the later page's word.
  const undated = await pollWith(watch(), [
    prRow(9, "sha-9a"),
    prRow(9, "sha-9b"),
  ]);
  assert.equal(undated?.length, 1);
  assert.equal(undated?.[0].id, `pr-open:${repo}:9:sha-9b`);
  // A PR the watch knows: one push wake, not two.
  const known = watch({ [`pr-open:${repo}:9:sha-9a`]: true });
  const pushed = await pollWith(known, [stale, fresh]);
  assert.equal(pushed?.length, 1);
  assert.equal(pushed?.[0].type, "pr-head");
  assert.equal(pushed?.[0].id, `pr-head:${repo}:9:sha-9b`);
});

test("the walk's cap refusal is journaled once per watch, on its own line", async () => {
  // Every page full and every page new: the walk never finds its empty
  // page, refuses, and says so once — a second pass adds no second
  // line.
  const pageOf = (page: number) =>
    Array.from({ length: 50 }, (_, at) => ({
      ...prRow((page - 1) * 50 + at + 1, `sha-capped-${page}-${at}`),
      updated_at: `2026-12-09T${String(page).padStart(2, "0")}:00:00Z`,
    }));
  const reads = {
    prListPage: async (owner: string, name: string, page: number) =>
      pageOf(page),
  };
  const source = new ForgejoSource(reads as never, () => {});
  const errors: string[] = [];
  const original = console.error;
  console.error = (line: unknown) => errors.push(String(line));
  try {
    assert.equal(
      await source.poll(watch(), cursor(), { memo: new Map() }),
      null,
    );
    assert.equal(
      await source.poll(watch(), cursor(), { memo: new Map() }),
      null,
    );
  } finally {
    console.error = original;
  }
  assert.equal(errors.length, 1);
  assert.match(errors[0], /over the open-PR list walk's budget/);
  assert.match(errors[0], /w-repo-test/);
});

test("the register arguments: the ref echoes the repo, case-insensitively", () => {
  const source = new ForgejoSource({} as never, () => {});
  const seed = source.normalize({
    kind: "repo",
    repo: "Acme/Widgets",
    ref: "acme/widgets",
  });
  assert.equal(seed.repo, "acme/widgets");
  assert.equal(seed.ref, "acme/widgets");
  // The ref stamps in the repo's own casing: a shouting register still
  // renders a coherent row.
  const shouted = source.normalize({
    kind: "repo",
    repo: "Acme/Widgets",
    ref: "ACME/WIDGETS",
  });
  assert.equal(shouted.repo, "acme/widgets");
  assert.equal(shouted.ref, "acme/widgets");
  assert.throws(
    () =>
      source.normalize({
        kind: "repo",
        repo: "acme/widgets",
        ref: "other/repo",
      }),
    /the ref must repeat the repo/,
  );
  assert.throws(
    () => source.normalize({ kind: "repo", repo: "acme/widgets", ref: "7" }),
    /the ref must repeat the repo/,
  );
});

test("the wake marks write the row's heads map and the watch's own; every other family's marks leave both alone", () => {
  const source = new ForgejoSource({} as never, () => {});
  const carried = watch();
  const row: Record<string, unknown> = { id: "w-repo-test", delivered: {} };
  source.annotate(
    carried,
    {
      id: `pr-open:${repo}:7:sha-7`,
      type: "pr-open",
      fields: [
        { kind: "id", name: "pr", value: "7" },
        { kind: "ref", name: "sha", value: "sha-7" },
      ],
    },
    row as never,
  );
  assert.deepEqual(row.heads, { "7": "sha-7" });
  assert.deepEqual(carried.heads, { "7": "sha-7" });
  source.annotate(
    carried,
    {
      id: `pr-head:${repo}:7:sha-7b`,
      type: "pr-head",
      fields: [
        { kind: "id", name: "pr", value: "7" },
        { kind: "ref", name: "sha", value: "sha-7b" },
      ],
    },
    row as never,
  );
  assert.deepEqual(row.heads, { "7": "sha-7b" });
  assert.deepEqual(carried.heads, { "7": "sha-7b" });
  // A run verdict's sha is not a PR head: the maps stay.
  source.annotate(
    carried,
    {
      id: "404",
      type: "run",
      fields: [
        { kind: "id", name: "run", value: "404" },
        { kind: "ref", name: "sha", value: "sha-run" },
      ],
    },
    row as never,
  );
  assert.deepEqual(row.heads, { "7": "sha-7b" });
  assert.deepEqual(carried.heads, { "7": "sha-7b" });
});

test("the heads map survives the stamp round-trip the restart rides", () => {
  const carried = watch({ [`pr-open:${repo}:7:sha-7`]: true });
  carried.heads = { "7": "sha-7" };
  const row = stampRowOf(carried);
  assert.deepEqual(row.heads, { "7": "sha-7" });
  const adopted = adoptedWatchOf(
    "ses-coordinator",
    { id: "forgejo" } as never,
    row,
  );
  assert.deepEqual(adopted?.heads, { "7": "sha-7" });
});

// The pipeline end to end: the real daemon against loopback fakes, the
// wake asserted at the synthetic post the host session API captures.
