import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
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

// The webhook's verified payload: the raw body read (413 or 400 on a
// failed read, undefined answered), the signature check (401), the JSON
// parse (400), and the event/delivery headers pulled out.
async function readWebhookPayload(
  request: IncomingMessage,
  response: ServerResponse,
  webhookSecret: string,
): Promise<
  | {
      payload: unknown;
      eventName: string;
      deliveryId: string;
    }
  | undefined
> {
  let raw: Buffer;
  try {
    raw = await readBody(request);
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      respond(response, 413, "body too large");
      response.on("finish", () => request.destroy());
      return undefined;
    }
    respond(response, 400, "invalid body");
    return undefined;
  }
  if (!verifyWebhookSignature(webhookSecret, raw, request.headers)) {
    respond(response, 401, "invalid signature");
    return undefined;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw.toString("utf8"));
  } catch {
    respond(response, 400, "invalid json");
    return undefined;
  }
  return {
    payload,
    eventName: String(
      request.headers["x-gitea-event"] ??
        request.headers["x-forgejo-event"] ??
        "",
    ),
    deliveryId: String(
      request.headers["x-gitea-delivery"] ??
        request.headers["x-forgejo-delivery"] ??
        "",
    ),
  };
}

type RouteIo = {
  config: Config;
  deps: ServerDeps;
  deliver: typeof deliverToIntake;
  requireOutboundAuth: (request: IncomingMessage) => boolean;
};

// The http handler: the router over one io, every failure landing in
// the one humanError catch (redacted, said on the log, 502).
const httpHandler =
  (io: RouteIo, logger: Pick<Console, "info" | "error" | "warn">) =>
  (request: IncomingMessage, response: ServerResponse): void => {
    void (async () => {
      try {
        await route(request, response, io);
      } catch (error) {
        const { status, message } = humanError(error);
        logger.error?.(`forgejo-adapter request failed: ${message}`);
        if (!response.headersSent) {
          respond(response, status, message);
        } else {
          response.end();
        }
      }
    })();
  };

// The router: health, the outbound bot reads and posts, and the inbound
// webhook. Every family owns its own helper below; a failure inside any
// of them lands in the one catch above (humanError, redacted, 502).
async function route(
  request: IncomingMessage,
  response: ServerResponse,
  io: RouteIo,
): Promise<void> {
  const reqUrl = new URL(request.url ?? "/", "http://127.0.0.1");
  const path = reqUrl.pathname;

  if (request.method === "GET" && path === "/healthz") {
    respond(response, 200, "ok");
    return;
  }

  // Outbound endpoints (bot -> adapter)
  if (
    path === "/pr" ||
    path === "/pr/diff" ||
    path === "/review" ||
    path === "/reply" ||
    path === "/failure"
  ) {
    if (!io.requireOutboundAuth(request)) {
      respond(response, 401, "unauthorized");
      return;
    }
  }

  if (request.method === "GET") {
    if (await handleRead(request, response, reqUrl, io)) return;
  }

  if (request.method === "POST") {
    if (await handlePost(request, response, reqUrl, io)) return;
  }

  respond(response, 404, "not found");
}

// The outbound reads: the pull request record, the diff, and the posted
// review for a head.
async function handleRead(
  request: IncomingMessage,
  response: ServerResponse,
  reqUrl: URL,
  io: RouteIo,
): Promise<boolean> {
  const path = reqUrl.pathname;
  if (path === "/pr" || path === "/pr/diff") {
    return readPull(response, reqUrl, io, path === "/pr");
  }
  if (path === "/review") {
    const parsed = reviewQuerySchema.safeParse(
      queryOf(reqUrl, ["repo", "pr", "head"]),
    );
    if (!parsed.success) {
      respond(response, 400, "invalid query");
      return true;
    }
    const found = await io.deps.forgejo.getPostedReview(
      parsed.data.repo,
      parsed.data.pr,
      parsed.data.head,
    );
    if (!found) {
      respond(response, 404, "no review for that head");
      return true;
    }
    respond(response, 200, found);
    return true;
  }
  void request;
  return false;
}

