// The repo watch's poll pass (DV-796): one open-PR list walk per
// registered repo watch per pass — the same walk budget and end-proof
// the projection's board sync reads with — and the sightings diffed
// against the delivered markers. One wake per newly opened PR on the
// repo, one per new head sha on an open PR; the PRs the repo already
// carries at register are the spent backlog (the register-time baseline
// below). The pass memoizes its list pages, so the projection's board
// walk after the wakes reads them without a second request.
//
// The dedup is the delivered markers, one id per (repo, PR, head sha):
// `pr-open` for a PR's first sighting under the watch, `pr-head` for a
// sha change on a PR the watch already knows. The open marker is
// sha-encoded, so it covers the head sha the PR carried at its first
// sighting — a PR that opens and is pushed between two looks wakes once
// as an open, naming the sha it opened with, and the push leg starts
// from the next sighting. A sha the watch has already carried never
// wakes again, so a head that returns to a sha seen several sightings
// ago stays silent (the same content-derived limitation the webhook
// families' dedupe ids carry): the intermediate sha's wake is the push
// the session learns about. A PR closed and reopened with an unchanged
// head is likewise silent; a reopen whose head moved wakes as a push —
// the diff routes by the markers the watch already carries, and the
// old markers say the PR is known. Draft PRs are open PRs here: they
// wake like any other. Closes are not this watch's lane — the pr watch
// carries the lifecycle, and the open-PR list's silence simply stops
// the sightings; a PR that opens and closes inside one pass interval
// is never in a list the walk reads, and is never reported.

import type {
  AdoptedWatch,
  Debug,
  PassContext,
  WatchCursor,
  WatchEvent,
  WatchRowSeed,
} from "../kernel/kernel.ts";
import { RegisterRefusalError } from "../kernel/kernel.ts";
import { PRS_PER_READ, PR_LIST_PAGES } from "./projection/sync.ts";
import { parseOpenPrRows, type OpenPrRow } from "./parse.ts";
import { ownSpent } from "./drain.ts";
import { PR_OPEN_TYPE, PR_HEAD_TYPE } from "./mail.ts";
import type { ForgejoReads } from "./reads.ts";

// The sightings' marker ids: the delivered markers are the dedup store.
// The trailing colon in the prefix keeps a prefix for PR 7 from
// matching PR 77's markers, the same care runDedupePrefix takes.
export const openMarkerOf = (
  repo: string,
  pr: number | string,
  sha: string,
): string => `pr-open:${repo}:${pr}:${sha}`;

export const headMarkerOf = (
  repo: string,
  pr: number | string,
  sha: string,
): string => `pr-head:${repo}:${pr}:${sha}`;

// Every marker id a sighting of this PR could carry, both families.
const indexPrefixesOf = (repo: string, pr: number | string): string[] => [
  `pr-open:${repo}:${pr}:`,
  `pr-head:${repo}:${pr}:`,
];

const hasMarkerForIndex = (
  delivered: Record<string, boolean>,
  repo: string,
  pr: number,
): boolean =>
  indexPrefixesOf(repo, pr).some((prefix) =>
    Object.keys(delivered).some(
      (key) => key.startsWith(prefix) && Object.hasOwn(delivered, key),
    ),
  );

// The before-value a push wake mails: the head sha the watch last
// accounted this PR as carrying. The row's heads map is the record the
// annotate hook keeps current — every wake mark writes it in the same
// stamp patch as its marker, so the map and the markers cannot drift —
// and before the first wake touches a PR the watch met at register, the
// map is empty and the delivered markers answer: the baseline spent
// this PR's first sighting, and its marker's own id encodes the sha.
// Several markers without a map cannot happen, and an ambiguous read
// rides without its before-value rather than guessing one.
const prevShaOf = (
  watch: AdoptedWatch,
  repo: string,
  row: OpenPrRow,
): string | null => {
  const carried = watch.heads?.[String(row.pr)];
  if (typeof carried === "string" && carried && carried !== row.headSha) {
    return carried;
  }
  const seen = indexPrefixesOf(repo, row.pr)
    .flatMap((prefix) =>
      Object.keys(watch.delivered)
        .filter(
          (key) =>
            Object.hasOwn(watch.delivered, key) && key.startsWith(prefix),
        )
        .map((key) => key.slice(prefix.length)),
    )
    .filter((sha) => sha !== row.headSha);
  return seen.length === 1 ? seen[0] : null;
};

// The events the poll answers, laid onto the privacy contract — the
// PR's number, the head sha, and the url; no free-text field.
const openEventOf = (repo: string, row: OpenPrRow): WatchEvent => ({
  id: openMarkerOf(repo, row.pr, row.headSha),
  type: PR_OPEN_TYPE,
  fields: [
    { kind: "id", name: "pr", value: String(row.pr) },
    { kind: "ref", name: "sha", value: row.headSha },
    ...(row.url ? [{ kind: "url", name: "pr-url", value: row.url }] : []),
  ],
});

