/**
 * The opencode client tests' loopback fake of the 2.3.x HTTP surface
 * (127.0.0.1 only), the driver over virtual time, and the close-all
 * registry. The fake serves the routes the driver calls — create,
 * prompt, message list, the experimental job list, interrupt, remove —
 * and records every hit, so the turn-barrier behavior is judged from
 * real requests.
 */

import { afterAll } from "vitest";
import {
  createServer,
  type AddressInfo,
  type IncomingMessage,
} from "node:http";
import { opencodeSessionDriver } from "../src/adapters/opencode.js";
import type { SessionDriver } from "../src/contracts/session.js";

type ListPage = {
  data: Array<{
    type: string;
    time: { created: number };
    content?: Array<{
      type: string;
      text: string;
      name?: string;
      state?: unknown;
      time?: { created: number };
    }>;
    /** The real 2.3.0 User record's top-level prompt field. */
    text?: string;
  }>;
};
/** One stage per poll: a page, or a status code to fail the read with. */
type Stage = number | ((userMs: number) => ListPage);

/** One stage per job-list poll: a job list, or a status code to fail with
 * (404 answers the real serve's bare absent-route form, an empty body;
 * any other number answers a JSON error), or an explicit answer with a
 * body of the harness's choosing. */
interface JobAnswer {
  status: number;
  body?: unknown;
  contentType?: string;
}
type JobStage =
  | number
  | JobAnswer
  | ((userMs: number) => Array<Record<string, unknown>>);

interface FakeOpencode {
  url: string;
  hits: Array<{
    method: string;
    path: string;
    /** The Authorization header the request carried, when it carried one. */
    authorization?: string;
  }>;
  /** The parsed request body of every create call, in request order. */
  createBodies: Array<Record<string, unknown>>;
  interrupted: number;
  /** The user item time of the latest prompt, per session. */
  userMs(): number;
  setStages(sessionKey: string, stages: Stage[]): void;
  setJobs(sessionKey: string, stages: JobStage[]): void;
  close(): Promise<void>;
}

export const BASE_MS = 1_000_000;

/** The request body of one JSON POST, parsed for assertions. */
const readJsonBody = (
  request: IncomingMessage,
): Promise<Record<string, unknown>> =>
  new Promise((resolveBody) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (raw += chunk));
    request.on("end", () => {
      try {
        resolveBody(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        resolveBody({});
      }
    });
  });

