// The review-request classification's tests (DV-620): the pure
// classifier's comparison, the two new outbound routes' auth and
// answer shapes, and the real client's walks and refusals against a
// fake forge API.
import { afterEach, describe, expect, it } from "vitest";
import { startServer } from "../src/server.js";
import {
  ForgejoApiClient,
  classifyReviewRequest,
} from "../src/forgejo-client.js";
import { baseConfig, makeFakeForgejo, serve } from "./helpers.js";
import { REVIEWS_PER_READ } from "../src/forgejo-client.js";

// The bot's own parse of the /review-request answer: the seam this
// suite pins, so the adapter's served shape and the contract's demanded
// shape can drift only with a red test (DV-620 review thread 21856).
import { PendingReviewRequestSchema as botPendingRequestSchema } from "../../zenigata/src/adapters/forge.js";

const auth = { Authorization: "Bearer outbound-token" };

let close: (() => Promise<void>) | undefined;
let closeForge: (() => Promise<void>) | undefined;
afterEach(async () => {
  if (close) await close();
  close = undefined;
  if (closeForge) await closeForge();
  closeForge = undefined;
});

async function boot(forgejo = makeFakeForgejo()) {
  const handle = await startServer(baseConfig, { forgejo });
  close = handle.close;
  return { base: `http://127.0.0.1:${handle.port}` };
}

// A review row the forge's shape would carry; ids are the review rows'
// own numeric ids, the comparison the classification runs on.
const reviewRow = (fields: {
  id: number;
  state: string;
  login: string;
  submittedAt?: string;
}) => ({
  id: fields.id,
  state: fields.state,
  user: { login: fields.login },
  ...(fields.submittedAt ? { submitted_at: fields.submittedAt } : {}),
});

describe("classifyReviewRequest", () => {
  it("answers null for an empty page", () => {
    expect(classifyReviewRequest([], "bot")).toBeNull();
    expect(classifyReviewRequest(undefined, "bot")).toBeNull();
  });

  it("answers pending when a request marker outweighs every verdict", () => {
    const pending = classifyReviewRequest(
      [
        reviewRow({ id: 5, state: "APPROVED", login: "other" }),
        reviewRow({
          id: 9,
          state: "REQUEST_REVIEW",
          login: "Bot",
          submittedAt: "2026-11-30T10:00:00Z",
        }),
      ],
      "bot",
    );
    expect(pending).toEqual({
      requestedBy: ["bot"],
      requestRowId: "9",
      submittedAt: "2026-11-30T10:00:00Z",
    });
    // The served shape is the bot's contract: the seam holds here, at
    // the unit level (DV-620 review thread 21856).
    expect(botPendingRequestSchema.parse(pending)).toEqual(pending);
  });

  it("answers null when a verdict postdates the request", () => {
    const pending = classifyReviewRequest(
      [
        reviewRow({ id: 9, state: "REQUEST_REVIEW", login: "bot" }),
        reviewRow({ id: 12, state: "REQUEST_CHANGES", login: "bot" }),
      ],
      "bot",
    );
    expect(pending).toBeNull();
  });

  it("counts a COMMENT as a verdict and refuses no-name states", () => {
    const pending = classifyReviewRequest(
      [
        reviewRow({ id: 9, state: "REQUEST_REVIEW", login: "bot" }),
        reviewRow({ id: 12, state: "COMMENT", login: "other" }),
      ],
      "bot",
    );
    expect(pending).toBeNull();
    const stillPending = classifyReviewRequest(
      [
        reviewRow({ id: 9, state: "REQUEST_REVIEW", login: "bot" }),
        reviewRow({ id: 12, state: "WHATEVER", login: "other" }),
      ],
      "bot",
    );
    expect(stillPending?.requestRowId).toBe("9");
  });

  it("drops PENDING draft rows and nameless rows entirely", () => {
    const pending = classifyReviewRequest(
      [
        reviewRow({ id: 9, state: "REQUEST_REVIEW", login: "bot" }),
        // A nameless APPROVED row is not a review this classification can
        // name — the proven parser leaves it unparsed with the rest of
        // the page — so its id counts for nothing and the id-9 request
        // stays unanswered.
        { id: 11, state: "APPROVED", user: {} },
        { id: 4, state: "PENDING", user: { login: "bot" } },
      ],
      "bot",
    );
    expect(pending?.requestRowId).toBe("9");
  });

  it("carries the newest unanswered request as the token", () => {
    const pending = classifyReviewRequest(
      [
        reviewRow({ id: 3, state: "REQUEST_REVIEW", login: "bot" }),
        reviewRow({ id: 6, state: "APPROVED", login: "other" }),
        reviewRow({
          id: 9,
          state: "REQUEST_REVIEW",
          login: "bot",
          submittedAt: "2026-11-30T11:00:00Z",
        }),
      ],
      "bot",
    );
    expect(pending).toEqual({
      requestedBy: ["bot"],
      requestRowId: "9",
      submittedAt: "2026-11-30T11:00:00Z",
    });
  });

  it("does not claim a request naming someone else", () => {
    expect(
      classifyReviewRequest(
        [reviewRow({ id: 3, state: "REQUEST_REVIEW", login: "alice" })],
        "bot",
      ),
    ).toBeNull();
  });
});

