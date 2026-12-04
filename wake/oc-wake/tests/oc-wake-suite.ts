import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The oc-wake bin with its only trigger: --on-exit. The bin arms a detached
// watcher that polls the watched process and posts the host's schedule route
// with a one-shot `when: { in: "1 second" }`, so the fake host here answers
// that route and records what arrived. The watcher's fire semantics key on
// the stat STATE field (PRJ-383 review 179): a zombie or a vanished proc
// entry is "exited" — the orphan of a backgrounded command included — and
// the wake posts; an entry that exists but carries another starttime is the
// recycled-slug case: the watcher stops without a post. The scheduler, the
// tick loop, persistence, and delivery live in the host's own schedule
// service — upstream opencode code and its suite carry them — so these
// tests cover the wrapper's own surface. The /proc tree, the ps binary, the
// ticker, and the trace files are environment seams (OC_WAKE_PROC_ROOT,
// OC_WAKE_PS, OC_WAKE_TICK_MS, OC_WAKE_STATE_FILE, OC_WAKE_LOG_FILE) so the recycled
// cases are deterministic; no live service or real state dir is touched,
// and the fake host listens on 127.0.0.1 with an ephemeral port. Watchers
// a test leaves armed (a fake proc tree never vanishes on its own) are
// killed through the pid the CLI prints — the same cancel the docs name.

export const BIN = fileURLToPath(new URL("../bin/oc-wake", import.meta.url));
export const TICK = "60";
export const SEAM = { OC_WAKE_TICK_MS: TICK };

type Recorded = {
  method: string;
  path: string;
  authorization: string | undefined;
  body: unknown;
};

type FakeHostOptions = {
  respond?: (recorded: Recorded[]) => {
    status: number;
    body?: unknown;
    contentType?: string;
  };
};

export function spawnWatcher(
  env: Record<string, string | undefined>,
): ChildProcess {
  // The env map is the options.env member, never the options object itself:
  // a flat map as options drops the env back to inherited, and the child
  // runs the wrong mode.
  return spawn(process.execPath, [BIN], { env });
}

export function fakeHost(options: FakeHostOptions = {}) {
  let scheduleSeq = 0;
  const recorded: Recorded[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      recorded.push({
        method: request.method ?? "",
        path: request.url ?? "",
        authorization: request.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"),
      });
      const scripted = options.respond?.(recorded) ?? {
        status: 200,
        body: {
          data: {
            id: `sch_test${scheduleSeq}`,
            status: "active",
            nextDueAt: "soon",
          },
        },
      };
      response.writeHead(scripted.status, {
        "content-type": scripted.contentType ?? "application/json",
      });
      response.end(
        typeof scripted.body === "string"
          ? scripted.body
          : JSON.stringify(scripted.body ?? {}),
      );
    });
    request.on("error", () => {});
  });
  return new Promise<{
    url: string;
    recorded: () => Recorded[];
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      assert.ok(
        address && typeof address === "object",
        "the fake host bound a port",
      );
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        recorded: () => recorded,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

export function killWatcher(pid: number): void {
  // A capture can now precede the assertions that validate stdout, so a
  // failed arm can hand over 0 (kill would signal the process group) or
  // NaN; only a real pid is signalled.
  if (!(pid > 0)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone: the watcher finished its one job.
  }
}

// The stat row the bin parses: all 52 fields as /proc renders them — the
// state character (field 3) leads, the filler runs to field 52, and the
// terminating newline closes the row — so a fake row passes the identity
// read's completeness gate exactly as a real one would. The starttime is
// field 22, the twentieth token after the comm.
export function statRow(
  pid: string,
  starttime: string,
  comm = "node -e setTimeout (() => {}, 800)",
  state = "S",
): string {
  return `${pid} (${comm}) ${state} 1 1 1 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 ${starttime} 9999999 100 0 18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n`;
}

type ProcEntry = {
  /** The starttime token (field 22) the stat file advertises. */
  starttime: string;
  /** The state character; defaults to S (running, not a zombie). */
  state?: string;
  comm?: string;
};

type ProcTree = { root: string; entry: (pid: string) => ProcEntry | undefined };

// A fake /proc tree: only the files the bin reads exist.
export function makeProcRoot(
  entries: Record<string, ProcEntry | undefined>,
): ProcTree {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-wake-proc-"));
  for (const [pid, entry] of Object.entries(entries)) {
    if (entry === undefined) continue;
    writeEntry(root, pid, entry);
  }
  return { root, entry: (pid) => entries[pid] };
}

export function writeEntry(root: string, pid: string, entry: ProcEntry): void {
  fs.mkdirSync(path.join(root, pid), { recursive: true });
  fs.writeFileSync(
    path.join(root, pid, "stat"),
    statRow(pid, entry.starttime, entry.comm, entry.state),
  );
  fs.writeFileSync(path.join(root, pid, "cmdline"), "long-check\0--flag=1");
}

type PsRow = {
  /** The start time as `ps -o lstart=` prints it. */
  lstart: string;
  /** The `ps -o stat=` column; its first letter is the state. */
  stat?: string;
};

type FakePs = {
  script: string;
  set: (pid: string, row: PsRow | undefined) => void;
};

// A fake ps for the macOS identity path (OC_WAKE_PS): it answers the bin's
// `-o lstart= -o stat= -p <pid>` from one file per pid, and exits 1 with no
// output for a pid without one, as ps does for a missing process. The
// script leans on nothing outside itself — shell builtins only, its own
// directory from ${0%/*} — so the watcher's environment can lack PATH and
// the row lookup still lands where the fixture wrote it.
export function makeFakePs(rows: Record<string, PsRow>): FakePs {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-wake-ps-"));
  const script = path.join(dir, "ps");
  fs.writeFileSync(
    script,
    '#!/bin/sh\neval pid=\\${$#}\nrow="${0%/*}/rows/$pid"\n[ -f "$row" ] || exit 1\nwhile IFS= read -r line || [ -n "$line" ]; do printf \'%s\\n\' "$line"; done < "$row"\n',
    { mode: 0o755 },
  );
  fs.mkdirSync(path.join(dir, "rows"));
  const set = (pid: string, row: PsRow | undefined) => {
    const file = path.join(dir, "rows", pid);
    if (row === undefined) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, `${row.lstart}     ${row.stat ?? "S"}   \n`);
  };
  for (const [pid, row] of Object.entries(rows)) set(pid, row);
  return { script, set };
}

