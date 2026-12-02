/**
 * The zenigata runtime acceptance harness (PRJ-548): it stands the whole
 * PACKAGED runtime up through the exact service-shaped invocation — one
 * env file sourced into the package's launcher (the bin a unit's
 * ExecStart runs), plus the deployment's own opencode.jsonc placed in the
 * config directory the launcher points the serve at — and runs the
 * review-shaped pass against it. This is the file the flake's
 * zenigata-runtime-compat check invokes in one line; the Makefile's
 * test-runtime-compat target invokes the same thing, so the check runs
 * with or without nix.
 *
 * Nothing between the env file and a reviewable stack: the launcher
 * starts the packaged serve inside the config directory — the package's
 * floor as opencode.json and, when the deployment ships one, its
 * opencode.jsonc beside it, the v2.3.0 serve reading both and layering
 * the jsonc over the json — and execs the bot beside it. The deployment's
 * file carries the fixture's model route and forge MCP — the
 * deployment-injected
 * credential-bearing surfaces (PRJ-501) — and layers over the package
 * floor through the serve's own precedence.
 *
 * The harness lives here end to end: its own XDG-pinned workspace, the
 * scripted OpenAI-compatible mock (fixtures/zt-openai-mock.ts) serving
 * the chat turns and the model catalog, the local fakes
 * (fixtures/zt-accept-fakes.ts) carrying the forge adapter and the MCP
 * forge surface, the fixture bare repository the review pipeline clones,
 * and a readiness poll that waits for the model wiring rather than a
 * bound port. The driver probes (runtime-compat.ts) run against the
 * stack's serve; the review pass posts one review event through the
 * bot's intake and asserts the landed review on the fake forge.
 *
 * DV-626 runs the stack three times. Boot #1 wires the memory plugin the
 * way the deployment does (MEMORY_DAEMON_URL, MEMORY_INITIATOR, MEMORY_APP,
 * MEMORY_QUEUE_DIR in the env file — the plugin composes its MCP endpoint
 * and lineage params from them) and asserts the memory-in-session legs:
 * the tools' arrival, the review pass's recall, and the reply flow's
 * session-native remember, against the fakes' memory door. Boot #2 ships
 * the same runtime with NO memory wiring — the plugin fails to load by
 * name and every memory leg is inert. Boot #3 wires the plugin against a
 * DEAD daemon — the review must complete anyway, and the serve's own log
 * file must name the memory failure at default verbosity (the surface
 * that survived the pipeline's gateway retirement).
 *
 * Exit 0 only when the probes and the passes ran and passed; a skip or a
 * partial run is a failure.
 *
 * Exit codes: 0 pass, 1 failure, 2 usage.
 */

import { spawn, spawnSync } from "node:child_process";
import type { Boot, PassDeps } from "./runtime-compat-passes.ts";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SERVE_KEY = "zt-accept-key";
const READY_TIMEOUT_MS = 240_000;
const RUN_TIMEOUT_MS = 240_000;
const CATALOG = {
  openai: {
    id: "openai",
    name: "ZT Accept Catalog",
    env: [] as string[],
    models: {},
  },
};
const REPO = "zt-accept/widgets";
const PR = 7;

interface RunnerArgs {
  runtime: string;
  testDir: string | null;
  keep: boolean;
}

function usage(message: string): never {
  console.error(`zt accept: ${message}`);
  console.error(
    "usage: node runtime-compat-run.ts --runtime <path> [--test-dir <dir>] [--keep]",
  );
  process.exit(2);
}