describe("the pending-sweep routes", () => {
  it("gates both routes behind bearer auth", async () => {
    const { base } = await boot();
    const pulls = await fetch(`${base}/pulls?repo=org/repo`);
    const review = await fetch(`${base}/review-request?repo=org/repo&pr=1`);
    expect(pulls.status).toBe(401);
    expect(review.status).toBe(401);
  });

  it("gates the clear route behind bearer auth too", async () => {
    const { base } = await boot();
    const res = await fetch(`${base}/review-request?repo=org/repo&pr=1`, {
      method: "DELETE",
    });
    expect(res.status).toBe(401);
  });

  it("clears the pending review request through the forge leg", async () => {
    const forgejo = makeFakeForgejo();
    const { base } = await boot(forgejo);
    const res = await fetch(`${base}/review-request?repo=org/repo&pr=7`, {
      method: "DELETE",
      headers: auth,
    });
    expect(res.status).toBe(200);
    expect(forgejo.calls).toContainEqual(["clearReviewRequest", "org/repo", 7]);
  });

  it("serves the open-pull list through the walk", async () => {
    const forgejo = makeFakeForgejo({
      async listOpenPullRequests(repo) {
        return repo === "org/repo" ? [{ pr: 3 }, { pr: 7 }] : [];
      },
    });
    const { base } = await boot(forgejo);
    const res = await fetch(`${base}/pulls?repo=org/repo`, { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ pr: 3 }, { pr: 7 }]);
  });

  it("answers 404 when no review request is pending", async () => {
    const { base } = await boot();
    const res = await fetch(`${base}/review-request?repo=org/repo&pr=7`, {
      headers: auth,
    });
    expect(res.status).toBe(404);
  });

  it("serves the pending review request", async () => {
    const forgejo = makeFakeForgejo({
      async getReviewRequest() {
        return {
          requestedBy: ["bot"],
          requestRowId: "341",
          submittedAt: "2026-11-30T10:00:00Z",
        };
      },
    });
    const { base } = await boot(forgejo);
    const res = await fetch(`${base}/review-request?repo=org/repo&pr=7`, {
      headers: auth,
    });
    expect(res.status).toBe(200);
    const served = await res.json();
    expect(served).toEqual({
      requestedBy: ["bot"],
      requestRowId: "341",
      submittedAt: "2026-11-30T10:00:00Z",
    });
    // The route's JSON is what zenigata's parser reads: the seam holds
    // end to end, not only in the classifier's unit shape.
    expect(botPendingRequestSchema.parse(served)).toEqual(served);
  });
});

