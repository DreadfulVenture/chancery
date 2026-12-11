// The composition: the watcher's assembly, as the daemon runs it
// (PRJ-540) — the config read, the REST client and the reads built over
// it, the Forgejo source, the projection's afterPass, the kernel with the
// legacy legs, and the cleanup. Everything the in-process composer did,
// minus the tool registration: the tools stay in the opencode plugin
// (the credential-free proxy) and reach this composition through the
// daemon's route, so no Forgejo credential ever needs to be in an
// opencode process.
//
// The legacy legs ride here: the Linear source (PRJ-475, linear.ts)
// polls the same pass through the kernel's legacy legs — not yet
// migrated to the source contract (a later slice) — writing its own row
// family through the kernel's stamp machinery, exactly as it did before
// the kernel existed. The PagerDuty source (DV-676) left the legs for
// the source contract beside the Slack and GitHub sources: its watches
// register through watcher_register and ride the kernel's registry.

import {
  createWatcherKernel,
  isRecord,
  patchStamps,
  readStamps,
} from "../kernel/kernel.ts";
import { forgejoClient } from "../forgejo/client.ts";
import { debugOf, forgejoReady } from "../forgejo/config.ts";
import { watcherBlockVerdict } from "../kernel/block.ts";
import { ForgejoSource } from "../forgejo/source.ts";
// The webhook deliveries' ingest queue (PRJ-542): the receiver's
// verified deliveries land here, and the Forgejo source drains it at each
// pass. A push wakes the kernel — a delivery asks for a pass now, not
// at the next timer tick.
import { createIngestQueue } from "../forgejo/webhook.ts";
// The Slack source: the watcher's third source on the kernel's source
// contract (the Forgejo source first, github second — the Forgejo source's
// registration shape, not a legacy leg): a session subscribes to a
// channel by watcher_register (kind "slack-channel"), each watch's
// delivered markers — keyed by message ts — are its cursor, and every
// message that arrives on the channel after the watch wakes the
// subscriber once, content, sender, and timestamp in the wake.
import {
  readConfig as readSlackConfig,
  slackReads,
  SlackSource,
} from "../slack/source.ts";
// The GitHub source: the watcher's second source on the kernel contract
// (github.ts) — tool-registered kinds (github-pr, github-issue,
// github-branch, github-notifications, github-reviewer) whose
// watches ride the registering session's stamp, the Forgejo source's
// registration shape.
import { GitHubSource } from "../github/source.ts";
import type { Debug } from "../kernel/kernel.ts";
import { createProjectionSync } from "../forgejo/projection/sync.ts";
import { LinearSource } from "../linear/source.ts";
// The PagerDuty source: the watcher's fourth source on the kernel's
// source contract (DV-676) — a session registers a pagerduty watch (the
// PD service id as the ref) and each watch's delivered markers — keyed
// by incident id, on the registering session's stamp — are its cursor;
// every triggered incident the claims have not seen wakes the
// registering session once, whatever its age at register.
import { pagerdutyReads, PagerDutySource } from "../pagerduty/source.ts";
import { readConfig as readPagerdutyConfig } from "../pagerduty/config.ts";

// The job-log read's byte budget: the client tails the lines it keeps
// locally besides.
const LOG_TAIL_BYTES = 2048;

export const composeWatcher = async ({
  ctx,
  disposeTools,
}: {
  ctx: unknown;
  /** The tool registration's dispose, when a caller (the test harness)
   * wants it inside the cleanup's step order: the kernel's steps run
   * first, then this step (named "tool registration" in the log), then
   * the projection's close — today's order, kept.
   */
  disposeTools?: () => unknown;
}) => {
  const { watcherOptions, config } = watcherConfigOf(ctx);
  const debug = debugOf();
  debug("daemon.start", { pollMs: config.pollMs, forgejo: config.forgejo.url });
  // The REST client is stateless and built once: no connection phase, no
  // session to hold or clean up — a read that fails says so through its
  // own site's discipline and the next pass retries.
  const { ingest, kernel, reads, projectionSync, legs } = composeKernel(
    ctx,
    debug,
    config,
    watcherOptions,
  );
  // The Linear source: built beside the Forgejo client, polling the
  // same pass through its kernel leg. A config the source cannot serve
  // reads null and the other watches carry on alone.
  legs.attach(ctx, debug, kernel);
  return {
    kernel,
    debug,
    projectionSync,
    // The ingest queue and the hooks read, the receiver's two wiring
    // points: daemon.ts starts the receiver pushing into the queue and
    // the hook diagnosis reading the hooks lists.
    ingest,
    hooksOf: reads.hooksOf,
    cleanup: composeCleanup(kernel, disposeTools, projectionSync),
  };
};

