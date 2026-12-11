// The projection's migration chain: the requirement is the fresh file —
// the chain runs on every open, before anything reads or writes it, so
// a new state dir boots full-shape. The pre-migrator file tests
// underneath are belt-and-braces for a file born under the hand-rolled
// DDL: no deployment relies on that path, the leg is kept because it is
// nearly free.

import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  boot,
  fakeContext,
  fixtureOptions,
  makePr,
  mcpState,
  newDb,
  openReader,
  plain,
  startForgejo,
  waitFor,
} from "./projection-suite.ts";
import { openProjectionDb } from "../forgejo/projection/projection.ts";

// The migration chain's directory names, in the order the migrator
// runs them. The journal pin reads these literals: a renamed directory
// (the mode the round-two review caught) breaks the files that
// recorded the old name, and this list is where it dies in CI instead.
const CHAIN_NAMES = [
  "20261203170945_curved_spacker_dave",
  "20261203171101_thick_star_brand",
  "20261203194938_real_bulldozer",
  "20261205003431_flowery_maddog",
  "20261207205844_panoramic_colossus",
];

// Flavor A, the pre-merged_at shape a pre-migrator file carries:
// carries: pr_state without merged_at, closed_at, or head_ref;
// review_log and ci_log ride unchanged.
const flavorADdl = `
CREATE TABLE pr_state (
  repo      TEXT NOT NULL,
  pr        INTEGER NOT NULL,
  head_sha  TEXT NOT NULL,
  base_ref  TEXT NOT NULL,
  title     TEXT NOT NULL,
  state     TEXT NOT NULL,
  draft     INTEGER NOT NULL DEFAULT 0,
  synced_at TEXT NOT NULL,
  PRIMARY KEY (repo, pr)
);
CREATE TABLE review_log (
  repo         TEXT NOT NULL,
  pr           INTEGER NOT NULL,
  review_id    INTEGER NOT NULL,
  reviewer     TEXT NOT NULL,
  state        TEXT NOT NULL,
  body         TEXT,
  submitted_at TEXT NOT NULL,
  synced_at    TEXT NOT NULL,
  PRIMARY KEY (repo, pr, review_id)
);
CREATE TABLE ci_log (
  repo        TEXT NOT NULL,
  pr          INTEGER NOT NULL,
  sha         TEXT NOT NULL,
  context     TEXT NOT NULL,
  state       TEXT NOT NULL,
  description TEXT,
  logged_at   TEXT NOT NULL,
  synced_at   TEXT NOT NULL,
  PRIMARY KEY (repo, sha, context)
);
`;

// Flavor B, the hand-rolled DDL's own shape: merged_at and closed_at
// present, head_ref not yet born.
const flavorBDdl = `
CREATE TABLE pr_state (
  repo      TEXT NOT NULL,
  pr        INTEGER NOT NULL,
  head_sha  TEXT NOT NULL,
  base_ref  TEXT NOT NULL,
  title     TEXT NOT NULL,
  state     TEXT NOT NULL,
  draft     INTEGER NOT NULL DEFAULT 0,
  merged_at TEXT,
  closed_at TEXT,
  synced_at TEXT NOT NULL,
  PRIMARY KEY (repo, pr)
);
CREATE TABLE review_log (
  repo         TEXT NOT NULL,
  pr           INTEGER NOT NULL,
  review_id    INTEGER NOT NULL,
  reviewer     TEXT NOT NULL,
  state        TEXT NOT NULL,
  body         TEXT,
  submitted_at TEXT NOT NULL,
  synced_at    TEXT NOT NULL,
  PRIMARY KEY (repo, pr, review_id)
);
CREATE TABLE ci_log (
  repo        TEXT NOT NULL,
  pr          INTEGER NOT NULL,
  sha         TEXT NOT NULL,
  context     TEXT NOT NULL,
  state       TEXT NOT NULL,
  description TEXT,
  logged_at   TEXT NOT NULL,
  synced_at   TEXT NOT NULL,
  PRIMARY KEY (repo, sha, context)
);
`;

