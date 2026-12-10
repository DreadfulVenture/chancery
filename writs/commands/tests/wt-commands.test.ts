// The worktree scripts' refusal gates and request payloads, pinned. The
// scripts live one directory up (writs/commands/wt, wt-done) and talk to the
// opencode server API; every test here drives the real script against a
// fixture git repo with a stub `opencode` first on PATH — no live service,
// no real session. The stub logs one tab-separated line per call (method,
// path, compact body), so the refusal order is assertable from the log: a
// refusal case must log nothing at all, and the happy path must archive
// (patch) before it deletes. Fixture paths are realpathed before use because
// git reports macOS symlink roots spelled differently than the paths a
// process sees, and the scripts compare $PWD against git's own output.

import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import assert from "node:assert/strict";

const SCRIPTS = path.resolve(import.meta.dirname, "..");
const WT = path.join(SCRIPTS, "wt");
const WT_DONE = path.join(SCRIPTS, "wt-done");

type Call = { method: string; target: string; body: unknown };

type RunResult = { exit: number | null; stdout: string; stderr: string };

function sh(dir: string, args: readonly string[]): void {
  execFileSync("git", args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
}

// One fixture checkout: a real git repo with one linked worktree, both under
// realpathed temp dirs. Returns the repo root, the worktree path, and the
// stub environment pieces the run helper needs.
function fixture(): {
  repo: string;
  worktree: string;
  stubDir: string;
  log: string;
} {
  const base = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "wt-test-")),
  );
  const repo = path.join(base, "repo");
  fs.mkdirSync(repo);
  sh(repo, ["init"]);
  sh(repo, ["config", "user.email", "test@example.com"]);
  sh(repo, ["config", "user.name", "wt test"]);
  fs.writeFileSync(path.join(repo, "README"), "fixture\n");
  sh(repo, ["add", "README"]);
  sh(repo, ["commit", "-m", "fixture"]);
  const worktree = path.join(base, "the-worktree");
  sh(repo, ["worktree", "add", worktree, "-b", "topic"]);
  const stubDir = path.join(base, "bin");
  fs.mkdirSync(stubDir);
  fs.writeFileSync(path.join(stubDir, "opencode"), STUB, { mode: 0o755 });
  return { repo, worktree, stubDir, log: path.join(base, "calls.log") };
}

// The stub answers the three shapes the scripts call and records everything.
// Responses bake the fixture's paths: the project list carries the repo root
// as canonical (the scripts resolve the project id from it), and the
// worktree create echoes a canned directory.
const STUB = `#!/bin/sh
method=$(printf '%s' "$2" | tr '[:lower:]' '[:upper:]')
target=$3
body=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--data" ]; then body=$arg; fi
  prev=$arg
done
if [ -n "$body" ]; then
  body=$(printf '%s' "$body" | jq -c . 2>/dev/null || printf '%s' "$body")
fi
printf '%s\\t%s\\t%s\\n' "$method" "$target" "$body" >> "$WT_STUB_LOG"
case "$target" in
  /api/project) printf '%s' "$WT_STUB_PROJECTS" ;;
  /api/worktree) printf '%s' "$WT_STUB_WORKTREE" ;;
  *) printf '{}' ;;
esac
`;

// One script run: the stated env is complete (the stub shadows any real
// opencode, the session id is the one the shell tool would inject — pass
// session as null to run without it), the cwd is where the script's $PWD
// lands, and stdout, stderr, and the exit code resolve together.
function runScript(
  script: string,
  cwd: string,
  env: Record<string, string>,
  args: readonly string[] = [],
  session: string | null = "ses_test",
): Promise<RunResult> {
  return new Promise((resolve) => {
    const childEnv: Record<string, string> = {
      PATH: `${env.stubDir}:${process.env.PATH ?? ""}`,
      HOME: process.env.HOME ?? "",
      WT_STUB_LOG: env.log,
      WT_STUB_PROJECTS: env.projects,
      WT_STUB_WORKTREE: env.worktree,
    };
    // Omitted entirely, not set to empty: the wt guard must see the key
    // genuinely absent, as a manual terminal run would.
    if (session !== null) childEnv.OPENCODE_SESSION_ID = session;
    const child: ChildProcess = spawn(script, [...args], {
      cwd,
      env: childEnv,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk));
    child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk));
    child.on("close", (code) => resolve({ exit: code, stdout, stderr }));
  });
}

function calls(log: string): Call[] {
  const text = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [method, target, body] = line.split("\t");
      return {
        method,
        target,
        body: body === "" ? undefined : JSON.parse(body),
      };
    });
}

test("wt-done refuses from the main checkout and changes nothing", async () => {
  const fx = fixture();
  const result = await runScript(WT_DONE, fx.repo, {
    stubDir: fx.stubDir,
    log: fx.log,
    projects: JSON.stringify([{ id: "prj_test", canonical: fx.repo }]),
    worktree: JSON.stringify({ directory: fx.worktree }),
  });
  assert.equal(result.exit, 1);
  assert.match(result.stdout, /refusing: this session is not in a worktree/);
  // A refusal is the whole act: no call reached the stub, so no state moved.
  assert.deepEqual(calls(fx.log), []);
});

