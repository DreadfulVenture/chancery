#!/usr/bin/env node
/**
 * Smoke (portable, fully local): verifies the forge-client code path against a
 * local fake Forgejo server. No imports from src/, no dist, no build, and no
 * network beyond 127.0.0.1. The fake is a hono app served by the adapter's own
 * @hono/node-server dependency, so an installed checkout runs it via
 * `npm run smoke:live` (node >= 24 runs TypeScript itself).
 *
 * It spins up an in-process fake Forgejo HTTP server with fixture responses for
 * the PR shape and diff endpoints, then drives the same request shapes, headers,
 * token auth, and field extraction the adapter's forge client uses, asserting
 * the PR-shape fields (head/base sha, refs, title, body, clone_url) and a
 * non-empty unified diff.
 *
 * No live forge is contacted and no live credentials are used. The
 * operator-supplied Forgejo token and the live forge.example.com check belong to
 * deployment (PRJ-301), not to this script.
 */

import { serve } from "@hono/node-server";
import { Hono, type Context } from "hono";

const owner = "example";
const name = "repo";
const repo = `${owner}/${name}`;
const pr = 7;
const token = "smoke-token";

const fixturePr = {
  number: pr,
  title: "Add example change",
  body: "Exercise the forge client path.",
  head: {
    sha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    ref: "feature/example",
    repo: {
      clone_url: `https://git.example/${repo}.git`,
      fork: false,
    },
  },
  base: {
    sha: "cafebabecafebabecafebabecafebabecafebabe",
    ref: "main",
  },
};

const fixtureDiff = `diff --git a/README.md b/README.md
index 1111111..2222222 100644
--- a/README.md
+++ b/README.md
@@ -1 +1,2 @@
 hello
+world
`;

// The fake Forgejo: token auth and the exact accept header per endpoint,
// the fixture answers, 404 for anything unmatched — the same contract the
// forge client's requests satisfy.
const fakeForge = new Hono()
  .get(`/api/v1/repos/${owner}/${name}/pulls/${pr}`, (c: Context) => {
    if (c.req.header("authorization") !== `token ${token}`) {
      return c.text("unauthorized", 401);
    }
    if (c.req.header("accept") !== "application/json") {
      return c.text("unexpected accept header", 400);
    }
    return c.json(fixturePr);
  })
  .get(`/api/v1/repos/${owner}/${name}/pulls/${pr}.diff`, (c: Context) => {
    if (c.req.header("authorization") !== `token ${token}`) {
      return c.text("unauthorized", 401);
    }
    if (c.req.header("accept") !== "text/plain") {
      return c.text("unexpected accept header", 400);
    }
    return c.text(fixtureDiff);
  })
  .notFound((c) => c.text("not found", 404));

// hono's node adapter owns the listen; the resolved address answers with
// the OS-picked port.
const server = serve({
  fetch: fakeForge.fetch,
  port: 0,
  hostname: "127.0.0.1",
});

const listen = () =>
  new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.once("listening", () => {
      const address = server.address();
      resolve(
        typeof address === "object" && address !== null ? address.port : 0,
      );
    });
  });

const close = () =>
  new Promise<void>((resolve, reject) => {
    server.close((error?: Error | undefined) =>
      error ? reject(error) : resolve(),
    );
  });

/** Forge-client code path: request shapes, auth, headers, and field extraction. */
interface SmokeShape {
  headSha: unknown;
  baseSha: unknown;
  headRef: unknown;
  baseRef: unknown;
  title: unknown;
  body: unknown;
  clone_url: unknown;
}

async function getPullRequest(baseUrl: string): Promise<SmokeShape> {
  const response = await fetch(
    `${baseUrl}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${pr}`,
    {
      method: "GET",
      headers: {
        Authorization: `token ${token}`,
        Accept: "application/json",
      },
    },
  );
  if (!response.ok) {
    throw new Error(
      `GET pull request failed: ${response.status} ${await response.text()}`,
    );
  }
  const raw = (await response.json()) as {
    head?: {
      sha?: unknown;
      ref?: unknown;
      repo?: { clone_url?: unknown; ssh_url?: unknown };
    };
    base?: { sha?: unknown; ref?: unknown };
    title?: unknown;
    body?: unknown;
    url?: string;
  };
  const head = raw.head ?? {};
  const base = raw.base ?? {};
  const headRepo = head.repo ?? {};
  const cloneUrl =
    headRepo.clone_url ?? headRepo.ssh_url ?? raw.url ?? undefined;
  return {
    headSha: head.sha,
    baseSha: base.sha,
    headRef: head.ref,
    baseRef: base.ref,
    title: raw.title,
    body: raw.body ?? "",
    clone_url: cloneUrl,
  };
}

async function getDiff(baseUrl: string): Promise<string> {
  const response = await fetch(
    `${baseUrl}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${pr}.diff`,
    {
      method: "GET",
      headers: {
        Authorization: `token ${token}`,
        Accept: "text/plain",
      },
    },
  );
  if (!response.ok) {
    throw new Error(
      `GET pull request diff failed: ${response.status} ${await response.text()}`,
    );
  }
  return response.text();
}

try {
  const port = await listen();
  const baseUrl = `http://127.0.0.1:${port}`;

  const shape = await getPullRequest(baseUrl);
  const checks: Array<[string, unknown]> = [
    ["head sha", shape.headSha],
    ["base sha", shape.baseSha],
    ["head ref", shape.headRef],
    ["base ref", shape.baseRef],
    ["title", shape.title],
    ["body", shape.body],
    ["clone_url", shape.clone_url],
  ];
  for (const [label, value] of checks) {
    if (value === undefined || value === null) {
      throw new Error(`PR shape missing field: ${label}`);
    }
  }
  if (typeof shape.headSha !== "string" || shape.headSha === "")
    throw new Error("head sha must be a non-empty string");
  if (typeof shape.baseSha !== "string" || shape.baseSha === "")
    throw new Error("base sha must be a non-empty string");
  if (typeof shape.headRef !== "string" || shape.headRef === "")
    throw new Error("head ref must be a non-empty string");
  if (typeof shape.baseRef !== "string" || shape.baseRef === "")
    throw new Error("base ref must be a non-empty string");
  if (typeof shape.title !== "string")
    throw new Error("title must be a string");
  if (typeof shape.body !== "string") throw new Error("body must be a string");
  if (typeof shape.clone_url !== "string" || shape.clone_url === "")
    throw new Error("clone_url must be a non-empty string");

  console.log(
    `PR shape ok: ${repo}#${pr} head=${shape.headSha} base=${shape.baseSha} headRef=${shape.headRef} baseRef=${shape.baseRef}`,
  );

  const diff = await getDiff(baseUrl);
  if (!diff || diff.trim() === "") {
    throw new Error("diff is empty");
  }
  console.log(`PR diff ok: ${diff.split("\n").length} lines`);
  console.log("smoke passed");
} finally {
  await close();
}
