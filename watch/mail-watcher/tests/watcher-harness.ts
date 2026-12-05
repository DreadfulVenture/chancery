import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../index.ts";
import { composeWatcher } from "../daemon/composition.ts";
import { startRoute } from "../daemon/route.ts";

// The test harness (PRJ-540): the split's whole shape, with fakes only
// at the boundaries. The suites drive the watcher through the real
// watcher_register/list/forget/forgejo_state tools exactly as before the
// split; under the tools, the chain is now the real one:
//
//   tool execute → route client → route server → kernel → fake host ctx
//
// - The daemon's composition (daemon/composition.ts) runs against the
//   suite's fake host ctx — the same ctx the pre-split plugin composed
//   against, with its fake sessions, mails, and event bus.
// - The real route server (daemon/route.ts) wires that kernel, on an
//   ephemeral loopback port.
// - The real plugin (index.ts → composer.ts) registers its tools with
//   the ctx, its route client pointed at the route — the plugin carries
//   no kernel and no credential, exactly as it ships.
//
// boot(ctx) replaces the pre-split `plugin.setup(ctx)`: it throws the
// composition's own named reasons on a config the watcher cannot serve
// (the pre-split setup's throw), and returns one cleanup that runs the
// pre-split order — the kernel's steps, the tool registration's
// dispose, the projection's close — then closes the route. An optional
// second argument carries hooks — `withKernel` (PRJ-403's suites) hands
// the composition's kernel to a caller that needs a deterministic pass
// timing (kernel.wake(), the ingest's own ask, instead of racing the
// poll interval); every other caller's contract is unchanged.

export const boot = async (
  ctx: any,
  hooks?: {
    withKernel?: (kernel: { wake: () => void }) => void;
    withIngest?: (ingest: unknown) => void;
  },
) => {
  if (!ctx || typeof ctx !== "object")
    throw new Error("boot: the fixture carried no ctx");
  if (!ctx.options || typeof ctx.options !== "object") ctx.options = {};
  if (
    !ctx.options.watcher ||
    typeof ctx.options.watcher !== "object" ||
    Array.isArray(ctx.options.watcher)
  ) {
    ctx.options.watcher = {};
  }
  // The state files the composition touches — the projection's sqlite
  // file, whose watch_registry table is the registry's durable store
  // (its open is eager: the kernel loads at construction) — scratch to
  // this boot when the fixture named none: a test boot must never open
  // the operator's real state dir.
  const stateHome = mkdtempSync(join(tmpdir(), "watcher-harness-"));
  const scratch = (name: string, file: string) => {
    if (!ctx.options.watcher[name]) {
      ctx.options.watcher[name] = join(stateHome, file);
    }
  };
  scratch("dbPath", "pr-state.db");
  // The plugin's dispose rides inside the composition's cleanup, in the
  // pre-split step order; the closure is filled in after the plugin's
  // tools register.
  let pluginCleanup: (() => unknown) | undefined;
  const composition = await composeWatcher({
    ctx,
    disposeTools: () => pluginCleanup?.(),
  });
  const route = await startRoute({
    port: 0,
    register: (req, caller) => composition.kernel.register(req, caller),
    forget: (id, caller) => composition.kernel.forget(id, caller),
    waitReviews: (req, caller) => composition.kernel.waitReviews(req, caller),
    // The deployed route wiring (daemon/daemon.ts): the merged view —
    // the registry's rows laid over the session's stamps — not the
    // pre-split bare stamp read the harness carried before DV-689.
    stampsOf: (sessionID) => composition.kernel.list(sessionID),
    stateOf: async (repo) => {
      try {
        const db = composition.projectionSync.projectionDb();
        return db.board(repo);
      } catch (error) {
        return {
          unavailable: `the pr-state projection is unavailable: ${(error as Error)?.message ?? error}`,
        };
      }
    },
  });
  try {
    ctx.options.watcher.daemonUrl = route.url;
    const cleanup = await plugin.setup(ctx);
    pluginCleanup = cleanup;
  } catch (error) {
    await composition.cleanup().catch(() => {});
    await route.close();
    throw error;
  }
  let done = false;
  const stop = async () => {
    if (done) return;
    done = true;
    await composition.cleanup();
    await route.close();
    rmSync(stateHome, { recursive: true, force: true });
  };
  // The kernel hook lands while the composition stands; the return
  // stays the cleanup function, every caller's contract unchanged. The
  // ingest queue rides its own hook: a test that drives the webhook
  // half pushes its verified deliveries the way the receiver does (the
  // queue's own push wakes the kernel).
  hooks?.withKernel?.(composition.kernel);
  hooks?.withIngest?.(composition.ingest);
  return stop;
};
