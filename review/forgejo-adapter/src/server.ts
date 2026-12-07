import { serve, type HttpBindings } from "@hono/node-server";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { IncomingMessage, Server } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Config } from "./config.js";
import { ForgejoHttpError, type ForgejoClient } from "./forgejo-client.js";
import { deliverToIntake } from "./intake.js";
import { redactSecrets } from "./redact.js";
import { translateForgejoWebhook } from "./translate.js";

const MAX_BODY_BYTES = 1024 * 1024;

class BodyTooLarge extends Error {
  constructor() {
    super("body too large");
    this.name = "BodyTooLarge";
  }
}

const prQuerySchema = z.object({
  repo: z.string().min(1),
  pr: z.coerce.number().int().positive(),
});

const reviewQuerySchema = z.object({
  repo: z.string().min(1),
  pr: z.coerce.number().int().positive(),
  head: z.string().min(1),
});

const repoQuerySchema = z.object({
  repo: z.string().min(1),
});

const reviewPayloadSchema = z.object({
  repo: z.string(),
  pr: z.number().int().positive(),
  expectedHeadSha: z.string(),
  verdict: z.enum(["APPROVE", "REQUEST_CHANGES"]),
  body: z.string(),
  comments: z.array(
    z.object({ path: z.string(), line: z.number(), body: z.string() }),
  ),
});

const replyPayloadSchema = z.object({
  repo: z.string(),
  pr: z.number().int().positive(),
  inReplyTo: z.string(),
  body: z.string(),
});

const failurePayloadSchema = z.object({
  repo: z.string(),
  pr: z.number().int().positive(),
  inReplyTo: z.string().optional(),
  body: z.string(),
});

export interface ServerDeps {
  forgejo: ForgejoClient;
  logger?: Pick<Console, "info" | "error" | "warn">;
  deliver?: typeof deliverToIntake;
}

export interface ServerHandle {
  server: Server;
  port: number;
  close(): Promise<void>;
}

type AppEnv = { Bindings: HttpBindings };
type App = Hono<AppEnv>;

// A body read: either the decoded payload, or the failure response the
// route returns verbatim. Each read answers its own 400/401/413 so the
// routes stay one shape.
type BodyRead = { ok: true; body: unknown } | { ok: false; response: Response };

// The 413 refusals destroy the connection once the response finishes:
// the oversized body is still streaming, and a half-read socket can
// not serve the next request.
const bodyTooLarge = (context: Context<AppEnv>): Response => {
  context.env.outgoing.on("finish", () => context.env.incoming.destroy());
  return context.text("body too large", 413);
};

// The webhook's verified payload: the raw body read (the failure
// response on over-size or a dead connection), the signature check
// (401), the JSON parse (400), and the event/delivery headers pulled
// out.
async function readWebhookPayload(
  context: Context<AppEnv>,
  webhookSecret: string,
): Promise<BodyRead> {
  let raw: Buffer;
  try {
    raw = await readBody(context.env.incoming);
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      return { ok: false, response: bodyTooLarge(context) };
    }
    return { ok: false, response: context.text("invalid body", 400) };
  }
  if (
    !verifyWebhookSignature(webhookSecret, raw, context.env.incoming.headers)
  ) {
    return { ok: false, response: context.text("invalid signature", 401) };
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw.toString("utf8"));
  } catch {
    return { ok: false, response: context.text("invalid json", 400) };
  }
  return {
    ok: true,
    body: {
      payload,
      eventName: String(
        context.env.incoming.headers["x-gitea-event"] ??
          context.env.incoming.headers["x-forgejo-event"] ??
          "",
      ),
      deliveryId: String(
        context.env.incoming.headers["x-gitea-delivery"] ??
          context.env.incoming.headers["x-forgejo-delivery"] ??
          "",
      ),
    },
  };
}

