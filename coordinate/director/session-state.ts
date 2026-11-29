// The live-session readers the status, sessions, and worktree-removal
// surfaces share: the busy/idle state, the model ref's render, and the
// epoch comparison they stand on.

// Epoch-millis comparison for time.busy versus time.idle: "busy" means the
// most recent execution started after the previous one ended. The wire
// shape is epoch millis; the strings branch keeps a datetime-formatted row
// from misreading as a tiny epoch.
export function epoch(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value !== "string" || value === "") return undefined;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function stateOf(info: unknown): "busy" | "idle" {
  const time =
    ((info as { time?: unknown } | null | undefined)?.time as
      | { busy?: unknown; idle?: unknown }
      | undefined) || {};
  const busy = epoch(time.busy);
  const idle = epoch(time.idle);
  // While an execution runs, idle holds the previous execution's end, so the
  // comparison (not an is-null check) is what separates busy from idle.
  const running = busy !== undefined && (idle === undefined || busy >= idle);
  return running ? "busy" : "idle";
}

// The dispatch stamp's pin and a host-reported model ref render as the
// "providerID/modelID" string the dispatch tool takes — variant appended
// only when present.
export function modelText(model: any): string | null {
  if (!model || typeof model !== "object") return null;
  const providerID =
    typeof model.providerID === "string" ? model.providerID : "";
  const id = typeof model.id === "string" ? model.id : "";
  if (!providerID || !id) return null;
  const variant = typeof model.variant === "string" ? model.variant : "";
  return `${providerID}/${id}${variant ? `#${variant}` : ""}`;
}
