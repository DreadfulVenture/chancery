// The Forgejo source's REST reads and the ingest half's shapes, shared
// by the source's poll modules and built once by the composition (the
// tests dial loopback fakes).

import type { IngestQueue } from "./webhook.ts";

// The REST reads the source polls with, over the Forgejo client.
export type ForgejoReads = {
  prRecord: (owner: string, name: string, index: number) => Promise<unknown>;
  prListPage: (
    owner: string,
    name: string,
    page: number,
    limit: number,
  ) => Promise<unknown>;
  reviewsOf: (
    owner: string,
    name: string,
    index: number,
    limit: number,
  ) => Promise<unknown>;
  runsOfHead: (
    owner: string,
    name: string,
    headSha: string,
    limit: number,
  ) => Promise<unknown>;
  runRecord: (owner: string, name: string, runId: number) => Promise<unknown>;
  runJobs: (owner: string, name: string, runId: number) => Promise<unknown>;
  jobLog: (
    owner: string,
    name: string,
    runId: number,
    jobId: number,
  ) => Promise<unknown>;
  branchesOf: (
    owner: string,
    name: string,
    page: number,
    limit: number,
  ) => Promise<unknown>;
  // The settings endpoint's api block (GET /settings/api): the forge's
  // own list-page ceiling (max_response_items) rides it, the number the
  // branch walk asks for. Optional — a host built without it walks with
  // the default ask and the empty-page termination carries correctness.
  settingsApi?: () => Promise<unknown>;
  // The issue timeline's paged read (DV-787): the scheduled-merge read's
  // surface. `since` bounds the read to rows at or after the floor —
  // the timeline pages ascending from its oldest row, so the floor is
  // what keeps the read on the tail.
  timelineOf: (
    owner: string,
    name: string,
    index: number,
    limit: number,
    page: number,
    since?: string,
  ) => Promise<unknown>;
};

// The ingest half (PRJ-542): the verified webhook deliveries' queue,
// drained at each pass. Typed at its take alone — the source never
// pushes; the receiver does.
export type ForgejoIngest = Pick<IngestQueue, "take">;