// One JSON payload read: the failure response on over-size or a dead
// connection (413, destroyed at the response's finish) and on invalid
// JSON (400), the parsed record otherwise.
async function readJsonPayload(context: Context<AppEnv>): Promise<BodyRead> {
  let body: Buffer;
  try {
    body = await readBody(context.env.incoming);
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      return { ok: false, response: bodyTooLarge(context) };
    }
    return { ok: false, response: context.text("invalid body", 400) };
  }
  try {
    return { ok: true, body: JSON.parse(body.toString("utf8")) };
  } catch {
    return { ok: false, response: context.text("invalid json", 400) };
  }
}

// The query parameters a route reads, as raw strings for the schema.
const queryOf = (
  context: Context<AppEnv>,
  names: string[],
): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const name of names) {
    out[name] = context.req.query(name) ?? "";
  }
  return out;
};

// Bearer auth gates the outbound pathnames themselves, any method: the
// method dispatch and the 404 for an unknown pairing come after. The
// inbound webhook and the health check stay outside the gate.
const outboundPaths = new Set([
  "/pr",
  "/pr/diff",
  "/review",
  "/review-request",
  "/pulls",
  "/reply",
  "/failure",
]);

const outboundAuth =
  (io: RouteIo): MiddlewareHandler<AppEnv> =>
  async (context, next) => {
    if (
      outboundPaths.has(context.req.path) &&
      !io.requireOutboundAuth(context.env.incoming)
    ) {
      return context.text("unauthorized", 401);
    }
    await next();
  };

// The health check.
const healthz = (context: Context<AppEnv>): Response => context.text("ok");

// The app: the router over one io. Every handler's failure lands in
// the one onError catch (humanError, redacted, said on the log, 502's
// default), and anything unmatched answers 404.
function wireApp(
  io: RouteIo,
  logger: Pick<Console, "info" | "error" | "warn">,
): App {
  const app: App = new Hono();
  app.use("*", outboundAuth(io));
  app.get("/healthz", (context) => healthz(context));
  app.get("/pr", (context) => readPull(context, io, true));
  app.get("/pr/diff", (context) => readPull(context, io, false));
  app.get("/review", (context) => reviewGet(context, io));
  app.get("/review-request", (context) => reviewRequestGet(context, io));
  app.get("/pulls", (context) => pullsGet(context, io));
  app.post("/review", (context) => reviewPost(context, io));
  app.post("/reply", (context) => replyPost(context, io));
  app.post("/failure", (context) => failurePost(context, io));
  app.delete("/review-request", (context) => reviewRequestDelete(context, io));
  app.post("/webhooks/forgejo", (context) => webhookPost(context, io));
  app.notFound((context) => context.text("not found", 404));
  app.onError((error, context) => {
    const { status, message } = humanError(error);
    logger.error?.(`forgejo-adapter request failed: ${message}`);
    return context.text(message, status as ContentfulStatusCode);
  });
  return app;
}

// The pull request record and the diff read: the same two-parameter
// query, answered through the forge client.
async function readPull(
  context: Context<AppEnv>,
  io: RouteIo,
  record: boolean,
): Promise<Response> {
  const parsed = prQuerySchema.safeParse(queryOf(context, ["repo", "pr"]));
  if (!parsed.success) {
    return context.text("invalid query", 400);
  }
  if (record) {
    return context.json(
      await io.deps.forgejo.getPullRequest(parsed.data.repo, parsed.data.pr),
    );
  }
  return context.text(
    await io.deps.forgejo.getDiff(parsed.data.repo, parsed.data.pr),
  );
}

// The posted review read for a head.
async function reviewGet(
  context: Context<AppEnv>,
  io: RouteIo,
): Promise<Response> {
  const parsed = reviewQuerySchema.safeParse(
    queryOf(context, ["repo", "pr", "head"]),
  );
  if (!parsed.success) {
    return context.text("invalid query", 400);
  }
  const found = await io.deps.forgejo.getPostedReview(
    parsed.data.repo,
    parsed.data.pr,
    parsed.data.head,
  );
  if (!found) {
    return context.text("no review for that head", 404);
  }
  return context.json(found);
}

