// PRJ-525: a watched worker's context usage rides the host's event
// stream. The host emits one session.step.started and one
// session.step.ended per provider step (v2.3.0
// packages/schema/src/session-event.ts): the start carries the model ref
// the step is measured under, the end carries the step's full
// TokenUsage.Info, and the TUI's footer computes the same tokens +
// percent pair from the ended event instead of replaying anything
// (v2.3.0 packages/tui/src/mini/stream-v2.transport.ts). Per-step
// composes to per-turn: a turn's last step is the transcript's newest
// tokened assistant anchor, so the newest step.ended per session carries
// what the transcript's findLast would have found. The pump records the
// newest usable sample per watched worker, and the reads below use the
// recorded sample without touching the transcript while one exists. The
// one transcript read left is the restart fallback: after a host
// restart the plugin's memory is empty, so the first read for a session
// replays the transcript once — the same anchor walk PRJ-522 used — and
// the stream re-arms from there.
//
// Measurement is still the way compaction measures it (PRJ-522): the
// anchor measure is input + cache.read + cache.write + output +
// reasoning (v2.3.0 packages/core/src/session/compaction.ts:1153), taken
// from the anchor hasMeasuredPrompt accepts (:1194): assistant, no
// error, tokens present, prompt tokens above zero — on the event path
// the same prompt-tokens-above-zero test keeps a zero-token step from
// overwriting a good sample. The window is the model's limit, sized the
// same way compaction sizes a request (inputWindow, :1185): the smaller
// of input and context when both are set, else whichever exists. The
// model is resolved from the sample's own ref — the ref the tokens were
// measured under — against the host's catalog (ModelDomain,
// packages/plugin/src/promise/plugin.ts:44). Every absence or failure —
// no sample, a spent fallback, unreadable transcript, no tokened
// anchor, model not in the catalog, unknown window — returns undefined:
// the callers render nothing rather than guess, and the read never
// throws.

import type { HostContext } from "./types.ts";
import { asRow } from "./types.ts";

// One step's measurement, recorded by the pump and replayed by the
// reads: the raw TokenUsage.Info the step ended with, and the model ref
// the step started under.
export type UsageSample = {
  tokens: {
    input: number;
    output: number;
    reasoning: number;
    cache: { read: number; write: number };
  };
  model: { providerID: string; id: string };
};

export type ContextUsage = {
  tokens: number;
  window: number;
  share: number;
};

// The operator's number (PRJ-522): a worker at or past this share of
// its model's window shows in the wake notice (the gate is
// `share >= CONTEXT_WARN_SHARE`, inclusive). A constant, not a config
// option, until a second number is wanted.
export const CONTEXT_WARN_SHARE = 0.5;

export const promptTokensOf = (tokens: {
  input: number;
  cache?: { read?: number; write?: number };
}): number =>
  tokens.input + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0);

export const sumTokensOf = (tokens: {
  input: number;
  output: number;
  reasoning: number;
  cache?: { read?: number; write?: number };
}): number =>
  (tokens.input ?? 0) +
  (tokens.cache?.read ?? 0) +
  (tokens.cache?.write ?? 0) +
  (tokens.output ?? 0) +
  (tokens.reasoning ?? 0);

// The token record a step-end event or transcript row carries,
// narrowed from untrusted wire data: numeric fields kept, anything
// absent or not a number reads as zero, and a record without a numeric
// input (the usability rule the anchor applies) returns undefined.
export const tokensOf = (value: unknown): UsageSample["tokens"] | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const row = asRow(value);
  if (typeof row.input !== "number") return undefined;
  const cache = asRow(row.cache);
  return {
    input: row.input,
    output: typeof row.output === "number" ? row.output : 0,
    reasoning: typeof row.reasoning === "number" ? row.reasoning : 0,
    cache: {
      read: typeof cache.read === "number" ? cache.read : 0,
      write: typeof cache.write === "number" ? cache.write : 0,
    },
  };
};

// The transcript read: the restart fallback's anchor walk, unchanged
// from PRJ-522. The tokens-null guard and the prompt-tokens test are the
// anchor's own usability rule; the ref guards keep a message without a
// usable model ref from seeding a sample.
// The transcript row the restart fallback's anchor walk reads. The
// tokens guard and the prompt-tokens test are the anchor's own
// usability rule applied to untrusted wire data; the ref guards keep a
// message without a usable model ref from seeding a sample.
export type TranscriptMessage = {
  type?: unknown;
  error?: unknown;
  tokens?: {
    input?: number;
    output?: number;
    reasoning?: number;
    cache?: { read?: number; write?: number };
  } | null;
  model?: { providerID?: unknown; id?: unknown };
};

export async function transcriptSample(
  ctx: HostContext,
  sessionID: string,
): Promise<UsageSample | undefined> {
  if (typeof ctx.session?.context !== "function") return undefined;
  let messages: unknown;
  try {
    messages = await ctx.session.context({ sessionID });
  } catch (error) {
    console.error(`[director] context read for ${sessionID} failed: ${error}`);
    return undefined;
  }
  if (!Array.isArray(messages)) return undefined;
  const transcript = messages as TranscriptMessage[];
  // The anchor guard mirrors compaction's hasMeasuredPrompt plus the
  // deployed schema's encoding (TokenUsage.Info): tokens ride as an
  // object with a numeric input or not at all. A `tokens: null` row is
  // an unmeasured message, not a zero-token one — skipped here rather
  // than fed to a read of its fields.
  const anchor = transcript.findLast((message) => {
    const tokens = message?.tokens;
    return (
      message?.type === "assistant" &&
      !message.error &&
      tokens !== null &&
      typeof tokens === "object" &&
      typeof tokens.input === "number" &&
      promptTokensOf({ input: tokens.input, cache: tokens.cache }) > 0
    );
  });
  if (!anchor) return undefined;
  const tokens = anchor.tokens;
  if (!tokens || typeof tokens !== "object") return undefined;
  const ref = anchor.model;
  if (typeof ref?.providerID !== "string" || typeof ref?.id !== "string")
    return undefined;
  return {
    tokens: {
      input: tokens.input ?? 0,
      output: tokens.output ?? 0,
      reasoning: tokens.reasoning ?? 0,
      cache: {
        read: tokens.cache?.read ?? 0,
        write: tokens.cache?.write ?? 0,
      },
    },
    model: { providerID: ref.providerID, id: ref.id },
  };
}

// The window: the model's limit sized the way compaction sizes a
// request, resolved from the sample's own ref against the host's
// catalog. The catalog read happens per usage read, the way the old
// transcript read's did — the window tracks the catalog, not the sample.
export async function measureUsage(
  ctx: HostContext,
  sample: UsageSample,
  sessionID: string,
): Promise<ContextUsage | undefined> {
  const measured = sumTokensOf(sample.tokens);
  if (!ctx.model || typeof ctx.model.list !== "function") return undefined;
  let models;
  try {
    models = await ctx.model.list();
  } catch (error) {
    console.error(
      `[director] model catalog read for ${sessionID} failed: ${error}`,
    );
    return undefined;
  }
  if (!Array.isArray(models)) return undefined;
  const model = models.find(
    (row) =>
      row?.providerID === sample.model.providerID &&
      (row?.id === sample.model.id || row?.modelID === sample.model.id),
  );
  const limit = model?.limit;
  const window =
    limit?.input && limit?.context
      ? Math.min(limit.input, limit.context)
      : (limit?.context ?? limit?.input);
  if (!window || window <= 0) return undefined;
  return { tokens: measured, window, share: measured / window };
}