// The kernel's assembly: the REST client and reads built over it, the
// ingest queue (PRJ-542: the receiver's verified deliveries push into
// it per repo, and each push wakes the kernel), the Forgejo source, the
// opt-in sources, the legacy legs, the projection, and the kernel over
// them. The REST client is stateless and built once: no connection
// phase, no session to hold or clean up — a read that fails says so
// through its own site's discipline and the next pass retries.
const composeKernel = (
  ctx: unknown,
  debug: Debug,
  config: {
    pollMs: number;
    dbPath: string;
    forgejo: { url: string; token: string };
  },
  watcherOptions: Record<string, unknown>,
) => {
  const forgejo = forgejoClient(config.forgejo);
  const reads = forgejoReads(forgejo);
  const ingest = createIngestQueue({ wake: () => kernel.wake(), debug });
  const source = forgejoSourceFor(reads, debug, ingest);
  const optIn = optInSources(watcherOptions, debug);
  const legs = legacyLegs();
  const projectionSync = projectionFor(
    reads,
    config.dbPath,
    debug,
    () => kernel,
  );
  const kernel = kernelFor(
    ctx,
    debug,
    config,
    watcherOptions,
    source,
    optIn.sources,
    legs.legs,
    projectionSync,
  );
  return { ingest, kernel, reads, projectionSync, legs };
}; // The Forgejo source's config first: a missing base url or token, or a
// bad poll cadence, is fatal here — the daemon main exits named, the
// unit says so, and the session-side tools answer that the daemon is
// off. (The source's ready says the same without throwing; the
// exit-on-misconfig is today's plugin-level throw, kept for the
// daemon where the failure is loud in systemd.)
const watcherConfigOf = (
  ctx: unknown,
): {
  watcherOptions: Record<string, unknown>;
  config: ReturnType<
    ReturnType<typeof forgejoReady> extends never
      ? never
      : (r: Record<string, unknown>) => {
          ok: true;
          config: {
            pollMs: number;
            dbPath: string;
            forgejo: { url: string; token: string };
          };
        }
  >;
} => {
  const watcherOptions = watcherOptionsOf(ctx);
  // The block's key set says itself where the daemon serves it: a key
  // outside the family's is the config mis-shape the exit names (the
  // daemon's misconfig posture — loud, non-zero, the unit says so).
  const block = watcherBlockVerdict(watcherOptions);
  if (!block.ok) throw new Error(block.reason);
  const ready = forgejoReady(watcherOptions);
  if (!ready.ok) throw new Error(ready.reason);
  return { watcherOptions, config: ready.config };
};

// The watcher block out of the host context: the options record when
// one rides, an empty record for a host without any.
const watcherOptionsOf = (ctx: unknown): Record<string, unknown> =>
  ctx &&
  isRecord((ctx as Record<string, unknown>).options) &&
  isRecord((ctx as Record<string, unknown>).options.watcher)
    ? ((ctx as Record<string, unknown>).options.watcher as Record<
        string,
        unknown
      >)
    : {};

// The issue timeline's read (DV-787): the scheduled-merge wake's
// surface, paged ascending with an optional since floor.
const timelineRead =
  (forgejo: ReturnType<typeof forgejoClient>) =>
  (
    owner: string,
    name: string,
    index: number,
    limit: number,
    page: number,
    since?: string,
  ) =>
    forgejo.get(`/repos/${owner}/${name}/issues/${index}/timeline`, {
      limit,
      page,
      ...(since !== undefined ? { since } : {}),
    });