async function fakeOpencode(
  options: { promptStatus?: number } = {},
): Promise<FakeOpencode> {
  const hits: Array<{
    method: string;
    path: string;
    authorization?: string;
  }> = [];
  const createBodies: Array<Record<string, unknown>> = [];
  const stages = new Map<string, Stage[]>();
  const jobStages = new Map<string, JobStage[]>();
  const jobCursors = new Map<string, number>();
  const cursors = new Map<string, number>();
  let userCounter = 0;
  let interrupted = 0;

  const server: Server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      hits.push({
        method: request.method ?? "",
        path: url.pathname,
        authorization: request.headers.authorization,
      });
      const promptMatch = /^\/api\/session\/([^/]+)\/prompt$/.exec(
        url.pathname,
      );
      const listMatch = /^\/api\/session\/([^/]+)\/message$/.exec(url.pathname);
      const interruptMatch = /^\/api\/session\/([^/]+)\/interrupt$/.exec(
        url.pathname,
      );
      if (request.method === "POST" && url.pathname === "/api/session") {
        createBodies.push(await readJsonBody(request));
        respondJson(response, { data: { id: "ses-fake-1" } });
        return;
      }
      if (request.method === "POST" && promptMatch) {
        const status = options.promptStatus ?? 200;
        if (status !== 200) {
          respondJson(response, { error: "forced" }, status);
          return;
        }
        userCounter += 1;
        respondJson(response, {
          data: {
            id: `msg-user-${userCounter}`,
            sessionID: promptMatch[1],
            time: { created: BASE_MS + userCounter * 10_000 },
            type: "user",
          },
        });
        cursors.set(promptMatch[1], 0);
        return;
      }
      if (request.method === "GET" && listMatch) {
        const sessionKey = listMatch[1];
        const list = stages.get(sessionKey) ?? [];
        const cursor = cursors.get(sessionKey) ?? 0;
        cursors.set(sessionKey, Math.min(cursor + 1, list.length));
        // Past the stage list the last stage repeats, so settle tests do
        // not depend on the poll count.
        const stage = list[Math.min(cursor, list.length - 1)];
        if (stage === undefined) {
          respondJson(response, { data: [], cursor: {} }, 404);
          return;
        }
        if (typeof stage === "number") {
          // A 404 read answers the tagged session error like the service
          // would; other forced statuses answer a bare body.
          respondJson(
            response,
            stage === 404
              ? { _tag: "SessionNotFoundError", message: "session not found" }
              : { error: "forced" },
            stage,
          );
          return;
        }
        respondJson(response, stage(userCounter * 10_000 + BASE_MS));
        return;
      }
      if (
        request.method === "GET" &&
        url.pathname === "/api/experimental/job"
      ) {
        // The body shape is the v2.3.0 route's own envelope:
        // `GET /api/experimental/job` answers `{ data: Array<Job.Info> }`
        // with no cursor (packages/protocol/src/groups/job.ts), and the
        // client SDK unwraps `.data` — so the wire tests exercise the
        // endpoint's real shape, and a wrong-shaped fake turns red under
        // the failed-read rule.
        const sessionKey = url.searchParams.get("sessionID") ?? "ses-fake-1";
        const list = jobStages.get(sessionKey);
        if (list === undefined) {
          // No scripted job stages: the serve answers the healthy empty
          // list the 2.3.x endpoint returns between background work.
          respondJson(response, { data: [] });
          return;
        }
        const cursor = jobCursors.get(sessionKey) ?? 0;
        jobCursors.set(sessionKey, Math.min(cursor + 1, list.length));
        const stage = list[Math.min(cursor, list.length - 1)];
        if (stage === undefined) {
          respondJson(response, { data: [] });
          return;
        }
        if (typeof stage === "number") {
          if (stage === 404) {
            // The real absent-route answer, verified against the packaged
            // v2.3.0 serve: a bare 404 with an empty body.
            response.writeHead(404);
            response.end();
            return;
          }
          respondJson(response, { error: "forced" }, stage);
          return;
        }
        if (!("data" in stage) && typeof stage !== "function") {
          // An explicit JobAnswer: the status and body (content type
          // included) the test scripts, e.g. an undecodable HTML error
          // page from a middlebox.
          const answer = stage as JobAnswer;
          const contentType = answer.contentType ?? "application/json";
          response.writeHead(answer.status, { "content-type": contentType });
          response.end(
            typeof answer.body === "string"
              ? answer.body
              : JSON.stringify(answer.body ?? null),
          );
          return;
        }
        respondJson(response, { data: stage(userCounter * 10_000 + BASE_MS) });
        return;
      }
      if (request.method === "POST" && interruptMatch) {
        interrupted += 1;
        respondJson(response, null, 204);
        return;
      }
      if (
        request.method === "DELETE" &&
        url.pathname.startsWith("/api/session/")
      ) {
        respondJson(response, null, 204);
        return;
      }
      // The 2.2.5 generated error shape: the service's tagged error body,
      // surfaced by the promise client's declared-status path as the
      // error's name.
      respondJson(
        response,
        { _tag: "SessionNotFoundError", message: "session not found" },
        404,
      );
    })().catch(() => {
      if (!response.headersSent) {
        respondJson(response, { error: "handler failed" }, 500);
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    createBodies,
    get interrupted() {
      return interrupted;
    },
    userMs: () => BASE_MS + userCounter * 10_000,
    setStages: (sessionKey, list) => stages.set(sessionKey, list),
    setJobs: (sessionKey, list) => {
      jobCursors.delete(sessionKey);
      jobStages.set(sessionKey, list);
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function respondJson(
  response: ServerResponse,
  body: unknown,
  status = 200,
): void {
  if (status === 204) {
    response.writeHead(204);
    response.end();
    return;
  }
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

export const busyPage = (userMs: number): ListPage => ({
  data: [
    { type: "assistant", time: { created: userMs + 5000 } },
    { type: "user", time: { created: userMs } },
  ],
});

export const idlePage = (userMs: number): ListPage => ({
  data: [
    { type: "idle", time: { created: userMs + 9000 } },
    { type: "user", time: { created: userMs } },
  ],
});

/** One 2.3.x-shaped subagent job, as GET /api/experimental/job returns it
 * (inside the route's `data` envelope). */
export const jobList =
  (status: string) => (): Array<Record<string, unknown>> => [
    {
      kind: "subagent",
      id: "job-1",
      sessionID: "ses-fake-1",
      status,
      time: {
        started: BASE_MS + 5,
        completed: status === "running" ? undefined : BASE_MS + 9,
      },
      childSessionID: "ses-child-1",
      agent: "reviewer-child",
      description: "the blind pass",
    },
  ];

/** A driver on virtual time: each poll tick advances the clock deterministically. */
export async function harnessDriver(
  fake: FakeOpencode,
  over: {
    pollSeconds?: number;
    budgetSeconds?: number;
    apiKey?: string;
  } = {},
): Promise<{ driver: SessionDriver }> {
  let vclock = BASE_MS;
  const driver = opencodeSessionDriver({
    baseUrl: fake.url,
    apiKey: over.apiKey,
    turnPollSeconds: over.pollSeconds ?? 0.01,
    turnBudgetSeconds: over.budgetSeconds ?? 60,
    clock: () => vclock,
    sleep: async (ms: number) => {
      vclock += ms;
    },
  });
  return { driver };
}

export const fakes: FakeOpencode[] = [];

afterAll(async () => {
  await Promise.all(fakes.splice(0).map((f) => f.close()));
});

export { readJsonBody, fakeOpencode };
export type { ListPage, Stage, JobAnswer, JobStage, FakeOpencode };
