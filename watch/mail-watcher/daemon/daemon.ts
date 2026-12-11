// The watcher daemon's main (PRJ-540). The product runs standalone: it
// holds the Forgejo and source tokens in its own environment (the
// deployment's secrets file), reads its watcher block from its own
// config file, talks to the host opencode server over its session API,
// and serves the credential-free local route the session-side tools
// proxy to. Nothing here ever runs inside an opencode process — that is
// the operator's ruling: Forgejo reads leave the opencode environment.
//
// Config surface, in the daemon's own names:
//
// - WATCHER_CONFIG (or --config <path>): the watcher block as JSON —
//   the same shape the plugin's options.watcher carried before the
//   split (forgejoUrl, pollSeconds, dbPath, the slack/github/
//   pagerduty/linear blocks). The secrets are NOT this
//   file's job: every source reads its token from the environment first
//   (FORGEJO_TOKEN, SLACK_TOKEN, GITHUB_TOKEN, PAGERDUTY_TOKEN, the
//   linear token), so the deployment's secrets file feeds the unit and
//   the config file stays free of credentials.
// - WATCHER_ROUTE_PORT (or --port <n>): the local route's port
//   (default 8473; the route binds 127.0.0.1 only).
// - WATCHER_WEBHOOK_PORT (or --webhook-port <n>) and
//   WATCHER_WEBHOOK_BIND (or --webhook-bind <addr>): the webhook
//   receiver's (PRJ-542) port (default 8474) and bind address (default
//   127.0.0.1 — the adopter-first shape; a reachable deployment names
//   its own bind, a tunnel front or an LAN allow-list, and registers
//   its hooks against the url that reachability choice produces).
// - WATCHER_WEBHOOK_SECRET: the webhook receiver's shared secret, read
//   from the environment alone — the secrets file feeds it, never the
//   config file, which a nix deployment renders world-readable. Empty or absent fails closed: the receiver answers
//   every delivery 403 and says so, rather than serving an unverified
//   one.
// - WATCHER_OPENCODE_URL / WATCHER_OPENCODE_PASSWORD (or the host's
//   registration file, host-client.ts): the opencode server the
//   daemon's stamps, mail, and event stream ride.
// - WATCHER_DB_PATH (or the block's dbPath): the projection's sqlite
//   file, whose watch_registry table is the daemon's durable copy of
//   the watch table (DV-689 half one): a restart re-arms the watches it
//   holds, markers intact, and a store that cannot open starts the
//   daemon degraded — registration and the list refuse with the named
//   reason until the file is repaired and the daemon restarted.
//
// A config the composition cannot serve exits named and non-zero: the
// unit restarts and the failure is loud in systemd — the plugin's old
// init-throw, moved to where the credentials now live.

import { readFileSync } from "node:fs";
import { resolveHost, hostContext } from "./host-client.ts";
import { composeWatcher } from "./composition.ts";
import { startRoute } from "./route.ts";
import { eventIngestOf } from "./events.ts";
import type { DesktopRun, ProjectionEvents } from "./events.ts";
import type { StampRow } from "../kernel/kernel.ts";
import {
  startHookDiagnosis,
  startWebhookReceiver,
} from "./webhook-receiver.ts";

const ROUTE_PORT_DEFAULT = 8473;
const WEBHOOK_PORT_DEFAULT = 8474;
const WEBHOOK_BIND_DEFAULT = "127.0.0.1";

const argOf = (argv: string[], flag: string): string | undefined => {
  const exact = argv.indexOf(flag);
  if (exact >= 0) return argv[exact + 1];
  const prefix = `${flag}=`;
  const inline = argv.find((arg) => arg.startsWith(prefix));
  return inline ? inline.slice(prefix.length) : undefined;
};