// The pending review request read: the classification's answer or the
// 404-for-null convention the /review lookup carries.
async function reviewRequestGet(
  context: Context<AppEnv>,
  io: RouteIo,
): Promise<Response> {
  const parsed = prQuerySchema.safeParse(queryOf(context, ["repo", "pr"]));
  if (!parsed.success) {
    return context.text("invalid query", 400);
  }
  const pending = await io.deps.forgejo.getReviewRequest(
    parsed.data.repo,
    parsed.data.pr,
  );
  if (!pending) {
    return context.text("no pending review request", 404);
  }
  return context.json(pending);
}

// The open-pull list read: the walk the pending sweep takes.
async function pullsGet(
  context: Context<AppEnv>,
  io: RouteIo,
): Promise<Response> {
  const parsed = repoQuerySchema.safeParse(queryOf(context, ["repo"]));
  if (!parsed.success) {
    return context.text("invalid query", 400);
  }
  return context.json(
    await io.deps.forgejo.listOpenPullRequests(parsed.data.repo),
  );
}

// The review post: the payload read's own failure answered, the schema
// refusal (400), the forge result returned (one ref per comment).
async function reviewPost(
  context: Context<AppEnv>,
  io: RouteIo,
): Promise<Response> {
  const read = await readJsonPayload(context);
  if (!read.ok) return read.response;
  const parsed = reviewPayloadSchema.safeParse(read.body);
  if (!parsed.success) {
    return context.text("invalid review payload", 400);
  }
  return context.json(await io.deps.forgejo.postReview(parsed.data));
}

// The reply post: same shape as the review post.
async function replyPost(
  context: Context<AppEnv>,
  io: RouteIo,
): Promise<Response> {
  const read = await readJsonPayload(context);
  if (!read.ok) return read.response;
  const parsed = replyPayloadSchema.safeParse(read.body);
  if (!parsed.success) {
    return context.text("invalid reply payload", 400);
  }
  return context.json(await io.deps.forgejo.postReply(parsed.data));
}

// The failure comment post: same shape, nothing returned but ok.
async function failurePost(
  context: Context<AppEnv>,
  io: RouteIo,
): Promise<Response> {
  const read = await readJsonPayload(context);
  if (!read.ok) return read.response;
  const parsed = failurePayloadSchema.safeParse(read.body);
  if (!parsed.success) {
    return context.text("invalid failure payload", 400);
  }
  await io.deps.forgejo.postFailureComment(parsed.data);
  return context.text("ok");
}

// The pending review request's removal (DV-703): the failed chain's
// post-exhaust clear, so a failure comment never leaves the request
// pending. Same query contract as the read; 2xx on success, and the
// adapter's own idempotence answers nothing-pending as success too.
async function reviewRequestDelete(
  context: Context<AppEnv>,
  io: RouteIo,
): Promise<Response> {
  const parsed = prQuerySchema.safeParse(queryOf(context, ["repo", "pr"]));
  if (!parsed.success) {
    return context.text("invalid query", 400);
  }
  await io.deps.forgejo.clearReviewRequest(parsed.data.repo, parsed.data.pr);
  return context.text("ok");
}

// The inbound webhook (forge -> adapter -> zenigata intake): the
// signature-verified raw body, translated, and delivered to the intake
// with the route's own timeout. An event this adapter does not map is
// acknowledged without inventing a contract kind.
async function webhookPost(
  context: Context<AppEnv>,
  io: RouteIo,
): Promise<Response> {
  const read = await readWebhookPayload(context, io.config.webhookSecret);
  if (!read.ok) return read.response;
  const { payload, eventName, deliveryId } = read.body as {
    payload: unknown;
    eventName: string;
    deliveryId: string;
  };
  const translated = translateForgejoWebhook({
    event: eventName,
    deliveryId: deliveryId || undefined,
    payload,
  });
  if (!translated) {
    return context.text("ignored", 202);
  }
  const delivered = await io.deliver({
    intakeUrl: io.config.intakeUrl,
    eventToken: io.config.eventToken,
    event: translated,
    timeoutMs: io.config.requestTimeoutMs,
  });
  if (!delivered.ok) {
    return context.text(
      `intake delivery failed: ${delivered.status} ${redactSecrets(delivered.body).slice(0, 200)}`,
      502,
    );
  }
  return context.text("accepted", 202);
}