function parseArgs(argv: string[]): RunnerArgs {
  const parsed: {
    runtime: string | null;
    testDir: string | null;
    keep: boolean;
  } = {
    runtime: null,
    testDir: null,
    keep: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--keep") {
      parsed.keep = true;
      continue;
    }
    const value = argv[i + 1];
    if (flag === "--runtime") {
      parsed.runtime = value;
      i++;
    } else if (flag === "--test-dir") {
      parsed.testDir = value;
      i++;
    } else {
      usage(`unknown argument ${flag}`);
    }
  }
  if (parsed.runtime === null || !existsSync(parsed.runtime)) {
    usage("--runtime must name a built zenigata-runtime package path");
  }
  return {
    runtime: parsed.runtime,
    testDir: parsed.testDir,
    keep: parsed.keep,
  };
}

/** One free loopback port, released immediately for the caller to bind. */
function freePort(): Promise<number> {
  return new Promise<number>((resolvePort, rejectPort) => {
    const server: Server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = server.address()?.port;
      if (port === undefined) {
        rejectPort(new Error("no port"));
        return;
      }
      server.close(() => resolvePort(port));
    });
    server.on("error", rejectPort);
  });
}

/** Coreutils only, resolved from the host: a profile `bin` can carry more
 * than coreutils (the build host's own node or git among it), so `ls` is
 * resolved to its real store path and the session shell's base PATH stays
 * free of the toolchain the wrapper's suffix must alone supply. */
function coreutilsPath(): string {
  const which = spawnSync("which", ["ls"], { encoding: "utf8" });
  const dir = which.status === 0 ? dirname(which.stdout.trim()) : "/usr/bin";
  const real = spawnSync("readlink", ["-f", join(dir, "ls")], {
    encoding: "utf8",
  });
  const resolved = real.status === 0 ? real.stdout.trim() : "";
  if (resolved.startsWith("/nix/store/")) return dirname(resolved);
  return dir;
}

