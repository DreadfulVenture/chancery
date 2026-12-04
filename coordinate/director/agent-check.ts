// The dispatch-time agent verification (DV-347): before a worker session
// is created, the named agent's served definition is read from the host
// agent domain's list surface (/api/agent at v2.4.1) and compared
// against the definition deployed on this host — the global config's
// agent files, plus the module file for the agents the plugin itself
// registers. The compared fields are the ones the deployed file
// declares (system prompt, description, mode); the host assigns each
// verbatim, and an undeclared field carries no staleness signal. A
// served definition that differs from the deployed file refuses the
// dispatch with the named restart error, and so does a shipped file the
// instance does not serve at all; the worker's first turn failing with
// AgentNotFoundError is loud but late, and the stale case is silent.
//
// Scope, stated plainly (#303 review 23488): the check reads one global
// config root and the module file. The host layers more sources onto
// the same registry ids — JSON config agent entries and project
// .opencode directories, last writer wins. Where the layering is
// checkable it narrows the comparison: a JSON config entry that shares
// the id and declares any compared field means the file is not the id's
// sole owner, and the check degrades named instead of comparing against
// a definition it cannot attribute. Project-layered agents stay outside
// its sight; the verified note says which definition was verified, so
// the gap never reads as coverage.
//
// The instance reloads agent files on change (verified live at v2.4.1),
// so a first-read mismatch is either the reload's own debounce window —
// one settle recheck, taken only on that first-read drift — or a
// restart-shaped break the operator must know about.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadAgentDefinition, type AgentDefinition } from "./guidance.ts";
import { asRow, type HostContext } from "./types.ts";

// The directories the host scans agent definitions from
// (sourceDirectories, packages/core/src/config/plugin/agent.ts at
// v2.4.1); the deployed config root ships the agents/ files.
const agentDirectories = ["agent", "agents", "mode", "modes"] as const;

// The agents the plugin registers from its own files, mapped to the
// file's path beside the module (registration.ts). Their served system
// prompt is set at this process's start, so a difference against the
// deployed file means the module changed under the running instance —
// the same restart-shaped break as a stale config agent.
const moduleAgents: Record<string, string> = {
  director: join("agent", "director.md"),
};

export function moduleFileOf(name: string): string | undefined {
  const relative = moduleAgents[name];
  if (relative === undefined) return undefined;
  return join(dirname(fileURLToPath(import.meta.url)), relative);
}

// The config root the host resolves its global config from (Global's
// acquisition, packages/util/src/global.ts at v2.4.1): an explicit
// OPENCODE_CONFIG_DIR wins, then the XDG config home's opencode, then
// the home directory's .config/opencode.
export function deployedConfigRoot(): string {
  const override = process.env.OPENCODE_CONFIG_DIR;
  if (override) return override;
  const xdg = process.env.XDG_CONFIG_HOME;
  return join(xdg ?? join(homedir(), ".config"), "opencode");
}

type Shipped = {
  file: string;
  definition?: AgentDefinition;
  parseError?: unknown;
};

function readDefinition(file: string): Shipped {
  try {
    return {
      file,
      definition: loadAgentDefinition(readFileSync(file, "utf8")),
    };
  } catch (error) {
    return { file, parseError: error };
  }
}

// The shipped file for an agent name under one config root, the way the
// host's own loader would find it: the first agent directory that
// carries the name's file wins.
function shippedOf(name: string, configRoot: string): Shipped | undefined {
  for (const directory of agentDirectories) {
    const file = join(configRoot, directory, `${name}.md`);
    if (existsSync(file)) return readDefinition(file);
  }
  return undefined;
}

// The deployed definition one agent name compares against: the module
// file for the agents the plugin registers, else the config root's
// shipped file, else nothing to compare.
function sourceOf(agent: string, configRoot: string): Shipped | undefined {
  const moduleFile = moduleFileOf(agent);
  if (moduleFile !== undefined) return readDefinition(moduleFile);
  return shippedOf(agent, configRoot);
}

