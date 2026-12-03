// The pr_state entity (PRJ-406): one row per open pull request on a
// watched repo — the board the forgejo_state tool serves. The class
// owns the row's Forgejo-boundary zod schema and its read and write;
// the table's drizzle definition rides the schema module (schema.ts,
// the source the migration chain generates from), and the composer
// (projection.js) hands it the shared drizzle handle and owns the
// per-repo transaction around it.
//
// Invariants: a pure mirror — no derived judgments, no logic beyond
// mapping, no own-state beyond the rows Forgejo returned. The open set
// the walk proves upserts wholesale; the list's silence never deletes —
// a row the list did not name closes, leaves, or keeps only by the
// sweep's direct word from Forgejo for that specific PR (the
// operator's correction: an API race or a paging artifact must never
// cost a row). A closed row is final: its terminal state and timestamps
// are Forgejo's own verified word, and the sweep never re-sweeps it.
// Every write stamps syncedAt with the sync moment.
//
// The schema changes through the migration chain: a new column is
// generated into migrations/ (drizzle-kit, dev-time only) and applies
// at the daemon's open; the projection file grows additively — a new
// column is nullable or carries a default.

import { and, eq, lt } from "drizzle-orm/sql";
import { z } from "zod";

import { prState } from "./schema.ts";

// The wire shape, validated at the Forgejo boundary before it touches the
// entity. Loose (z.looseObject), so a future Forgejo field still loads; the
// fields a row needs before the mirror can name it are the strict ones.
// The PR's identity is `index`, with `number` accepted as the flavor some
// surfaces carry.
const ZPullRequest = z.looseObject({
  index: z.number().int().positive().optional(),
  number: z.number().int().positive().optional(),
  title: z.string(),
  state: z.string(),
  draft: z.boolean().optional(),
  head: z.looseObject({ sha: z.string(), ref: z.string().optional() }),
  base: z.looseObject({ ref: z.string(), sha: z.string().optional() }),
});

const identityOf = (row) => {
  const pr = row.index ?? row.number;
  return typeof pr === "number" && Number.isInteger(pr) && pr > 0 ? pr : null;
};

/**
 * The repo's PR list page, parsed. Returns null when the answer is not a
 * pull-request array at all, or when it is an array no row of which the
 * mirror can name — either way the read failed and the projection keeps
 * its rows. Returns the open rows (already mapped), the count of rows
 * left out, and every nameable row's identity — open PRs and closed
 * ones — for the walk's page-advance check.
 */
// An optional string field the mirror stores as nullable: a surface
// that names it carries it; anything else reads null.
const optionalSha = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

export function parsePullList(data) {
  if (!Array.isArray(data)) return null;
  let dropped = 0;
  const open = [];
  const seen = [];
  for (const raw of data) {
    const row = ZPullRequest.safeParse(raw);
    if (!row.success) {
      dropped += 1;
      continue;
    }
    const pr = identityOf(row.data);
    const state = row.data.state.trim();
    if (pr === null) {
      dropped += 1;
      continue;
    }
    seen.push(pr);
    if (state.toLowerCase() !== "open") continue;
    open.push({
      pr,
      headSha: row.data.head.sha,
      // The head's branch name, when Forgejo named one — the field the
      // dispatch's pr-reviews leg keys on to resolve the branch's open
      // pull request. Not an identity field: a surface that carries
      // only the sha still mirrors.
      headRef: optionalSha(row.data.head.ref),
      baseRef: row.data.base.ref,
      // The base sha the PR targets: the field the pr watch's base-move
      // wake rides (the poll compares the record's base against the
      // watch's own markers) and the field the board serves so the
      // dispatch leg sees what the PR sits on. Not an identity field:
      // a surface that carries only the ref still mirrors.
      baseSha: optionalSha(row.data.base.sha),
      title: row.data.title,
      // The stored spelling is normalized lowercase, so the sweep's
      // stale-state match is exact whatever the surface answered.
      state: state.toLowerCase(),
      draft: row.data.draft === true,
    });
  }
  // Every row dropped: a shape the mirror cannot name, not a board that
  // emptied. The read failed; the projection keeps its rows.
  if (data.length > 0 && open.length === 0 && dropped === data.length) {
    return null;
  }
  return { open, dropped, seen };
}

