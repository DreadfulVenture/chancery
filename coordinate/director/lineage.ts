// The dispatch-filed lineage line: the coordinator's own registration of
// the worker conversation into the memory queue the deployment drains.
//
// The worker's client usually registers the link itself — its prompt hook
// parses the origin stamp the dispatch left on the session and files the
// line at the first prompt — but that registration rides the worker's
// first prompt landing: a wedged first prompt, a client minted before the
// origin stamp, or a line the drain refused leaves the conversation
// unlinked in the registry, and an unlinked agent session reads
// unanchored there for the rest of its life, refused every steering
// write. Filing at dispatch removes the worker's prompt timing from the
// contract: the line waits in the same queue the daemon drains, so the
// link stands whether or not the worker ever speaks. The worker's own
// line stays as the idempotent restatement — the store's registration
// upsert backfills empty fields and never overwrites a stated one.
//
// The queue file and its record shape are the daemon's drain contract, the
// same one the memory clients write: one JSON line per record, kind
// "session" for a registration, the deployment's write credential on the
// line. The origin contract test ties this composer to the memory client's
// own dispatch-path record, so the two producers cannot drift apart.

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The deployment surface the line needs: the queue the daemon drains and
// the client name the registry keys on. The write credential never rides
// this struct — the client's token reader states the law (read at the
// point of use from the process environment, never carried through a
// struct, which is how a credential leaks) and fileLineageLine below
// reads it there. Every value resolves from the environment first with
// the memory clients' client.json as the fallback and "opencode" as the
// client default. A deployment that names no queue gets undefined here
// and the dispatch's named degrade below is the answer; the worker's own
// client remains the registration path.
export function lineageSurface(
  configPath: string = process.env.MEMORY_CLIENT_CONFIG ||
    join(process.env.HOME || ".", ".local/services/memory/client.json"),
): { queueDir: string; app: string } | undefined {
  let settings: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    // The client's own config reader applies the same shape guard: JSON
    // that is not a non-null object — the literal `null` included — is
    // content the file did not write, and degrades to env-only instead of
    // throwing after the worker session stands.
    if (parsed !== null && typeof parsed === "object") {
      settings = parsed as Record<string, unknown>;
    } else {
      console.error(
        `[director] client.json at ${configPath} parses to ${JSON.stringify(parsed)}, not an object; the queue resolves from the environment only`,
      );
    }
  } catch {
    // Unreadable or missing client.json is the env-only deployment; the
    // env lookups below still stand, silently — an absent file is the
    // deployment's ordinary shape, not a fault to log per dispatch.
  }
  const queueDir = process.env.MEMORY_QUEUE_DIR || settings.queue_dir || "";
  if (typeof queueDir !== "string" || !queueDir) return undefined;
  const app = process.env.MEMORY_APP || settings.app || "";
  return {
    queueDir,
    app: typeof app === "string" && app ? app : "opencode",
  };
}

// The registration record the drain applies: the same shape and values the
// memory client files from the origin stamp. The parent is always the
// dispatching director session and the initiator always agent, so the
// row's chain runs worker -> director -> the human root.
export function dispatchLineageRecord(input: {
  conversationID: string;
  parentID: string;
  cwd: string;
  app: string;
}): Record<string, unknown> {
  return {
    kind: "session",
    conversation_id: input.conversationID,
    parent_conversation_id: input.parentID,
    cwd: input.cwd,
    app: input.app,
    initiator: "agent",
    ts: Date.now() / 1000,
  };
}

// One line onto the drained queue, the credential stamped at the point of
// use from the environment the way the memory clients stamp theirs.
// Throws on failure; the caller owns the named degrade.
export function fileLineageLine(
  queueDir: string,
  record: Record<string, unknown>,
): void {
  mkdirSync(queueDir, { recursive: true });
  const token = process.env.MEMORY_DAEMON_TOKEN || "";
  const stamped = token ? { ...record, token } : record;
  appendFileSync(
    join(queueDir, "capture.jsonl"),
    `${JSON.stringify(stamped)}\n`,
  );
}

// The lineage line leg (the dispatch lineage ruling, store rule
// m18eb2168cf606071): the dispatch files the worker's memory registration
// itself, parent = this session, initiator agent, into the memory queue
// the deployment drains, instead of trusting the worker's first prompt to
// land and carry its own line. A deployment that names no queue, a host
// whose environment carries no write credential, and a failed write are
// named logs that never fail the dispatch; the worker's own client
// remains the registration in each.
export function dispatchLineageLeg(
  steps: string[],
  io: { sessionID: string; director: string; directory: string },
): void {
  const surface = lineageSurface();
  if (!surface) {
    console.error(
      `[director] dispatch lineage line not filed for ${io.sessionID}: the deployment names no memory queue (MEMORY_QUEUE_DIR or client.json queue_dir) — the worker's own client is the registration path`,
    );
    return;
  }
  // A line without the credential is refused in advance: the drain's
  // token check drops it before anything reads it, so filing one spends
  // the write on a guaranteed refusal and logs success over it. The host
  // that minted before the credential existed reads its named degrade
  // here instead.
  if (!process.env.MEMORY_DAEMON_TOKEN) {
    console.error(
      `[director] dispatch lineage line not filed for ${io.sessionID}: this host's environment carries no MEMORY_DAEMON_TOKEN and the drain drops uncredentialed lines — the worker's own client is the registration path, and both stay unfiled until the host restarts with the credential`,
    );
    return;
  }
  try {
    fileLineageLine(
      surface.queueDir,
      dispatchLineageRecord({
        conversationID: io.sessionID,
        parentID: io.director,
        cwd: io.directory,
        app: surface.app,
      }),
    );
    steps.push(
      `${io.sessionID} lineage line filed (parent ${io.director}, initiator agent, app ${surface.app})`,
    );
  } catch (error) {
    console.error(
      `[director] dispatch lineage line failed for ${io.sessionID}: ${error}`,
    );
  }
}