// The agent rows the list surface serves: one array, or the page
// envelope the HTTP API wraps them in.
function servedRows(page: unknown): Record<string, unknown>[] {
  const envelope = asRow(page);
  if (Array.isArray(envelope.data)) return envelope.data.map(asRow);
  if (Array.isArray(page)) return page.map(asRow);
  return [];
}

// The comparison: the fields the shipped file declares must equal the
// served definition's. Only declared fields compare — the host merges
// config entries and defaults the rest, so an undeclared field carries
// no staleness signal. Mode rides the comparison like the rest: the
// host assigns it verbatim from the file, so a file whose mode changed
// but whose prompt did not is exactly the silent-staleness class.
function driftOf(
  served: Record<string, unknown>,
  shipped: Shipped,
): string | null {
  if (!shipped.definition) return null;
  const definition = shipped.definition;
  const servedSystem =
    typeof served.system === "string" ? served.system.trim() : undefined;
  if (servedSystem !== definition.system)
    return "the served system prompt differs from the deployed file";
  if (
    definition.description !== undefined &&
    served.description !== definition.description
  )
    return "the served description differs from the deployed file";
  if (definition.mode !== undefined && served.mode !== definition.mode)
    return "the served mode differs from the deployed file";
  return null;
}

export type AgentCheck =
  | { status: "verified"; note: string }
  | { status: "degraded"; reason: string }
  | { status: "refused"; reason: string };

const DEFAULT_SETTLE_MS = 300;

// The agent id shape the host's registry uses: a token derived from a
// file name, so it carries no path separators. Validating before
// shippedOf joins the name into a read path keeps a dispatch naming
// ../../foo from reading arbitrary markdown on the host.
const agentIdPattern = /^[A-Za-z0-9._-]+$/;

function agentIdShape(agent: string): AgentCheck | undefined {
  if (agentIdPattern.test(agent)) return undefined;
  return {
    status: "refused",
    reason: `agent "${agent}" is not an agent id — ids are file-name tokens (letters, digits, dots, underscores, hyphens)`,
  };
}

// The JSON config layer that shares the registry ids: an agent entry in
// opencode.json/.jsonc lands on the same id the files ship, last writer
// wins. An entry that declares any compared field means the deployed
// file is not the id's sole owner — the served value may be the
// entry's, so attribution fails and the caller degrades named. An
// entry that declares none of them (permissions-only, the common
// policy shape) leaves the attribution intact. An unparsable config
// file degrades the same way: the layering cannot be ruled out.
function layeredJsonEntry(
  agent: string,
  configRoot: string,
): string | undefined {
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    const file = join(configRoot, name);
    if (!existsSync(file)) continue;
    let config: unknown;
    try {
      config = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      return `${file} could not be parsed (${messageOf(error)})`;
    }
    const entry = asRow(asRow(config).agents)[agent];
    if (entry === undefined) continue;
    const row = asRow(entry);
    if (
      row.system !== undefined ||
      row.description !== undefined ||
      row.mode !== undefined
    )
      return `${file} declares an "${agent}" agent entry with compared fields`;
  }
  return undefined;
}

// The served rows plus a re-read, from the host's list surface.
type ServedRows =
  | {
      ok: true;
      rows: Record<string, unknown>[];
      reread: () => Promise<ServedRows>;
    }
  | { ok: false; error: unknown };

