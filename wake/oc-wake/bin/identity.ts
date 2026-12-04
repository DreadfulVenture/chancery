import { execFileSync } from "node:child_process";
import fs from "node:fs";

// A process's identity as the watcher compares it: the start time, as the
// platform's source renders it, and the one-letter state ('Z' is a zombie).
// The start time is only ever compared against another read from the same
// source, so its format carries no meaning beyond equality.
type Identity = { state: string; starttime: string };

// A row-level read answers one of three things: the identity, undefined
// when the process is gone (the only meaning undefined carries), or null
// when a row is present but incomplete. A read that straddles the row's own
// write can surface a truncated prefix, and a prefix is a parseable lie: a
// short token list renders the starttime undefined, a cut mid-digit renders
// a start the process never had — either would drive a verdict (recycled
// slug or vanished) the row never deserved. The row gate demands the
// source's complete shape, so only a whole row can become a decision.
type Row = Identity | undefined | null;

// The seams pick a source regardless of the host, so the tests cover both
// paths on any machine; production leaves them unset and the platform picks.
function source(): "proc" | "ps" {
  if (process.env.OC_WAKE_PROC_ROOT) return "proc";
  if (process.env.OC_WAKE_PS) return "ps";
  if (process.platform === "linux") return "proc";
  if (process.platform === "darwin") return "ps";
  throw new Error(
    `no process identity source on ${process.platform}: oc-wake reads /proc on Linux and ps on macOS`,
  );
}

// /proc/<pid>/stat, minus the comm field, as tokens: the first token after
// ')' is the state (field 3), the twentieth (field 22) the boot-relative
// starttime. The comm may carry spaces and parens, which is why the split
// waits for the last ')'. A complete row carries all 52 fields — 50 tokens
// after the comm — and ends with a newline; both facts are the
// completeness gate, because the newline is the only guard against a
// truncation that keeps the token count while cutting between the last
// field and it.
const STAT_ROW_TOKENS = 50;

function readProc(pid: string): Row {
  const root = process.env.OC_WAKE_PROC_ROOT || "/proc";
  let text: string;
  try {
    text = fs.readFileSync(`${root}/${pid}/stat`, "utf8");
  } catch (error) {
    // ENOENT is the only read failure that means gone. Any other failure
    // to read an entry that exists is not evidence of an exit, and an exit
    // verdict on it would post a wake nobody is owed — it surfaces instead.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(
      `reading ${root}/${pid}/stat failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!text.endsWith("\n")) return null;
  const tokens = text
    .slice(text.lastIndexOf(")") + 1)
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length !== STAT_ROW_TOKENS) return null;
  return { state: tokens[0], starttime: tokens[19] };
}

// macOS has no /proc; ps answers the same two facts. The absolute path keeps
// a PATH that puts another ps first (procps from a nix shell prints lstart
// differently) from splitting arm and check across two formats, and the
// pinned locale and zone make every read render the start time alike. lstart
// resolves to the second, so a pid recycled within the same second as the
// original start would pass as the same process.
//
// The row shape: lstart renders five space-separated tokens in the pinned C
// locale and the stat column one more. Anything shorter is a row caught
// mid-write (or a source rendering we do not recognize) and the starttime
// would join into a string the process never had — incomplete, not gone.
const PS_ROW_TOKENS = 6;

function readPs(pid: string): Row {
  let out: string;
  try {
    out = execFileSync(
      process.env.OC_WAKE_PS || "/bin/ps",
      ["-o", "lstart=", "-o", "stat=", "-p", pid],
      {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (error) {
    // ps exits 1 when no process matches the pid.
    if ((error as { status?: unknown }).status === 1) return undefined;
    throw new Error(
      `ps failed reading pid ${pid}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const fields = out.trim().split(/\s+/).filter(Boolean);
  if (fields.length !== PS_ROW_TOKENS) return null;
  const stat = fields.pop();
  if (stat === undefined) return null;
  return { state: stat[0], starttime: fields.join(" ") };
}

// A synchronous pause between retries: the caller's loop is sync, and the
// writes being raced finish in microseconds — one millisecond each is
// ample without touching the watcher's tick cadence.
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// An incomplete row gets a short bounded retry — the write the read
// straddles finishes in microseconds — and a source that stays incomplete
// across the budget is broken rather than racing, so the failure is named
// instead of decided from garbage.
const READ_ATTEMPTS = 5;

// undefined means the process is gone; a source that cannot answer throws.
export function readIdentity(pid: string): Identity | undefined {
  const usePs = source() === "ps";
  for (let attempt = 1; ; attempt += 1) {
    const row = usePs ? readPs(pid) : readProc(pid);
    if (row !== null) return row;
    if (attempt === READ_ATTEMPTS)
      throw new Error(
        `the identity read for pid ${pid} stayed incomplete across ${READ_ATTEMPTS} attempts`,
      );
    pause(1);
  }
}
