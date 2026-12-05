// The kernel's lane dedup (DV-674, review 23627): one wake per event
// per session, across the event family's two id forms. A session
// holding two watches that answer the same event — a pr watch and a
// pr-ci composite on the same pull request — is one lane: the first
// watch to deliver mails, the second marks the same event spent
// silently. The match is (session, source, repo, ref, event id): two
// watches on different pull requests, or a run watch beside a pr watch
// (different refs — different lanes), never dedup each other, and two
// sessions watching the same pull request each get their own wake (a
// wake to one lane is not a wake to the other).
//
// The event id match spans the family's second id form: the queue's
// take removes an entry for every later consumer, so whichever watch
// polls first wakes on the webhook delivery's content-derived id and
// the other's REST read builds the plain id — the same event in two
// forms, and the source's laneSpent answers the second form off the
// lane-mate's delivered map.

import {
  isRecord,
  type AdoptedWatch,
  type KernelState,
  type WatchEvent,
} from "./contract.ts";

// The delivered map's reads go through the object's own keys only: an
// event id that shadows a prototype member ("toString", "__proto__")
// must neither read as spent (a silent drop) nor write into the
// prototype. The writes are computed-key defines — own properties, safe
// for any id.
export const ownedDelivered = (delivered: unknown, id: string): boolean =>
  isRecord(delivered) && Object.prototype.hasOwnProperty.call(delivered, id);

// The lane's key: the dedup's own match dimensions, one string.
const laneKeyOf = (watch: AdoptedWatch): string =>
  `${watch.session}|${watch.source}|${watch.repo}|${watch.ref}`;

export const twinDelivered = (
  state: KernelState,
  watch: AdoptedWatch,
  event: WatchEvent,
): boolean =>
  [...state.registry.values()].some((candidate) => {
    if (
      candidate.id === watch.id ||
      candidate.session !== watch.session ||
      candidate.source !== watch.source ||
      candidate.repo !== watch.repo ||
      candidate.ref !== watch.ref
    ) {
      return false;
    }
    if (ownedDelivered(candidate.delivered, event.id)) return true;
    const source = state.sources.find(
      (candidateSource) => candidateSource.id === candidate.source,
    );
    return source?.laneSpent?.(watch, event, candidate.delivered) === true;
  });

// The lane's settled record, consulted when the lane-mate that settled
// the event dissolved with its markers (the close's dissolve removes
// the twin's row mid-pass): the map holds the settled event's own id,
// and the source's laneSpent spans the second form off it exactly as it
// does off a lane-mate's delivered map.
export const laneSettledEvent = (
  state: KernelState,
  watch: AdoptedWatch,
  event: WatchEvent,
): boolean => {
  const settled = state.laneSettled.get(laneKeyOf(watch));
  if (!settled) return false;
  if (ownedDelivered(settled, event.id)) return true;
  const source = state.sources.find(
    (candidateSource) => candidateSource.id === watch.source,
  );
  return source?.laneSpent?.(watch, event, settled) === true;
};

// A committed settle records itself on the lane: the next watch of the
// lane to reach this event reads the record and stays silent.
export const recordLaneSettled = (
  state: KernelState,
  watch: AdoptedWatch,
  event: WatchEvent,
): void => {
  const key = laneKeyOf(watch);
  const settled = state.laneSettled.get(key) ?? {};
  settled[event.id] = true;
  state.laneSettled.set(key, settled);
};