/** Run git in the fixture scratch tree; a failure throws named. */
function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr ?? ""}`);
  }
  return result.stdout;
}

const scriptDir = dirname(fileURLToPath(import.meta.url));

const args = parseArgs(process.argv.slice(2));
const testDir = resolve(args.testDir ?? scriptDir);
const runtime = resolve(args.runtime);
const compatTest = join(testDir, "runtime-compat.ts");
const mockScript = join(testDir, "fixtures", "zt-openai-mock.ts");
const fakesScript = join(testDir, "fixtures", "zt-accept-fakes.ts");
// The passes module rides testDir like every other harness file: the
// static-relative form would resolve against the runner's own copy
// location, which the flake check's single-file store path flattens.
const passesPath = join(testDir, "runtime-compat-passes.ts");
const passes = (await import(pathToFileURL(passesPath).href)) as {
  reviewPass: (
    boot: Boot,
    deps: PassDeps,
    n: number,
    expectMemoryRecall: boolean,
    expectMemoryFailure?: boolean,
  ) => Promise<void>;
  replyPass: (boot: Boot, deps: PassDeps) => Promise<void>;
};
for (const path of [compatTest, mockScript, fakesScript, passesPath]) {
  if (!existsSync(path)) usage(`missing harness file ${path}`);
}

const workspace = mkdtempSync(join(tmpdir(), "zt-accept-"));
const dirs = {
  home: join(workspace, "h"),
  data: join(workspace, "data"),
  state: join(workspace, "state"),
  cache: join(workspace, "cache"),
  proj: join(workspace, "proj"),
  botState: join(workspace, "bot-state"),
};

console.log(`zt accept: workspace ${workspace}`);

/** Every spawned child, across both boots, killed with its process group
 * on exit — a boot's mock, fakes, and stack all carry detached:true so
 * one kill takes the whole group. */
let children: Array<ReturnType<typeof spawn>> = [];
/** The most recent boot's bound ports, readable by the failure diagnostics. */
let mockBound: string | null = null;
let fakeBound: string | null = null;
let exitCode = 1;

// The fixture repository's refs and the nologin stub, composed once before
// any boot and read by every boot's composition.
let headSha = "";
let baseSha = "";
let cloneUrl = "";
let stubShell = "";

process.on("exit", () => {
  for (const child of children) {
    if (child && child.exitCode === null && child.pid) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
  }
  if (!args.keep && workspace.startsWith(tmpdir())) {
    rmSync(workspace, { recursive: true, force: true });
  }
});

/**
 * One boot: the mock, the fakes, the composed config home, the env file,
 * and the launcher, waited out to the readiness poll. The memory mode
 * decides the plugin's wiring: `wired` composes it against the fakes'
 * memory door; `down` composes it against a dead port so the plugin
 * loads and its registration never reaches a daemon; `absent` ships no
 * wiring and the plugin fails its load by name.
 */
async function boot(opts: {
  memory: "wired" | "absent" | "down";
  name: string;
  /** The `wired` boots' mock scripts the review chain's memory hop (the
   * plugin-live serve's reviewer session recalls between the skill load
   * and the diff look); the `down` and `absent` boots' ship none — a hop
   * a serve whose memory is broken cannot settle would stall the whole
   * review pass against the run deadline. */
  memoryHops: boolean;
}): Promise<Boot> {
  const servePort = await freePort();
  const botPort = await freePort();

  const mockPort = await freePort();
  const mock = spawn(process.execPath, [mockScript], {
    env: {
      ...process.env,
      ZT_MOCK_PORT: String(mockPort),
      ZT_MOCK_PORT_FILE: join(workspace, `mock-port-${opts.name}`),
      ZT_MOCK_CATALOG_FILE: join(workspace, "catalog.json"),
      ZT_MOCK_READ_TARGET: join(dirs.proj, "zt-worker-read.txt"),
      ZT_MOCK_READ_MARKER: "zt-accept-worker-read-ok",
      // The review flow's post args: the fake forge's identity.
      ZT_MOCK_REPO: REPO,
      ZT_MOCK_PR: String(PR),
      ZT_MOCK_HEAD_SHA: headSha,
      // The review chain's memory hop (boot #1): a serve with the plugin
      // live recalls through the session; the chain waits for that
      // result before it posts.
      ...(opts.memoryHops ? { ZT_MOCK_MEMORY_HOPS: "1" } : {}),
    },
    cwd: dirs.proj,
    detached: true,
    stdio: ["ignore", "inherit", "inherit"],
  });
  children.push(mock);
  const mockPortFile = join(workspace, `mock-port-${opts.name}`);
  let mockPortBound: string | null = null;
  for (let i = 0; i < 100 && mockPortBound === null; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (existsSync(mockPortFile)) {
      mockPortBound = readFileSync(mockPortFile, "utf8").trim();
    }
  }
  if (!mockPortBound) throw new Error("the mock never bound a port");
  const mockEvents = `http://127.0.0.1:${mockPortBound}/events`;

  const fakePort = await freePort();
  const fakes = spawn(process.execPath, [fakesScript], {
    env: {
      ...process.env,
      ZT_FAKE_PORT: String(fakePort),
      ZT_FAKE_PORT_FILE: join(workspace, `fake-port-${opts.name}`),
      ZT_FAKE_HEAD_SHA: headSha,
      ZT_FAKE_BASE_SHA: baseSha,
      ZT_FAKE_CLONE_URL: cloneUrl,
      ZT_FAKE_REPO: REPO,
      ZT_FAKE_PR: String(PR),
    },
    cwd: dirs.proj,
    detached: true,
    stdio: ["ignore", "inherit", "inherit"],
  });
  children.push(fakes);
  const fakePortFile = join(workspace, `fake-port-${opts.name}`);
  let fakePortBound: string | null = null;
  for (let i = 0; i < 100 && fakePortBound === null; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (existsSync(fakePortFile)) {
      fakePortBound = readFileSync(fakePortFile, "utf8").trim();
    }
  }
  if (!fakePortBound) throw new Error("the fakes never bound a port");
  const fakeBase = `http://127.0.0.1:${fakePortBound}`;

  // The deployment's config, as the deployment ships it: one
  // opencode.jsonc placed beside the package floor's opencode.json in the
  // config directory, the two-file shape the v2.3.0 serve's own
  // precedence layers (both files load from one directory, jsonc wins for
  // settings). The fixture's file carries the model route and the forge
  // MCP the reviewer posts through — the credential-bearing surfaces the
  // deployment injects (PRJ-501), here pointing at the local fakes — and
  // its permission rows land after the floor's, so the worker child's
  // read allows and the reviewer's forge-tool row are what beat the
  // floor's deny-all. The memory floor's rule file rides the `instructions`
  // route the deployment composes (DV-626): the runtime ships no floor,
  // the daemon renders it, and the deployment names the rendered file here.
  const configHome = join(workspace, `config-home-${opts.name}`);
  mkdirSync(configHome, { recursive: true });
  symlinkSync(
    join(runtime, "share/zenigata/opencode-home/opencode.json"),
    join(configHome, "opencode.json"),
  );
  symlinkSync(
    join(runtime, "share/zenigata/opencode-home/agent"),
    join(configHome, "agent"),
  );
  symlinkSync(
    join(runtime, "share/zenigata/opencode-home/skills"),
    join(configHome, "skills"),
  );
  const floorPath = join(configHome, "zt-floor.md");
  writeFileSync(
    floorPath,
    [
      "# Standing rules",
      "",
      "Recall before substantive work in an unfamiliar area, and again mid-task when you need specifics you do not have.",
      "A fact worth keeping this session: write it the same turn it lands.",
    ].join("\n"),
  );
  const overridePath = join(configHome, "opencode.jsonc");
  writeFileSync(
    overridePath,
    JSON.stringify(
      {
        model: "openai/reviewer",
        agents: {
          "zenigata-reviewer": { model: "openai/reviewer" },
          "zt-worker": { mode: "subagent", model: "openai/worker" },
        },
        providers: {
          openai: {
            package: "@opencode/ai/providers/openai/chat",
            name: "ZT Mock via OpenAI",
            settings: {
              baseURL: `http://127.0.0.1:${mockPortBound}/v1`,
              apiKey: "zt-accept-dummy",
            },
            models: {
              reviewer: { name: "Reviewer" },
              worker: { name: "Worker" },
            },
          },
        },
        mcp: {
          ztforge: {
            type: "remote",
            url: `${fakeBase}/mcp`,
            enabled: true,
          },
        },
        instructions: [floorPath],
        // The permission rows named for the surfaces the override wires
        // (the action format the v2.3.0 source composes): the worker's
        // read — whose target sits outside the session's own directory,
        // so the path action rides beside it — and the reviewer's forge
        // tool. No row names any memory tool: under the session stamp's
        // allow-all the memory tools ride unnamed, which is exactly the
        // arrival the probes settle.
        permissions: [
          { action: "read", resource: "*", effect: "allow" },
          { action: "external_directory", resource: "*", effect: "allow" },
          { action: "ztforge_create_review", resource: "*", effect: "allow" },
        ],
      },
      null,
      2,
    ),
  );

  // The fixture env file — the EnvironmentFile a unit declares, sourced
  // with `set -a` exactly as the operator's invocation does. Every secret
  // and endpoint the stack needs rides here; nothing is assembled.
  const envFile = join(workspace, `zenigata-${opts.name}.env`);
  const envLines = [
    `ZENIGATA_STATE_DIR=${dirs.botState}`,
    `ZENIGATA_ALLOWED_LOGINS=example-user`,
    `ZENIGATA_LISTEN_PORT=${botPort}`,
    `OPENCODE_SERVE_PORT=${servePort}`,
    // The deployment's config placement: the composed directory holding
    // the package floor and the deployment's opencode.jsonc — the
    // launcher's config-home default yields when a deployment ships no
    // file.
    `OPENCODE_CONFIG_DIR=${configHome}`,
    `ZENIGATA_OPENCODE_KEY=${SERVE_KEY}`,
    `ZENIGATA_ADAPTER_URL=${fakeBase}`,
    `ZENIGATA_ADAPTER_TOKEN=adapter-secret`,
    `ZENIGATA_EVENT_TOKEN=event-secret`,
    `ZENIGATA_FORGE_URL=https://forge.example.invalid`,
    // The memory plugin's wiring (DV-626), the way the deployment ships
    // it: the daemon base URL the plugin composes its MCP endpoint and
    // lineage params from, the lineage declaration, the client identity
    // the registry keys on, and the capture queue the daemon drains —
    // the same directory the daemon was composed to read, so nothing the
    // plugin enqueues lands in a directory nothing reads. The `down`
    // mode composes the same wiring against a dead port: the plugin
    // loads, its registration never reaches a daemon, and every memory
    // leg fails at its own call. The `absent` mode ships none of it —
    // the plugin fails at load by name, and the memory legs go inert.
    ...(opts.memory === "wired"
      ? [
          `MEMORY_DAEMON_URL=${fakeBase}/memory-mcp`,
          `MEMORY_INITIATOR=agent`,
          `MEMORY_APP=zenigata`,
          `MEMORY_QUEUE_DIR=${join(dirs.home, "memory-queue")}`,
        ]
      : opts.memory === "down"
        ? [
            `MEMORY_DAEMON_URL=http://127.0.0.1:9/memory-mcp`,
            `MEMORY_INITIATOR=agent`,
            `MEMORY_APP=zenigata`,
            `MEMORY_QUEUE_DIR=${join(dirs.home, "memory-queue")}`,
          ]
        : []),
    `OPENCODE_DISABLE_MODELS_FETCH=1`,
    `OPENCODE_MODELS_PATH=${join(workspace, "catalog.json")}`,
    `OPENCODE_MODELS_URL=http://127.0.0.1:${mockPortBound}`,
    `http_proxy=http://127.0.0.1:9`,
    `https_proxy=http://127.0.0.1:9`,
    `no_proxy=127.0.0.1,localhost`,
    `HOME=${dirs.home}`,
    `XDG_CONFIG_HOME=${join(workspace, "xdg-config")}`,
    `XDG_DATA_HOME=${dirs.data}`,
    `XDG_STATE_HOME=${dirs.state}`,
    `XDG_CACHE_HOME=${dirs.cache}`,
  ];
  writeFileSync(envFile, `${envLines.join("\n")}\n`);

  // THE INVOCATION (PRJ-548's definition of done): the env file sourced,
  // the package's launcher started — the deployment's config rides no env
  // var; it is the file the config home directory places beside the
  // floor. One process pair, zero manual assembly — this is the whole
  // story between the env file and a running, reviewable stack. The
  // nologin stub stays: a boot whose session shell stops winning the
  // spawn layer dies exactly the deployed way.
  const launcher = join(runtime, "bin", "zenigata-stack");
  const stack = spawn(
    "/bin/sh",
    ["-c", `set -a; . '${envFile}'; set +a; exec '${launcher}'`],
    {
      env: {
        ...process.env,
        PATH: coreutilsPath(),
        SHELL: stubShell,
      },
      cwd: dirs.proj,
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
    },
  );
  children.push(stack);

  // Readiness is not a bound port: the config plugins finish loading after
  // the listener comes up, so the poll waits until the provider route
  // answers — the moment the model wiring the tests depend on is live.
  // Each attempt carries its own timeout, so a serve that accepts and
  // never answers fails the attempt and the wall-clock bound reaches the
  // named failure instead of hanging past every bound.
  const serveUrl = `http://127.0.0.1:${servePort}`;
  const startedAt = Date.now();
  let ready = false;
  while (Date.now() - startedAt < READY_TIMEOUT_MS) {
    if (stack.exitCode !== null) {
      throw new Error("the stack exited before readiness");
    }
    const auth = Buffer.from(`opencode:${SERVE_KEY}`).toString("base64");
    const ok = await fetch(`${serveUrl}/api/provider/openai`, {
      headers: { Authorization: `Basic ${auth}` },
      signal: AbortSignal.timeout(15_000),
    })
      .then((r) => r.ok)
      .catch(() => false);
    if (ok) {
      ready = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!ready) {
    throw new Error(
      `the serve's model wiring never came up within ${READY_TIMEOUT_MS / 1000}s`,
    );
  }
  console.log(
    `zt accept: boot ${opts.name} ready after ${
      Math.round((Date.now() - startedAt) / 100) / 10
    }s`,
  );

  mockBound = mockPortBound;
  fakeBound = fakePortBound;

  return {
    serveUrl,
    botBase: `http://127.0.0.1:${botPort}`,
    mockEvents,
    fakeBase,
    mockBound: mockPortBound,
    fakeBound: fakePortBound,
    envFile,
    stack,
    configHome,
  };
}

