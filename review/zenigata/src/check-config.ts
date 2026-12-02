/**
 * The config check's engine (PRJ-505). `zenigata --check-config` takes
 * three files: a deployment's plain environment as JSON, its secrets
 * file, and the identity list that deployment carries. The flake's
 * `zenigata-check-config` check runs it over a fixture deployment. This
 * module composes the first two the way a deployed boot composes them —
 * the secrets file layered over the plain environment — and validates the
 * composition through loadConfig, the same schema every
 * boot pays. The check pins the memory plugin's wiring (DV-626): the
 * serve's plugin composes its MCP endpoint, lineage declaration, client
 * identity, and capture queue from the deployment's environment, and the
 * lineage declaration reads `MEMORY_INITIATOR=agent` — the same shape
 * docs/deployment.md pins. Without a daemon URL the plugin fails its
 * load by name and the memory legs are inert, so the deployment declares
 * them here the way it declares every other surface.
 */

import { readFileSync } from "node:fs";
import { loadConfig, type Config } from "./config.js";

/** The identity list the test deployment is expected to carry. */
export interface IdentityExpectations {
  humans: string[];
}

export interface ConfigCheckResult {
  /** The parsed boot configuration, present only when it loaded clean. */
  config?: Config;
  /** Every failure, named the way loadConfig names a bad variable. */
  failures: string[];
}

/**
 * Parse an environment file's plain KEY=VALUE form, the subset the
 * deployment's secrets file uses. That is a subset of what systemd's
 * EnvironmentFile reader accepts: whole-line `;` comments, backslash
 * continuations, and quoted-value escapes are beyond this parser. Blank
 * lines and `#` comments skip; a whole-line surrounding quote pair on
 * the value strips; everything after the first `=` joins verbatim, so an
 * embedded `=` rides inside the value. A non-empty line with no `=`
 * throws: a malformed secrets file must fail named, not silently lose a
 * variable at the boot composition.
 */
export function parseEnvironmentFile(text: string): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }
    const eq = trimmed.indexOf("=");
    if (eq <= 0) {
      throw new Error(`environment file line '${trimmed}' is not KEY=VALUE`);
    }
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    const quote = value[0];
    if (
      (quote === '"' || quote === "'") &&
      value.length >= 2 &&
      value.endsWith(quote)
    ) {
      value = value.slice(1, -1);
    }
    entries[key] = value;
  }
  return entries;
}

/** Read the rendered unit environment: a JSON object of strings only. */
export function readRenderedEnvironment(path: string): Record<string, string> {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path}: expected a JSON object of environment strings`);
  }
  const entries: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string") {
      throw new Error(`${path}: '${key}' is not an environment string`);
    }
    entries[key] = value;
  }
  return entries;
}

/** Read the expected identity list: an array of account names. */
export function readIdentityExpectations(path: string): IdentityExpectations {
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${path}: expected a JSON object of the identity list`);
  }
  const read = (field: string): string[] => {
    const value = (raw as Record<string, unknown>)[field];
    if (
      !Array.isArray(value) ||
      value.some((entry) => typeof entry !== "string")
    ) {
      throw new Error(`${path}: '${field}' must be an array of account names`);
    }
    return value;
  };
  return {
    humans: read("humans"),
  };
}

/**
 * The memory plugin's wiring check (DV-626): the serve loads the memory
 * client the runtime floor composes, and the deployment's environment is
 * what its registration finds. The daemon base URL and the capture queue
 * are required — without the queue no daemon drains what the sessions
 * enqueue — and the declarations are the ones the registry keys on.
 */