type RouteIo = {
  config: Config;
  deps: ServerDeps;
  deliver: typeof deliverToIntake;
  requireOutboundAuth: (request: IncomingMessage) => boolean;
};

function bearerToken(request: IncomingMessage): string | undefined {
  const header = request.headers.authorization;
  if (header === undefined || !header.startsWith("Bearer ")) {
    return undefined;
  }
  return header.slice("Bearer ".length);
}

function tokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      settle();
    };
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        request.pause();
        finish(() => reject(new BodyTooLarge()));
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => finish(() => resolve(Buffer.concat(chunks))));
    request.on("error", (error) => finish(() => reject(error)));
    request.on("close", () =>
      finish(() =>
        reject(new Error("connection closed before the body was read")),
      ),
    );
  });
}

function humanError(error: unknown): { status: number; message: string } {
  if (error instanceof ForgejoHttpError) {
    // Preserve 409 expected-head refusals with their human-readable body.
    return {
      status: error.status,
      message: redactSecrets(error.message).slice(0, 500),
    };
  }
  if (error instanceof Error) {
    return { status: 502, message: redactSecrets(error.message).slice(0, 500) };
  }
  return { status: 502, message: "forge adapter error" };
}

function verifyWebhookSignature(
  secret: string,
  rawBody: Buffer,
  headers: IncomingMessage["headers"],
): boolean {
  // Prefer SHA-256 signature headers and recognize Forgejo/Gitea variants.
  // Select the signature the code verifies (HMAC-SHA256) even if other
  // signature headers are present.
  const sig =
    (headers["x-hub-signature-256"] as string | undefined) ??
    (headers["x-forgejo-signature-256"] as string | undefined) ??
    (headers["x-gitea-signature-256"] as string | undefined) ??
    (headers["x-forgejo-signature"] as string | undefined) ??
    (headers["x-gitea-signature"] as string | undefined);
  if (!sig) return false;
  const hmac = createHmac("sha256", secret).update(rawBody).digest("hex");
  const expected = sig.startsWith("sha256=") ? `sha256=${hmac}` : hmac;
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length) {
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
}

// The webhook's server: one hono app over one io, read out of the node
// adapter directly. The stream reads (the 1 MiB cap, the signature
// check) still touch the node request, so they abort mid-body exactly
// as before.
export async function startServer(
  config: Config,
  deps: ServerDeps,
): Promise<ServerHandle> {
  const logger = deps.logger ?? console;
  const deliver = deps.deliver ?? deliverToIntake;

  const requireOutboundAuth = (request: IncomingMessage): boolean => {
    const token = bearerToken(request);
    return token !== undefined && tokenEquals(token, config.outboundToken);
  };

  const io = { config, deps, deliver, requireOutboundAuth };
  const app = wireApp(io, logger);

  // serve() owns the listen: it returns the node server and calls
  // listen itself. The address resolves on the "listening" event (port
  // 0 answers with the OS-picked port), and listen failures emit on
  // the server — asynchronously, so the error hook catches them.
  const server = serve({
    fetch: app.fetch,
    port: config.listenPort,
    hostname: "127.0.0.1",
  }) as Server;

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.once("listening", () => {
      const address = server.address();
      const bound =
        typeof address === "object" && address !== null
          ? address.port
          : config.listenPort;
      resolve(bound);
    });
  });
  logger.info?.(`forgejo-adapter listening on port ${port}`);

  return {
    server,
    port,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
