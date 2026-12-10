// The steer tool, whole from dispatch.ts (the module hit the lint size
// gate's cap; terminal.ts's move is the precedent): delivering an
// instruction to an existing session as a waking prompt, the gate
// included.

import type { DebugLog } from "./debug.ts";
import { stampOf } from "./stamps.ts";
import { archivedOf } from "./session-state.ts";
import {
  asRow,
  type HostContext,
  type ToolContext,
  type ToolDefinition,
} from "./types.ts";

const steerSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string", description: "The worker session to steer." },
    instruction: {
      type: "string",
      description: "Delivered verbatim as the session's waking prompt.",
    },
  },
  required: ["sessionID", "instruction"],
  additionalProperties: false,
};

// The steer reply: whether the steered session reports back, and to
// whom.
function steerReply(
  sessionID: string,
  mailTo: string | null,
): Record<string, unknown> {
  return mailTo
    ? {
        ok: true,
        sessionID,
        delivery: "waking prompt queued",
        turnMail: mailTo,
        note: "the turn end files a report for this director — read it with report_read",
      }
    : {
        ok: true,
        sessionID,
        delivery: "waking prompt queued",
        turnMail: null,
        note: "not a dispatched worker: no turn report will be filed",
      };
}

export function makeSteerTool(
  ctx: HostContext,
  debug: DebugLog,
): ToolDefinition {
  return {
    name: "director_steer",
    description: `Deliver \`instruction\` to an existing session as a waking prompt and return immediately. A dead id or an archived session refuses named — the host queues a prompt into an archived session without a guard, so the refusal lives here. Turn-end reports flow for dispatched workers; the result names whether this session reports back. Each turn end files one stored report and sends at most one wake notice (none if the send fails), deduped by its event id across overlapping plugin activations; report_read returns the bodies.`,
    input: steerSchema,
    output: { type: "object", additionalProperties: true },
    execute: async (raw, context: ToolContext | undefined) => {
      const input = asRow(raw);
      const sessionID = String(input.sessionID || "").trim();
      const instruction = String(input.instruction || "");
      if (!sessionID) throw new Error("director_steer: sessionID is required");
      if (!instruction.trim())
        throw new Error("director_steer: instruction is required");
      let info;
      try {
        info = await ctx.session.get({ sessionID });
      } catch {
        // from @sysread/thatch (src/opencode/v2.ts ~877, MIT): the dead-target refusal's
        // opening clause ("No live session with id ..."); the rest is ours.
        throw new Error(
          `No live session with id ${sessionID}. It may have been deleted or lives on another host — ` +
            "director_worker_status with a known-dispatched id to recover a handle.",
        );
      }
      // The host (v2.4.1) admits a prompt into an archived session
      // without a guard, so the gate lives here: a steer into a closed
      // lane is refused named, never queued into silence.
      if (archivedOf(info) !== undefined)
        throw new Error(
          `Session ${sessionID} is archived. A steer cannot reach an archived session — the host queues nothing the session will read. ` +
            "Dispatch a new worker, or ask the operator to unarchive before steering.",
        );
      // A stamped session steers fine from anywhere: its mail flows to the
      // director its stamp names, never to the steering director, and is
      // delivered from the worker's own location, never from here.
      const mailTo = stampOf(info?.metadata);
      await ctx.session.prompt({ sessionID, text: instruction });
      debug("steer", {
        session: sessionID,
        director: context?.sessionID,
        mailTo: mailTo ?? null,
      });
      const reply = steerReply(sessionID, mailTo ?? null);
      return { content: JSON.stringify(reply), output: reply };
    },
  };
}
