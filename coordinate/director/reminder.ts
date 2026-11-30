// The per-turn delegation reminder (PRJ-519): agents holding the director
// lane forget to hand work off and start implementing in their own session.
// It is a reminder, not a block: coordination bookkeeping in the director
// session (manifests, report reading, PR text) stays legitimate work there.
//
// The mechanism (PRJ-534): the built-in plan plugin's reminder mechanism,
// mirrored against packages/core/src/plugin/plan.ts at v2.3.0. Two legs:
//
// - Persistence. An event subscription over session.created and
//   session.agent.selected stores the enter reminder as a host synthetic
//   with resume:false (the host admits the synthetic and gates the wake on
//   resume !== false, packages/core/src/session/session.ts:286-310 at
//   v2.3.0; the promise adapter's synthetic endpoint carries the flag, in
//   the protocol's session.synthetic request schema). A stored reminder
//   rides the transcript into every model window with no wake and no empty
//   turn — the transcript carries it, not the hook.
// - Reconcile. The context hook — the host's model-request assembly hook —
//   re-checks the window per model call and splices what the window lost
//   (compaction and committed reverts can strip reminders while the
//   session's agent stays put): the enter reminder when the agent is the
//   director and the window lacks it, a leave line when the agent moved
//   off the director and the window still holds it. What it splices, it
//   persists the same way, so the splice survives the next window too.
//   plan.ts's reconcile is this same hook, with the same position rule:
//   before a user-role tail, else appended at the window's end.
//
// Provenance, stated so the mechanism's own history is honest: PRJ-529's
// splice-only era assumed the context hook never fired for a scanned
// promise-adapter plugin — the deployed 2.3.0 host disproves that. Live
// probes at the deployed binary (2026-11-25): a minimal probe plugin's
// context registration fired twice per turn, and this module's splice
// delivered correctly in a fresh location under the director agent
// (an observer hook registered after it read the reminder back out of the
// assembled window). Prompt and context hooks share one registry and one
// trigger path; plugin hook registrations persist on the plugin
// activation's scope, not a per-request one. What the probes leave open:
// the live TUI director session's delivery gap is real (the model's own
// turn report confirmed its windows lacked the reminder after the serve
// restart) but unexplained — its registration state lives in the serve's
// memory, unreadable from outside. The persistence leg is what makes
// delivery independent of that state: the reminder is in the transcript
// before any hook must fire, and the reconcile only covers windows that
// lost it. The splice-era deduction-by-exact-text is retired with the
// era: the reconcile's scan of the window is the dedupe, exactly plan.ts's
// lastReminder — any user-role message whose one text part is the enter
// or leave text counts, copies the old persisting mechanism left in
// stored history included, with no special-casing.

import type { DebugLog } from "./debug.ts";
import type { HostContext, HostEvent } from "./types.ts";
import { asString } from "./types.ts";

export const REMINDER = `<system-reminder>
Director session: the lane is coordination. Slice the objective and hand each slice to a worker — dispatch (director_dispatch), steer (director_steer), verify the worker's claims yourself from the worktree and command output, ship under the standing grant, report. Edits in this session are for coordination bookkeeping only (manifests, worker-report reading, PR text); verification reads, gate runs, and the briefs you dispatch with are yours. Implementation edits are not, and neither is research — open-ended investigation to answer a question, design recon, archaeology — put the work in a worker's hands.
</system-reminder>`;

// The stale-reconcile's neutralizing line, plan.ts's leave as the model:
// the reminder text is addressed to the director lane, so a window that
// still carries it after the session's agent moved off the director gets
// this line spliced and persisted in its place.
export const LEAVE = `<system-reminder>
You are no longer the director lane's coordinator. The previous delegation reminder no longer applies: nothing here asks you to dispatch or steer workers, and the session's edit restrictions tied to that reminder are lifted.
</system-reminder>`;

// The reconcile's window scan, plan.ts's lastReminder as the model: the
// newest reminder in the window, enter or leave, by exact text. The scan
// is the dedupe — a window carrying either copy counts as carried, and
// nothing is special-cased by age or origin.
export function lastReminder(
  messages: Array<{
    role: string;
    content: Array<{ type: string; text?: string }>;
  }>,
): string | undefined {
  return messages.reduce<string | undefined>((found, message) => {
    const part =
      message.role === "user" && message.content?.length === 1
        ? message.content[0]
        : undefined;
    if (part?.type !== "text") return found;
    return part.text === REMINDER || part.text === LEAVE ? part.text : found;
  }, undefined);
}

// The persistence trigger's reminder choice, plan.ts's switchReminder as
// the model: the enter reminder on a session created as the director or
// switched onto the director, the leave line on a switch off it, nothing
// otherwise.
export function switchReminder(event: HostEvent): string | undefined {
  const data = event.data ?? {};
  if (event.type === "session.created") {
    if (data.agent !== "director") return undefined;
    return REMINDER;
  }
  if (event.type !== "session.agent.selected") return undefined;
  if (data.agent === data.previous) return undefined;
  if (data.agent === "director") return REMINDER;
  if (data.previous === "director") return LEAVE;
  return undefined;
}

