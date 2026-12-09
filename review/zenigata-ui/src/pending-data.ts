/**
 * The pending-reviews domain's wire types: the pending sweep's latest
 * pass (DV-620) — what the deployment still owes zenigata a verdict on,
 * row per pull request, as stale as the pass's syncedAt says. Null
 * before the first pass reports.
 */

export interface PendingRow {
  repo: string;
  pr: number;
  /** The requester logins the unanswered request names. */
  requestedBy: string[];
  /** The request's row id, stable while it stays unanswered. */
  requestRowId: string;
  /** When the request was made, when the forge named it. */
  submittedAt?: string;
  /**
   * fired — the pass triggered the run; blocked — the journal shows the
   * bot already heard this generation; pending — known pending but not
   * fired (the pass's cap, or no comparable submission stamp); unreadable
   * — the classification read refused and answers nothing.
   */
  status: "fired" | "blocked" | "pending" | "unreadable";
  /** Why the row stands blocked, pending, or unreadable. */
  detail?: string;
}

export interface PendingSweepSummary {
  /** The pass's clock stamp — every row is as stale as this says. */
  syncedAt: string;
  /** The repos the pass walked. */
  repos: number;
  /** Repos or reads that refused; the log names each. */
  failures: number;
  rows: PendingRow[];
}
