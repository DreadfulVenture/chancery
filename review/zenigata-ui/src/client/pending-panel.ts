/**
 * The pending-reviews panel: what the deployment still owes zenigata a
 * verdict on, one row per pull request from the pending sweep's latest
 * pass (DV-620), each with its fire-or-skip state. The panel renders
 * what the pass carries — nothing more — and the pass's stamp rides the
 * fine print, because every row is as stale as it says.
 */

import { html, nothing, type TemplateResult } from "lit";
import type { PendingRow, PendingSweepSummary } from "../pending-data.js";
import type { PageData } from "../page-feed.js";
import { chip, stamped, type Renderable, type Tone } from "./format.js";
import { pullCell } from "./forge-link.js";
import { table, type Column } from "./table.js";

/**
 * The state cell: the fire-or-skip chip — fired is healthy, blocked and
 * pending wait, unreadable refuses — with the pass's why beside it when
 * the row carries one.
 */
const rowState = (row: PendingRow): Renderable => {
  const tone: Tone =
    row.status === "fired"
      ? "ok"
      : row.status === "unreadable"
        ? "bad"
        : "warn";
  return html`${chip(row.status, tone)}${row.detail === undefined
    ? nothing
    : html`<span class="muted small">${row.detail}</span>`}`;
};

/**
 * The requester cell: the logins the request names. An unanswered
 * request the forge named no login for reads unnamed, not blank.
 */
const requesterCell = (row: PendingRow): Renderable =>
  row.requestedBy.length === 0
    ? html`<span class="muted">unnamed</span>`
    : html`${row.requestedBy.join(", ")}`;

const pendingTable = (
  page: PageData,
  summary: PendingSweepSummary,
): TemplateResult => {
  const now = Date.parse(page.renderedAt);
  const columns: Array<Column<PendingRow>> = [
    {
      label: "pull request",
      cell: (row) => pullCell(row.repo, row.pr, page.forgeUrl),
    },
    { label: "state", cell: rowState },
    { label: "requester", cell: requesterCell },
    {
      label: "submitted",
      cell: (row) =>
        row.submittedAt === undefined
          ? html`<span class="muted">—</span>`
          : stamped(row.submittedAt, now),
    },
  ];
  // The row's identity is the request it stands for: stable while it
  // stays unanswered, so a re-render never hands a swap's DOM state to
  // a different request.
  return table(columns, summary.rows, (row) => row.requestRowId);
};

/**
 * The fine print's tail: how much the pass walked and what refused, one
 * string so the line reads as one fact however it wraps.
 */
const passTail = (summary: PendingSweepSummary): string =>
  summary.failures === 0
    ? `${summary.repos} repos walked`
    : `${summary.repos} repos walked · ${summary.failures} refused`;

export const pendingPanel = (page: PageData): TemplateResult => {
  const summary = page.pendingReviews;
  return html`
    <section class="panel">
      <h2>Pending reviews</h2>
      ${summary === null
        ? html`<p class="empty">No sweep pass has reported yet.</p>`
        : html`${summary.rows.length === 0
              ? html`<p class="empty">Nothing pending.</p>`
              : pendingTable(page, summary)}
            <p class="fine">
              sweep pass
              ${stamped(summary.syncedAt, Date.parse(page.renderedAt))} ·
              ${passTail(summary)}
            </p>`}
    </section>
  `;
};