// The reconcile leg: the context hook re-checks the window per model
// call and splices what it lost, the way plan.ts's reconcile does. What
// it splices it persists with resume:false, so the reminder survives the
// next window too. Both the reminder and the leave line ride as
// user-role messages in the LLM transcript's {role, content} form —
// content as a parts array, the form the request builder consumes. No
// id on the spliced message: the host's own splice sets none and
// nothing downstream reads ours — the dedupe is by exact text.
async function reconcileWindow(
  ctx: HostContext,
  context: {
    sessionID: string;
    agent?: string;
    messages: Array<{
      role: string;
      content: Array<{ type: string; text?: string }>;
    }>;
  },
): Promise<void> {
  const reminder = lastReminder(context.messages);
  const missing = context.agent === "director" && reminder !== REMINDER;
  const stale = context.agent !== "director" && reminder === REMINDER;
  const text = missing ? REMINDER : stale ? LEAVE : undefined;
  if (!text) return;

  // plan.ts's position rule: before the user's prompt when the
  // window ends in one, else appended at the window's end (a
  // continuation step after tool results). The splice shape is the
  // LLM transcript's {role, content} form — content as a parts
  // array, the form toLLMMessages emits and the request builder
  // consumes.
  const at =
    context.messages.at(-1)?.role === "user"
      ? context.messages.length - 1
      : context.messages.length;
  context.messages.splice(at, 0, {
    role: "user",
    content: [{ type: "text", text }],
  });

  // Persist what was spliced, resume:false — the transcript
  // carries it into the next window without a wake (the host
  // gates the wake on resume !== false). Its own catch: the
  // splice already landed in this window; a failed store must
  // not turn the reconciled window into a failed request.
  try {
    await ctx.session?.synthetic?.({
      sessionID: context.sessionID,
      text,
      resume: false,
    });
  } catch (error) {
    console.error(
      `[director] reminder persistence for ${context.sessionID} failed: ${error}. This window keeps the spliced copy.`,
    );
  }
}

// The context-hook registration. The hook runs awaited inside the host's
// request preparation, so a throw escaping the callback fails the
// preparation and the director's turn dies — the reminder's whole
// contract is to be ignorable: the request proceeds reminder-less, the
// failure named once.
async function registerReconcile(
  ctx: HostContext,
): Promise<{ dispose: () => Promise<void> } | undefined> {
  return (
    (await ctx.session?.hook?.("context", async (context) => {
      try {
        await reconcileWindow(ctx, context);
      } catch (error) {
        console.error(
          `[director] reminder to ${context.sessionID} failed: ${error}. The turn proceeds without it.`,
        );
      }
    })) ?? undefined
  );
}

// The persistence leg: the enter reminder (and the leave line on a
// switch off the director) stored as a synthetic with resume:false the
// moment the lane changes, so the transcript carries the reminder into
// every window before any hook must fire. plan.ts subscribes the same
// two event types; the promise adapter hands the subscription over as
// an AsyncIterable, with the types filter applied host-side. A
// degradation, like every registration here: without the event surface
// the reconcile leg alone stands, and the load does not fail. The
// stream ends on the cleanup's abort (and the adapter closes its async
// iterators on the plugin scope at unload regardless), so the loop
// needs no other teardown; its whole lifetime is this setup's.
function registerPersistence(ctx: HostContext): AbortController | undefined {
  if (typeof ctx.event?.subscribe !== "function") return undefined;
  const controller = new AbortController();
  void (async () => {
    for await (const event of ctx.event.subscribe!({
      signal: controller.signal,
      types: ["session.created", "session.agent.selected"],
    })) {
      const text = switchReminder(event);
      if (!text) continue;
      const sessionID = asString(event.data?.sessionID);
      if (!sessionID) continue;
      // Per-event isolation, the pump's rule: one session's failed
      // store must not end the loop — later switches would ride
      // reminder-less forever.
      try {
        await ctx.session?.synthetic?.({
          sessionID,
          text,
          resume: false,
        });
      } catch (error) {
        console.error(
          `[director] reminder persistence for ${sessionID} failed: ${error}.`,
        );
      }
    }
  })().catch((error: unknown) => {
    console.error(`[director] reminder persistence stream failed: ${error}`);
  });
  return controller;
}

// Both reminder legs, registered in the setup's order: the reconcile
// hook first, the persistence subscription second.
export async function registerReminder(
  ctx: HostContext,
  _debug?: DebugLog,
): Promise<{
  controller?: AbortController;
  registration?: { dispose: () => Promise<void> };
}> {
  let registration: { dispose: () => Promise<void> } | undefined;
  try {
    registration = await registerReconcile(ctx);
  } catch (error) {
    console.error(`[director] reminder registration skipped: ${error}`);
  }
  return { controller: registerPersistence(ctx), registration };
}
