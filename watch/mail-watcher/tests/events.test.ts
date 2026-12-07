import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openProjectionDb } from "../forgejo/projection/projection.ts";
import { eventIngestOf, execRunner } from "../daemon/events.ts";

// The event ingest arm (the probe slice): the rules behind the route's
// POST /emit and GET /events. The projection here is the real sqlite
// file through its migration chain — the buffer row's landing is read
// back from the file, not from a stub — and the sinks are fakes: the
// session sink's mail is a recorder, the desktop sink's runner is the
// arm's injected seam, so no test ever fires a real notification.
// Together they pin the probe's contract: buffer first, always; the
// subject fields are identity data validated per type; a sink failure
// is the answer's say-so and never costs the row; emitted events are a
// separate family — no stamps, no dedup, two emits are two rows.

const syntheticOf = () => {
  const mails: Array<{ sessionID: string; text: string }> = [];
  return {
    mails,
    synthetic: async (input: { sessionID: string; text: string }) => {
      mails.push(input);
      if (input.sessionID === "ses_gone") throw new Error("session is gone");
    },
  };
};

const ingestOf = (over: {
  run?: (bin: string, args: string[]) => Promise<void>;
  platform?: string;
  types?: Record<string, unknown>;
}) => {
  const dir = mkdtempSync(join(tmpdir(), "watcher-events-"));
  const projection = openProjectionDb(join(dir, "probe.db"));
  const mail = syntheticOf();
  const desktopRuns: Array<{ bin: string; args: string[] }> = [];
  const run =
    over.run ??
    (async (bin, args) => {
      desktopRuns.push({ bin, args });
    });
  const ingest = eventIngestOf({
    projection: () => projection,
    session: mail,
    debug: () => {},
    run,
    ...(over.platform ? { platform: over.platform } : {}),
    ...(over.types ? { types: over.types } : {}),
  });
  return {
    ingest,
    mails: mail.mails,
    desktopRuns,
    close: () => {
      projection.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
};

const REVIEW_READY = {
  type: "review-ready",
  repo: "acme/widgets",
  pr: 83,
  url: "https://forge.example/acme/widgets/pulls/83",
};

test("the ingest arm refuses, named, everything outside the type contract", async () => {
  const probe = ingestOf({});
  try {
    await assert.rejects(
      probe.ingest.emit({ ...REVIEW_READY, type: "mystery" }, "ses_1"),
      /type must be one of review-ready/,
    );
    await assert.rejects(
      probe.ingest.emit({ ...REVIEW_READY, repo: "not-a-repo" }, "ses_1"),
      /requires repo as owner\/name/,
    );
    await assert.rejects(
      probe.ingest.emit({ ...REVIEW_READY, pr: "many" }, "ses_1"),
      /requires pr as a number/,
    );
    await assert.rejects(
      probe.ingest.emit({ ...REVIEW_READY, url: "ftp://x" }, "ses_1"),
      /requires url as an http\(s\) url/,
    );
    await assert.rejects(
      probe.ingest.emit({ ...REVIEW_READY, sinks: ["pigeon"] }, "ses_1"),
      /sink must be one of session, desktop/,
    );
    await assert.rejects(
      probe.ingest.emit({ ...REVIEW_READY, targetSession: "ses_x" }, "ses_1"),
      /no session sink/,
    );
    await assert.rejects(
      probe.ingest.emit({ ...REVIEW_READY, sinks: "desktop" }, "ses_1"),
      /sinks must be an array/,
    );
    // Nothing refused ever buffered.
    assert.deepEqual(probe.ingest.events({}), []);
  } finally {
    probe.close();
  }
});

test("the buffer is the always-sink: the row lands before any sink, whatever the sinks' outcomes", async () => {
  const probe = ingestOf({});
  try {
    const answer = await probe.ingest.emit(REVIEW_READY, "ses_1");
    assert.equal(answer.ok, true);
    assert.equal(answer.buffered, true);
    // The full uuid rides the id: no 8-hex slice — the truncated mint
    // is a collision fuse in an append-only table.
    assert.match(
      answer.id,
      /^evt-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    assert.deepEqual(answer.sinks, []);
    const rows = probe.ingest.events({});
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, answer.id);
    assert.equal(rows[0].type, "review-ready");
    assert.equal(rows[0].repo, "acme/widgets");
    assert.equal(rows[0].pr, 83);
    assert.equal(rows[0].url, REVIEW_READY.url);
    assert.equal(rows[0].emitter, "ses_1");
    assert.ok(rows[0].emittedAt);

    // Two emits are two rows: no dedup, no claim — emitted events are
    // their own family.
    await probe.ingest.emit(REVIEW_READY, "ses_1");
    assert.equal(probe.ingest.events({}).length, 2);

    // A sink that cannot fire never costs the row: the desktop sink on
    // a non-darwin host says so, and the session sink's failed mail is
    // the answer's say-so — the rows stay either way.
    const linux = ingestOf({ platform: "linux" });
    try {
      const said = await linux.ingest.emit(
        { ...REVIEW_READY, sinks: ["desktop"] },
        "ses_1",
      );
      assert.deepEqual(said.sinks, [
        {
          sink: "desktop",
          ok: false,
          why: "the desktop sink cannot fire on this host: it is not darwin",
        },
      ]);
      assert.equal(linux.ingest.events({}).length, 1);
    } finally {
      linux.close();
    }
  } finally {
    probe.close();
  }
});

test("the session sink mails the caller by default and the named target, and says so when the mail fails", async () => {
  const probe = ingestOf({});
  try {
    await probe.ingest.emit(
      { ...REVIEW_READY, sinks: ["session"] },
      "ses_caller",
    );
    assert.equal(probe.mails.length, 1);
    assert.equal(probe.mails[0].sessionID, "ses_caller");
    assert.match(probe.mails[0].text, /review-ready/);
    assert.match(probe.mails[0].text, /acme\/widgets#83/);
    assert.ok(
      probe.mails[0].text.includes(REVIEW_READY.url),
      "the mail carries the subject url",
    );

    await probe.ingest.emit(
      { ...REVIEW_READY, sinks: ["session"], targetSession: "ses_named" },
      "ses_caller",
    );
    assert.equal(probe.mails[1].sessionID, "ses_named");

    const failed = await probe.ingest.emit(
      { ...REVIEW_READY, sinks: ["session"], targetSession: "ses_gone" },
      "ses_caller",
    );
    assert.equal(failed.sinks[0].ok, false);
    assert.match(failed.sinks[0].why ?? "", /ses_gone/);
    assert.equal(probe.ingest.events({}).length, 3, "the row stays");
  } finally {
    probe.close();
  }
});

test("the desktop sink composes the notification from the structured fields on darwin, and says it cannot fire elsewhere", async () => {
  // Both branches, forced: the platform predicate is the arm's
  // injected parameter, so every host runs the identical suite — no
  // assertion ever reads process.platform.
  const darwin = ingestOf({ platform: "darwin" });
  try {
    await darwin.ingest.emit({ ...REVIEW_READY, sinks: ["desktop"] }, "ses_1");
    assert.equal(darwin.desktopRuns.length, 1);
    assert.equal(darwin.desktopRuns[0].bin, "osascript");
    assert.deepEqual(darwin.desktopRuns[0].args, [
      "-e",
      'display notification "review-ready: acme/widgets#83" with title "chancery"',
    ]);
  } finally {
    darwin.close();
  }

  const linux = ingestOf({ platform: "linux" });
  try {
    const said = await linux.ingest.emit(
      { ...REVIEW_READY, sinks: ["desktop"] },
      "ses_1",
    );
    assert.deepEqual(said.sinks, [
      {
        sink: "desktop",
        ok: false,
        why: "the desktop sink cannot fire on this host: it is not darwin",
      },
    ]);
    assert.equal(linux.desktopRuns.length, 0);
    assert.equal(linux.ingest.events({}).length, 1);
  } finally {
    linux.close();
  }

  const boomed = ingestOf({
    platform: "darwin",
    run: async () => {
      throw new Error("osascript exploded");
    },
  });
  try {
    const answer = await boomed.ingest.emit(
      { ...REVIEW_READY, sinks: ["desktop"] },
      "ses_1",
    );
    assert.equal(answer.sinks[0].ok, false);
    assert.match(answer.sinks[0].why ?? "", /osascript exploded/);
    assert.equal(boomed.ingest.events({}).length, 1);
  } finally {
    boomed.close();
  }
});

test("the desktop exec's deadline fires: a wedged runner answers within the bound, not in it", async () => {
  // The real execFile runner against a real hanging process — sleep is
  // POSIX, so this runs identically on every host — with a short
  // injected timeout. The rejection is the deadline's own word.
  const started = Date.now();
  await assert.rejects(execRunner(150)("sleep", ["30"]), /failed/);
  assert.ok(Date.now() - started < 5_000, "the deadline fired, not the sleep");
});

test("the type contract's required list drives the validation: a second type with a subset validates by construction", async () => {
  const types = {
    "review-ready": {
      required: ["repo", "pr", "url"],
      headline: (s: { repo?: string }) => `review-ready: ${s.repo}`,
      mail: (s: { repo?: string }) => `review-ready ${s.repo}`,
    },
    "repo-quiet": {
      required: ["repo"],
      headline: (s: { repo?: string }) => `quiet: ${s.repo}`,
      mail: (s: { repo?: string }) => `quiet ${s.repo}`,
    },
  };
  const probe = ingestOf({ types });
  try {
    // The subset type needs only its repo: no url, no pr, and the row
    // lands with the absent fields null.
    const answer = await probe.ingest.emit(
      { type: "repo-quiet", repo: "acme/widgets" },
      "ses_1",
    );
    assert.equal(answer.ok, true);
    const row = probe.ingest.events({})[0];
    assert.equal(row.repo, "acme/widgets");
    assert.equal(row.pr, null);
    assert.equal(row.url, null);

    // The full type still refuses when its own required fields are
    // missing — the map entry is the single source, per type.
    await assert.rejects(
      probe.ingest.emit(
        { type: "review-ready", repo: "acme/widgets", pr: 9 },
        "ses_1",
      ),
      /requires url as an http\(s\) url/,
    );

    // A required field with no validator is the map author's bug,
    // named — never a silent skip.
    const broken = ingestOf({
      types: {
        "review-ready": {
          required: ["repo", "mystery"],
          headline: () => "x",
          mail: () => "x",
        },
      },
    });
    try {
      await assert.rejects(
        broken.ingest.emit({ type: "review-ready", repo: "acme/one" }, "s"),
        /requires an unknown subject field "mystery"/,
      );
    } finally {
      broken.close();
    }
  } finally {
    probe.close();
  }
});

test("the odd pr spellings refuse named instead of transmuting: hex, exponent, and float stay out", async () => {
  const probe = ingestOf({});
  try {
    await assert.rejects(
      probe.ingest.emit({ ...REVIEW_READY, pr: "0x10" }, "ses_1"),
      /requires pr as a number \(got "0x10"\)/,
    );
    await assert.rejects(
      probe.ingest.emit({ ...REVIEW_READY, pr: "1e2" }, "ses_1"),
      /requires pr as a number \(got "1e2"\)/,
    );
    await assert.rejects(
      probe.ingest.emit({ ...REVIEW_READY, pr: "12.5" }, "ses_1"),
      /requires pr as a number/,
    );
    // The plain decimal string still lands as its number.
    await probe.ingest.emit({ ...REVIEW_READY, pr: "84" }, "ses_1");
    assert.equal(probe.ingest.events({})[0].pr, 84);
  } finally {
    probe.close();
  }
});

test("a sink name twice is said once: one dispatch, one outcome, one mail", async () => {
  const probe = ingestOf({});
  try {
    const answer = await probe.ingest.emit(
      { ...REVIEW_READY, sinks: ["session", "session"] },
      "ses_1",
    );
    assert.equal(answer.sinks.length, 1);
    assert.equal(probe.mails.length, 1);
  } finally {
    probe.close();
  }
});

test("a buffer failure refuses the emit whole: no row, no sink run, the error named", async () => {
  const dir = mkdtempSync(join(tmpdir(), "watcher-events-bufferfail-"));
  try {
    const mail = syntheticOf();
    const desktopRuns: Array<unknown> = [];
    const ingest = eventIngestOf({
      projection: () => {
        throw new Error("the projection file is gone");
      },
      session: mail,
      debug: () => {},
      run: async (bin, args) => {
        desktopRuns.push({ bin, args });
      },
      platform: "darwin",
    });
    await assert.rejects(
      ingest.emit({ ...REVIEW_READY, sinks: ["desktop", "session"] }, "ses_1"),
      /the projection file is gone/,
    );
    assert.equal(desktopRuns.length, 0);
    assert.equal(mail.mails.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the buffer's read filters by repo and emitter and bounds the page, newest first", async () => {
  const probe = ingestOf({});
  try {
    await probe.ingest.emit(
      { ...REVIEW_READY, repo: "acme/one", pr: 1 },
      "ses_1",
    );
    await probe.ingest.emit(
      { ...REVIEW_READY, repo: "acme/two", pr: 2 },
      "ses_2",
    );
    await probe.ingest.emit(
      { ...REVIEW_READY, repo: "acme/one", pr: 3 },
      "ses_1",
    );
    assert.equal(probe.ingest.events({ repo: "acme/one" }).length, 2);
    assert.equal(probe.ingest.events({ session: "ses_2" }).length, 1);
    const limited = probe.ingest.events({ limit: 2 });
    assert.equal(limited.length, 2);
    assert.ok(limited[0].emittedAt >= limited[1].emittedAt);
  } finally {
    probe.close();
  }
});
