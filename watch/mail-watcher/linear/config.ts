// The Linear source's wiring: the config types readConfig answers, the
// host context the source touches, the stamp machinery's contract, the
// source's dependency bag, and the GraphQL client. The source module
// owns the pass and the stamp machinery on top of these.

import { isRecord } from "../kernel/contract.ts";

// One watched project's entry, as the config carries it after readConfig
// validated it.
export type LinearProjectEntry = {
  project: string;
  wake: string;
  note?: string;
};

// The source's config as readConfig answers it — null means the source
// is off, never an instance.
export type LinearConfig = {
  token: string;
  url: string;
  projects: LinearProjectEntry[];
};

export type Debug = (op: string, attrs?: Record<string, unknown>) => void;

// The context the source touches directly: the wake delivery and the
// target's session read (the archive gate at the post site reads the
// target's live state, DV-806). Everything else rides through the stamp
// machinery passed in beside it.
export type SourceContext = {
  session: {
    get: (input: { sessionID: string }) => Promise<unknown>;
    synthetic: (input: { sessionID: string; text: string }) => Promise<unknown>;
  };
};

// The stamp machinery's contract, stated where the mail-owed recovery
// depends on it (the PagerDuty source's reading of review 339's 16308):
// patchStamps attempts the write for ANY array a patch returns — an
// unchanged array included — and answers that array or `false` (the
// write failed). It answers `null` only when the patch itself aborted
// (a row it found gone), and `undefined` when the session is gone.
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

export type LinearSourceDeps = {
  config: LinearConfig;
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
  /**
   * The cursor's skew margin in milliseconds, for tests; the deployment
   * rides the module constant.
   */
  skewMs?: number;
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
  since?: string;
  delivered?: Record<string, boolean>;
  markedAt?: Record<string, string>;
  [key: string]: unknown;
};

const LN_DEFAULT_URL = "https://api.linear.app";

// The config's token field: the plugins entry's token, or the host
// environment's LINEAR_TOKEN. Null (the source off, the case named on
// its line) when neither carries a usable one.
const linearTokenOf = (block: Record<string, unknown>): string | null => {
  const env = typeof process === "object" ? process.env : {};
  const rawToken = block.token ?? env.LINEAR_TOKEN;
  if (
    typeof rawToken !== "string" ||
    rawToken.trim() === "" ||
    rawToken.trim() === "null"
  ) {
    console.error(
      "[forgejo-watcher] the linear source is off: no api token — set options.watcher.linear.token on the watcher's plugins entry, or LINEAR_TOKEN in the host's environment",
    );
    return null;
  }
  return rawToken.trim();
};

// The config's url field: the api's http(s) base, trimmed of its mount
// path's trailing slashes. Null (the source off, the case named) when
// the url is unusable.
const linearUrlOf = (block: Record<string, unknown>): string | null => {
  const env = typeof process === "object" ? process.env : {};
  const rawUrl = block.url ?? env.LINEAR_API_URL ?? LN_DEFAULT_URL;
  try {
    const parsed = new URL(String(rawUrl).trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("not http(s)");
    }
    // A query or a fragment is never the api's base: the client posts
    // to ${base}/graphql, so one riding in would be silently dropped
    // here — a misconfiguration that reads as configured. The source
    // is off instead, said on its line — and the url is not echoed,
    // because its query is exactly the part that must never log.
    if (parsed.search || parsed.hash) {
      console.error(
        `[forgejo-watcher] the linear source is off: url must be the Linear api's http(s) base without a query or a fragment (got ${parsed.origin}${parsed.pathname} plus a query or fragment)`,
      );
      return null;
    }
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    console.error(
      `[forgejo-watcher] the linear source is off: url must be the Linear api's http(s) base (got ${JSON.stringify(rawUrl)})`,
    );
    return null;
  }
};

// The config's projects: the watchable entries, dropped individually
// with their named line; null when nothing watchable survives.
const linearProjectsOf = (
  block: Record<string, unknown>,
): LinearProjectEntry[] | null => {
  const projects: LinearProjectEntry[] = [];
  const watched = new Set<string>();
  const rawProjects = Array.isArray(block.projects) ? block.projects : [];
  for (const raw of rawProjects) {
    const project =
      isRecord(raw) && typeof raw.project === "string"
        ? raw.project.trim()
        : "";
    const wake =
      isRecord(raw) && typeof raw.wake === "string" ? raw.wake.trim() : "";
    const note =
      isRecord(raw) && typeof raw.note === "string" ? raw.note.trim() : "";
    if (!project || !wake) {
      console.error(
        "[forgejo-watcher] a linear projects entry is dropped: its project (the Linear project's id) and wake (the director session to wake) must both be non-empty strings",
      );
      continue;
    }
    if (watched.has(project)) {
      console.error(
        `[forgejo-watcher] the linear project ${project} is watched twice; the later entry is dropped`,
      );
      continue;
    }
    watched.add(project);
    projects.push({
      project,
      wake,
      ...(note ? { note: note.slice(0, 200) } : {}),
    });
  }
  if (projects.length === 0) {
    console.error(
      "[forgejo-watcher] the linear source is off: no watchable projects under options.watcher.linear.projects — each entry needs the Linear project's id (project) and the session to wake (wake)",
    );
    return null;
  }
  return projects;
};

/**
 * The Linear side of the watcher config. Null — the source off — when
 * the plugins entry carries no linear block at all (the source is
 * opt-in; the absence is silent), and when the block is present but
 * unusable (each case named on its line). Malformed project entries are
 * dropped individually with their named line; the source runs on what
 * survives.
 */
export const readConfigOf = (ctx: unknown): LinearConfig | null => {
  const options = isRecord(ctx) && isRecord(ctx.options) ? ctx.options : {};
  const watcher = isRecord(options.watcher) ? options.watcher : {};
  const block = isRecord(watcher.linear) ? watcher.linear : null;
  if (!block) return null;
  const token = linearTokenOf(block);
  if (token === null) return null;
  const url = linearUrlOf(block);
  if (url === null) return null;
  const projects = linearProjectsOf(block);
  if (projects === null) return null;
  return { token, url, projects };
};

const LN_API_TIMEOUT_MS = 15_000;

// The GraphQL client: one POST per read against Linear's /graphql, the
// api key in the header in the scheme the api carries (the raw key, no
// scheme prefix — an OAuth token would take Bearer, and the config
// names the api key's own form). The client is stateless, and its
// errors name the route and the status — never the url's tail beyond
// the route and never the token; server-controlled text (a status
// reason phrase, a GraphQL error message) is kept out of the error the
// same way the PagerDuty client keeps statusText out.
export function linearClient(source: { token: string; url: string }) {
  const request = async (
    query: string,
    variables: Record<string, unknown>,
  ): Promise<unknown> => {
    let response: Response;
    try {
      response = await fetch(`${source.url}/graphql`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: source.token,
        },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(LN_API_TIMEOUT_MS),
      });
    } catch (error) {
      throw new Error(`POST /graphql → ${(error as Error)?.message ?? error}`);
    }
    const text = await response.text().catch(() => "");
    if (!response.ok) {
      throw new Error(`POST /graphql → HTTP ${response.status}`);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`POST /graphql → an unparseable JSON answer`);
    }
  };
  return { post: request };
}
