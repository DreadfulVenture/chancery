// The repo watch's daemon end-to-end (DV-796): the real daemon against
// loopback fakes only — the register/backlog/wake pipeline and the
// restart leg the review's blocker rode. The shared rig lives beside
// this file in repo-suite.ts.

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startDaemon } from "../daemon/daemon.ts";
import { routeClient, routeConfig } from "../route-client.ts";
import {
  HOST_PASSWORD,
  TOKEN,
  repo,
  startFakeHost,
  startForgejo,
  waitFor,
} from "./repo-suite.ts";

test("the repo watch registers through the daemon, spends its backlog, and wakes once per open and per push", async () => {
  const forgejo = await startForgejo();
  const host = await startFakeHost();
  const stateHome = mkdtempSync(join(tmpdir(), "watcher-repo-"));
  mkdirSync(join(stateHome, "opencode"), { recursive: true });
  writeFileSync(
    join(stateHome, "opencode", "service.json"),
    JSON.stringify({ url: host.url, password: HOST_PASSWORD }),
    { mode: 0o600 },
  );
  const priorStateHome = process.env.XDG_STATE_HOME;
  const priorToken = process.env.FORGEJO_TOKEN;
  process.env.XDG_STATE_HOME = stateHome;
  process.env.FORGEJO_TOKEN = TOKEN;

  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    daemon = await startDaemon({
      watcherBlock: {
        forgejoUrl: forgejo.url,
        pollSeconds: 0.02,
        dbPath: join(stateHome, "pr-state.db"),
      },
      port: 0,
      webhookPort: 0,
    });
    const client = routeClient(
      routeConfig({ options: { watcher: { daemonUrl: daemon.route.url } } }),
    );

    // The register spends the board's backlog: PR 7 is open in the
    // fixture, and no wake names it.
    const registered = (await client.register(
      { kind: "repo", repo, ref: repo, note: "detection leg" },
      "ses-coordinator",
    )) as { outcome?: string; id?: string };
    assert.equal(registered.outcome, "registered");
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(host.mails.length, 0);

    // A PR opened by a hand outside the lane: one wake, naming the PR,
    // its head sha, and its url. Further looks stay silent.
    forgejo.openPr(9, "sha-9");
    await waitFor(() => host.mails.length === 1);
    assert.ok(
      host.mails[0].text.includes("Forgejo mail — watch repo PR opened"),
    );
    assert.ok(
      host.mails[0].text.includes(
        `watch ${registered.id} — repo ${repo} on ${repo}`,
      ),
    );
    assert.ok(host.mails[0].text.includes(`PR ${repo}#9 opened`));
    assert.ok(host.mails[0].text.includes("sha sha-9"));
    assert.ok(
      host.mails[0].text.includes(
        "url https://example.invalid/acme/widgets/pulls/9",
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(host.mails.length, 1);

    // A push to an open PR's head: one wake, the before sha the watch
    // met at register, the after sha the push brought.
    forgejo.pushHead(7, "sha-7b");
    await waitFor(() => host.mails.length === 2);
    assert.ok(
      host.mails[1].text.includes("Forgejo mail — watch repo head pushed"),
    );
    assert.ok(host.mails[1].text.includes(`PR ${repo}#7 head pushed`));
    assert.ok(host.mails[1].text.includes("sha sha-7 → sha-7b"));
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(host.mails.length, 2);

    // Re-registering the same repo returns the same session's watch.
    const again = (await client.register(
      { kind: "repo", repo, ref: repo },
      "ses-coordinator",
    )) as { outcome?: string; id?: string };
    assert.equal(again.outcome, "existing");
    assert.equal(again.id, registered.id);

    // A repo the fake does not serve: the register refuses named.
    await assert.rejects(
      () =>
        client.register(
          { kind: "repo", repo: "acme/ghost", ref: "acme/ghost" },
          "ses-coordinator",
        ),
      (error: Error) => {
        assert.match(error.message, /HTTP 404/);
        assert.match(error.message, /the repository is absent/);
        return true;
      },
    );

    // The ref must echo the repo.
    await assert.rejects(
      () =>
        client.register(
          { kind: "repo", repo, ref: "other/repo" },
          "ses-coordinator",
        ),
      (error: Error) => {
        assert.match(error.message, /the ref must repeat the repo/);
        return true;
      },
    );

    // A register whose baseline read cannot run stamps the row
    // baseline-pending; the first pass that can read spends the
    // backlog and wakes nobody, and what opens after it wakes. The
    // first watch is forgotten first: the same session's second
    // register on the same repo would return the existing watch, and
    // the pending row is a fresh one.
    await client.forget(registered.id, "ses-coordinator");
    forgejo.setListBroken(true);
    const pending = (await client.register(
      { kind: "repo", repo, ref: repo, note: "second look" },
      "ses-coordinator",
    )) as { outcome?: string; id?: string };
    assert.equal(pending.outcome, "registered");
    const listed = (await client.list("ses-coordinator")) as {
      rows?: Array<Record<string, unknown>>;
    };
    const pendingRow = listed.rows?.find((row) => row.id === pending.id);
    assert.equal(pendingRow?.baseline, "pending");
    await new Promise((resolve) => setTimeout(resolve, 80));
    forgejo.setListBroken(false);
    // The first readable passes spend the backlog — PR 7 and PR 9 are
    // both open, and neither wakes the second watch.
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(host.mails.length, 2);
    forgejo.openPr(11, "sha-11");
    await waitFor(() => host.mails.length === 3);
    assert.ok(host.mails[2].text.includes(`PR ${repo}#11 opened`));
  } finally {
    if (daemon) await daemon.stop();
    await forgejo.close();
    await host.close();
    process.env.XDG_STATE_HOME = priorStateHome;
    process.env.FORGEJO_TOKEN = priorToken;
    rmSync(stateHome, { recursive: true, force: true });
  }
});

test("the heads map survives the deliver, the store, and the restart", async () => {
  const forgejo = await startForgejo();
  const host = await startFakeHost();
  const stateHome = mkdtempSync(join(tmpdir(), "watcher-repo-restart-"));
  mkdirSync(join(stateHome, "opencode"), { recursive: true });
  writeFileSync(
    join(stateHome, "opencode", "service.json"),
    JSON.stringify({ url: host.url, password: HOST_PASSWORD }),
    { mode: 0o600 },
  );
  const dbPath = join(stateHome, "pr-state.db");
  const priorStateHome = process.env.XDG_STATE_HOME;
  const priorToken = process.env.FORGEJO_TOKEN;
  process.env.XDG_STATE_HOME = stateHome;
  process.env.FORGEJO_TOKEN = TOKEN;

  const bootBlock = () => ({
    forgejoUrl: forgejo.url,
    pollSeconds: 0.02,
    dbPath,
  });

  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    daemon = await startDaemon({
      watcherBlock: bootBlock(),
      port: 0,
      webhookPort: 0,
    });
    const client = routeClient(
      routeConfig({ options: { watcher: { daemonUrl: daemon.route.url } } }),
    );
    const registered = (await client.register(
      { kind: "repo", repo, ref: repo },
      "ses-coordinator",
    )) as { outcome?: string; id?: string };
    assert.equal(registered.outcome, "registered");
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(host.mails.length, 0);

    // The first push wakes, and the wake's mark carries the heads map
    // into the registry store — the store write stamps the in-memory
    // watch, whose map the annotate hook keeps current.
    forgejo.pushHead(7, "sha-7b");
    await waitFor(() => host.mails.length === 1);
    assert.ok(host.mails[0].text.includes("sha sha-7 → sha-7b"));

    // The restart, the deploy wave's shape: the daemon stops, the store
    // and the host's stamps keep their rows, and the store row carries
    // the heads map the next push's before-value reads.
    await daemon.stop();
    daemon = undefined;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const stored = db
      .prepare("SELECT row FROM watch_registry WHERE id = ?")
      .all(registered.id) as Array<{ row: string }>;
    db.close();
    assert.equal(stored.length, 1);
    const storeRow = JSON.parse(stored[0].row) as Record<string, unknown>;
    assert.deepEqual(storeRow.heads, { "7": "sha-7b" });

    daemon = await startDaemon({
      watcherBlock: bootBlock(),
      port: 0,
      webhookPort: 0,
    });
    const client2 = routeClient(
      routeConfig({ options: { watcher: { daemonUrl: daemon.route.url } } }),
    );
    const listed = (await client2.list("ses-coordinator")) as {
      rows?: Array<Record<string, unknown>>;
    };
    assert.equal(
      listed.rows?.find((row) => row.id === registered.id)?.kind,
      "repo",
      "the watch is live after the restart",
    );

    // No replay of the spent wakes, and the third push mails the
    // before-value the restart loaded — the second push's sha, from the
    // store row's map, not a first-push guess.
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(host.mails.length, 1);
    forgejo.pushHead(7, "sha-7c");
    await waitFor(() => host.mails.length === 2);
    assert.ok(host.mails[1].text.includes("sha sha-7b → sha-7c"));
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(host.mails.length, 2);
  } finally {
    if (daemon) await daemon.stop();
    await forgejo.close();
    await host.close();
    process.env.XDG_STATE_HOME = priorStateHome;
    process.env.FORGEJO_TOKEN = priorToken;
    rmSync(stateHome, { recursive: true, force: true });
  }
});