test("wt-done refuses a dirty worktree without force and changes nothing", async () => {
  const fx = fixture();
  fs.writeFileSync(path.join(fx.worktree, "uncommitted"), "dirty\n");
  const result = await runScript(WT_DONE, fx.worktree, {
    stubDir: fx.stubDir,
    log: fx.log,
    projects: JSON.stringify([{ id: "prj_test", canonical: fx.repo }]),
    worktree: JSON.stringify({ directory: fx.worktree }),
  });
  assert.equal(result.exit, 1);
  assert.match(result.stdout, /refusing: the worktree is dirty/);
  assert.deepEqual(calls(fx.log), []);
  const listed = execFileSync("git", ["worktree", "list"], {
    cwd: fx.repo,
  }).toString();
  assert.match(listed, /the-worktree/, "the refused worktree must still exist");
});

test("wt-done with force archives before deleting, with a boolean force", async () => {
  const fx = fixture();
  fs.writeFileSync(path.join(fx.worktree, "uncommitted"), "dirty\n");
  const result = await runScript(
    WT_DONE,
    fx.worktree,
    {
      stubDir: fx.stubDir,
      log: fx.log,
      projects: JSON.stringify([{ id: "prj_test", canonical: fx.repo }]),
      worktree: JSON.stringify({ directory: fx.worktree }),
    },
    ["force"],
  );
  assert.equal(result.exit, 0, result.stderr);
  const log = calls(fx.log);
  const patch = log.findIndex((call) =>
    call.target.startsWith("/api/session/"),
  );
  const remove = log.findIndex((call) => call.method === "DELETE");
  // The recoverable order: the session archives first, so a delete failure
  // leaves an archived session with its worktree intact to unarchive and
  // retry.
  assert.ok(
    patch !== -1 && remove !== -1,
    `expected archive and delete, got ${JSON.stringify(log)}`,
  );
  assert.ok(patch < remove, "the archive must precede the delete");
  assert.deepEqual(log[patch]!.body, { archived: true });
  const removeBody = log[remove]!.body as {
    projectID: string;
    directory: string;
    force: boolean;
  };
  assert.equal(removeBody.projectID, "prj_test");
  assert.equal(removeBody.directory, fx.worktree);
  assert.equal(removeBody.force, true);
});

test("wt-done from a clean worktree proceeds without force", async () => {
  const fx = fixture();
  const result = await runScript(WT_DONE, fx.worktree, {
    stubDir: fx.stubDir,
    log: fx.log,
    projects: JSON.stringify([{ id: "prj_test", canonical: fx.repo }]),
    worktree: JSON.stringify({ directory: fx.worktree }),
  });
  assert.equal(result.exit, 0, result.stderr);
  const log = calls(fx.log);
  assert.equal(log.filter((call) => call.method === "DELETE").length, 1);
});

test("wt builds safe bodies for a quoted name and a quoted directory", async () => {
  const fx = fixture();
  const quoted = 'weird "name"';
  const quotedDir = path.join(path.dirname(fx.worktree), 'a "quoted" dir');
  const result = await runScript(
    WT,
    fx.repo,
    {
      stubDir: fx.stubDir,
      log: fx.log,
      projects: JSON.stringify([{ id: "prj_test", canonical: fx.repo }]),
      worktree: JSON.stringify({ directory: quotedDir }),
    },
    [quoted],
  );
  assert.equal(result.exit, 0, result.stderr);
  const log = calls(fx.log);
  const create = log.find(
    (call) => call.method === "POST" && call.target === "/api/worktree",
  );
  const move = log.find((call) => call.target.startsWith("/api/session/"));
  assert.ok(
    create && move,
    `expected create and move calls, got ${JSON.stringify(log)}`,
  );
  // Both payloads parse and round-trip the values a raw splice would mangle.
  assert.deepEqual(create.body, { projectID: "prj_test", name: quoted });
  assert.deepEqual(move.body, { directory: quotedDir });
});

test("wt refuses a missing session id before creating anything", async () => {
  const fx = fixture();
  const result = await runScript(
    WT,
    fx.repo,
    {
      stubDir: fx.stubDir,
      log: fx.log,
      projects: JSON.stringify([{ id: "prj_test", canonical: fx.repo }]),
      worktree: JSON.stringify({ directory: fx.worktree }),
    },
    ["some-name"],
    null,
  );
  assert.equal(result.exit, 1);
  assert.match(result.stderr, /session id required/);
  // The guard runs before the create call, so a manual terminal run leaves
  // no orphan worktree behind.
  assert.deepEqual(calls(fx.log), []);
});

test("wt-done refuses an empty project lookup before archiving", async () => {
  const fx = fixture();
  // The stub's project list matches nothing: the scripts resolve the
  // project id from the main checkout's canonical path, and a spelling the
  // server does not record (a symlinked path's other spelling, say) must
  // refuse while the session is still live and retryable.
  const result = await runScript(WT_DONE, fx.worktree, {
    stubDir: fx.stubDir,
    log: fx.log,
    projects: JSON.stringify([
      { id: "prj_test", canonical: "/somewhere/else" },
    ]),
    worktree: JSON.stringify({ directory: fx.worktree }),
  });
  assert.equal(result.exit, 1);
  assert.match(
    result.stdout,
    /refusing: no project record matches the main checkout/,
  );
  // The lookup ran; neither the archive nor the delete did.
  assert.deepEqual(
    calls(fx.log).filter((call) => call.method !== "GET"),
    [],
  );
});