export function registrationFile(url: string, password?: string): string {
  const file = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "oc-wake-test-")),
    "service.json",
  );
  fs.writeFileSync(
    file,
    JSON.stringify({
      id: "svc_test",
      version: "2.2.5",
      url,
      pid: 1,
      ...(password ? { password } : {}),
    }),
  );
  return file;
}

// Per-test trace paths: the outcome records and the watcher's stderr trail
// under a scratch dir, so no test touches the user's real state dir.
export function tracePaths(): { state: string; log: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-wake-trace-"));
  return {
    state: path.join(dir, "oc-wake.jsonl"),
    log: path.join(dir, "oc-wake.log"),
  };
}

type RunResult = { exit: number | null; stdout: string; stderr: string };

export async function run(
  args: readonly string[],
  env: Record<string, string | undefined> = {},
  input: string | undefined = undefined,
): Promise<RunResult> {
  const child = spawn(process.execPath, [BIN, ...args], {
    env: { ...cleanEnv(), ...env },
  });
  return await collect(child, input);
}

// One collected child run: stdout, stderr, and its exit, resolved together.
// The watcher's stderr is invisible in production with no trace override
// (it rides the chancery stderr file); direct runs collect it so the
// anomalous-path lines stay testable.
export async function collect(
  child: ChildProcess,
  input?: string,
): Promise<RunResult> {
  return await new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk));
    child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk));
    child.on("close", (code, signal) =>
      resolve({ exit: code ?? signal ?? -1, stdout, stderr }),
    );
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

// The test process's own env can carry OPENCODE_* and OC_WAKE_* values (a
// tool shell's env reaches its children); every test states the whole env it
// wants, so both families are stripped and the overrides re-applied.
export function cleanEnv(): Record<string, string | undefined> {
  const clean: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) {
    clean[key] =
      key.startsWith("OPENCODE_") || key.startsWith("OC_WAKE_")
        ? undefined
        : value;
  }
  return clean;
}

// The watcher's env, complete: what the CLI parent assembles, stated in
// full for direct runs. `extra` adds discovery inputs and per-test message
// and trace-path tweaks.
export function watcherEnv(
  proc: ProcTree,
  pid: string,
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const entry = proc.entry(pid);
  assert.ok(
    entry,
    `the fake proc root must hold pid ${pid} for the watcher env`,
  );
  return {
    OC_WAKE_WATCHER: "1",
    OC_WAKE_PID: pid,
    OC_WAKE_STARTTIME: entry.starttime,
    OC_WAKE_MESSAGE: "wake me",
    OC_WAKE_NAME: `oc-wake on-exit ${pid}`,
    OC_WAKE_SESSION: "ses_target",
    OC_WAKE_PROC_ROOT: proc.root,
    ...SEAM,
    ...extra,
  };
}

type Outcome = {
  at?: string;
  watcher?: number;
  pid?: string;
  sessionID?: string;
  status?: string;
  scheduleId?: string;
  why?: string;
};

export function outcomeLines(stateFile: string): Outcome[] {
  let text = "";
  try {
    text = fs.readFileSync(stateFile, "utf8");
  } catch {
    return [];
  }
  return text
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Outcome);
}

export async function waitFor(
  probe: () => boolean,
  limit = 600,
): Promise<void> {
  for (let i = 0; i < limit && !probe(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (!probe()) throw new Error("waitFor: condition never held");
}

export const settle = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));
