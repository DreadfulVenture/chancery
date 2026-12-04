import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon } from "../daemon/daemon.ts";
import { routeClient, routeConfig } from "../route-client.ts";

// The PagerDuty wake pipeline end to end (DV-676): the real daemon
// against loopback fakes only, never the live PagerDuty — the DV-659
// discipline. A session registers a pagerduty watch through the route,
// the fake PagerDuty reports a triggered incident, and the wake the
// daemon would push is asserted at its push target: the host session
// api's synthetic post, captured here by the fake server. A second
// session's parallel registration wakes both sessions without
// duplication, an incident present at register wakes once on the first
// pass, and a forget stops the wake.

const TOKEN = "sekrit-pagerduty-token-e6";
const FORGEJO_TOKEN = "sekrit-forgejo-token-e6";
const HOST_PASSWORD = "sekrit-host-password-1d9";
const SERVICE = "PIJ90N7";

async function waitFor(
  probe: () => boolean | Promise<boolean>,
  limit = 2000,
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

// The fake PagerDuty: one service's incidents, the routes the source
// reads — the paged /incidents (triggered-only is NOT honored, so the
// source's post-read filter is exercised), the register probe's
// /services/{id}, and the wake's detail read at /incidents/{id}.
async function startPagerduty() {
  let incidents: Array<Record<string, unknown>> = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/incidents") {
      const service = url.searchParams.get("service_ids[]") ?? "";
      const limit = Math.max(1, Number(url.searchParams.get("limit") ?? 100));
      const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0));
      const matches = incidents.filter(
        (row) => (row.service as { id: string })?.id === service,
      );
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          incidents: matches.slice(offset, offset + limit),
          more: offset + limit < matches.length,
        }),
      );
      return;
    }
    const service = url.pathname.match(/^\/services\/([^/]+)$/);
    if (service) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          service: {
            id: decodeURIComponent(service[1]),
            type: "service_reference",
          },
        }),
      );
      return;
    }
    const single = url.pathname.match(/^\/incidents\/([^/]+)$/);
    if (single) {
      const row = incidents.find(
        (candidate) => candidate.id === decodeURIComponent(single[1]),
      );
      if (!row) {
        response.writeHead(404, { "Content-Type": "application/json" });
        response.end("{}");
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ incident: row }));
      return;
    }
    response.writeHead(404, { "Content-Type": "application/json" });
    response.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port =
    typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    add: (incident: Record<string, unknown>) => {
      incidents = [...incidents, incident];
    },
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

