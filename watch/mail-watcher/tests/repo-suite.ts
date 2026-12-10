// The repo watch's shared rig (DV-796): the fixture rows, the loopback
// fakes the smoke rule runs the daemon against, and the tokens. The
// unit tests and the daemon end-to-end tests both read from here —
// one fake forge, one fake host, no live service anywhere.

import http from "node:http";
import type { AdoptedWatch, WatchCursor } from "../kernel/kernel.ts";

export type PrRow = {
  index: number;
  state: string;
  head: { sha: string };
  html_url?: string;
};

export const repo = "acme/widgets";

export const prRow = (index: number, sha: string): PrRow => ({
  index,
  state: "open",
  head: { sha },
  html_url: `https://example.invalid/acme/widgets/pulls/${index}`,
});

export const watch = (
  delivered: Record<string, boolean> = {},
): AdoptedWatch => ({
  source: "forgejo",
  id: "w-repo-test",
  session: "ses-coordinator",
  kind: "repo",
  repo,
  ref: repo,
  delivered,
});

export const cursor = (
  delivered: Record<string, boolean> = {},
  pending = false,
): WatchCursor => ({
  delivered,
  baselinePending: pending,
  baselineAt: pending ? 1_000 : null,
});

export const fakeReads = (pages: Array<PrRow[] | Error>) => {
  const queue = [...pages];
  return {
    prListPage: async () => {
      const next = queue.shift();
      // Past the scripted pages the list has ended: the empty page.
      if (next === undefined) return [];
      if (next instanceof Error) throw next;
      return next;
    },
  };
};

export type Captured = {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
};

export const TOKEN = "sekrit-forgejo-token-e59";
export const HOST_PASSWORD = "sekrit-host-password-1d9";

export async function waitFor(
  probe: () => boolean | Promise<boolean>,
  limit = 4000,
): Promise<void> {
  for (let i = 0; i < limit; i += 1) {
    let held = false;
    try {
      held = await probe();
    } catch {
      held = false;
    }
    if (held) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("waitFor: condition never held");
}

export async function startForgejo() {
  const pulls: Record<number, Record<string, unknown>> = {
    7: {
      index: 7,
      title: "watched change",
      state: "open",
      draft: false,
      head: { ref: "dv-796-branch", sha: "sha-7" },
      base: { ref: "main" },
      merged: false,
      merged_at: null,
      closed_at: null,
      html_url: "https://example.invalid/acme/widgets/pulls/7",
    },
  };
  let reviews: Array<Record<string, unknown>> = [];
  let listBroken = false;
  const calls: Captured[] = [];

  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      calls.push({
        method: request.method ?? "",
        path: url.pathname,
        headers: { ...request.headers },
        body: Buffer.concat(chunks).toString("utf8"),
      });
      const route = url.pathname.replace(/^\/api\/v1/, "");
      const answer = (payload: unknown) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(payload));
      };
      const refuse = () => {
        response.writeHead(500, { "Content-Type": "application/json" });
        response.end("{}");
      };
      if (request.method === "GET" && route === "/repos/acme/widgets/pulls") {
        if (listBroken) {
          refuse();
          return;
        }
        const limit = Math.max(1, Number(url.searchParams.get("limit") ?? 50));
        const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
        const open = Object.values(pulls).filter((row) => row.state === "open");
        answer(open.slice((page - 1) * limit, page * limit));
        return;
      }
      const pr = route.match(/^\/repos\/acme\/widgets\/pulls\/(\d+)$/);
      if (request.method === "GET" && pr) {
        const row = pulls[Number(pr[1])];
        if (!row) {
          response.writeHead(404, { "Content-Type": "application/json" });
          response.end("{}");
          return;
        }
        answer(row);
        return;
      }
      const reviewsOf = route.match(
        /^\/repos\/acme\/widgets\/pulls\/(\d+)\/reviews$/,
      );
      if (request.method === "GET" && reviewsOf) {
        answer(reviews);
        return;
      }
      const statuses = route.match(
        /^\/repos\/acme\/widgets\/commits\/[^/]+\/statuses$/,
      );
      if (request.method === "GET" && statuses) {
        answer([]);
        return;
      }
      if (
        request.method === "GET" &&
        route === "/repos/acme/widgets/branches"
      ) {
        answer([]);
        return;
      }
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port =
    typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((done) => server.close(() => done())),
    openPr: (index: number, sha: string) => {
      pulls[index] = {
        index,
        title: `change ${index}`,
        state: "open",
        draft: false,
        head: { ref: `branch-${index}`, sha },
        base: { ref: "main" },
        merged: false,
        merged_at: null,
        closed_at: null,
        html_url: `https://example.invalid/acme/widgets/pulls/${index}`,
      };
    },
    pushHead: (index: number, sha: string) => {
      pulls[index].head.sha = sha;
    },
    setListBroken: (broken: boolean) => {
      listBroken = broken;
    },
  };
}

// The fake opencode server — the daemon's push target, mocked: the
// synthetic posts it captures are the mail the daemon would wake the
// session with.

export async function startFakeHost() {
  const sessions = new Map<
    string,
    { id: string; metadata: Record<string, unknown> }
  >([["ses-coordinator", { id: "ses-coordinator", metadata: {} }]]);
  const mails: Array<{ sessionID: string; text: string }> = [];
  const eventStreams: Array<http.ServerResponse> = [];

  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const answer = (payload: unknown) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(payload));
      };
      if (request.method === "GET" && url.pathname === "/api/session") {
        answer({ data: [...sessions.values()], cursor: {} });
        return;
      }
      const synthetic = url.pathname.match(
        /^\/api\/session\/([^/]+)\/synthetic$/,
      );
      if (request.method === "POST" && synthetic) {
        const parsed = JSON.parse(body) as { text?: string };
        mails.push({
          sessionID: decodeURIComponent(synthetic[1]),
          text: parsed.text ?? "",
        });
        answer({ data: { ok: true } });
        return;
      }
      const record = url.pathname.match(/^\/api\/session\/([^/]+)$/);
      if (request.method === "GET" && record) {
        const row = sessions.get(decodeURIComponent(record[1]));
        if (!row) {
          response.writeHead(404, { "Content-Type": "application/json" });
          response.end("{}");
          return;
        }
        answer({ data: structuredClone(row) });
        return;
      }
      if (request.method === "PATCH" && record) {
        const parsed = JSON.parse(body) as {
          metadata?: Record<string, unknown>;
        };
        const row = sessions.get(decodeURIComponent(record[1]));
        if (!row) {
          response.writeHead(404, { "Content-Type": "application/json" });
          response.end("{}");
          return;
        }
        row.metadata = structuredClone(parsed.metadata ?? {});
        response.writeHead(204);
        response.end();
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/event") {
        response.writeHead(200, {
          "Content-Type": "text/event-stream",
          Connection: "keep-alive",
        });
        response.write('data: {"type":"server.connected","data":{}}\n\n');
        eventStreams.push(response);
        request.on("close", () => {
          const at = eventStreams.indexOf(response);
          if (at >= 0) eventStreams.splice(at, 1);
        });
        return;
      }
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port =
    typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    mails,
    close: () =>
      new Promise<void>((done) => {
        for (const stream of eventStreams) stream.end();
        server.close(() => done());
      }),
  };
}
