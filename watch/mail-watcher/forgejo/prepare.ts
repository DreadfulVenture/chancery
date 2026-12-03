// The verdict's detail reads — the job states and the failing job's
// log tail — taken BEFORE the stamp write so that nothing but the mail
// follows it. The answer is opaque to the kernel; render lays it into
// the mail.

import type { AdoptedWatch, Debug, WatchEvent } from "../kernel/kernel.ts";
import { eventValue, jobsLine, unwrapLog } from "./mail.ts";
import { jobsOf } from "./parse.ts";
import type { ForgejoReads } from "./reads.ts";

// The run's job list arrives whole; the verdict caps how much of it it
// reads and says so past the cap.
const JOBS_READ_CAP = 1000;

// The detail reads' host: the composition's reads and the debug
// surface (the jobs/log unread ops included).
export type PrepareHost = {
  debug: Debug;
  reads: ForgejoReads;
};

// The run's id comes off the event's fields (the `run` field both
// families lay down): the webhook events' ids are the content-derived
// dedupe ids, and Number(event.id) would read a run that does not
// exist.
export const prepareOf = async (
  host: PrepareHost,
  watch: AdoptedWatch,
  event: WatchEvent,
): Promise<
  | { jobsText: string | null; tail: { job: string; lines: string[] } | null }
  | undefined
> => {
  if (event.type !== "run") return undefined;
  const runId = Number(eventValue(event, "run") ?? event.id);
  const [owner, name] = watch.repo.split("/");
  const jobs = await readJobs(host, watch, runId, owner, name);
  const jobsText = jobsLine(jobs);
  const tail = await readJobTail(host, watch, runId, owner, name, jobs);
  return { jobsText, tail };
};

// The run's job list, capped at the read cap; null when the answer
// does not parse, and the cap overrun said on its line.
const readJobs = async (
  host: PrepareHost,
  watch: AdoptedWatch,
  runId: number,
  owner: string,
  name: string,
) => {
  let jobs = null;
  try {
    const rows = jobsOf(await host.reads.runJobs(owner, name, runId));
    if (rows === null) {
      host.debug("jobs.unparsed", { id: watch.id, run: runId });
    } else if (rows.length > JOBS_READ_CAP) {
      jobs = rows.slice(0, JOBS_READ_CAP);
      console.error(
        `[forgejo-watcher] run ${runId} of ${watch.repo} lists ${rows.length} jobs; its verdict reads the first ${JOBS_READ_CAP}`,
      );
    } else {
      jobs = rows;
    }
  } catch (error) {
    host.debug("jobs.unread", {
      id: watch.id,
      run: runId,
      error: String(error),
    });
  }
  return jobs;
};

// The failing job's log tail: the first failing job's log, unwrapped
// and kept to its lines locally; a miss (no content, a failed read) is
// said and the verdict rides without a tail.
const readJobTail = async (
  host: PrepareHost,
  watch: AdoptedWatch,
  runId: number,
  owner: string,
  name: string,
  jobs: ReturnType<typeof jobsOf>,
) => {
  const failing = Array.isArray(jobs)
    ? jobs.filter(
        (job) => String(job?.status ?? "").toLowerCase() === "failure",
      )
    : [];
  if (!failing.length) return null;
  try {
    // Omitting offset is the Forgejo's tail read; the client tails the
    // lines locally besides, so a route that answers the whole log
    // still costs the mail only its tail.
    const text = await host.reads.jobLog(
      owner,
      name,
      runId,
      Number(failing[0].id),
    );
    if (typeof text !== "string" || text === "") {
      host.debug("log.unread", {
        id: watch.id,
        job: failing[0]?.id,
        error: "the job-log answer carries no content",
      });
      return null;
    }
    return {
      job: String(failing[0].name ?? failing[0].id),
      lines: unwrapLog(text),
    };
  } catch (error) {
    host.debug("log.unread", {
      id: watch.id,
      job: failing[0]?.id,
      error: String(error),
    });
    return null;
  }
};
