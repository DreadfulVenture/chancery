// PRJ-393: the manifest surface — facts stored as rows, read as a
// rendered view. A hand-edited manifest or plan file rots once it grows:
// exact-match edits miss on reflowed tables, one repair clobbers a row
// header, and the maintenance path degrades into grep -n / sed
// line-number surgery. The module's answer is the shape the report ledger
// already uses: rows in ctx.storage under manifest/<owner-session-id>/,
// each row written whole (upsert by its storage key, never diff-patched),
// and a view composed from storage at every read. No in-memory state can
// go stale; two activations share the view through the kv the way they
// share the report ledger; and no new background loop exists — nothing
// delivers on its own, the surface is read-when-read.
//
// A row: { id, key, fact, owner, at, supersedes? }. `key` is a stable
// label for the slice or subject the fact tracks, `fact` is one sentence
// of what is true now, `owner` is the calling session, and `supersedes`
// names a stored row id whose fact must then never render as current —
// the fold is honored wherever the named row lives, so a wrong fact can
// be retired across namespaces without anyone editing a file. Storage
// keys are manifest/<owner>/<encoded key>/<row id>, one owner's prefix
// scan is exactly its namespace, and drops stay inside the caller's own
// prefix.
//
// A read consumes nothing, so the read reaches everything: the view
// renders whole in one call, and the manifest's scans walk to
// exhaustion — the page cap bounds the loop (raised to 10,000 pages,
// five million rows, far past real usage), it never stops one, and a
// host that keeps serving cursors past the bound fails the call with a
// named error rather than acting on a partial row set (PRJ-393 review
// 225: a truncated read would drop superseding rows beyond the cursor
// and republish the facts they retired; and since manifest rows are
// never pruned, the report walk's 20-page cap was a destination, not a
// safety valve). Drops that
// remove a superseding row preserve its link first: the link is
// rewritten as a tombstone row (an empty-fact row under the caller's
// namespace, same key) before the removal, because removing the link
// alone would republish the retired fact — possibly one another session
// retired precisely because it was wrong — as current in the shared
// view. The view folds from every row's link the same way, so a
// tombstone needs no special treatment there; and tombstone-first
// ordering means any failure past the rewrite leaves the retired fact
// still retired.
//
// A fact is one sentence on one line, and so is a key: an interior
// newline is refused at validation, because the view renders one line
// per fact and a newline inside a fact or key would forge lines —
// attribution and all.

import type { DebugLog } from "./debug.ts";
import { scanEveryRow } from "./scan.ts";
import type {
  HostContext,
  ManifestRow,
  ToolContext,
  ToolDefinition,
} from "./types.ts";
import { asRow } from "./types.ts";

export const MANIFEST_PREFIX = "manifest/";
export const MANIFEST_KEY_MAX = 200;
export const MANIFEST_FACT_MAX = 500;

// A row id is unique per write. The base36 time prefix keeps ids sorted
// roughly chronologically; rows minted within the same millisecond
// carry a process-wide monotonic sequence, zero-padded so the view's
// same-`at` tie-break (id comparison) orders them by true write order
// instead of by a random suffix. The sequence rides Symbol.for like the
// delivery claims: every plugin activation runs in the host's one JS
// realm, re-imports included, so re-evaluating this module does not
// reset it. A host restart can only reuse a prefix it has already
// moved past, and the random suffix keeps even that collision-free in
// practice.
const MANIFEST_SEQ = Symbol.for("chancery.director.manifest-seq");
const manifestRowID = (): string => {
  const host = globalThis as Record<symbol, number | undefined>;
  const seq = (host[MANIFEST_SEQ] = (host[MANIFEST_SEQ] ?? 0) + 1);
  return `man-${Date.now().toString(36)}-${String(seq).padStart(10, "0")}-${Math.random().toString(36).slice(2, 8)}`;
};

export function decodeManifestRow(entry: {
  value: unknown;
}): ManifestRow | null {
  const row = entry.value;
  if (typeof row !== "object" || row === null) return null;
  const record = row as Record<string, unknown>;
  return typeof record.id === "string" &&
    typeof record.key === "string" &&
    typeof record.fact === "string" &&
    typeof record.owner === "string" &&
    typeof record.at === "number"
    ? (record as ManifestRow)
    : null;
}

