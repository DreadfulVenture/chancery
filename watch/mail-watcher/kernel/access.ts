// The kernel's registration arms: the generic register and the forget,
// moved whole from kernel.ts (PRJ-403's decomposition — the poll walk's
// module hit the size gate's cap, and these arms already passed the
// kernel state explicitly). Every rule here is the register path's:
// claim groups, the owner checks, the baseline spend, the stamp write —
// the route stays transport only, and these are the rules it calls.
import {
  RegisterRefusalError,
  type AdoptedWatch,
  type KernelState,
  type RegisterOutcome,
  type RegisterRequest,
  type WatchRowSeed,
  type WatchSource,
} from "./contract.ts";
import { patchStamps, readStamps, stampRowOf, writeStamps } from "./stamps.ts";
// The store's write legs (DV-689 half one): the shared pair in
// registry.ts — the stamps stay the runtime's marker of record, the
// store is the restart record, and a failed write is said and left to
// the next mutation, never a second definition of the failure
// semantics. The degraded refusal rides the same module (review 23644).
import { degradedRefusal, storeDel, storePut } from "./registry.ts";

// One reviewer-owner per claim group: a second register on the same
// repo+ref returns the claimed watch instead of creating a second
// owner.
const claimedOutcome = (
  state: KernelState,
  source: WatchSource,
  seed: WatchRowSeed,
): RegisterOutcome | undefined => {
  const claimGroup = source.claimGroupOf(seed.kind);
  if (claimGroup === null) return undefined;
  const claimed = [...state.registry.values()].find(
    (watch) =>
      source.claimGroupOf(watch.kind) === claimGroup &&
      watch.repo === seed.repo &&
      watch.ref === seed.ref,
  );
  if (!claimed) return undefined;
  state.debug("watch.claimed", { id: claimed.id, ref: seed.ref });
  return {
    outcome: "claimed",
    id: claimed.id,
    claimedBy: claimed.session,
  };
};

// The register-time baseline: the source's own read. A read that
// cannot run leaves the row baseline-pending with the register time —
// the first successful poll pass spends the backlog instead, so the
// backlog never wakes, whatever the timing.
const baselineOf = async (
  source: WatchSource,
  seed: WatchRowSeed,
): Promise<{
  spentMap: Record<string, boolean>;
  pending: boolean;
  mergeableLast?: boolean;
}> => {
  let spentMap: Record<string, boolean> = {};
  let pending = false;
  let mergeableLast: boolean | undefined;
  if (source.baseline) {
    try {
      const spent = await source.baseline(seed);
      if (spent === null) pending = true;
      else if ("spent" in spent && typeof spent.spent === "object") {
        spentMap = spent.spent;
        if (typeof spent.mergeableLast === "boolean") {
          mergeableLast = spent.mergeableLast;
        }
      } else spentMap = spent as Record<string, boolean>;
    } catch (error) {
      // A terminal answer at register — the watched thing is absent for
      // this credential — refuses the register named; only a read that
      // could not RUN stamps the pending row.
      if (error instanceof RegisterRefusalError) throw error;
      pending = true;
    }
  }
  return {
    spentMap,
    pending,
    ...(mergeableLast !== undefined ? { mergeableLast } : {}),
  };
};

// The register's stamp write: the new watch rides its session's stamp,
// and a write that cannot commit refuses the register named.
const stampRegister = async (
  state: KernelState,
  source: WatchSource,
  seed: WatchRowSeed,
  claimGroup: string | null,
  spentMap: Record<string, boolean>,
  pending: boolean,
  caller: string,
  mergeableLast?: boolean,
): Promise<RegisterOutcome> => {
  const watch: AdoptedWatch = {
    source: source.id,
    id: `w-${crypto.randomUUID().slice(0, 8)}`,
    session: caller,
    kind: seed.kind,
    repo: seed.repo,
    ref: seed.ref,
    ...(claimGroup !== null ? { claimedBy: caller } : {}),
    ...(pending
      ? { baseline: "pending" as const, baselineAt: Date.now() }
      : {}),
    ...(seed.note ? { note: seed.note } : {}),
    ...(seed.login ? { login: seed.login } : {}),
    ...(seed.teams ? { teams: seed.teams } : {}),
    ...(mergeableLast !== undefined ? { mergeableLast } : {}),
    delivered: spentMap,
  };
  const stamped = await patchStamps(state.ctx, state.debug, caller, (rows) => [
    ...rows,
    stampRowOf(watch),
  ]);
  if (stamped === false || stamped === undefined) {
    throw new Error(
      `[forgejo-watcher] watcher_register: the stamp write to ${caller} failed; try again`,
    );
  }
  state.registry.set(watch.id, { ...watch });
  storePut(state, watch);
  state.debug("watch.registered", { id: watch.id, ref: seed.ref });
  return {
    outcome: "registered",
    id: watch.id,
    kind: seed.kind,
    repo: seed.repo,
    ref: seed.ref,
  };
};