async function servedRowsOf(ctx: HostContext): Promise<ServedRows> {
  const list = ctx.agent?.list;
  if (typeof list !== "function")
    return {
      ok: false,
      error: new Error("the host surface lacks agent.list"),
    };
  const read = async (): Promise<ServedRows> => {
    try {
      return {
        ok: true,
        rows: servedRows(await list.call(ctx.agent, {})),
        reread: read,
      };
    } catch (error) {
      return { ok: false, error };
    }
  };
  return read();
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// The not-served refusal for a shipped file: the instance kept an agent
// set that does not carry a definition this host ships.
function notServed(agent: string, shipped: Shipped): AgentCheck {
  return {
    status: "refused",
    reason: `the running opencode does not serve agent "${agent}" — restart opencode (the definition ${shipped.file} is shipped but the instance did not load it${
      shipped.parseError
        ? "; the file also does not parse here, so the instance may be skipping it silently"
        : ""
    })`,
  };
}

function refusedStale(
  agent: string,
  drift: string,
  source: Shipped,
): AgentCheck {
  return {
    status: "refused",
    reason: `the running opencode serves a stale ${agent} definition — restart opencode (${drift}: ${source.file})`,
  };
}

// The verified note names the definition that was verified, never the
// whole served set: agents layered from sources the check cannot see
// stay outside its claim.
function verifiedNote(agent: string, source: Shipped): string {
  return moduleAgents[agent] !== undefined
    ? `agent "${agent}" matches the definition the module ships (${source.file})`
    : `agent "${agent}" matches the definition the global config ships (${source.file})`;
}

function degradedList(error: unknown): AgentCheck {
  return {
    status: "degraded",
    reason: `the served agent list read failed: ${messageOf(
      error,
    )} — the dispatch agent was not verified`,
  };
}

function degradedEmptySet(): AgentCheck {
  return {
    status: "degraded",
    reason:
      "the running instance serves no agents at this location — the dispatch agent was not verified",
  };
}

function degradedUnshipped(agent: string): AgentCheck {
  return {
    status: "degraded",
    reason: `agent "${agent}" is neither served by the running instance nor shipped in the deployed config — if the name is wrong the worker's first turn fails with AgentNotFoundError`,
  };
}

function degradedParse(source: Shipped): AgentCheck {
  return {
    status: "degraded",
    reason: `the deployed definition ${source.file} does not parse here (${messageOf(
      source.parseError,
    )}) — the served definition was not verified`,
  };
}

function degradedLayered(agent: string, detail: string): AgentCheck {
  return {
    status: "degraded",
    reason: `agent "${agent}" is layered with a JSON config entry (${detail}) — the served definition cannot be attributed to the deployed file, so it was not verified`,
  };
}

function verifiedUnshipped(agent: string): AgentCheck {
  return {
    status: "verified",
    note: `agent "${agent}" is served by the running instance (no deployed definition to compare)`,
  };
}

// The recheck that runs only on a first-read drift: the instance
// reloads changed agent files, so the reload's debounce window is the
// only thing a match on the first read can be followed by — a recheck
// after a match has no drift to settle and can only make the verdict
// worse. Returns the recheck's drift, or a terminal check.
async function settleRecheck(
  listed: { ok: true; reread: () => Promise<ServedRows> },
  agent: string,
  source: Shipped,
  settleMs: number,
): Promise<string | null | AgentCheck> {
  await new Promise((resolve) => setTimeout(resolve, settleMs));
  const recheck = await listed.reread();
  if (!recheck.ok) return degradedList(recheck.error);
  const reServed = recheck.rows.find((row) => row.id === agent);
  if (!reServed) return notServed(agent, source);
  return driftOf(reServed, source);
}

export async function verifyDispatchAgent(
  ctx: HostContext,
  agent: string,
  options: { configRoot?: string; settleMs?: number } = {},
): Promise<AgentCheck> {
  const idShape = agentIdShape(agent);
  if (idShape) return idShape;
  const listed = await servedRowsOf(ctx);
  if (!listed.ok) return degradedList(listed.error);
  // An empty served set says nothing about any one agent: a location the
  // instance has not activated serves none (verified live at v2.4.1).
  if (listed.rows.length === 0) return degradedEmptySet();

  const configRoot = options.configRoot ?? deployedConfigRoot();
  const source = sourceOf(agent, configRoot);
  const served = listed.rows.find((row) => row.id === agent);
  if (!served)
    return source ? notServed(agent, source) : degradedUnshipped(agent);
  if (!source) return verifiedUnshipped(agent);
  if (source.parseError) return degradedParse(source);
  const layered = layeredJsonEntry(agent, configRoot);
  if (layered) return degradedLayered(agent, layered);

  const drift = driftOf(served, source);
  if (!drift) return { status: "verified", note: verifiedNote(agent, source) };
  const settled = await settleRecheck(
    listed,
    agent,
    source,
    options.settleMs ?? DEFAULT_SETTLE_MS,
  );
  if (settled === null)
    return { status: "verified", note: verifiedNote(agent, source) };
  if (typeof settled === "string") return refusedStale(agent, settled, source);
  return settled;
}