const columnsOf = (dbPath, table) =>
  new DatabaseSync(dbPath).prepare(`pragma table_info(${table})`).all();

test("a fresh state dir boots full-shape and the projection serves", async () => {
  const state = mcpState();
  const sha9 = `s9${"9".repeat(36)}`;
  state.repos.set("acme/widgets", [
    makePr({ index: 9, title: "a fresh-file write", headSha: sha9 }),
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
          { kind: "pr-reviews", repo: "acme/widgets", ref: "9" },
          { sessionID: "ses-1" },
        );
      const reader = openReader(dbPath);
      await waitFor(
        () => reader.rows("select count(*) as n from pr_state")[0]?.n === 1,
      );
      const prs = plain(
        reader.rows(
          "select repo, pr, head_sha, head_ref, base_ref, base_sha, title, state, draft, merged_at, closed_at from pr_state",
        ),
      );
      assert.deepEqual(prs, [
        {
          repo: "acme/widgets",
          pr: 9,
          head_sha: sha9,
          head_ref: "pr-9",
          base_ref: "main",
          base_sha: "0000000000000000000000000000000000000000",
          title: "a fresh-file write",
          state: "open",
          draft: 0,
          merged_at: null,
          closed_at: null,
        },
      ]);
      // The chain's journal: every migration recorded, the boot's
      // subsequent opens re-run nothing. (Four mirror-chain migrations
      // plus the event buffer's, the probe slice's.)
      assert.equal(
        reader.rows("select count(*) as n from __drizzle_migrations")[0].n,
        5,
      );
      // The names, not only the count: the migrator selects by
      // directory name alone, so a rename keeps a count assert green
      // and wedges only the files that recorded the old name. The
      // directory list and the journal's name column both read the
      // literals, and a rename fails here instead of against a
      // deployed projection file.
      assert.deepEqual(
        readdirSync(
          join(import.meta.dirname, "../forgejo/projection/migrations"),
        ).sort(),
        CHAIN_NAMES,
      );
      assert.deepEqual(
        plain(reader.rows("select name from __drizzle_migrations order by id")),
        CHAIN_NAMES.map((name) => ({ name })),
      );
    } finally {
      await cleanup();
    }
  } finally {
    await forgejo.close();
  }
});

test("a pre-migrator file at the pre-merged_at flavor opens, keeps its rows, and gains the missing columns", () => {
  const dbPath = newDb();
  const old = new DatabaseSync(dbPath);
  old.exec(flavorADdl);
  old
    .prepare(
      "insert into pr_state (repo, pr, head_sha, base_ref, title, state, draft, synced_at) values (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      "acme/widgets",
      7,
      "sha-7",
      "main",
      "an old row",
      "open",
      0,
      "2026-11-01T00:00:00Z",
    );
  old.close();

  const projection = openProjectionDb(dbPath);
  try {
    const board = projection.board("acme/widgets");
    assert.deepEqual(plain(board.prs), [
      {
        repo: "acme/widgets",
        pr: 7,
        headSha: "sha-7",
        headRef: null,
        baseRef: "main",
        baseSha: null,
        title: "an old row",
        state: "open",
        draft: false,
        mergedAt: null,
        closedAt: null,
        syncedAt: "2026-11-01T00:00:00Z",
      },
    ]);
    const names = columnsOf(dbPath, "pr_state").map((row) => row.name);
    for (const column of ["merged_at", "closed_at", "head_ref"]) {
      assert.ok(names.includes(column), `pr_state carries ${column}`);
    }
    // The chain recorded on the pre-migrator file too: its next boot
    // and every future migration take the normal path.
    assert.equal(
      new DatabaseSync(dbPath)
        .prepare("select count(*) as n from __drizzle_migrations")
        .get().n,
      5,
    );
  } finally {
    projection.close();
  }
});

