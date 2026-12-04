// The identity read's contract, pinned at the read itself (DV-673): only a
// complete row can become an identity, a present-but-incomplete row is
// retried a bounded number of times and then named as a failure, and
// undefined keeps its single meaning — the process is gone. The races that
// motivated the gate: a stat read landing inside the row's own write used
// to parse a truncated prefix, and the watcher decided on it — a short
// token list rendered starttime undefined (the recycled-slug branch took
// "undefined" for a foreign starttime), and an empty ps row read as a
// vanished process, a false wake.

import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { makeFakePs, makeProcRoot, statRow } from "./oc-wake-suite.ts";
import { readIdentity } from "../bin/identity.ts";

const STARTED = "Mon Nov 30 16:37:10 2026";

// readIdentity picks its source from the process environment; each case
// states the whole seam it wants (the other source forced unset) and the
// ambient environment is restored after.
function withSource<T>(
  env: Record<string, string | undefined>,
  fn: () => T,
): T {
  const keys = ["OC_WAKE_PROC_ROOT", "OC_WAKE_PS"];
  const saved = keys.map((key) => [key, process.env[key]] as const);
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("proc path: a complete stat row parses to the identity", () => {
  const proc = makeProcRoot({ "42": { starttime: "1000" } });
  const read = withSource(
    { OC_WAKE_PROC_ROOT: proc.root, OC_WAKE_PS: undefined },
    () => readIdentity("42"),
  );
  assert.deepEqual(read, { state: "S", starttime: "1000" });
});

test("proc path: a row cut mid-starttime never becomes an identity", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-wake-proc-"));
  fs.mkdirSync(path.join(root, "43"), { recursive: true });
  const full = statRow("43", "2000", "thief", "Z");
  // The cut lands inside the starttime digits: the prefix carries a start
  // the row never had, which is exactly the parseable lie the gate exists
  // for.
  fs.writeFileSync(
    path.join(root, "43", "stat"),
    full.slice(0, full.indexOf("2000") + 2),
  );
  assert.throws(
    () =>
      withSource({ OC_WAKE_PROC_ROOT: root, OC_WAKE_PS: undefined }, () =>
        readIdentity("43"),
      ),
    /stayed incomplete across 5 attempts/,
  );
});

test("proc path: a row that keeps its token count but loses the newline never parses", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-wake-proc-"));
  fs.mkdirSync(path.join(root, "44"), { recursive: true });
  // Every field present, newline lost: without the newline gate this parses
  // whole and would pass as the real thing.
  fs.writeFileSync(
    path.join(root, "44", "stat"),
    statRow("44", "1000").replace(/\n$/, ""),
  );
  assert.throws(
    () =>
      withSource({ OC_WAKE_PROC_ROOT: root, OC_WAKE_PS: undefined }, () =>
        readIdentity("44"),
      ),
    /stayed incomplete across 5 attempts/,
  );
});

test("proc path: a vanished process reads as gone", () => {
  const proc = makeProcRoot({});
  const read = withSource(
    { OC_WAKE_PROC_ROOT: proc.root, OC_WAKE_PS: undefined },
    () => readIdentity("45"),
  );
  assert.equal(read, undefined);
});

test("ps path: a complete row parses to the identity", () => {
  const ps = makeFakePs({ "511": { lstart: STARTED, stat: "S" } });
  const read = withSource(
    { OC_WAKE_PS: ps.script, OC_WAKE_PROC_ROOT: undefined },
    () => readIdentity("511"),
  );
  assert.deepEqual(read, { state: "S", starttime: STARTED });
});

test("ps path: a row caught with only the lstart rendered never becomes an identity", () => {
  // A row written up to the lstart but not yet the stat column: five
  // tokens, the shape a read mid-write actually catches.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-wake-ps-"));
  const short = path.join(dir, "ps");
  fs.writeFileSync(short, `#!/bin/sh\necho "${STARTED}"\n`, { mode: 0o755 });
  assert.throws(
    () =>
      withSource({ OC_WAKE_PS: short, OC_WAKE_PROC_ROOT: undefined }, () =>
        readIdentity("512"),
      ),
    /stayed incomplete across 5 attempts/,
  );
});

test("ps path: an empty row never reads as gone", () => {
  // An empty answer with a clean exit is a row mid-write, not a vanished
  // process — the false-vanish guard, since gone is the verdict that posts
  // a wake.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-wake-ps-"));
  const silent = path.join(dir, "ps");
  fs.writeFileSync(silent, "#!/bin/sh\ntrue\n", { mode: 0o755 });
  assert.throws(
    () =>
      withSource({ OC_WAKE_PS: silent, OC_WAKE_PROC_ROOT: undefined }, () =>
        readIdentity("513"),
      ),
    /stayed incomplete across 5 attempts/,
  );
});

test("ps path: ps exiting 1 is a gone process", () => {
  const ps = makeFakePs({});
  const read = withSource(
    { OC_WAKE_PS: ps.script, OC_WAKE_PROC_ROOT: undefined },
    () => readIdentity("514"),
  );
  assert.equal(read, undefined);
});