// The boot's legs after the composition: the receiver, the hook
// diagnosis, and the route, each torn down when a later leg fails — a
// leg left running would hold its host open the way a leaked
// composition does.
const startBootLegs = async (
  composition: Awaited<ReturnType<typeof composeWatcher>>,
  ctx: { session: unknown; event: unknown },
  watcherBlock: Record<string, unknown>,
  legs: {
    port: number;
    webhookPort: number;
    webhookBind: string;
    webhookSecret: string;
    desktopRun?: DesktopRun;
    desktopPlatform?: string;
  },
) => {
  const receiver = await startReceiver(composition, {
    bind: legs.webhookBind,
    port: legs.webhookPort,
    secret: legs.webhookSecret,
  });
  const statedHookUrl = statedWebhookUrl(watcherBlock);
  const hookDiagnosis = startHookDiagnosis({
    watches: () => composition.kernel.watches(),
    hooksOf: composition.hooksOf,
    expectedUrl: () => statedHookUrl ?? receiver.url,
    debug: composition.debug,
  });
  try {
    const route = await startDaemonRoute(
      composition,
      ctx,
      legs.port,
      legs.desktopRun,
      legs.desktopPlatform,
    );
    return { route, receiver, hookDiagnosis };
  } catch (error) {
    hookDiagnosis.stop();
    await receiver.close();
    throw error;
  }
};

// The daemon start's options: the watcher block, the ports and binds,
// and the desktop sink's two test knobs — the runner and the platform
// predicate, the real execFile and process.platform in production, so
// the tests force both branches and every host runs one suite.
type StartDaemonOptions = {
  watcherBlock?: Record<string, unknown>;
  port: number;
  webhookPort?: number;
  webhookBind?: string;
  webhookSecret?: string;
  desktopRun?: DesktopRun;
  desktopPlatform?: string;
};

// The daemon's assembly, without the process plumbing: the host leg,
// the composition, and the route, wired together. Throws named on a
// host endpoint the daemon cannot resolve and on a config the watcher
// cannot serve. A boot that fails after the composition started tears
// the composition down before rethrowing: the poll timer and the event
// subscriptions hold the process alive, so a leaked half-boot would
// keep its host (a test runner, a systemd restart) hanging instead of
// failing fast. Returns everything a test (or main's signal handling)
// needs to stop it.
export const startDaemon = async ({
  watcherBlock = {},
  port,
  webhookPort = WEBHOOK_PORT_DEFAULT,
  webhookBind = WEBHOOK_BIND_DEFAULT,
  webhookSecret = "",
  desktopRun,
  desktopPlatform,
}: StartDaemonOptions) => {
  const resolved = resolveHost();
  if (!resolved.ok) throw new Error(resolved.reason);
  const host = hostContext(resolved);
  const ctx = {
    options: { watcher: watcherBlock },
    session: host.session,
    event: host.event,
  };
  const composition = await composeWatcher({ ctx });
  try {
    const { route, receiver, hookDiagnosis } = await startBootLegs(
      composition,
      ctx,
      watcherBlock,
      {
        port,
        webhookPort,
        webhookBind,
        webhookSecret,
        desktopRun,
        desktopPlatform,
      },
    );
    return {
      route,
      receiver,
      composition,
      stop: async () => {
        await receiver.close();
        hookDiagnosis.stop();
        await route.close();
        await composition.cleanup();
      },
    };
  } catch (error) {
    await composition.cleanup();
    throw error;
  }
};

// The webhook receiver (PRJ-542): the daemon's second server, the
// Forgejo's deliveries in, the verified payloads pushed into the
// composition's ingest queue. Fail closed on an empty secret — the
// receiver still serves, and every delivery answers the named 403,
// so a deployment that forgot WATCHER_WEBHOOK_SECRET sees the reason
// in Forgejo's delivery history instead of silence.
const startReceiver = (
  composition: { ingest: unknown; debug: unknown },
  input: { bind: string; port: number; secret: string },
): Promise<{ url: string; close: () => Promise<void> }> => {
  return startWebhookReceiver({
    host: input.bind,
    port: input.port,
    secret: input.secret,
    ingest: composition.ingest as never,
    debug: composition.debug as never,
  });
};

