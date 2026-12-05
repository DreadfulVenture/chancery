// The watcher block's contract: the options.watcher record the plugin
// reads and the WATCHER_CONFIG file the daemon reads — one key set, so
// a key that moved or a typo says itself at the boundary instead of
// riding a default silently (the deployment contract's quiet failure).
// The values are each reader's own: the poll cadence, the projection's
// database, and every source's block carry their own readers with their
// own named errors, so this contract holds the keys, not the values —
// a wrong value reaches the reader that owns it and says so there.

import { z } from "zod";

const ZWatcherBlock = z.strictObject({
  // The plugin half's only knob: the route address the tools proxy to.
  daemonUrl: z.unknown().optional(),
  // The poll cadence's and the projection's keys (both halves); the
  // watch registry's table lives in the projection's file (DV-689 half
  // one).
  pollSeconds: z.unknown().optional(),
  dbPath: z.unknown().optional(),
  // The Forgejo source's keys.
  forgejoUrl: z.unknown().optional(),
  forgejoToken: z.unknown().optional(),
  // The webhook receiver's stated url (the tunnel-front's address a
  // reachable deployment registered its hooks under).
  webhookUrl: z.unknown().optional(),
  // The opt-in and config-mapped sources' blocks.
  slack: z.unknown().optional(),
  github: z.unknown().optional(),
  pagerduty: z.unknown().optional(),
  linear: z.unknown().optional(),
});

export type WatcherBlockVerdict = { ok: true } | { ok: false; reason: string };

// The block's verdict: ok, or the named line — the keys outside the
// family's set, said once so the deployment sees the typo it made.
export const watcherBlockVerdict = (block: unknown): WatcherBlockVerdict => {
  const parsed = ZWatcherBlock.safeParse(block);
  if (parsed.success) return { ok: true };
  const unknown = parsed.error.issues
    .filter((issue) => issue.code === "unrecognized_keys")
    .flatMap((issue) => issue.keys ?? [])
    .map((key) => JSON.stringify(key));
  return {
    ok: false,
    reason: `the watcher block carries key${
      unknown.length === 1 ? "" : "s"
    } outside the family's (daemonUrl, pollSeconds, dbPath, forgejoUrl, forgejoToken, webhookUrl, slack, github, pagerduty, linear): ${unknown.join(", ")}`,
  };
};