const headEventOf = (
  repo: string,
  row: OpenPrRow,
  prevSha: string | null,
): WatchEvent => ({
  id: headMarkerOf(repo, row.pr, row.headSha),
  type: PR_HEAD_TYPE,
  fields: [
    { kind: "id", name: "pr", value: String(row.pr) },
    { kind: "ref", name: "sha", value: row.headSha },
    ...(prevSha ? [{ kind: "ref", name: "prev-sha", value: prevSha }] : []),
    ...(row.url ? [{ kind: "url", name: "pr-url", value: row.url }] : []),
  ],
});

// The open-PR list walk: pages until Forgejo's empty page, the same
// budget and end-proof the projection's board walk runs (the constants
// are the projection's own, shared here). A page that cannot read, an
// answer that does not parse, or a list that runs past the page cap
// refuses the walk — the caller skips its pass or refuses its register;
// an unread list never reads as an empty board, and a partial one never
// wakes as the whole truth. The cap is a budget fact, not a transient:
// a repo whose open set fits only when the walk is over — ten pages
// leave no empty page — refuses every pass, and `onCap` is the caller's
// word to make that refusal observable (the poll journals it once per
// watch). A pager that never advances burns its pages and refuses at
// the same cap — the page bound is the walk's own guard, so no stall
// check sits beside the per-PR dedupe: a list that shifted under the
// walk (a push reorders the open set) may repeat every row it already
// named, and the shift is exactly what the dedupe keeps honest.
// The walk's recency merge: the fresher row stands, the stale one is
// dropped. Recency is the row's updated_at when the surface names one;
// rows without one (and ties) keep the later page's word.
const keepFresher = (
  seen: Map<number, { row: OpenPrRow; updated: number }>,
  row: OpenPrRow,
): void => {
  const updated = row.updatedAt === undefined ? NaN : Date.parse(row.updatedAt);
  const prior = seen.get(row.pr);
  const fresher =
    prior === undefined ||
    // Both rows undated: the later page's word stands.
    (!Number.isFinite(updated) && !Number.isFinite(prior.updated)) ||
    // A dated row beats an undated one; two dated rows go by time, a
    // tie to the later page.
    (Number.isFinite(updated) &&
      (!Number.isFinite(prior.updated) || updated >= prior.updated));
  if (fresher) seen.set(row.pr, { row, updated });
};

const walkOpenPrRows = async (
  readPage: (page: number) => Promise<unknown>,
  debug?: Debug,
  onCap?: () => void,
): Promise<OpenPrRow[] | null> => {
  // The walk's own dedupe, per PR: a mid-walk push moves the PR to a
  // page the walk has not read yet, so the same PR can ride two pages —
  // the fresher row stands, the stale one is dropped. Recency is the
  // row's updated_at when the surface names one; rows without one (and
  // ties) keep the later page's word.
  const seen = new Map<number, { row: OpenPrRow; updated: number }>();
  for (let page = 1; page <= PR_LIST_PAGES; page += 1) {
    let data;
    try {
      data = await readPage(page);
    } catch (error) {
      // A 404 is the forge's "no such row": terminal, rethrown for the
      // caller's own word — the poll skips its pass saying so, and the
      // register refuses named. Every other failure is this pass's
      // unread page.
      if ((error as { status?: number } | null)?.status === 404) throw error;
      debug?.("repo.prs.unread", { page, error: String(error) });
      return null;
    }
    const parsed = parseOpenPrRows(data);
    if (parsed === null) {
      debug?.("repo.prs.unparsed", { page });
      return null;
    }
    for (const row of parsed) {
      keepFresher(seen, row);
    }
    // The empty page: the list's own end, whatever the page size.
    if ((data as unknown[]).length === 0) {
      return [...seen.values()].map((kept) => kept.row);
    }
  }
  debug?.("repo.prs.capped", { pages: PR_LIST_PAGES });
  onCap?.();
  return null;
};

// The poll's page read: the memo hit, else the read — the projection's
// board walk after the wakes shares the same pages this pass read (the
// key the two readers agree on, per repo and page).
const memoPageRead =
  (
    host: { reads: ForgejoReads },
    watch: AdoptedWatch,
    pass: PassContext,
    owner: string,
    repo: string,
  ) =>
  async (page: number): Promise<unknown> => {
    const key = `prList ${watch.repo} ${page}`;
    if (!pass.memo.has(key)) {
      pass.memo.set(
        key,
        await host.reads.prListPage(owner, repo, page, PRS_PER_READ),
      );
    }
    return pass.memo.get(key);
  };