function checkMemoryWiring(
  bootEnvironment: Record<string, string | undefined>,
): string[] {
  const failures: string[] = [];
  const memoryDaemonUrl = bootEnvironment.MEMORY_DAEMON_URL ?? "";
  if (!memoryDaemonUrl.trim()) {
    failures.push(
      "MEMORY_DAEMON_URL must name the memory daemon's base URL: without it the memory plugin fails its load by name and every memory leg is inert",
    );
  } else {
    const trimmed = memoryDaemonUrl.trim();
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`scheme ${parsed.protocol}`);
      }
    } catch {
      failures.push(
        "MEMORY_DAEMON_URL is not an http(s) URL the memory plugin can compose its MCP endpoint from",
      );
    }
    if (trimmed.endsWith("/")) {
      // The plugin composes its MCP endpoint by string concatenation, so
      // a trailing slash builds a double-slash path the daemon's router
      // may not serve; reject the shape, naming the variable (DV-626
      // review 22018).
      failures.push(
        "MEMORY_DAEMON_URL must not carry a trailing slash: the plugin appends its /mcp path itself, so http://host:port/ composes http://host:port//mcp",
      );
    }
  }
  if (!(bootEnvironment.MEMORY_QUEUE_DIR ?? "").trim()) {
    failures.push(
      "MEMORY_QUEUE_DIR must name the capture queue the daemon drains: the plugin enqueues session captures there, and a queue nothing reads loses them silently",
    );
  }
  if (
    (bootEnvironment.MEMORY_INITIATOR ?? "").trim().toLowerCase() !== "agent"
  ) {
    failures.push(
      "MEMORY_INITIATOR must carry agent: without the declaration an unseen conversation reads as class 'absent' instead of the agent-lineage class, which changes the conversation's attribution class and the refusal its non-observation writes get — the observation grant itself is the same either way",
    );
  }
  if ((bootEnvironment.MEMORY_APP ?? "").trim() !== "zenigata") {
    failures.push(
      "MEMORY_APP must carry zenigata: the daemon keys sessions and stamps writes by the client the connection declares, and the review bot's registry rows are the reviewer session's own",
    );
  }
  return failures;
}

/**
 * Validate one rendered deployment the boot path validates itself: the
 * composition must load clean, the memory plugin's wiring must carry the
 * lineage declaration, and the identity list must equal the array the
 * deployment expects — the expectation pins what the environment
 * actually carries, not what a condition happened to produce.
 */
export function checkRenderedConfig(input: {
  rendered: Record<string, string | undefined>;
  secrets: Record<string, string | undefined>;
  want: IdentityExpectations;
}): ConfigCheckResult {
  const failures: string[] = [];
  const bootEnvironment = { ...input.rendered, ...input.secrets };
  try {
    const config = loadConfig(bootEnvironment);
    failures.push(
      ...checkMemoryWiring(bootEnvironment),
      ...identityFailures(config.humans, input.want.humans),
    );
    return { config, failures };
  } catch (error) {
    failures.push(
      `the composed boot environment fails boot-time validation: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return { failures };
  }
}

function identityFailures(got: string[], want: string[]): string[] {
  if (JSON.stringify(got) === JSON.stringify(want)) {
    return [];
  }
  return [
    `the identity list 'humans' rendered as ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`,
  ];
}

/**
 * The `zenigata --check-config` entry: three file paths — the rendered
 * unit environment (JSON), the unit's environment file (its secrets, the
 * file the unit's EnvironmentFile reads at boot), and the expected
 * identity list (JSON). Failures print named, one per line, and the
 * process exits 1 on any and 2 on malformed input.
 */
export function runConfigCheck(args: string[]): void {
  if (args.length !== 3) {
    console.error(
      "usage: zenigata --check-config <rendered-environment.json> <environment-file> <expected-identity.json>",
    );
    process.exit(2);
  }
  let result: ConfigCheckResult;
  try {
    result = checkRenderedConfig({
      rendered: readRenderedEnvironment(args[0] as string),
      secrets: parseEnvironmentFile(readFileSync(args[1] as string, "utf8")),
      want: readIdentityExpectations(args[2] as string),
    });
  } catch (error) {
    console.error(
      `zenigata --check-config: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    process.exit(2);
  }
  for (const failure of result.failures) {
    console.error(`zenigata --check-config: ${failure}`);
  }
  if (result.failures.length > 0) {
    process.exit(1);
  }
  console.log(
    "zenigata --check-config: the composed boot environment loads clean, carries the memory plugin's wiring, and declares the identity list",
  );
}