// The kinds list the register error names: each source's kinds minus its
// wait kinds — the wait kinds arm through watcher_wait_reviews, and
// refuse there through their own pointer, never in this list.
const registerKindsOf = (state: KernelState): string =>
  state.sources
    .flatMap((candidate) =>
      candidate
        .kinds()
        .filter((kind) => !(candidate.waitKinds?.() ?? []).includes(kind)),
    )
    .join(", ");

// The register's own duplicate: the same session already holds this
// kind on this repo+ref.
const ownWatchOf = (
  state: KernelState,
  seed: WatchRowSeed,
  caller: string,
): AdoptedWatch | undefined =>
  [...state.registry.values()].find(
    (watch) =>
      watch.session === caller &&
      watch.kind === seed.kind &&
      watch.repo === seed.repo &&
      watch.ref === seed.ref,
  );

// The family tool surface calls these; the tool definitions and their
// schemas stay with the composer.
export const registerOf = (state: KernelState) => {
  return async (
    rawReq: RegisterRequest,
    caller: string,
  ): Promise<RegisterOutcome> => {
    if (state.degraded) throw degradedRefusal(state, "watcher_register");
    const req: RegisterRequest = rawReq ?? {};
    const kind = String(req.kind || "").trim();
    const source = state.sources.find((candidate) =>
      candidate.kinds().includes(kind),
    );
    if (!source) {
      throw new Error(
        `watcher_register: kind must be one of ${registerKindsOf(state)} (got ${JSON.stringify(req.kind)})`,
      );
    }
    // The wait kinds arm through watcher_wait_reviews only (PRJ-403): a
    // blind register here would spend its baseline across a
    // currently-pending review — the exact miss the batched wait arms on.
    if ((source.waitKinds?.() ?? []).includes(kind)) {
      throw new Error(
        `watcher_register: kind ${kind} arms through watcher_wait_reviews, not this tool`,
      );
    }
    const seed = await source.normalize(req);
    const claimed = claimedOutcome(state, source, seed);
    if (claimed) return claimed;
    const own = ownWatchOf(state, seed, caller);
    if (own) return { outcome: "existing", id: own.id };
    const { spentMap, pending, mergeableLast } = await baselineOf(source, seed);
    const claimGroup = source.claimGroupOf(seed.kind);
    const outcome = await stampRegister(
      state,
      source,
      seed,
      claimGroup,
      spentMap,
      pending,
      caller,
      mergeableLast,
    );
    return outcome;
  };
};

export const forgetOf = (state: KernelState) => {
  return async (id: string, caller: string) => {
    if (state.degraded) throw degradedRefusal(state, "watcher_forget");
    const held = state.registry.get(id);
    if (!held) throw new Error(`watcher_forget: no such watch ${id}`);
    if (held.session !== caller) {
      throw new Error(
        `watcher_forget: watch ${id} is claimed by ${held.session}; only its owner can forget it`,
      );
    }
    const rows = await readStamps(state.ctx, state.debug, caller);
    const remaining = (rows ?? []).filter((row) => row?.id !== id);
    const written = await writeStamps(state.ctx, caller, remaining);
    if (!written) {
      throw new Error(
        `watcher_forget: the stamp write failed; the watch ${id} stays until a later forget`,
      );
    }
    state.registry.delete(id);
    // The fresh stamp read succeeded and lacked the row: the forget is
    // verified, the store row goes with it.
    storeDel(state, id);
    state.debug("watch.forgotten", { id });
  };
};