/** One compat-test invocation against a boot: the probes' file runs with
 * the boot's serve and its mode (`ZT_RUNTIME_MEMO`), which decides the
 * memory-specific asserts the probes run. A skip is a failure; the
 * environment always provides the variables. */
function runCompat(boot: Boot, mode: "present" | "absent"): void {
  const testEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: dirs.home,
    XDG_CONFIG_HOME: join(workspace, "xdg-config"),
    XDG_DATA_HOME: dirs.data,
    XDG_STATE_HOME: dirs.state,
    XDG_CACHE_HOME: dirs.cache,
    ZT_RUNTIME_SERVE_URL: boot.serveUrl,
    ZT_RUNTIME_SERVE_KEY: SERVE_KEY,
    ZT_RUNTIME_MOCK_EVENTS: boot.mockEvents,
    ZT_RUNTIME_DIST: join(runtime, "dist"),
    ZT_RUNTIME_MEMO: mode,
  };
  const test = spawnSync(process.execPath, [compatTest], {
    env: testEnv,
    cwd: dirs.proj,
    encoding: "utf8",
  });
  process.stdout.write(test.stdout ?? "");
  process.stderr.write(test.stderr ?? "");
  if (test.status !== 0) {
    throw new Error(`the compat tests failed (${test.status})`);
  }
  if (!/^.*compat ok/m.test(test.stdout ?? "")) {
    throw new Error("the compat tests did not run to completion");
  }
}

