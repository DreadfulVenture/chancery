// The coordinator and origin stamps: the metadata keys one session's
// dispatch leaves on a worker session, and the records built from them.

import { asRow, type Row } from "./types.ts";

export const STAMP = "chancery";
export const DIRECTOR_STAMP = "coordinatedBy";
// The origin declaration (ADR 20261124-session-origin-signal): every
// programmatic spawn declares its origin at create time. The dispatch
// stamps the record beside the coordinator stamp — the memory client
// reads it to register the worker's lineage, while the coordinator
// stamp above stays the mail machinery's key: two stamps, one bag,
// different consumers.
export const ORIGIN_STAMP = "chancery_origin";

// The origin record the dispatch declares (ADR
// 20261124-session-origin-signal): a programmatic spawn's create-time
// metadata under `chancery_origin`, initiator "program", parent naming
// the creating session. The memory client parses this shape at its one
// mapping point; the origin contract test ties the producers to the
// consumer across the package boundary.
export function originRecord(parent: string | null): {
  initiator: "program";
  parent: string | null;
} {
  return { initiator: "program", parent };
}

// PRJ-343: the unattended-worker contract. The host's rule evaluation takes
// the LAST matching rule, and a session's own rules merge after its agent's,
// so this stamp converts every ask — the shape that parks unattended turns —
// into allow. It also overrides config-level deny rules for the session; a
// dispatched worker that must respect a deny while running headless is not a
// supported shape, because a deny it may not bypass and an ask it cannot
// answer are indistinguishable from outside the tool fiber.
export const UNATTENDED_POLICY: Array<{
  action: string;
  resource: string;
  effect: string;
}> = [{ action: "*", resource: "*", effect: "allow" }];

export const stampOf = (metadata: unknown): string | null => {
  const value = asRow(asRow(metadata)[STAMP])[DIRECTOR_STAMP];
  return typeof value === "string" && value ? value : null;
};

// The stamp row under the metadata key, as the fields the module reads
// (the coordinator's id, the slice title, the model pin text).
export const stampRowOf = (metadata: unknown): Row =>
  asRow(asRow(metadata)[STAMP]);

// Exported for the plugin family that reuses this mail leg
// (mail-watcher, PRJ-244): one envelope definition, never a fork. The
// module's own wake notice no longer rides it — a <system-reminder>-only
// user message is exactly what the deployed provider drops to "." (the
// UP-direction note in the entry's header) — but the export and its
// output stay byte-identical for the family.
export function mailEnvelope(lines: string[]): string {
  return `<system-reminder>\n${lines.join("\n")}\n</system-reminder>`;
}