// The real client over a fake forge API: the route shapes the walk and
// the classification read hit, and the two named refusals.
describe("ForgejoApiClient against a fake forge", () => {
  it("walks open pulls to the empty page, not the short page", async () => {
    const pulledOn: number[] = [];
    const fakePage = (page: number): unknown =>
      page === 1
        ? Array.from({ length: 50 }, (_v, i) => ({ number: 1 + i }))
        : [];
    const forge = await serve((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname !== "/api/v1/repos/o/r/pulls") {
        res.writeHead(404).end();
        return;
      }
      const page = Number(url.searchParams.get("page") ?? 0);
      pulledOn.push(page);
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(fakePage(page) ?? []));
    });
    closeForge = forge.close;
    const client = new ForgejoApiClient({
      baseUrl: forge.baseUrl,
      token: "forge-token",
    });
    expect(await client.listOpenPullRequests("o/r")).toEqual(
      Array.from({ length: 50 }, (_v, i) => ({ pr: 1 + i })),
    );
    // The first page answered full, the second empty: the walk asked
    // exactly those two pages and stopped — and page 1 being full means
    // a short-but-nonempty page could not have ended the walk either.
    expect(pulledOn).toEqual([1, 2]);
  });

  it("refuses the walk when its budget ends without an empty page", async () => {
    const forge = await serve((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname !== "/api/v1/repos/o/r/pulls") {
        res.writeHead(404).end();
        return;
      }
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(
          JSON.stringify(
            Array.from({ length: 50 }, (_v, i) => ({ number: 1 + i })),
          ),
        );
    });
    closeForge = forge.close;
    const client = new ForgejoApiClient({
      baseUrl: forge.baseUrl,
      token: "forge-token",
    });
    await expect(client.listOpenPullRequests("o/r")).rejects.toThrow(
      "filled its 10-page budget",
    );
  });

  it("refuses the classification when the reviews walk's budget ends full", async () => {
    const forge = await serve((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === "/api/v1/user") {
        res.writeHead(200).end(JSON.stringify({ login: "bot" }));
        return;
      }
      if (url.pathname === "/api/v1/repos/o/r/pulls/1/reviews") {
        const rows = Array.from({ length: 50 }, (_v, i) => ({
          id: i + 1,
          state: "COMMENT",
          user: { login: "someone" },
        }));
        res.writeHead(200).end(JSON.stringify(rows));
        return;
      }
      res.writeHead(404).end();
    });
    closeForge = forge.close;
    const client = new ForgejoApiClient({
      baseUrl: forge.baseUrl,
      token: "forge-token",
    });
    await expect(client.getReviewRequest("o/r", 1)).rejects.toThrow(
      "filled its 10-page budget",
    );
  });

  it("caches the adapter's login across reads and refreshes on a refusal", async () => {
    let userReads = 0;
    let userRefuses = true;
    const forge = await serve((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === "/api/v1/user") {
        userReads += 1;
        if (userRefuses) {
          res.writeHead(500).end();
          return;
        }
        res.writeHead(200).end(JSON.stringify({ login: "bot" }));
        return;
      }
      if (url.pathname === "/api/v1/repos/o/r/pulls/1/reviews") {
        res.writeHead(200).end(JSON.stringify([]));
        return;
      }
      res.writeHead(404).end();
    });
    closeForge = forge.close;
    const client = new ForgejoApiClient({
      baseUrl: forge.baseUrl,
      token: "forge-token",
    });
    // The forge refuses the login: the read throws, and the refusal is
    // not cached — the next read resolves again.
    await expect(client.getReviewRequest("o/r", 1)).rejects.toThrow(
      "the adapter login could not be resolved",
    );
    userRefuses = false;
    expect(await client.getReviewRequest("o/r", 1)).toBeNull();
    const afterFirst = userReads;
    // The resolved login is the process's own now: reads without it.
    expect(await client.getReviewRequest("o/r", 1)).toBeNull();
    expect(userReads).toBe(afterFirst);
  });

  it("clears the pending request against the forge's requested-reviewer removal", async () => {
    const seen: Array<{ method: string; path: string; body: unknown }> = [];
    const forge = await serve((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      if (
        req.method === "DELETE" &&
        url.pathname === "/api/v1/repos/o/r/pulls/1/requested_reviewers"
      ) {
        let body: unknown = "";
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          body = Buffer.concat(chunks).toString("utf8");
          seen.push({
            method: "DELETE",
            path: url.pathname,
            body: JSON.parse(body),
          });
          res.writeHead(204).end();
        });
        return;
      }
      if (url.pathname === "/api/v1/user") {
        res.writeHead(200).end(JSON.stringify({ login: "Bot" }));
        return;
      }
      res.writeHead(404).end();
    });
    closeForge = forge.close;
    const client = new ForgejoApiClient({
      baseUrl: forge.baseUrl,
      token: "forge-token",
    });
    await expect(client.clearReviewRequest("o/r", 1)).resolves.toBeUndefined();
    // The removal named the adapter's own login — the same login the
    // pending classification filters by, case-preserved in the body.
    expect(seen).toEqual([
      {
        method: "DELETE",
        path: "/api/v1/repos/o/r/pulls/1/requested_reviewers",
        body: { reviewers: ["Bot"] },
      },
    ]);
  });

  it("treats the forge's 404 on the removal as nothing pending, all the same", async () => {
    const forge = await serve((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      if (
        req.method === "DELETE" &&
        url.pathname === "/api/v1/repos/o/r/pulls/1/requested_reviewers"
      ) {
        res.writeHead(404).end("nothing requested");
        return;
      }
      if (url.pathname === "/api/v1/user") {
        res.writeHead(200).end(JSON.stringify({ login: "bot" }));
        return;
      }
      res.writeHead(404).end();
    });
    closeForge = forge.close;
    const client = new ForgejoApiClient({
      baseUrl: forge.baseUrl,
      token: "forge-token",
    });
    await expect(client.clearReviewRequest("o/r", 1)).resolves.toBeUndefined();
  });

  it("refuses the clear named when the forge will not resolve the login", async () => {
    const forge = await serve((_req, res) => {
      res.writeHead(500).end();
    });
    closeForge = forge.close;
    const client = new ForgejoApiClient({
      baseUrl: forge.baseUrl,
      token: "forge-token",
    });
    await expect(client.clearReviewRequest("o/r", 1)).rejects.toThrow(
      "the adapter login could not be resolved",
    );
  });

  it("walks past a full page: the answer a one-page window would counterfeit", async () => {
    const pulledOn: number[] = [];
    const forge = await serve((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === "/api/v1/user") {
        res.writeHead(200).end(JSON.stringify({ login: "bot" }));
        return;
      }
      if (url.pathname === "/api/v1/repos/o/r/pulls/1/reviews") {
        const page = Number(url.searchParams.get("page") ?? 1);
        pulledOn.push(page);
        // Page one is exactly full: forty-nine verdicts and one bot
        // request that a one-page window would answer PENDING. Page two
        // carries the bot's later verdict that answers it, page three is
        // the empty end. The complete set says settled.
        const firstPage = Array.from({ length: REVIEWS_PER_READ }, (_v, i) => {
          if (i === 49) {
            return reviewRow({ id: 50, state: "REQUEST_REVIEW", login: "bot" });
          }
          return reviewRow({ id: i + 1, state: "COMMENT", login: "someone" });
        });
        const pages: Record<number, unknown[]> = {
          1: firstPage,
          2: [reviewRow({ id: 55, state: "APPROVED", login: "bot" })],
          3: [],
        };
        res.writeHead(200).end(JSON.stringify(pages[page] ?? []));
        return;
      }
      res.writeHead(404).end();
    });
    closeForge = forge.close;
    const client = new ForgejoApiClient({
      baseUrl: forge.baseUrl,
      token: "forge-token",
    });
    expect(await client.getReviewRequest("o/r", 1)).toBeNull();
    expect(pulledOn).toEqual([1, 2, 3]);
  });

  it("classifies through the API read", async () => {
    const forge = await serve((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === "/api/v1/user") {
        res.writeHead(200).end(JSON.stringify({ login: "bot" }));
        return;
      }
      if (url.pathname === "/api/v1/repos/o/r/pulls/1/reviews") {
        const page = Number(url.searchParams.get("page") ?? 1);
        res.writeHead(200).end(
          JSON.stringify(
            page === 1
              ? [
                  reviewRow({ id: 5, state: "APPROVED", login: "other" }),
                  reviewRow({
                    id: 9,
                    state: "REQUEST_REVIEW",
                    login: "bot",
                    submittedAt: "2026-11-30T10:00:00Z",
                  }),
                ]
              : [],
          ),
        );
        return;
      }
      res.writeHead(404).end();
    });
    closeForge = forge.close;
    const client = new ForgejoApiClient({
      baseUrl: forge.baseUrl,
      token: "forge-token",
    });
    expect(await client.getReviewRequest("o/r", 1)).toEqual({
      requestedBy: ["bot"],
      requestRowId: "9",
      submittedAt: "2026-11-30T10:00:00Z",
    });
  });
});
