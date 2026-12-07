// The event_buffer entity (the probe slice, 2026-12-07): one row per
// event an agent's watcher_emit delivered, the always-sink — the
// ingest arm appends before any sink runs, so the row is the once-record
// whatever the sinks' outcomes were. The class owns the buffer's read
// and write; the table's drizzle definition rides the schema module
// (schema.ts, the source the migration chain generates from), and the
// composer (projection.js) hands it the shared drizzle handle.
//
// Deliberately cheap (the operator's probe ruling: rearchitect on what
// we learn): append-only and unbounded — no retention machinery, the
// projection's other tables do no time-aging either. The subject
// columns are nullable; their requiredness is per type, enforced at
// the ingest arm, not here. The recent read is the route's raw answer,
// newest first.
import { and, desc, eq } from "drizzle-orm/sql";

import { eventBuffer } from "./schema.ts";

export class EventBuffer {
  /** @param {{ db: ReturnType<typeof drizzle> }} deps — the shared drizzle handle over the projection file. */
  constructor({ db }) {
    this.db = db;
  }

  /**
   * One emitted event in. The caller (the daemon's ingest arm) has
   * validated the shape and minted the id; this only writes.
   */
  append(row) {
    this.db.insert(eventBuffer).values(row).run();
  }

  /**
   * The read: the buffer's rows, newest first, one repo's or every
   * repo's, one emitter's or every emitter's, at most `limit` rows.
   */
  recent({ repo, session, limit }) {
    const filters = [
      repo ? eq(eventBuffer.repo, repo) : undefined,
      session ? eq(eventBuffer.emitter, session) : undefined,
    ].filter((filter) => filter !== undefined);
    return this.db
      .select()
      .from(eventBuffer)
      .where(filters.length ? and(...filters) : undefined)
      .orderBy(desc(eventBuffer.emittedAt), desc(eventBuffer.id))
      .limit(limit)
      .all();
  }
}