// The composed view: tombstones never render and never hold a key slot
// (they carry no fact — only manifest_drop writes an empty-fact row, a
// write refuses one); their supersedes link joins the fold set like any
// other. Superseded rows fold next — a row named by any supersedes never
// renders, however new it is — then the newest surviving fact per key
// wins, and rows render newest first. Ties on `at` fall to the greater
// row id, whose monotonic middle segment orders same-millisecond writes
// by write order.
export function composeManifest(rows: ManifestRow[]): {
  rendered: ManifestRow[];
  folded: number;
} {
  const superseded = new Set<string>();
  for (const row of rows) if (row.supersedes) superseded.add(row.supersedes);
  const factRows = rows.filter((row) => row.fact !== "");
  const current = factRows.filter((row) => !superseded.has(row.id));
  const newestByKey = new Map();
  for (const row of current) {
    const held = newestByKey.get(row.key);
    if (!held || row.at > held.at || (row.at === held.at && row.id > held.id)) {
      newestByKey.set(row.key, row);
    }
  }
  const rendered = [...newestByKey.values()].sort(
    (a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
  );
  return { rendered, folded: factRows.length - current.length };
}

// The write's input, validated: a single-line key within the cap, a
// single-line fact within the cap, and an optional supersedes row id.
// Every refusal names the field and the why.
function validatedWrite(raw: unknown): {
  key: string;
  fact: string;
  supersedes?: string;
} {
  const row = asRow(raw);
  const key = String(row.key ?? "").trim();
  if (!key) throw new Error("manifest_write: key is required");
  if (/\r|\n/.test(key))
    throw new Error(
      "manifest_write: key must be a single line — an interior newline would forge lines in the rendered view",
    );
  if (key.length > MANIFEST_KEY_MAX)
    throw new Error(
      `manifest_write: key is ${key.length} characters, over the ${MANIFEST_KEY_MAX} cap — use a short stable label`,
    );
  const fact = String(row.fact ?? "").trim();
  if (!fact) throw new Error("manifest_write: fact is required");
  if (/\r|\n/.test(fact))
    throw new Error(
      "manifest_write: fact must be a single line — an interior newline would forge lines in the rendered view, so rewrite the fact into one line",
    );
  if (fact.length > MANIFEST_FACT_MAX)
    throw new Error(
      `manifest_write: fact is ${fact.length} characters, over the ${MANIFEST_FACT_MAX} cap — a fact is one sentence`,
    );
  const supersedes =
    row.supersedes === undefined || row.supersedes === null
      ? undefined
      : String(row.supersedes).trim();
  return { key, fact, supersedes };
}

// The named row must exist before it can be superseded: a typo'd
// reference would otherwise leave both rows rendering as current.
// The fold is honored across namespaces, so the lookup is too —
// and it must see every row (PRJ-393 review 225): a lookup past a
// truncation stop would refuse a valid supersedes.
async function assertStoredRow(
  ctx: HostContext,
  supersedes: string,
): Promise<void> {
  const scan = await scanEveryRow(ctx.storage, MANIFEST_PREFIX);
  const known = scan.some(
    (entry) => decodeManifestRow(entry)?.id === supersedes,
  );
  if (!known)
    throw new Error(
      `manifest_write: supersedes names no stored row "${supersedes}"`,
    );
}

const manifestWriteSchema = {
  type: "object",
  properties: {
    key: {
      type: "string",
      description:
        "Stable label for the slice or subject this fact tracks (e.g. the slice name). Writing again under the same key is how a fact is updated: the view renders only the newest row per key.",
    },
    fact: {
      type: "string",
      description:
        "One sentence of fact — what is true now, never a change narrative or a diff note. Written whole; never patched later.",
    },
    supersedes: {
      type: "string",
      description:
        "Optional row id this fact replaces. The named row must already be stored, and its fact then never renders as current.",
    },
  },
  required: ["key", "fact"],
  additionalProperties: false,
};

function makeManifestWriteTool(
  ctx: HostContext,
  debug: DebugLog,
): ToolDefinition {
  return {
    name: "manifest_write",
    description: `Write one fact into the manifest surface: a row {id, key, fact, owner, at, supersedes?} stored whole under this session's own namespace. \`key\` is a stable label for the slice or subject the fact tracks; \`fact\` is one sentence of what is true now. Writing again under the same key updates it — the view renders only the newest row per key — and \`supersedes\` (a stored row id) retires an older fact explicitly, wherever its row lives. Use this for state that keeps needing line math in a file: facts live here, and files are exports of manifest_read's view, never the source of truth. Nothing delivers on its own; the surface is read-when-read.`,
    input: manifestWriteSchema,
    output: { type: "object", additionalProperties: true },
    execute: async (raw, context: ToolContext | undefined) => {
      const owner = context?.sessionID;
      if (!owner)
        throw new Error("manifest_write: tool context carried no session id");
      const input = asRow(raw);
      const { key, fact, supersedes } = validatedWrite(input);
      if (supersedes !== undefined) {
        if (!supersedes)
          throw new Error(
            "manifest_write: supersedes, when given, must be a row id",
          );
        await assertStoredRow(ctx, supersedes);
      }
      const row = {
        id: manifestRowID(),
        key,
        fact,
        owner,
        at: Date.now(),
        ...(supersedes !== undefined ? { supersedes } : {}),
      };
      // Whole-row upsert: the row is stored complete under its own key and
      // is never diff-patched afterwards.
      await ctx.storage.set(
        `${MANIFEST_PREFIX}${owner}/${encodeURIComponent(key)}/${row.id}`,
        row,
      );
      debug("manifest.written", { row: row.id, owner, key });
      const reply = {
        ok: true,
        id: row.id,
        key,
        owner,
        at: new Date(row.at).toISOString(),
        ...(supersedes !== undefined ? { supersedes } : {}),
      };
      return { content: JSON.stringify(reply), output: reply };
    },
  };
}

// PRJ-393 review 211: a read consumes nothing, so the read reaches
// everything. manifest_read takes no arguments and renders the whole
// composed view — the current-fact count is the number of keys agents
// created, small by construction, and any cap here would be a hard
// ceiling the header's "call again" advice could not lift. Review 225
// completes the invariant: the scan behind the composition walks every
// stored row, so a retirement is never lost to a truncation stop.
function makeManifestReadTool(ctx: HostContext): ToolDefinition {
  return {
    name: "manifest_read",
    description: `Read the composed manifest view: every current fact — the newest per key, with superseded rows folded out (a count line states how many) — composed from storage at call time. No cached view exists, two sessions or two activations of one host see the same view through the shared store, and the view renders whole in one call: a read consumes nothing, so nothing is unreachable and there is nothing to page. The scan walks every stored row before composing, so a retirement is never lost to a truncation stop; a scan that cannot exhaust fails the read with a named error instead of composing from a partial set.`,
    input: { type: "object", properties: {}, additionalProperties: false },
    output: { type: "object", additionalProperties: true },
    execute: async (raw, context: ToolContext | undefined) => {
      const caller = context?.sessionID;
      if (!caller)
        throw new Error("manifest_read: tool context carried no session id");
      if (
        raw !== undefined &&
        raw !== null &&
        typeof raw === "object" &&
        ("limit" in raw || "maxChars" in raw)
      )
        throw new Error(
          "manifest_read: takes no arguments — the view renders whole, there is nothing to cap or page",
        );
      // Compose from storage every time, and from every row (PRJ-393
      // review 225): the fold set is computed over all rows that exist,
      // every time — a truncated scan would silently resurrect a retired
      // fact whose superseding row sits beyond the cursor.
      const scan = await scanEveryRow(ctx.storage, MANIFEST_PREFIX);
      const rows: ManifestRow[] = [];
      for (const entry of scan) {
        const row = decodeManifestRow(entry);
        if (row) rows.push(row);
      }
      const { rendered, folded } = composeManifest(rows);
      const header =
        `manifest: ${rendered.length} fact${rendered.length === 1 ? "" : "s"}` +
        ` (${folded} superseded row${folded === 1 ? "" : "s"} folded)`;
      const view = [
        header,
        ...rendered.map(
          (row) =>
            `${row.key}: ${row.fact} (owner ${row.owner}, ${new Date(row.at).toISOString()}, row ${row.id}${row.supersedes ? `, supersedes ${row.supersedes}` : ""})`,
        ),
      ].join("\n");
      const reply = {
        ok: true,
        view,
        facts: rendered.length,
        folded,
      };
      return { content: JSON.stringify(reply), output: reply };
    },
  };
}

// The matches a drop removes, from the owner's own prefix only. The walk
// must exhaust (PRJ-393 review 225): a truncated drop would leave rows
// silently behind and understate what it dropped.
async function dropMatches(
  ctx: HostContext,
  owner: string,
  key: string | undefined,
  id: string | undefined,
): Promise<Array<{ key: string; row: ManifestRow }>> {
  const scan = await scanEveryRow(ctx.storage, `${MANIFEST_PREFIX}${owner}/`);
  const matches: Array<{ key: string; row: ManifestRow }> = [];
  for (const entry of scan) {
    const row = decodeManifestRow(entry);
    if (row && (key !== undefined ? row.key === key : row.id === id))
      matches.push({ key: entry.key, row });
  }
  return matches;
}

// Tombstones before removals: a superseding row carries the link
// that keeps its retired victim out of the view, so removing the
// row alone would republish the victim — possibly a fact another
// session retired precisely because it was wrong. Each removed
// row's link is rewritten first as a tombstone (an empty-fact row
// under this caller's namespace, same key, so a later drop of that
// key finds and rewrites it in turn); any failure past this point
// leaves the retired fact still retired, never resurrected. The
// view folds from every row's link the same way, so a tombstone
// needs no special treatment there.
async function writeTombstones(
  ctx: HostContext,
  owner: string,
  matches: Array<{ row: ManifestRow }>,
): Promise<ManifestRow[]> {
  const tombstones: ManifestRow[] = [];
  for (const { row } of matches) {
    if (!row.supersedes) continue;
    const marker = {
      id: manifestRowID(),
      key: row.key,
      fact: "",
      owner,
      at: Date.now(),
      supersedes: row.supersedes,
    };
    await ctx.storage.set(
      `${MANIFEST_PREFIX}${owner}/${encodeURIComponent(marker.key)}/${marker.id}`,
      marker,
    );
    tombstones.push(marker);
  }
  return tombstones;
}

const manifestDropSchema = {
  type: "object",
  properties: {
    key: {
      type: "string",
      description:
        "Drop every row under this key in your own manifest namespace — the current fact and its history.",
    },
    id: {
      type: "string",
      description:
        "Drop the one row with this row id in your own manifest namespace.",
    },
  },
  additionalProperties: false,
};

// The drop's target, validated: exactly one of key or id, non-empty
// when given.
function dropTarget(raw: unknown): { key?: string; id?: string } {
  const row = asRow(raw);
  const key = row.key === undefined ? undefined : String(row.key).trim();
  const id = row.id === undefined ? undefined : String(row.id).trim();
  if ((key === undefined) === (id === undefined))
    throw new Error("manifest_drop: give exactly one of key or id");
  if (key !== undefined && !key)
    throw new Error("manifest_drop: key, when given, must be non-empty");
  if (id !== undefined && !id)
    throw new Error("manifest_drop: id, when given, must be non-empty");
  return { key, id };
}

function makeManifestDropTool(
  ctx: HostContext,
  debug: DebugLog,
): ToolDefinition {
  return {
    name: "manifest_drop",
    description: `Drop rows from your own manifest namespace only, by \`key\` (every row tracking that label, history included) or by \`id\` (one row) — exactly one of the two. Rows under other sessions' namespaces are invisible to this tool and stay untouched; a drop that matches nothing reports dropped: 0. A dropped row that carried a supersedes link is not lost with it: before the removal, the link is rewritten as a tombstone row (an empty-fact row under your namespace carrying the link), so the fact that link retired never republishes itself as current — the result names what happened to it (keptFolded). Prefer \`manifest_write\` with \`supersedes\` to retire a fact anyone can still see: a drop only clears your own namespace.`,
    input: manifestDropSchema,
    output: { type: "object", additionalProperties: true },
    execute: async (raw, context: ToolContext | undefined) => {
      const owner = context?.sessionID;
      if (!owner)
        throw new Error("manifest_drop: tool context carried no session id");
      const { key, id } = dropTarget(raw);
      // One owner's prefix scan is exactly one namespace: rows under other
      // sessions' prefixes are never seen, let alone removed.
      const matches = await dropMatches(ctx, owner, key, id);
      const tombstones = await writeTombstones(ctx, owner, matches);
      for (const { key: storageKey } of matches)
        await ctx.storage.remove(storageKey);
      const keptFolded = [...new Set(tombstones.map((t) => t.supersedes))];
      debug("manifest.dropped", {
        owner,
        dropped: matches.length,
        tombstones: tombstones.length,
      });
      const reply = {
        ok: true,
        dropped: matches.length,
        ...(tombstones.length
          ? {
              tombstones: tombstones.length,
              keptFolded,
              note: `${tombstones.length} supersedes link${tombstones.length === 1 ? "" : "s"} preserved as tombstone rows; the fact${keptFolded.length === 1 ? "" : "s"} they retired ${keptFolded.length === 1 ? "stays" : "stay"} out of the view`,
            }
          : {}),
        ...(matches.length === 0
          ? {
              note: `nothing under that ${
                key !== undefined ? "key" : "id"
              } in your manifest namespace`,
            }
          : {}),
      };
      return { content: JSON.stringify(reply), output: reply };
    },
  };
}

// The three manifest tools share the prefix walk and the row shape.
export function makeManifestTools(
  ctx: HostContext,
  debug: DebugLog,
): { write: ToolDefinition; read: ToolDefinition; drop: ToolDefinition } {
  return {
    write: makeManifestWriteTool(ctx, debug),
    read: makeManifestReadTool(ctx),
    drop: makeManifestDropTool(ctx, debug),
  };
}