async function main(): Promise<void> {
  // The serve's model catalog comes from the check itself: the minimal
  // fixture as the boot-time floor (MODELS_PATH) and the mock as the
  // refresh source (MODELS_URL), so the catalog populates over loopback
  // with no network.
  writeFileSync(
    join(workspace, "catalog.json"),
    JSON.stringify(CATALOG, null, 2),
  );

  // The worker child's read target: a marker file in the project
  // directory, whose content the child's read tool call must return for
  // the check to count the call as succeeded under the config floor.
  writeFileSync(
    join(dirs.proj, "zt-worker-read.txt"),
    "zt-accept-worker-read-ok: the tool-using child read this file\n",
  );

  // The nologin stub every boot spawns the launcher under: a session
  // shell the config's `shell` key does not override dies exactly the
  // deployed way.
  stubShell = join(workspace, "nologin-shell");
  writeFileSync(
    stubShell,
    "#!/bin/sh\necho 'This account is currently not available.'\nexit 1\n",
  );
  chmodSync(stubShell, 0o755);

  // The pass machinery's state: the bot's journal, the serve's log dir,
  // and the fixture identity, composed once for all three boots.
  const deps: PassDeps = {
    botState: dirs.botState,
    serveDataDir: dirs.data,
    headSha,
    repo: REPO,
    pr: PR,
    runTimeoutMs: RUN_TIMEOUT_MS,
  };

  const boot1 = await boot({
    memory: "wired",
    name: "memo",
    memoryHops: true,
  });
  runCompat(boot1, "present");
  await passes.reviewPass(boot1, deps, 1, true);
  await passes.replyPass(boot1, deps);

  const boot2 = await boot({
    memory: "absent",
    name: "memoless",
    memoryHops: false,
  });
  runCompat(boot2, "absent");
  await passes.reviewPass(boot2, deps, 2, false);

  // The daemon-down boot (DV-626 review 22017): the same wired shape with
  // the daemon's URL a dead port — the plugin loads, its registration
  // never finds a daemon, and the review must complete anyway while the
  // serve's log names what failed at its default verbosity. The runs
  // share the bot's state dir, so the pass's event id is its own.
  const boot3 = await boot({
    memory: "down",
    name: "memodown",
    memoryHops: false,
  });
  await passes.reviewPass(boot3, deps, 3, false, true);
}

