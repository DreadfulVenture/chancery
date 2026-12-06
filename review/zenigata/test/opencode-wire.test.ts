import { describe, expect, it } from "vitest";
// The session driver over the wire: the turn barrier judged from real
// requests against the loopback fake (PRJ-582 split from the
// opencode-client suite).

import {
  fakeOpencode,
  fakes,
  harnessDriver,
  busyPage,
  idlePage,
  jobList,
} from "./opencode-fake.js";

describe("opencode session driver over the wire", () => {
  it("declares the runtime's origin in the create call's metadata", async () => {
    const fake = await fakeOpencode();
    fakes.push(fake);
    const { driver } = await harnessDriver(fake);
    fake.setStages("ses-fake-1", [idlePage]);
    const sessionId = await driver.createSession("/work/tree", "reviewer");
    expect(sessionId).toBe("ses-fake-1");

    expect(fake.createBodies).toHaveLength(1);
    const body = fake.createBodies[0];
    // The accepted contract (review 589, count 18597): the create always
    // carries the record — initiator "program", parent null, the
    // parentless-program declaration. The consumer's originRecordOf now
    // parses the explicit null (the rejection side — a missing parent
    // key, a blank parent, a foreign initiator word — stays on the human
    // default, pinned in the memory client's suites, which the origin
    // contract test ties to this shape mechanically).
    expect(body?.metadata).toEqual({
      chancery_origin: { initiator: "program", parent: null },
    });
    expect(body?.agent).toBe("reviewer");
    expect(body?.location).toEqual({ directory: "/work/tree" });
    // PRJ-340: the create stamps the unattended permission policy, so an
    // ask the serve would park forever becomes allow at the session level,
    // with the restated rows holding what the allow-all would otherwise
    // retire: the Code Mode execute posture and the reviewer agent's own
    // git push deny.
    expect(body?.permissions).toEqual([
      { action: "*", resource: "*", effect: "allow" },
      { action: "execute", resource: "*", effect: "deny" },
      { action: "shell", resource: "git push*", effect: "deny" },
    ]);
  });

  it("sends the service's Basic auth header on every call when a key is set, and none without", async () => {
    // The service authenticates mutations and leaves reads open, and the
    // driver carries the header the docs/deployment.md contract expects
    // whenever the deployment passed a key (or no header at all when it
    // did not) — judged here from real request headers, create and reads
    // alike.
    const keyed = await fakeOpencode();
    fakes.push(keyed);
    const { driver: keyedDriver } = await harnessDriver(keyed, {
      apiKey: "sekrit",
    });
    keyed.setStages("ses-fake-1", [idlePage]);
    const keyedId = await keyedDriver.createSession("/work/tree", "reviewer");
    await keyedDriver.prompt(keyedId, "review this");

    const expected = `Basic ${Buffer.from("opencode:sekrit").toString("base64")}`;
    expect(keyed.hits.length).toBeGreaterThan(0);
    for (const hit of keyed.hits) {
      expect(hit.authorization).toBe(expected);
    }

    const bare = await fakeOpencode();
    fakes.push(bare);
    const { driver: bareDriver } = await harnessDriver(bare);
    bare.setStages("ses-fake-1", [idlePage]);
    const bareId = await bareDriver.createSession("/work/tree", "reviewer");
    await bareDriver.prompt(bareId, "review this");

    for (const hit of bare.hits) {
      expect(hit.authorization).toBeUndefined();
    }
  });

  it("prompt fires the prompt endpoint and settles through state reads, with no wait call", async () => {
    const fake = await fakeOpencode();
    fakes.push(fake);
    const { driver } = await harnessDriver(fake);
    fake.setStages("ses-fake-1", [idlePage]);
    const sessionId = await driver.createSession("/work/tree", "reviewer");
    await expect(
      driver.prompt(sessionId, "review this"),
    ).resolves.toBeUndefined();

    const paths = fake.hits.map((h) => h.path);
    expect(paths).toContain("/api/session");
    expect(paths).toContain("/api/session/ses-fake-1/prompt");
    expect(paths).toContain("/api/session/ses-fake-1/message");
    expect(paths.some((p) => p.endsWith("/wait"))).toBe(false);
  });

  it("the turn loop keeps polling while the session stays busy", async () => {
    const fake = await fakeOpencode();
    fakes.push(fake);
    const { driver } = await harnessDriver(fake);
    fake.setStages("ses-fake-1", [busyPage, busyPage, idlePage]);
    const sessionId = await driver.createSession("/work/tree", "reviewer");
    await driver.prompt(sessionId, "review this");
    const listCalls = fake.hits.filter(
      (h) => h.path === "/api/session/ses-fake-1/message",
    ).length;
    expect(listCalls).toBe(3);
  });

  it("a failed state read retries on the next tick", async () => {
    const fake = await fakeOpencode();
    fakes.push(fake);
    const { driver } = await harnessDriver(fake);
    // One failed read, then a page carrying the turn's idle marker.
    fake.setStages("ses-fake-1", [500, 500, idlePage]);
    const sessionId = await driver.createSession("/work/tree", "reviewer");
    await expect(
      driver.prompt(sessionId, "review this"),
    ).resolves.toBeUndefined();
  });

  it("budget exhaustion interrupts the stuck turn and fails the prompt", async () => {
    const fake = await fakeOpencode();
    fakes.push(fake);
    const { driver } = await harnessDriver(fake, {
      budgetSeconds: 0.05,
    });
    fake.setStages("ses-fake-1", [busyPage]);
    const sessionId = await driver.createSession("/work/tree", "reviewer");
    await expect(driver.prompt(sessionId, "review this")).rejects.toThrow(
      /budget/,
    );
    expect(fake.interrupted).toBe(1);
  });

  it("transport death on the prompt stops the turn and surfaces the failure", async () => {
    const fake = await fakeOpencode({ promptStatus: 500 });
    fakes.push(fake);
    const { driver } = await harnessDriver(fake);
    const sessionId = await driver.createSession("/work/tree", "reviewer");
    await expect(driver.prompt(sessionId, "review this")).rejects.toThrow(
      /500/,
    );
    expect(fake.interrupted).toBe(1);
  });

  it("a vanished session fails the prompt instead of polling out the budget", async () => {
    const fake = await fakeOpencode();
    fakes.push(fake);
    const { driver } = await harnessDriver(fake, { budgetSeconds: 60 });
    fake.setStages("ses-fake-1", [404]);
    const sessionId = await driver.createSession("/work/tree", "reviewer");
    await expect(driver.prompt(sessionId, "review this")).rejects.toThrow(
      /disappeared/,
    );
    // Failed fast: one list call, no interrupt — there is no turn left.
    const listCalls = fake.hits.filter(
      (h) => h.path === "/api/session/ses-fake-1/message",
    ).length;
    expect(listCalls).toBe(1);
    expect(fake.interrupted).toBe(0);
  });

  it("turns on the same session settle per prompt, keyed on the queued user item", async () => {
    const fake = await fakeOpencode();
    fakes.push(fake);
    const { driver } = await harnessDriver(fake);
    // Each turn's stages replay from its own queued item; the idle of an
    // earlier turn (created before the new user item) never settles the
    // next turn.
    fake.setStages("ses-fake-1", [busyPage, idlePage]);
    const sessionId = await driver.createSession("/work/tree", "reviewer");
    await driver.prompt(sessionId, "first");
    await driver.prompt(sessionId, "second");
    const listCalls = fake.hits.filter(
      (h) => h.path === "/api/session/ses-fake-1/message",
    ).length;
    // Two polls per turn: each turn needed its own busy page first.
    expect(listCalls).toBe(4);
  });

  it("a failed job read never settles; the tick retries until the list answers", async () => {
    const fake = await fakeOpencode();
    fakes.push(fake);
    const { driver } = await harnessDriver(fake);
    fake.setStages("ses-fake-1", [idlePage]);
    fake.setJobs("ses-fake-1", [500, 500, () => []]);
    const sessionId = await driver.createSession("/work/tree", "reviewer");
    await expect(
      driver.prompt(sessionId, "review this"),
    ).resolves.toBeUndefined();
    // The turn settled only on the third job read, after two failures:
    // silence from a failed read is never "empty".
    const jobCalls = fake.hits.filter(
      (h) => h.path === "/api/experimental/job",
    ).length;
    expect(jobCalls).toBe(3);
    const listCalls = fake.hits.filter(
      (h) => h.path === "/api/session/ses-fake-1/message",
    ).length;
    expect(listCalls).toBe(3);
  });

  it("settles only on a job list the serve answered empty after the settled page", async () => {
    const fake = await fakeOpencode();
    fakes.push(fake);
    const { driver } = await harnessDriver(fake);
    // The first job read answers a completed-but-unconsumed job (the
    // report-delivery race), the second answers empty: only that read
    // settles the turn, and it is the tick's last read.
    fake.setStages("ses-fake-1", [idlePage]);
    fake.setJobs("ses-fake-1", [jobList("completed"), () => []]);
    const sessionId = await driver.createSession("/work/tree", "reviewer");
    await expect(
      driver.prompt(sessionId, "review this"),
    ).resolves.toBeUndefined();
    const tail = fake.hits.slice(-2).map((h) => h.path);
    expect(tail[0]).toMatch(/\/session\/ses-fake-1\/message$/);
    expect(tail[1]).toBe("/api/experimental/job");
    const jobCalls = fake.hits.filter(
      (h) => h.path === "/api/experimental/job",
    ).length;
    expect(jobCalls).toBe(2);
  });

  it("an absent job endpoint (the bare 404) retries to the budget with the may-be-broken diagnosis", async () => {
    const fake = await fakeOpencode();
    fakes.push(fake);
    const { driver } = await harnessDriver(fake, { budgetSeconds: 0.05 });
    // The real serve's absent route answers a bare 404 with an empty
    // body; the SDK loses the status there, so the driver cannot pin the
    // pairing break and the absence retries like any undecodable read —
    // the budget error carries the diagnosis instead.
    fake.setStages("ses-fake-1", [idlePage]);
    fake.setJobs("ses-fake-1", [404]);
    const sessionId = await driver.createSession("/work/tree", "reviewer");
    await expect(driver.prompt(sessionId, "review this")).rejects.toThrow(
      /background-job read kept failing \(client error \(UnsupportedContentType\)\) — the pairing may be broken/,
    );
  });

  it("a 5xx job endpoint retries to the budget, whose failure carries the diagnosis", async () => {
    const fake = await fakeOpencode();
    fakes.push(fake);
    const { driver } = await harnessDriver(fake, { budgetSeconds: 0.05 });
    fake.setStages("ses-fake-1", [idlePage]);
    fake.setJobs("ses-fake-1", [503]);
    const sessionId = await driver.createSession("/work/tree", "reviewer");
    await expect(driver.prompt(sessionId, "review this")).rejects.toThrow(
      /background-job read kept failing \(HTTP 503\) — the pairing may be broken/,
    );
    expect(fake.interrupted).toBe(1);
  });

  it("a non-404 job answer (an HTML 502) retries to the budget and never carries the pairing message", async () => {
    const fake = await fakeOpencode();
    fakes.push(fake);
    const { driver } = await harnessDriver(fake, { budgetSeconds: 0.05 });
    // An HTML error page from something between driver and serve.
    fake.setStages("ses-fake-1", [idlePage]);
    fake.setJobs("ses-fake-1", [
      {
        status: 502,
        body: "<html><body>502 Bad Gateway</body></html>",
        contentType: "text/html",
      },
    ]);
    const sessionId = await driver.createSession("/work/tree", "reviewer");
    const thrown = await driver.prompt(sessionId, "review this").then(
      () => "",
      (error: Error) => String(error.message),
    );
    expect(thrown).toMatch(
      /background-job read kept failing \(HTTP 502\) — the pairing may be broken/,
    );
    // The non-404 status never earns the pairing epitaph.
    expect(thrown).not.toContain("the pairing is broken");
  });

  it("the budget failure carries the last open reason: a stuck running job says so", async () => {
    const fake = await fakeOpencode();
    fakes.push(fake);
    const { driver } = await harnessDriver(fake, { budgetSeconds: 0.05 });
    fake.setStages("ses-fake-1", [idlePage]);
    fake.setJobs("ses-fake-1", [jobList("running")]);
    const sessionId = await driver.createSession("/work/tree", "reviewer");
    await expect(driver.prompt(sessionId, "review this")).rejects.toThrow(
      /last observed: background work outstanding \(subagent:running\)/,
    );
  });

  it("a session removed mid-turn fails named through the job route's typed session-gone answer", async () => {
    const fake = await fakeOpencode();
    fakes.push(fake);
    const { driver } = await harnessDriver(fake);
    fake.setStages("ses-fake-1", [idlePage]);
    fake.setJobs("ses-fake-1", [
      {
        status: 404,
        body: {
          _tag: "SessionNotFoundError",
          sessionID: "ses-fake-1",
          message: "Session not found: ses-fake-1",
        },
      },
    ]);
    const sessionId = await driver.createSession("/work/tree", "reviewer");
    await expect(driver.prompt(sessionId, "review this")).rejects.toThrow(
      /session ses-fake-1 disappeared while waiting for the turn/,
    );
  });

  it("dispose removes the session through the delete endpoint", async () => {
    const fake = await fakeOpencode();
    fakes.push(fake);
    const { driver } = await harnessDriver(fake);
    const sessionId = await driver.createSession("/work/tree", "reviewer");
    await driver.dispose(sessionId);
    expect(fake.hits.some((h) => h.method === "DELETE")).toBe(true);
  });

  it("readOutput joins the newest assistant text and repeats as empty", async () => {
    const fake = await fakeOpencode();
    fakes.push(fake);
    fake.setStages("ses-fake-1", [
      () => ({
        data: [
          {
            type: "assistant",
            id: "msg-a-1",
            content: [
              { type: "text", text: "finding one" },
              { type: "text", text: "finding two" },
            ],
          },
        ],
      }),
    ]);
    const { driver } = await harnessDriver(fake);
    await expect(driver.readOutput("ses-fake-1")).resolves.toBe(
      "finding one\nfinding two",
    );
    await expect(driver.readOutput("ses-fake-1")).resolves.toBe("");
  });
});
