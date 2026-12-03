// The Forgejo REST client (one GET per read; the stateless adapter
// surface the source and the projection read through).

const API_TIMEOUT_MS = 15_000;

// The REST client: one GET per read against Forgejo's /api/v1, the
// adapter's credential in the header. The client is stateless — no
// session, no handshake, nothing to clean up — and its errors name the
// route and the status, never the url's tail beyond the route and never
// the token. A 404 marks its error, because "Forgejo has no such row"
// is a word the sweep acts on, unlike any other failure.
function forgejoClient(forgejo) {
  const base = `${forgejo.url}/api/v1`;
  const routeOf = (path, params) => {
    const route = new URL(`${base}${path}`);
    for (const [key, value] of Object.entries(params ?? {})) {
      if (value !== undefined) route.searchParams.set(key, String(value));
    }
    return route;
  };
  return {
    get: (path, params) => request(forgejo, routeOf, path, params),
    // The job-log read: the route serves plaintext (a JSON {content}
    // wrapper accepted), and the reader tails the lines it keeps.
    getLog: async (path, params) => {
      const text = await request(forgejo, routeOf, path, params, "text");
      if (text.trim().startsWith("{")) {
        try {
          const parsed = JSON.parse(text);
          if (typeof parsed?.content === "string") return parsed.content;
        } catch {
          // The plaintext log itself starting with "{" is the log.
        }
      }
      return text;
    },
  };
}

// One GET against Forgejo's /api/v1, the adapter's credential in the
// header. The client is stateless — no session, no handshake, nothing
// to clean up — and its errors name the route and the status, never the
// url's tail beyond the route and never the token. A 404 marks its
// error, because "Forgejo has no such row" is a word the sweep acts
// on, unlike any other failure.
const request = async (forgejo, routeOf, path, params, expect) => {
  let response;
  try {
    response = await fetch(routeOf(path, params), {
      headers: {
        Accept: "application/json",
        Authorization: `token ${forgejo.token}`,
      },
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`GET ${path} → ${error?.message ?? error}`);
  }
  const text = await response.text().catch(() => "");
  if (!response.ok) {
    if (response.status === 404) {
      const gone = new Error(
        `GET ${path} → HTTP 404 ${response.statusText || "not found"}`,
      );
      gone.status = 404;
      throw gone;
    }
    throw new Error(
      `GET ${path} → HTTP ${response.status} ${response.statusText || "request failed"}`,
    );
  }
  if (expect === "text") return text;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`GET ${path} → an unparseable JSON answer`);
  }
};

export { forgejoClient };