// The REST reads, one per Forgejo surface. Each answers through zod at
// the boundary (parsePullList and the entities' schemas in the
// projection's modules; parseRunRows here) and throws named on a
// failure — the route and the status, never the credential.
const forgejoReads = (forgejo: ReturnType<typeof forgejoClient>) => ({
  prListPage: (owner: string, name: string, page: number, limit: number) =>
    forgejo.get(`/repos/${owner}/${name}/pulls`, {
      // The open set, verified live 2026-11-18 against the deployed
      // route (x-total-count answers the open set, not every PR ever):
      // the walk's budget scales with open PRs, not history.
      state: "open",
      page,
      limit,
    }),
  prRecord: (owner: string, name: string, index: number) =>
    forgejo.get(`/repos/${owner}/${name}/pulls/${index}`),
  reviewsOf: (owner: string, name: string, index: number, limit: number) =>
    forgejo.get(`/repos/${owner}/${name}/pulls/${index}/reviews`, { limit }),
  commitStatuses: (owner: string, name: string, sha: string, limit: number) =>
    forgejo.get(`/repos/${owner}/${name}/commits/${sha}/statuses`, { limit }),
  branchesOf: (owner: string, name: string, page: number, limit: number) =>
    forgejo.get(`/repos/${owner}/${name}/branches`, { page, limit }),
  timelineOf: timelineRead(forgejo),
  runsOfHead: (owner: string, name: string, headSha: string, limit: number) =>
    forgejo.get(`/repos/${owner}/${name}/actions/runs`, {
      head_sha: headSha,
      limit,
    }),
  runRecord: (owner: string, name: string, runId: number) =>
    forgejo.get(`/repos/${owner}/${name}/actions/runs/${runId}`),
  runJobs: (owner: string, name: string, runId: number) =>
    forgejo.get(`/repos/${owner}/${name}/actions/runs/${runId}/jobs`),
  jobLog: (owner: string, name: string, runId: number, jobId: number) =>
    forgejo.getLog(
      `/repos/${owner}/${name}/actions/runs/${runId}/jobs/${jobId}/logs`,
      { max_bytes: LOG_TAIL_BYTES },
    ),
  // The hooks read (PRJ-542): the missing-hook self-diagnosis's read,
  // one hooks list per watched repo per diagnosis round.
  hooksOf: (owner: string, name: string) =>
    forgejo.get(`/repos/${owner}/${name}/hooks`),
  // The settings endpoint's api block: the forge's own list-page ceiling
  // (max_response_items) rides it — the number the branch walk asks for.
  settingsApi: () => forgejo.get("/settings/api"),
});

// The opt-in sources beside the Forgejo source: the Slack source when the
// config's slack block is present, the GitHub source when its block is
// present (a daemon without the block never sees the source at all), and
// the PagerDuty source when its block is present (the same opt-in
// pattern — an absent block is silent; a block that cannot be served has
// said why on its named line, and the other sources carry on alone).
// All of them register through the kernel's source contract, so their
// watches ride the same registry and tool surface as the Forgejo
// source's.
const optInSources = (
  watcherOptions: Record<string, unknown>,
  debug: Debug,
) => {
  const slackConfig = readSlackConfig(watcherOptions);
  const slackSource = slackConfig
    ? new SlackSource({ reads: slackReads(slackConfig), debug: debug })
    : null;
  const githubSource = isRecord(watcherOptions.github)
    ? new GitHubSource({ debug: debug })
    : null;
  const pagerdutyConfig = readPagerdutyConfig(watcherOptions);
  const pagerdutySource = pagerdutyConfig
    ? new PagerDutySource({
        reads: pagerdutyReads(pagerdutyConfig),
        debug: debug,
      })
    : null;
  return {
    sources: [
      ...(slackSource ? [slackSource] : []),
      ...(githubSource ? [githubSource] : []),
      ...(pagerdutySource ? [pagerdutySource] : []),
    ],
  };
};

// The Forgejo source over the composition's reads, with the ingest half
// beside it: the queue's entries drain at each pass ahead of the REST
// reads (PRJ-542).
const forgejoSourceFor = (
  reads: ReturnType<typeof forgejoReads>,
  debug: Debug,
  ingest: unknown,
): ForgejoSource =>
  new ForgejoSource(
    {
      prRecord: reads.prRecord,
      prListPage: reads.prListPage,
      reviewsOf: reads.reviewsOf,
      runsOfHead: reads.runsOfHead,
      runRecord: reads.runRecord,
      runJobs: reads.runJobs,
      jobLog: reads.jobLog,
      branchesOf: reads.branchesOf,
      settingsApi: reads.settingsApi,
      timelineOf: reads.timelineOf,
    },
    debug,
    ingest as never,
  );