// The missing-hook self-diagnosis (PRJ-542): watched Forgejo repos
// whose hooks read names no active hook at this receiver's url are
// said on their line — the hand registration the deployment owns.
// The stated webhookUrl (a non-secret knob in the watcher block)
// names the url a tunnel-fronted or LAN-reachable deployment
// registered its hooks under; without one, the receiver's own origin.
const statedWebhookUrl = (
  watcherBlock: Record<string, unknown>,
): string | null =>
  typeof watcherBlock.webhookUrl === "string" &&
  watcherBlock.webhookUrl.trim() !== ""
    ? watcherBlock.webhookUrl.trim()
    : null;

// The route the daemon serves: the tool surface over the composition's
// kernel and stamps, plus the projection's board read. A database that
// cannot open is the tool's ok:false answer today, not a thrown tool
// error — the unavailable marker keeps that shape through the route,
// and for /state alone: the two event legs reach the same accessor and
// refuse with the thrown 400 their own pins assert.
const routeKernelOf = (kernel: Record<string, unknown>) => ({
  register: kernel.register as (r: unknown, c: string) => Promise<unknown>,
  forget: kernel.forget as (i: string, c: string) => Promise<void>,
  waitReviews: kernel.waitReviews as (
    r: unknown,
    c: string,
  ) => Promise<unknown>,
  list: kernel.list as unknown as (s: string) => Promise<StampRow[]>,
});

// The route's composition shape, named once: the kernel's arms and the
// projection accessor the route serves.
type RouteComposition = {
  kernel: {
    register: unknown;
    forget: unknown;
    waitReviews: unknown;
    list: unknown;
  };
  debug: unknown;
  projectionSync: {
    projectionDb: () => {
      board: (repo: string | null) => unknown;
    } & ProjectionEvents;
  };
};

// The board's read with its unavailable marker — the projection's
// answer when its file cannot open, kept as the tool's ok:false.
const stateOfRoute = (composition: RouteComposition) => {
  return async (repo: string | null) => {
    try {
      return composition.projectionSync.projectionDb().board(repo);
    } catch (error) {
      return {
        unavailable: `the pr-state projection is unavailable: ${(error as Error)?.message ?? error}`,
      };
    }
  };
};

const startDaemonRoute = (
  composition: RouteComposition,
  ctx: { session: unknown; event: unknown },
  port: number,
  desktopRun?: DesktopRun,
  desktopPlatform?: string,
) => {
  const kernel = routeKernelOf(composition.kernel);
  // The event ingest arm (the probe slice): the buffer rides the
  // projection's file, the session sink rides the host client, and the
  // desktop sink's runner and platform predicate are the tests' knobs
  // (the real execFile and process.platform by default).
  const events = eventIngestOf({
    projection: composition.projectionSync.projectionDb,
    session: ctx.session as Parameters<typeof eventIngestOf>[0]["session"],
    debug: composition.debug as (
      op: string,
      attrs?: Record<string, unknown>,
    ) => void,
    ...(desktopRun ? { run: desktopRun } : {}),
    ...(desktopPlatform ? { platform: desktopPlatform } : {}),
  });
  return startRoute({
    port,
    register: (req, caller) => kernel.register(req, caller),
    forget: (id, caller) => kernel.forget(id, caller),
    waitReviews: (req, caller) => kernel.waitReviews(req, caller),
    stampsOf: (sessionID) => kernel.list(sessionID),
    emit: (req, caller) => events.emit(req, caller),
    events: (query) => events.events(query),
    stateOf: stateOfRoute(composition),
  });
};