test("a pre-migrator file at the hand-rolled flavor keeps its merged_at rows and gains head_ref", () => {
  const dbPath = newDb();
  const old = new DatabaseSync(dbPath);
  old.exec(flavorBDdl);
  old
    .prepare(
      "insert into pr_state (repo, pr, head_sha, base_ref, title, state, draft, merged_at, closed_at, synced_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      "acme/widgets",
      8,
      "sha-8",
      "main",
      "a merged-era row",
      "closed",
      0,
      "2026-11-02T00:00:00Z",
      "2026-11-02T01:00:00Z",
      "2026-11-02T01:00:01Z",
    );
  old.close();

  const projection = openProjectionDb(dbPath);
  try {
    const board = projection.board("acme/widgets");
    assert.deepEqual(plain(board.prs), [
      {
        repo: "acme/widgets",
        pr: 8,
        headSha: "sha-8",
        headRef: null,
        baseRef: "main",
        baseSha: null,
        title: "a merged-era row",
        state: "closed",
        draft: false,
        mergedAt: "2026-11-02T00:00:00Z",
        closedAt: "2026-11-02T01:00:00Z",
        syncedAt: "2026-11-02T01:00:01Z",
      },
    ]);
  } finally {
    projection.close();
  }
});

test("a sync pass lands on a pre-migrator file", async () => {
  const state = mcpState();
  const sha9 = `s9${"9".repeat(36)}`;
  state.repos.set("acme/widgets", [
    makePr({ index: 9, title: "an old-shape write", headSha: sha9 }),
  ]);
  const forgejo = await startForgejo(state);
  const dbPath = newDb();
  try {
    const old = new DatabaseSync(dbPath);
    old.exec(flavorADdl);
    old.close();

    const fixture = fakeContext(
      [{ id: "ses-1", metadata: {} }],
      fixtureOptions(dbPath, forgejo.url),
    );
    const cleanup = await boot(fixture);
    try {
      await fixture.tools
        .get("watcher_register")!
        .execute(
          { kind: "pr-reviews", repo: "acme/widgets", ref: "9" },
          { sessionID: "ses-1" },
        );
      const reader = openReader(dbPath);
      await waitFor(
        () => reader.rows("select count(*) as n from pr_state")[0]?.n === 1,
      );
      const prs = plain(
        reader.rows(
          "select repo, pr, head_sha, head_ref, base_ref, base_sha, title, state, draft, merged_at, closed_at from pr_state",
        ),
      );
      assert.deepEqual(prs, [
        {
          repo: "acme/widgets",
          pr: 9,
          head_sha: sha9,
          head_ref: "pr-9",
          base_ref: "main",
          base_sha: "0000000000000000000000000000000000000000",
          title: "an old-shape write",
          state: "open",
          draft: 0,
          merged_at: null,
          closed_at: null,
        },
      ]);
    } finally {
      await cleanup();
    }
  } finally {
    await forgejo.close();
  }
});

test("a journal an older chain minted reopens clean; one carrying a renamed migration wedges named", () => {
  // The file the deployed chain minted: the journal carries the
  // chain's five names, and the reopen runs nothing — the count and
  // the rows survive.
  const minted = newDb();
  const first = openProjectionDb(minted);
  first.close();
  const reader = openReader(minted);
  assert.deepEqual(
    plain(reader.rows("select name from __drizzle_migrations order by id")),
    CHAIN_NAMES.map((name) => ({ name })),
  );
  const second = openProjectionDb(minted);
  second.close();
  assert.equal(
    new DatabaseSync(minted)
      .prepare("select count(*) as n from __drizzle_migrations")
      .get().n,
    5,
  );

  // The file minted while a renamed directory shipped: the journal
  // holds a name the local chain no longer carries, so the reopen
  // re-runs that migration inside its transaction and the boot dies —
  // the round-two blocker's own failure mode, kept loud here so the
  // name pin above is never the only guard.
  const renamed = newDb();
  openProjectionDb(renamed).close();
  const rewriter = new DatabaseSync(renamed);
  rewriter
    .prepare("update __drizzle_migrations set name = ? where name = ?")
    .run(
      "20261207222354_light_union_jack",
      "20261207205844_panoramic_colossus",
    );
  rewriter.close();
  assert.throws(() => openProjectionDb(renamed), /event_buffer/);
});
