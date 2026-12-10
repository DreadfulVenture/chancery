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
};

// The ingest half (PRJ-542): the verified webhook deliveries' queue,
// drained at each pass. Typed at its take alone — the source never
// pushes; the receiver does.
export type ForgejoIngest = Pick<IngestQueue, "take">;
