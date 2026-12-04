// The PagerDuty source's wiring: the config the read answers and the
// REST client. The source module owns the register probe, the pass, and
// the wake renders on top of these.
//
// The config, on the watcher's plugins entry (the slack source's
// credential pattern — the token from configuration with the env
// fallback, an optional api base so tests dial loopback fakes):
//
//   "watcher": {
//     "pagerduty": {
//       "token": "…",  // or PAGERDUTY_TOKEN in the host's environment
//       "url": "…"     // optional; the REST api base, default https://api.pagerduty.com
//     }
//   }
//
// What is watched is not config: a session registers a pagerduty watch
// (the PD service id as the ref) and the poll pass reads whatever
// registrations exist. Zero registrations poll nothing, silently —
// that is a standing source, not an error. The token is the
// deployment-stable half and rides the watcher's credential pattern
// like forgejoToken — env, per-entry override — and never reaches an
// error message or a log line (the deploy contract in the agenix env,
// stated here because there is no README to carry it).

import { isRecord } from "../kernel/contract.ts";

export const PD_DEFAULT_URL = "https://api.pagerduty.com";

const PD_API_TIMEOUT_MS = 15_000;

// The source's config as readConfig answers it — null means the source
// is unbuilt, never an instance.
export type PagerDutyConfig = {
  token: string;
  url: string;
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

/**
 * The PagerDuty side of the watcher config, read off the watcher's
 * options block. Null — the source off — when the options carry no
 * pagerduty block at all (the source is opt-in; the absence is silent),
 * and when the block is present but unusable (each case named on its
 * line).
 */
export const readConfig = (watcherOptions: unknown): PagerDutyConfig | null => {
  const block =
    isRecord(watcherOptions) && isRecord(watcherOptions.pagerduty)
      ? watcherOptions.pagerduty
      : null;
  if (!block) return null;
  const token = pdTokenOf(block);
  if (token === null) return null;
  const url = pdUrlOf(block);
  if (url === null) return null;
  return { token, url };
};

// The REST client: one GET per read against PagerDuty's REST api, the
// api key in the header in the scheme the route's docs carry. The
// client is stateless, and its errors name the route and the status —
// never the url's tail beyond the route and never the token. The
// status text is kept out the way the linear client keeps it out:
// server-controlled, and the redaction test's echo rides that channel.
// The status rides structured on the error, beside the message: a
// caller classifies by the status (the register probe's not-found, the
// wake's deleted incident), never by grepping a message that embeds a
// caller-supplied ref.
export class PagerDutyHttpError extends Error {
  status: number;

  constructor(path: string, status: number) {
    super(`GET ${path} → HTTP ${status}`);
    this.name = "PagerDutyHttpError";
    this.status = status;
  }
}

export function pagerdutyClient(source: { token: string; url: string }) {
  const request = async (
    path: string,
    params: Record<string, string | number | undefined> = {},
  ): Promise<unknown> => {
    const route = new URL(`${source.url}${path}`);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) route.searchParams.append(key, String(value));
    }
    let response: Response;
    try {
      response = await fetch(route, {
        headers: {
          Accept: "application/vnd.pagerduty+json;version=2",
          Authorization: `Token token=${source.token}`,
        },
        signal: AbortSignal.timeout(PD_API_TIMEOUT_MS),
      });
    } catch (error) {
      throw new Error(`GET ${path} → ${(error as Error)?.message ?? error}`);
    }
    const text = await response.text().catch(() => "");
    if (!response.ok) {
      throw new PagerDutyHttpError(path, response.status);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`GET ${path} → an unparseable JSON answer`);
    }
  };
  return { get: request };
}