// The fake Forgejo beside the pagerduty source: every /api/v1 route
// answers an empty list, so no Forgejo watch ever reaches a verdict and
// every read stays on the loopback.
async function startForgejo() {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end("[]");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port =
    typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

// The fake opencode server — the daemon's push target, mocked: the
// synthetic posts it captures are the mail the daemon would wake the
// sessions with.
async function startFakeHost() {
  const sessions = new Map<
    string,
    { id: string; metadata: Record<string, unknown> }
  >([
    ["ses-coordinator", { id: "ses-coordinator", metadata: {} }],
    ["ses-second", { id: "ses-second", metadata: {} }],
  ]);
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

const incident = (id: string) => ({
  id,
  status: "triggered",
  incident_number: 4242,
  title: `the ${id} service is on fire`,
  created_at: "2026-12-04T00:00:00Z",
  html_url: `https://example.invalid/incidents/${id}`,
  service: { id: SERVICE, type: "service_reference" },
});

const mailsFor = (
  mails: Array<{ sessionID: string; text: string }>,
  session: string,
) => mails.filter((mail) => mail.sessionID === session);

test("pagerduty registers through the route, a triggered incident wakes the registering session, a parallel registration wakes both, and a forget stops the wake", async () => {
  const pagerduty = await startPagerduty();
  const forgejo = await startForgejo();
  const host = await startFakeHost();
  // An incident sits triggered on the service before any session
  // registers: a live fire is the director's business however old it
  // is, so the first pass after the register wakes it.
  pagerduty.add(incident("PT_PRESENT"));
  const stateHome = mkdtempSync(join(tmpdir(), "pagerduty-wake-"));
  mkdirSync(join(stateHome, "opencode"), { recursive: true });
  writeFileSync(
    join(stateHome, "opencode", "service.json"),
    JSON.stringify({ url: host.url, password: HOST_PASSWORD }),
    { mode: 0o600 },
  );
  const priorStateHome = process.env.XDG_STATE_HOME;
  const priorToken = process.env.PAGERDUTY_TOKEN;
  process.env.XDG_STATE_HOME = stateHome;
  delete process.env.PAGERDUTY_TOKEN;

  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    daemon = await startDaemon({
      watcherBlock: {
        forgejoUrl: forgejo.url,
        forgejoToken: FORGEJO_TOKEN,
        pollSeconds: 0.02,
        dbPath: join(stateHome, "pr-state.db"),
        pagerduty: { token: TOKEN, url: pagerduty.url },
      },
      port: 0,
      // Scratch ports for the servers: the route takes 0 above, and
      // the webhook receiver must not reach for its default 8474 —
      // this host's own daemon holds it.
      webhookPort: 0,
    });
    const client = routeClient(
      routeConfig({ options: { watcher: { daemonUrl: daemon.route.url } } }),
    );

    // The registering session arms the service through the route, the
    // dispatch leg's shape.
    const registered = (await client.register(
      {
        kind: "pagerduty",
        repo: "pagerduty",
        ref: SERVICE,
        note: "the on-call stack",
      },
      "ses-coordinator",
    )) as { outcome?: string; id?: string };
    assert.equal(registered.outcome, "registered");

    // The incident present at register wakes with the first pass —
    // once, one wake per incident id ever.
    await waitFor(() => mailsFor(host.mails, "ses-coordinator").length === 1);
    const first = mailsFor(host.mails, "ses-coordinator")[0];
    assert.ok(first.text.includes("PagerDuty mail — incident"));
    assert.ok(
      first.text.includes(`— pagerduty ${SERVICE} — the on-call stack`),
    );
    assert.ok(first.text.includes("incident PT_PRESENT (#4242) — triggered"));
    assert.ok(first.text.includes("title the PT_PRESENT service is on fire"));
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(mailsFor(host.mails, "ses-coordinator").length, 1);

    // A new incident arrives: one more wake, still on the registerer.
    pagerduty.add(incident("PT_LATER"));
    await waitFor(() => mailsFor(host.mails, "ses-coordinator").length === 2);
    assert.ok(
      mailsFor(host.mails, "ses-coordinator")[1].text.includes(
        "incident PT_LATER (#4242) — triggered",
      ),
    );

    // A second session arms the same service in parallel: both own a
    // watch, and the second one's fresh claims wake what the service
    // currently carries — once each.
    const second = (await client.register(
      {
        kind: "pagerduty",
        repo: "pagerduty",
        ref: SERVICE,
        note: "the second watcher",
      },
      "ses-second",
    )) as { outcome?: string; id?: string };
    assert.equal(second.outcome, "registered");
    assert.notEqual(second.id, registered.id);
    await waitFor(() => mailsFor(host.mails, "ses-second").length === 2);
    const secondText = mailsFor(host.mails, "ses-second")
      .map((mail) => mail.text)
      .join("\n");
    assert.ok(secondText.includes("incident PT_PRESENT"));
    assert.ok(secondText.includes("incident PT_LATER"));
    assert.ok(
      secondText.includes(`— pagerduty ${SERVICE} — the second watcher`),
    );
    // The registerer got no extra wake out of the parallel arm.
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(mailsFor(host.mails, "ses-coordinator").length, 2);
    assert.equal(mailsFor(host.mails, "ses-second").length, 2);

    // The forget stops the wake: a third incident wakes only the
    // second session.
    await client.forget(registered.id!, "ses-coordinator");
    pagerduty.add(incident("PT_THIRD"));
    await waitFor(() => mailsFor(host.mails, "ses-second").length === 3);
    assert.ok(
      mailsFor(host.mails, "ses-second")[2].text.includes("incident PT_THIRD"),
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(mailsFor(host.mails, "ses-coordinator").length, 2);
  } finally {
    if (daemon) await daemon.stop();
    await pagerduty.close();
    await forgejo.close();
    await host.close();
    process.env.XDG_STATE_HOME = priorStateHome;
    if (priorToken === undefined) delete process.env.PAGERDUTY_TOKEN;
    else process.env.PAGERDUTY_TOKEN = priorToken;
    rmSync(stateHome, { recursive: true, force: true });
  }
});