// The poll read, the class's repo branch: the walk, then the diff.
export const repoPollOf = async (
  host: {
    debug: Debug;
    reads: ForgejoReads;
    /** The cap's once-per-watch word (the walk's onCap). */
    journalCap?: () => void;
  },
  watch: AdoptedWatch,
  cursor: WatchCursor,
  pass: PassContext,
  owner: string,
  repo: string,
): Promise<WatchEvent[] | null> => {
  let rows: OpenPrRow[] | null;
  try {
    rows = await walkOpenPrRows(
      memoPageRead(host, watch, pass, owner, repo),
      host.debug,
      host.journalCap,
    );
  } catch (error) {
    // The repo itself answered "no such row": the pass skips saying so,
    // and the next pass asks again — the watch is never dissolved by a
    // read; forgetting is the session's own word.
    host.debug("repo.prs.absent", { id: watch.id, error: String(error) });
    return null;
  }
  if (rows === null) return null;
  if (cursor.baselinePending) return pendingSightings(watch, cursor, rows);
  return diffSightings(watch, cursor, rows);
};

// The pending pass's split, at the register time the way the reviews
// family's pending pass splits: a PR created after the register arrived
// after the watch and wakes, the rest is the backlog, spent and waking
// nobody — a PR opened in the one-pass window between a failed register
// read and the first readable pass is the out-of-lane open this watch
// exists to catch. A PR without a created_at that parses has no honest
// split point and is spent. The created time is Forgejo's clock and the
// register time the host's, so a PR created within the clock skew can
// land on either side. A row with no register time never reaches this
// split: the kernel holds such a row before polling.
const pendingSightings = (
  watch: AdoptedWatch,
  cursor: WatchCursor,
  rows: OpenPrRow[],
): WatchEvent[] =>
  rows.map((row) => {
    const created =
      row.createdAt === undefined ? NaN : Date.parse(row.createdAt);
    const event = openEventOf(watch.repo, row);
    return cursor.baselineAt !== null &&
      Number.isFinite(created) &&
      created > cursor.baselineAt
      ? event
      : { ...event, baseline: true };
  });

// The sightings' diff: each open row's markers against the delivered
// map — the open leg first (a PR the watch has never met wakes once as
// an open, naming the head sha it opened with), the push leg for a sha
// change on a PR it already knows. A sighting either marker spent is
// silent; a sha the watch has already carried never wakes again.
const diffSightings = (
  watch: AdoptedWatch,
  cursor: WatchCursor,
  rows: OpenPrRow[],
): WatchEvent[] => {
  const events: WatchEvent[] = [];
  for (const row of rows) {
    const openSpent = ownSpent(
      cursor,
      openMarkerOf(watch.repo, row.pr, row.headSha),
    );
    const headSpent = ownSpent(
      cursor,
      headMarkerOf(watch.repo, row.pr, row.headSha),
    );
    if (openSpent || headSpent) continue;
    if (hasMarkerForIndex(cursor.delivered, watch.repo, row.pr)) {
      events.push(
        headEventOf(watch.repo, row, prevShaOf(watch, watch.repo, row)),
      );
    } else {
      events.push(openEventOf(watch.repo, row));
    }
  }
  return events;
};

// The register-time baseline (the backlog rule): the open PRs the repo
// already carries are spent at creation — their first-sighting markers,
// one per PR — so a new repo watch wakes on PRs that open after it and
// on pushes after it, never on the board it registered against. The
// walk is the same one the poll reads with. A 404 is not an unread
// page: the repo is absent on the configured forge host, and no pending
// row could ever read it, so the register refuses named. Every other
// failure rides the pending row, and the first poll pass spends its
// walk instead — the backlog never wakes, whatever the timing. (The
// kind guard and the unread-to-pending mapping are the base class's
// baseline template.)
export const repoBaselineOf = async (
  reads: ForgejoReads,
  seed: WatchRowSeed,
): Promise<Record<string, boolean> | null> => {
  const [owner, repo] = seed.repo.split("/");
  try {
    const rows = await walkOpenPrRows((page) =>
      reads.prListPage(owner, repo, page, PRS_PER_READ),
    );
    if (rows === null) return null;
    const spent: Record<string, boolean> = {};
    for (const row of rows) {
      spent[openMarkerOf(seed.repo, row.pr, row.headSha)] = true;
    }
    return spent;
  } catch (error) {
    if ((error as { status?: number } | null)?.status === 404) {
      throw new RegisterRefusalError(
        `watcher_register: ${seed.kind} ${seed.repo} — the register read answered HTTP 404: the repository is absent on the configured forge host — it does not exist, or the token cannot see it. No watch was registered.`,
      );
    }
    throw error;
  }
};
