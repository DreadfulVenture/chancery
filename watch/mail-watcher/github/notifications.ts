// The github-notifications kind's poll, split from source.ts (whose
// file sat at the size gate's cap): the feed's pass and its
// baseline-pending split. The kind's full doc — what wakes, the
// all=true read, the never-marked thread, the register-time baseline —
// stays in source.ts's header, beside the other kinds' docs. This
// module holds the two functions the source class delegates to, over a
// deps object the class builds per pass (the reads, the debug, the
// pass-memo'd read one key per surface, and the delivered map's read).
//
// The wake's event and mail builders (notificationEventOf,
// reviewRequestMail, the reason the mail carries) live in events.ts.

import type {
  AdoptedWatch,
  RegisterRequest,
  WatchCursor,
  WatchEvent,
} from "../kernel/kernel.ts";
import type { GithubPassDeps } from "./reads.ts";
import {
  arrivedAfter,
  parseNotificationRows,
  type ParsedNotification,
} from "./parse.ts";
import { notificationEventOf, notificationMarkerOf } from "./events.ts";

// The notifications feed's register shape: the repo is the literal
// "github" and the ref names the one feed the kind reads — anything
// else is named as a bad request.
const GH_NOTIFICATIONS_REPO = "github";
const GH_NOTIFICATIONS_FEED = "notifications";

export const notificationsSeedOf = (
  req: RegisterRequest,
  ref: string,
): { kind: string; repo: string; ref: string } => {
  const repo = String(req.repo || "").trim();
  if (repo !== GH_NOTIFICATIONS_REPO) {
    throw new Error(
      `watcher_register: for kind github-notifications, repo must be "${GH_NOTIFICATIONS_REPO}" (got ${JSON.stringify(req.repo)})`,
    );
  }
  if (ref !== GH_NOTIFICATIONS_FEED) {
    throw new Error(
      `watcher_register: for kind github-notifications, ref must name the feed — "${GH_NOTIFICATIONS_FEED}" (got ${JSON.stringify(req.ref)})`,
    );
  }
  return { kind: "github-notifications", repo, ref };
};

// The notifications feed's pass: one /notifications read per pass,
// shared by every watch of this kind through the memo's key, and the
// rows the markers have not spent — a review request or a mention (the
// reason set the parser keeps).
export const notificationsPoll = async (
  deps: GithubPassDeps,
  watch: AdoptedWatch,
  cursor: WatchCursor,
): Promise<WatchEvent[] | null> => {
  const rows = parseNotificationRows(
    await deps.memoRead(`github notifications ${watch.repo}/${watch.ref}`, () =>
      deps.reads.notifications(),
    ),
  );
  if (rows === null) {
    deps.debug("notifications.unparsed", { id: watch.id, kind: watch.kind });
    return null;
  }
  if (cursor.baselinePending) {
    return notificationsSplit(rows, cursor.baselineAt);
  }
  return rows
    .filter((row) => !deps.isSpent(cursor, notificationMarkerOf(row)))
    .map(notificationEventOf);
};

// The baseline-pending pass's split at the register time: a review
// request or mention whose updated_at is past it arrived after the
// watch and wakes; the rest is the backlog, spent and waking nobody. A
// row with no parseable time is spent; a stamp with no register time
// never reaches this split — the kernel holds it before polling.
export const notificationsSplit = (
  rows: ParsedNotification[],
  baselineAt: number | null,
): WatchEvent[] => {
  return rows.map((row) => {
    const event = notificationEventOf(row);
    return arrivedAfter(row.updatedAt, baselineAt)
      ? event
      : { ...event, baseline: true };
  });
};