// The pull request record and the diff read: the same two-parameter
// query, answered through the forge client.
async function readPull(
  response: ServerResponse,
  reqUrl: URL,
  io: RouteIo,
  record: boolean,
): Promise<boolean> {
  const parsed = prQuerySchema.safeParse(queryOf(reqUrl, ["repo", "pr"]));
  if (!parsed.success) {
    respond(response, 400, "invalid query");
    return true;
  }
  if (record) {
    respond(
      response,
      200,
      await io.deps.forgejo.getPullRequest(parsed.data.repo, parsed.data.pr),
    );
    return true;
  }
  const diff = await io.deps.forgejo.getDiff(parsed.data.repo, parsed.data.pr);
  respond(response, 200, diff, "text/plain; charset=utf-8");
  return true;
}

// The query parameters the route reads, as raw strings for the schema.
const queryOf = (reqUrl: URL, names: string[]): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const name of names) {
    out[name] = reqUrl.searchParams.get(name) ?? "";
  }
  return out;
};

// The outbound posts: the review, the reply, and the failure comment.
// Each reads one JSON payload through the shared body reader.
async function handlePost(
  request: IncomingMessage,
  response: ServerResponse,
  reqUrl: URL,
  io: RouteIo,
): Promise<boolean> {
  const path = reqUrl.pathname;
  if (path === "/review") {
    const payload = await readJsonPayload(request, response);
    if (payload === undefined) return true;
    const parsed = reviewPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      respond(response, 400, "invalid review payload");
      return true;
    }
    respond(response, 200, await io.deps.forgejo.postReview(parsed.data));
    return true;
  }
  if (path === "/reply") {
    const payload = await readJsonPayload(request, response);
    if (payload === undefined) return true;
    const parsed = replyPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      respond(response, 400, "invalid reply payload");
      return true;
    }
    respond(response, 200, await io.deps.forgejo.postReply(parsed.data));
    return true;
  }
  if (path === "/failure") {
    const payload = await readJsonPayload(request, response);
    if (payload === undefined) return true;
    const parsed = failurePayloadSchema.safeParse(payload);
    if (!parsed.success) {
      respond(response, 400, "invalid failure payload");
      return true;
    }
    await io.deps.forgejo.postFailureComment(parsed.data);
    respond(response, 200, "ok");
    return true;
  }
  if (path === "/webhooks/forgejo") {
    await handleWebhook(request, response, io);
    return true;
  }
  return false;
}

// One JSON payload read: the size refusal (413, and the connection
// destroyed at the response's finish), the invalid JSON (400), or the
// parsed record. Undefined answers when the response is already written.
async function readJsonPayload(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<unknown> {
  let body: Buffer;
  try {
    body = await readBody(request);
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      respond(response, 413, "body too large");
      response.on("finish", () => request.destroy());
      return undefined;
    }
    respond(response, 400, "invalid body");
    return undefined;
  }
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    respond(response, 400, "invalid json");
    return undefined;
  }
}

// The inbound webhook (forge -> adapter -> zenigata intake): the
// signature-verified raw body, translated, and delivered to the intake
// with the route's own timeout. An event this adapter does not map is
// acknowledged without inventing a contract kind.
async function handleWebhook(
  request: IncomingMessage,
  response: ServerResponse,
  io: RouteIo,
): Promise<void> {
  const { config, deliver } = io;
  const read = await readWebhookPayload(
    request,
    response,
    config.webhookSecret,
  );
  if (read === undefined) return;
  const translated = translateForgejoWebhook({
    event: read.eventName,
    deliveryId: read.deliveryId || undefined,
    payload: read.payload,
  });
  if (!translated) {
    respond(response, 202, "ignored");
    return;
  }
  const delivered = await deliver({
    intakeUrl: config.intakeUrl,
    eventToken: config.eventToken,
    event: translated,
    timeoutMs: config.requestTimeoutMs,
  });
  if (!delivered.ok) {
    respond(
      response,
      502,
      `intake delivery failed: ${delivered.status} ${redactSecrets(delivered.body).slice(0, 200)}`,
    );
    return;
  }
  respond(response, 202, "accepted");
}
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

function respond(
  response: ServerResponse,
  status: number,
  body: string | object,
  contentType?: string,
): void {
  if (typeof body === "string") {
    response.writeHead(status, {
      "Content-Type": contentType ?? "text/plain; charset=utf-8",
    });
    response.end(body);
    return;
  }
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(body));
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
  const server = createServer(httpHandler(io, logger));

  const listen = (port: number): Promise<number> =>
    new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        const address = server.address();
        const bound =
          typeof address === "object" && address !== null ? address.port : port;
        resolve(bound);
      });
    });

  const port = await listen(config.listenPort);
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
