// The batched wait arm (PRJ-403): the kernel side of
// watcher_wait_reviews. One call takes a batch of {repo, pr} entries;
// each fans into its OWN registry row — the same stamp machinery,
// claims-once markers, and adoption the register path writes — and each
// is answered immediately in the request's order: armed (row id),
// nothing-pending (the latest verdict or none), or the entry's own
// named error. The tool never blocks; the wake is the row's own poll.
//
// The pending-aware point: the probe (the source's waitProbe) reads one
// reviews page live and classifies it — pending iff an unanswered
// review request sits after every verdict. Pending arms with the whole
// page spent, backlog and request markers included, so the register
// spend never eats the verdict-the-page-already-carries the tool exists
// to wake on; the verdict lands as a later id for the poll to deliver.
// A read that cannot run refuses its entry named and arms nothing: a
// row stamped baseline-pending would spend its first page whole, the
// exactly-the-bug shape. Entries are independent — one PR's refusal
// never takes a batchmate's arm down, and a failed stamp write answers
// its entry as an error instead of throwing the batch away.
import {
  isRecord,
  type AdoptedWatch,
  type KernelState,
  type WaitBatchRequest,
  type WaitEntryOutcome,
  type WatchRowSeed,
} from "./contract.ts";
import { patchStamps, stampRowOf } from "./stamps.ts";
// The shared store write leg and the degraded refusal (DV-689 half
// one; reviews 23631, 23644): one pair, one wording, the kernel-side
// registry module's.
import { degradedRefusal, storePut } from "./registry.ts";

// The per-entry arm: validate through the source (its own message
// prefix), answer an already-armed row as existing without a read, then
// probe, then stamp or answer.
const armOne = async (
  state: KernelState,
  source: KernelState["sources"][number],
  entry: Record<string, unknown>,
  caller: string,
): Promise<WaitEntryOutcome> => {
  let seed: WatchRowSeed;
  try {
    seed = source.waitNormalize!(entry);
  } catch (error) {
    return { ok: false, error: String((error as Error)?.message ?? error) };
  }
  const own = [...state.registry.values()].find(
    (watch) =>
      watch.session === caller &&
      watch.kind === seed.kind &&
      watch.repo === seed.repo &&
      watch.ref === seed.ref,
  );
  if (own) return { ok: true, pending: true, existing: true, id: own.id };
  let probe;
  try {
    probe = await source.waitProbe!(seed);
  } catch (error) {
    return { ok: false, error: String((error as Error)?.message ?? error) };
  }
  if (probe.kind === "nothing") {
    return { ok: true, pending: false, latest: probe.latest };
  }
  try {
    const id = await stampWaitRow(
      state,
      source,
      seed,
      probe.spentMap,
      probe.reviewers,
      caller,
    );
    return { ok: true, pending: true, existing: false, id };
  } catch (error) {
    return { ok: false, error: String((error as Error)?.message ?? error) };
  }
};

// The arm's stamp write: the row carries the probe's page spend and the
// unanswered requests' reviewers; a write that cannot commit throws for
// the entry's error instead of arming half a row.
const stampWaitRow = async (
  state: KernelState,
  source: KernelState["sources"][number],
  seed: WatchRowSeed,
  spentMap: Record<string, boolean>,
  reviewers: string[],
  caller: string,
): Promise<string> => {
  const watch: AdoptedWatch = {
    source: source.id,
    id: `w-${crypto.randomUUID().slice(0, 8)}`,
    session: caller,
    kind: seed.kind,
    repo: seed.repo,
    ref: seed.ref,
    ...(seed.note ? { note: seed.note } : {}),
    reviewers,
    delivered: spentMap,
  };
  const stamped = await patchStamps(state.ctx, state.debug, caller, (rows) => [
    ...rows,
    stampRowOf(watch),
  ]);
  if (stamped === false || stamped === undefined) {
    throw new Error(
      `watcher_wait_reviews: the stamp write to ${caller} failed; try again`,
    );
  }
  state.registry.set(watch.id, { ...watch });
  storePut(state, watch);
  state.debug("watch.registered", { id: watch.id, ref: seed.ref });
  return watch.id;
};

// The batch: the kind picks the source (the tool sends its own); each
// entry answers itself, in the batch's order.
export const waitReviewsOf = (state: KernelState) => {
  return async (
    req: WaitBatchRequest,
    caller: string,
  ): Promise<WaitEntryOutcome[]> => {
    if (state.degraded) throw degradedRefusal(state, "watcher_wait_reviews");
    const kind = String(req?.kind || "").trim();
    const source = state.sources.find((candidate) =>
      (candidate.waitKinds?.() ?? []).includes(kind),
    );
    if (!source) {
      throw new Error(
        `watcher_wait_reviews: kind must be one of ${state.sources
          .flatMap((candidate) => candidate.waitKinds?.() ?? [])
          .join(", ")} (got ${JSON.stringify(req?.kind)})`,
      );
    }
    const batch = Array.isArray(req?.prs) ? (req.prs as unknown[]) : [];
    if (batch.length === 0) {
      throw new Error(
        "watcher_wait_reviews: prs must carry at least one {repo, pr}",
      );
    }
    const outcomes: WaitEntryOutcome[] = [];
    for (const entry of batch) {
      if (!isRecord(entry)) {
        outcomes.push({
          ok: false,
          error:
            "watcher_wait_reviews: each prs entry must be a {repo, pr} record",
        });
        continue;
      }
      outcomes.push(await armOne(state, source, entry, caller));
    }
    return outcomes;
  };
};