export class PrState {
  /** @param {{ db: ReturnType<typeof drizzle> }} deps — the shared drizzle handle over the projection file. */
  constructor({ db }) {
    this.db = db;
  }

  /**
   * The write: the repo's proven-complete open set in, wholesale; the
   * list's silence removes nothing. The sweep's verdicts — Forgejo's
   * own word per un-named PR — close a row in place (its terminal state
   * and timestamps), remove it when Forgejo has none, or refresh its
   * stamp when Forgejo still says open. Returns the reasons the apply
   * is incomplete; an empty list is a clean write.
   */
  apply({ repo, open, now, sweep }) {
    if (open === null) {
      return ["the open-pr list read failed; the repo keeps its rows"];
    }
    for (const row of open) this.applyOpen(repo, row, now);
    for (const verdict of sweep ?? []) this.applyVerdict(repo, verdict, now);
    return [];
  }

  // One open row in, wholesale: the fields the list read named, the
  // terminal timestamps reset (a re-opened PR's old close never rides).
  applyOpen(repo, row, now) {
    this.db
      .insert(prState)
      .values({
        repo,
        pr: row.pr,
        headSha: row.headSha,
        headRef: row.headRef,
        baseRef: row.baseRef,
        baseSha: row.baseSha,
        title: row.title,
        state: row.state,
        draft: row.draft,
        mergedAt: null,
        closedAt: null,
        syncedAt: now,
      })
      .onConflictDoUpdate({
        target: [prState.repo, prState.pr],
        set: {
          headSha: row.headSha,
          headRef: row.headRef,
          baseRef: row.baseRef,
          baseSha: row.baseSha,
          title: row.title,
          state: row.state,
          draft: row.draft,
          mergedAt: null,
          closedAt: null,
          syncedAt: now,
        },
      })
      .run();
  }

  // The sweep's verdicts: Forgejo's own word per un-named PR — a
  // terminal close in place carrying its timestamps, a gone row
  // removed, a still-open row freshly stamped.
  applyVerdict(repo, verdict, now) {
    if (verdict.how === "terminal") {
      this.db
        .insert(prState)
        .values({
          repo,
          pr: verdict.pr,
          headSha: verdict.sha,
          baseRef: "",
          baseSha: null,
          title: "",
          state: "closed",
          draft: false,
          mergedAt: verdict.mergedAt ?? null,
          closedAt: verdict.closedAt ?? null,
          syncedAt: now,
        })
        .onConflictDoUpdate({
          target: [prState.repo, prState.pr],
          set: {
            state: "closed",
            mergedAt: verdict.mergedAt ?? null,
            closedAt: verdict.closedAt ?? null,
            syncedAt: now,
          },
        })
        .run();
    } else if (verdict.how === "gone") {
      // Forgejo has no such PR: the row is a phantom's, and leaves.
      this.db
        .delete(prState)
        .where(and(eq(prState.repo, repo), eq(prState.pr, verdict.pr)))
        .run();
    } else if (verdict.how === "open") {
      // Forgejo still says open: the row keeps, freshly stamped.
      this.db
        .update(prState)
        .set({ syncedAt: now })
        .where(and(eq(prState.repo, repo), eq(prState.pr, verdict.pr)))
        .run();
    }
  }

  /**
   * The sweep's candidates: the repo's rows in the open state whose
   * syncedAt predates the pass's stamp — the rows the pass's open-PR
   * list did not name. A row already carrying a verified terminal state
   * is final and never re-swept.
   */
  staleOpen(repo, before) {
    return this.db
      .select()
      .from(prState)
      .where(
        and(
          eq(prState.repo, repo),
          eq(prState.state, "open"),
          lt(prState.syncedAt, before),
        ),
      )
      .all();
  }

  /**
   * The read: the entity's current rows, one repo's or every repo's,
   * each as stale as its syncedAt.
   */
  board(repo) {
    return this.db
      .select()
      .from(prState)
      .where(repo ? eq(prState.repo, repo) : undefined)
      .orderBy(prState.repo, prState.pr)
      .all();
  }
}