try {
  // The serve's cwd is a git repo in the workspace: the project-directory
  // shape a deployment's cwd has.
  spawnSync("git", ["init", "-q", dirs.proj], { stdio: "ignore" });
  if (!existsSync(join(dirs.proj, ".git"))) {
    throw new Error("git init failed; the serve's project directory needs it");
  }

  // The fixture repository the review pipeline clones (file:// scheme,
  // allowed by the pipeline's clone allowlist): two branches, base and
  // main, one commit apart.
  const scratch = join(workspace, "scratch");
  git(workspace, ["init", "-q", "-b", "main", scratch]);
  git(scratch, ["config", "user.email", "zt-accept@example.invalid"]);
  git(scratch, ["config", "user.name", "ZT Accept"]);
  writeFileSync(join(scratch, "README.md"), "base line\n");
  git(scratch, ["add", "README.md"]);
  git(scratch, ["commit", "-q", "-m", "base"]);
  git(scratch, ["branch", "base"]);
  writeFileSync(join(scratch, "README.md"), "base line\nchanged line\n");
  git(scratch, ["add", "README.md"]);
  git(scratch, ["commit", "-q", "-m", "the fixture change"]);
  git(workspace, [
    "clone",
    "-q",
    "--bare",
    scratch,
    join(workspace, "fixture.git"),
  ]);
  headSha = git(scratch, ["rev-parse", "main"]).trim();
  baseSha = git(scratch, ["rev-parse", "base"]).trim();
  cloneUrl = `file://${join(workspace, "fixture.git")}`;

  for (const dir of Object.values(dirs)) {
    if (dir === dirs.proj) continue;
    mkdirSync(dir, { recursive: true });
  }

  await main();
  exitCode = 0;
} catch (error) {
  console.error(`zt accept: ${String(error)}`);
  // The failure diagnostics: the mock's rows carry the reads, denials,
  // and probe results; the fake forge's events name the surfaces that
  // were and were not reached — the runner prints what a manual probe
  // would read before its children go down with it.
  if (mockBound !== null) {
    await fetch(`http://127.0.0.1:${mockBound}/events`)
      .then((r) => r.json())
      .then((events: Array<{ kind: string; [k: string]: unknown }>) => {
        for (const row of events.filter((e) =>
          ["worker-read", "parent-tool", "review-flow", "chat"].includes(
            e.kind,
          ),
        )) {
          console.error("zt accept: mock row:", JSON.stringify(row));
        }
      })
      .catch(() => undefined);
  }
  if (fakeBound !== null) {
    await fetch(`http://127.0.0.1:${fakeBound}/events`)
      .then((r) => r.json())
      .then((data: { events: Array<{ kind: string }> }) => {
        console.error(
          "zt accept: fake events:",
          JSON.stringify(data.events.map((e) => e.kind)),
        );
      })
      .catch(() => undefined);
  }
  exitCode = 1;
}

process.exit(exitCode);