export const main = async (argv: string[] = []) => {
  const watcherBlock = configBlockOf(argv);
  const port = portOf(
    argv,
    "--port",
    "WATCHER_ROUTE_PORT",
    ROUTE_PORT_DEFAULT,
    "route",
  );
  const webhookPort = portOf(
    argv,
    "--webhook-port",
    "WATCHER_WEBHOOK_PORT",
    WEBHOOK_PORT_DEFAULT,
    "webhook receiver's",
  );
  const webhookBind =
    argOf(argv, "--webhook-bind") ??
    process.env.WATCHER_WEBHOOK_BIND ??
    WEBHOOK_BIND_DEFAULT;
  // The secret rides the environment alone: a flag would show it in the
  // process list, and the config file may be world-readable.
  const webhookSecret = process.env.WATCHER_WEBHOOK_SECRET ?? "";

  let daemon;
  try {
    daemon = await startDaemon({
      watcherBlock,
      port,
      webhookPort,
      webhookBind,
      webhookSecret,
    });
  } catch (error) {
    console.error(
      `[watcher-daemon] ${error instanceof Error ? error.message : error}`,
    );
    process.exit(1);
  }
  announce(daemon, watcherBlock, webhookSecret);

  const stop = stopHandler(daemon);
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
  // The composition's poll timer and subscriptions keep the loop alive;
  // the explicit hold makes the intent plain and keeps the daemon up
  // even if a later refactor leaves no live timer.
  await new Promise(() => {});
};

// The daemon's stop handler: idempotent — a second signal finds the
// shutdown already running and stands down — and it exits the process
// when the composition's stop completes (or fails said).
const stopHandler = (daemon: Awaited<ReturnType<typeof startDaemon>>) => {
  let stopping = false;
  return async () => {
    if (stopping) return;
    stopping = true;
    try {
      await daemon.stop();
    } catch (error) {
      console.error(`[watcher-daemon] the shutdown failed: ${error}`);
    }
    process.exit(0);
  };
};
// The config file's watcher block: the --config path (or the
// WATCHER_CONFIG file) parsed as a JSON record; an unreadable file or a
// non-record says so and exits.
const configBlockOf = (argv: string[]): Record<string, unknown> => {
  const configPath = argOf(argv, "--config") ?? process.env.WATCHER_CONFIG;
  if (!configPath) return {};
  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch (error) {
    console.error(
      `[watcher-daemon] the config file at ${configPath} is unreadable: ${(error as Error)?.message ?? error}`,
    );
    process.exit(1);
  }
  try {
    const parsed = JSON.parse(text);
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      throw new Error("the config file is not a JSON record");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    console.error(
      `[watcher-daemon] the config file at ${configPath} is not a usable watcher block: ${(error as Error)?.message ?? error}`,
    );
    process.exit(1);
  }
};

// One port argument, flag- or environment-fed, 1-65535; an unusable
// port says so and exits.
const portOf = (
  argv: string[],
  flag: string,
  envName: string,
  fallback: number,
  label: string,
): number => {
  const port = Number(argOf(argv, flag) ?? process.env[envName] ?? fallback);
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    console.error(
      `[watcher-daemon] the ${label} port must be 1-65535 (got ${port})`,
    );
    process.exit(1);
  }
  return port;
};

// The two answers' urls, named once at boot.
const announce = (
  daemon: { route: { url: string }; receiver: { url: string } },
  watcherBlock: Record<string, unknown>,
  webhookSecret: string,
): void => {
  console.error(
    `[watcher-daemon] the route answers at ${daemon.route.url} (register/forget/wait-reviews/emit/list/state/events); polling every ${Math.round(1000 * Number(watcherBlock.pollSeconds ?? 30))}ms`,
  );
  console.error(
    `[watcher-daemon] the webhook receiver answers at ${daemon.receiver.url} (X-Forgejo-Signature verified deliveries; the secret rides WATCHER_WEBHOOK_SECRET${webhookSecret ? "" : " — unset, so every delivery is refused"})`,
  );
};
