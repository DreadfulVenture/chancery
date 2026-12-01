// The debug switch: the plugin options carry it as `logLevel` (the
// object-form config entry); a discovered plugin carries none, so it
// defaults off. The module doesn't read the environment: a client runs
// with whatever its editor was launched from, so a deployment that wants
// this set lists the plugin in its config.

import type { HostContext } from "./types.ts";

export type DebugLog = (op: string, attrs: Record<string, unknown>) => void;

export function makeDebug(ctx: HostContext): DebugLog {
  const configLevel = String(ctx.options?.logLevel ?? "").toLowerCase();
  return (op: string, attrs: Record<string, unknown>): void => {
    if (configLevel !== "debug") return;
    const parts = Object.entries(attrs).map(
      ([key, value]) => `${key}=${value}`,
    );
    console.error(
      `${new Date().toISOString()} level=debug op=${op} ${parts.join(" ")}`,
    );
  };
}