// The projection sync: its own module holds the db holder, the open-PR
// walk, and the per-repo sync; its afterPass stage rides the kernel's
// pass below.
const projectionFor = (
  reads: ReturnType<typeof forgejoReads>,
  dbPath: string,
  debug: Debug,
  getKernel: () => unknown,
) =>
  createProjectionSync({
    reads: {
      prListPage: reads.prListPage,
      prRecord: reads.prRecord,
      reviewsOf: reads.reviewsOf,
      commitStatuses: reads.commitStatuses,
    },
    debug,
    dbPath,
    getKernel,
  });

// The kernel: the poll pass, the registry, the adoption walk, the
// delivery discipline. The projection rides the pass's after-stage,
// sharing the memo; the Linear source rides as a legacy leg until its
// migration onto the contract (a later slice).
const kernelFor = (
  ctx: unknown,
  debug: Debug,
  config: { pollMs: number; dbPath?: string },
  watcherOptions: Record<string, unknown>,
  source: ForgejoSource,
  sources: unknown[],
  legs: Array<{ id: string; poll: () => Promise<void> }>,
  projectionSync: { afterPass: unknown },
) =>
  createWatcherKernel({
    ctx,
    debug,
    pollMs: config.pollMs,
    config: watcherOptions,
    dbPath: config.dbPath,
    sources: [source, ...sources] as never,
    legs,
    afterPass: projectionSync.afterPass as never,
  });

// The Linear source built beside the PagerDuty leg, same shape.
const linearSourceOf = (
  ctx: unknown,
  debug: Debug,
  kernel: { isStopped: () => boolean; failedWrites: Set<string> },
): LinearSource | null => {
  const config = LinearSource.readConfig(ctx);
  if (!config) return null;
  return new LinearSource({
    config,
    ctx,
    debug,
    patchStamps,
    readStamps,
    isStopped: kernel.isStopped,
    failedWrites: kernel.failedWrites,
  });
};

// The legacy legs' poll closures, defined before the kernel exists so
// they can ride the kernel's legs list; the source attaches after, when
// the kernel's stamp machinery is handed to it.
const legacyLegs = (): {
  legs: Array<{ id: string; poll: () => Promise<void> }>;
  attach: (
    ctx: unknown,
    debug: Debug,
    kernel: {
      isStopped: () => boolean;
      failedWrites: Set<string>;
    },
  ) => void;
} => {
  let linear: LinearSource | null = null;
  const legs = [
    {
      id: "linear",
      poll: async () => {
        if (linear) await linear.poll();
      },
    },
  ];
  const attach = (
    ctx: unknown,
    debug: Debug,
    kernel: { isStopped: () => boolean; failedWrites: Set<string> },
  ): void => {
    // The Linear source: built beside the Forgejo client, polling the
    // same pass through its kernel leg. A config the source cannot
    // serve reads null and the other sources carry on alone.
    const linearSource = linearSourceOf(ctx, debug, kernel);
    if (linearSource) linear = linearSource;
  };
  return { legs, attach };
};

// OpenCode's plugin contract awaited the returned cleanup; the daemon
// main awaits it on shutdown the same way. The kernel's steps run
// first (timer, event subscription, the poll-pass wait, stopped),
// each even when the one before throws; then the caller's tool
// dispose when one was handed in; then the projection's close.
const composeCleanup = (
  kernel: { cleanup: () => Promise<void> },
  disposeTools: (() => unknown) | undefined,
  projectionSync: { close: () => Promise<void> },
): (() => Promise<void>) => {
  const step = async (name: string, fn: () => unknown) => {
    try {
      await fn();
    } catch (error) {
      console.error(`[forgejo-watcher] cleanup: ${name} failed: ${error}`);
    }
  };
  return async () => {
    await kernel.cleanup();
    if (disposeTools) await step("tool registration", disposeTools);
    await step("projection", () => projectionSync.close());
  };
};
