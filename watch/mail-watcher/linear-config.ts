// The Linear source's wiring: the config types readConfig answers, the
// host context the source touches, the stamp machinery's contract, the
// source's dependency bag, and the GraphQL client. The source module
// owns the pass and the stamp machinery on top of these.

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

// The context the source touches directly: the wake delivery. Everything
// else rides through the stamp machinery passed in beside it.
export type SourceContext = {
  session: {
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
   * rides the module constant (composer.ts passes nothing here).
   */
  legBudgetMs?: number;
  /**
   * The cursor's skew margin in milliseconds, for tests; the deployment
   * rides the module constant.
   */
  skewMs?: number;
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
