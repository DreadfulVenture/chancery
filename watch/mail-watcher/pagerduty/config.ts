// The PagerDuty source's wiring: the config types readConfig answers,
// the host context the source touches, the stamp machinery's contract,
// the source's dependency bag, and the REST client. The source module
// owns the pass and the settle machinery on top of these.

import { isRecord } from "../kernel/contract.ts";

export const PD_DEFAULT_URL = "https://api.pagerduty.com";

// One watched service's entry, as the config carries it after readConfig
// validated it.
export type PagerDutyServiceEntry = {
  service: string;
  wake: string;
  note?: string;
};

// The source's config as readConfig answers it — null means the source
// is off, never an instance.
export type PagerDutyConfig = {
  token: string;
  url: string;
  services: PagerDutyServiceEntry[];
};

// The stamp row the claims machinery reads and patches: the
// `chancery.watches` row, host-opaque beyond the fields the machinery
// names.
export type StampRow = {
  id?: string;
  session?: string;
  kind?: string;
  ref?: string;
  note?: string;
  delivered?: Record<string, boolean>;
  // The moment each delivered marker was written, as the prune's age.
  markedAt?: Record<string, string>;
  [key: string]: unknown;
};

export type Debug = (op: string, attrs?: Record<string, unknown>) => void;

// The context the source touches directly: the wake delivery. Everything
// else rides through the stamp machinery passed in beside it.
export type SourceContext = {
  session: {
    synthetic: (input: { sessionID: string; text: string }) => Promise<unknown>;
  };
};

// The stamp machinery's contract, stated where the mail-owed recovery
// depends on it (review 339's 16308): patchStamps attempts the write
// for ANY array a patch returns — an unchanged array included — and
// answers that array or `false` (the write failed). It answers `null`
// only when the patch itself aborted (a row it found gone), and
// `undefined` when the session is gone. A settle whose marker persisted
// under a failed-reported write therefore walks the failedWrites path:
// the next pass re-attempts with the rows returned unchanged, and the
// owed mail goes out once that write commits.
export type PatchStamps = (
  ctx: SourceContext,
  debug: Debug,
  sessionID: string,
  patch: (rows: StampRow[]) => StampRow[] | null,
) => Promise<StampRow[] | null | false | undefined>;

export type ReadStamps = (
  ctx: SourceContext,
  debug: Debug,
  sessionID: string,
) => Promise<StampRow[] | null | undefined>;

export type PagerDutySourceDeps = {
  config: PagerDutyConfig;
  ctx: SourceContext;
  debug: Debug;
  patchStamps: PatchStamps;
  readStamps: ReadStamps;
  isStopped: () => boolean;
  failedWrites: Set<string>;
  /**
   * The leg's pass budget in milliseconds, for tests; the deployment
   * rides the module constant (the composition passes nothing here).
   */
  legBudgetMs?: number;
};

// The config's token field: the plugins entry's token, or the host
// environment's PAGERDUTY_TOKEN. Null (the source off, the case named
// on its line) when neither carries a usable one.
const pdTokenOf = (block: Record<string, unknown>): string | null => {
  const env = typeof process === "object" ? process.env : {};
  const rawToken = block.token ?? env.PAGERDUTY_TOKEN;
  if (
    typeof rawToken !== "string" ||
    rawToken.trim() === "" ||
    rawToken.trim() === "null"
  ) {
    console.error(
      "[forgejo-watcher] the pagerduty source is off: no api token — set options.watcher.pagerduty.token on the watcher's plugins entry, or PAGERDUTY_TOKEN in the host's environment",
    );
    return null;
  }
  return rawToken.trim();
};

// The config's url field: the REST api's http(s) base, trailing slashes
// trimmed. Null (the source off, the case named) when the url is
// unusable.
const pdUrlOf = (block: Record<string, unknown>): string | null => {
  const env = typeof process === "object" ? process.env : {};
  const rawUrl = block.url ?? env.PAGERDUTY_API_URL ?? PD_DEFAULT_URL;
  try {
    const parsed = new URL(String(rawUrl).trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("not http(s)");
    }
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    console.error(
      `[forgejo-watcher] the pagerduty source is off: url must be the PagerDuty REST api's http(s) base (got ${JSON.stringify(rawUrl)})`,
    );
    return null;
  }
};

// The config's services: the watchable entries, dropped individually
// with their named line; null when nothing watchable survives.
const pdServicesOf = (
  block: Record<string, unknown>,
): PagerDutyServiceEntry[] | null => {
  const services: PagerDutyServiceEntry[] = [];
  const watched = new Set<string>();
  const rawServices = Array.isArray(block.services) ? block.services : [];
  for (const raw of rawServices) {
    const service =
      isRecord(raw) && typeof raw.service === "string"
        ? raw.service.trim()
        : "";
    const wake =
      isRecord(raw) && typeof raw.wake === "string" ? raw.wake.trim() : "";
    const note =
      isRecord(raw) && typeof raw.note === "string" ? raw.note.trim() : "";
    if (!service || !wake) {
      console.error(
        "[forgejo-watcher] a pagerduty services entry is dropped: its service (the PagerDuty service id) and wake (the director session to wake) must both be non-empty strings",
      );
      continue;
    }
    if (watched.has(service)) {
      console.error(
        `[forgejo-watcher] the pagerduty service ${service} is watched twice; the later entry is dropped`,
      );
      continue;
    }
    watched.add(service);
    services.push({
      service,
      wake,
      ...(note ? { note: note.slice(0, 200) } : {}),
    });
  }
  if (services.length === 0) {
    console.error(
      "[forgejo-watcher] the pagerduty source is off: no watchable services under options.watcher.pagerduty.services — each entry needs the PagerDuty service id (service) and the session to wake (wake)",
    );
    return null;
  }
  return services;
};

/**
 * The PagerDuty side of the watcher config. Null — the source off —
 * when the plugins entry carries no pagerduty block at all (the
 * source is opt-in; the absence is silent), and when the block is
 * present but unusable (each case named on its line). Malformed
 * service entries are dropped individually with their named line; the
 * source runs on what survives.
 */
export const readConfigOf = (ctx: unknown): PagerDutyConfig | null => {
  const options = isRecord(ctx) && isRecord(ctx.options) ? ctx.options : {};
  const watcher = isRecord(options.watcher) ? options.watcher : {};
  const block = isRecord(watcher.pagerduty) ? watcher.pagerduty : null;
  if (!block) return null;
  const token = pdTokenOf(block);
  if (token === null) return null;
  const url = pdUrlOf(block);
  if (url === null) return null;
  const services = pdServicesOf(block);
  if (services === null) return null;
  return { token, url, services };
};
