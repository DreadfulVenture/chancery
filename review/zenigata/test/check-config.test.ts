import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkRenderedConfig,
  parseEnvironmentFile,
  readIdentityExpectations,
  readRenderedEnvironment,
} from "../src/check-config.js";

const renderedEnv: Record<string, string | undefined> = {
  ZENIGATA_STATE_DIR: "/state",
  ZENIGATA_ALLOWED_LOGINS: "example-user",
  ZENIGATA_ADAPTER_URL: "http://adapter.invalid",
  ZENIGATA_FORGE_URL: "https://forge.invalid",
  ZENIGATA_OPENCODE_URL: "http://opencode.invalid",
  MEMORY_DAEMON_URL: "http://127.0.0.1:28132",
  MEMORY_INITIATOR: "agent",
  MEMORY_APP: "zenigata",
  MEMORY_QUEUE_DIR: "/state/memory-queue",
  ZENIGATA_HUMANS: "example-user",
};

const secretsEnv: Record<string, string | undefined> = {
  ZENIGATA_ADAPTER_TOKEN: "adapter-secret",
  ZENIGATA_EVENT_TOKEN: "event-secret",
};

const want = {
  humans: ["example-user"],
};

describe("checkRenderedConfig", () => {
  it("loads a rendered deployment clean and carries the rendered identity list", () => {
    const result = checkRenderedConfig({
      rendered: { ...renderedEnv, PATH: "/usr/bin:/bin" },
      secrets: secretsEnv,
      want,
    });
    expect(result.failures).toEqual([]);
    expect(result.config?.humans).toEqual(["example-user"]);
  });

  it("names the boot-time validation failure when the environment is incomplete", () => {
    const rendered = { ...renderedEnv };
    delete rendered.ZENIGATA_STATE_DIR;
    const result = checkRenderedConfig({ rendered, secrets: secretsEnv, want });
    expect(result.failures[0]).toContain("ZENIGATA_STATE_DIR is required");
    expect(result.config).toBeUndefined();
  });

  it("refuses a rendered deployment that carries no memory wiring at all", () => {
    const rendered = { ...renderedEnv };
    delete rendered.MEMORY_DAEMON_URL;
    delete rendered.MEMORY_INITIATOR;
    delete rendered.MEMORY_APP;
    delete rendered.MEMORY_QUEUE_DIR;
    const result = checkRenderedConfig({ rendered, secrets: secretsEnv, want });
    // Each missing declaration fails by its own name: the plugin's load
    // failure would be named at the serve (the inert-memory shape), and
    // the check names the wiring a deployment must compose instead.
    expect(result.failures).toHaveLength(4);
    expect(result.failures.join("\n")).toContain("MEMORY_DAEMON_URL");
    expect(result.failures.join("\n")).toContain("MEMORY_INITIATOR");
    expect(result.failures.join("\n")).toContain("MEMORY_APP");
  });

  it("refuses a queue the daemon was composed to drain nothing of", () => {
    const rendered = { ...renderedEnv, MEMORY_QUEUE_DIR: "" };
    const result = checkRenderedConfig({ rendered, secrets: secretsEnv, want });
    expect(result.failures.some((f) => f.includes("MEMORY_QUEUE_DIR"))).toBe(
      true,
    );
  });

  it("refuses a memory wiring whose lineage declaration is missing", () => {
    const result = checkRenderedConfig({
      rendered: {
        ...renderedEnv,
        MEMORY_INITIATOR: "human",
      },
      secrets: secretsEnv,
      want,
    });
    // The consequence the message states is the gate's real one: an
    // unseen conversation classifies 'absent' rather than the
    // agent-lineage class, and the observation grant is the same either
    // way — not a refused or re-derived observation write.
    expect(result.failures.some((f) => f.includes("MEMORY_INITIATOR"))).toBe(
      true,
    );
    expect(result.failures.some((f) => f.includes("class 'absent'"))).toBe(
      true,
    );
    expect(
      result.failures.some((f) =>
        f.includes("observation grant itself is the same"),
      ),
    ).toBe(true);
  });

  it("refuses a memory wiring that does not name the bot's client", () => {
    const result = checkRenderedConfig({
      rendered: {
        ...renderedEnv,
        MEMORY_APP: "other-app",
      },
      secrets: secretsEnv,
      want,
    });
    expect(result.failures.some((f) => f.includes("MEMORY_APP"))).toBe(true);
  });

  it("refuses a MEMORY_DAEMON_URL whose trailing slash would compose a double-slash MCP path", () => {
    const result = checkRenderedConfig({
      rendered: {
        ...renderedEnv,
        MEMORY_DAEMON_URL: "http://127.0.0.1:28132/",
      },
      secrets: secretsEnv,
      want,
    });
    // The variable is named: the plugin composes its /mcp path by string
    // concatenation, so the slash builds a path the daemon's router may
    // not serve (DV-626 review 22018).
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain("MEMORY_DAEMON_URL");
    expect(result.failures[0]).toContain("trailing slash");
  });

  it("fails the identity list whose rendering diverged", () => {
    const result = checkRenderedConfig({
      rendered: { ...renderedEnv, ZENIGATA_HUMANS: "" },
      secrets: secretsEnv,
      want,
    });
    expect(result.failures).toEqual([
      "the identity list 'humans' rendered as [], wanted [\"example-user\"]",
    ]);
  });

  it("names a rendered environment that still carries a retired key", () => {
    const result = checkRenderedConfig({
      rendered: { ...renderedEnv, ZENIGATA_AGENTS: "example-bot" },
      secrets: secretsEnv,
      want,
    });
    expect(result.failures[0]).toContain(
      "ZENIGATA_AGENTS: retired (PRJ-518); remove the variable from the configuration",
    );
    expect(result.config).toBeUndefined();
  });

  it("names a rendered environment that still carries the retired gateway URL", () => {
    const result = checkRenderedConfig({
      rendered: {
        ...renderedEnv,
        ZENIGATA_MEMORY_URL: "http://127.0.0.1:28132/mcp?app=zenigata",
      },
      secrets: secretsEnv,
      want,
    });
    expect(result.failures[0]).toContain(
      "ZENIGATA_MEMORY_URL: retired (DV-626)",
    );
    expect(result.config).toBeUndefined();
  });
});

describe("parseEnvironmentFile", () => {
  it("reads KEY=VALUE lines, skips blanks and comments, and strips whole-value quotes", () => {
    expect(
      parseEnvironmentFile(
        [
          "# the tokens",
          "ZENIGATA_EVENT_TOKEN=event-secret",
          "",
          "ZENIGATA_ADAPTER_TOKEN='adapter secret'",
          'ZENIGATA_OPENCODE_KEY="quoted double"',
        ].join("\n"),
      ),
    ).toEqual({
      ZENIGATA_EVENT_TOKEN: "event-secret",
      ZENIGATA_ADAPTER_TOKEN: "adapter secret",
      ZENIGATA_OPENCODE_KEY: "quoted double",
    });
  });

  it("keeps every byte after the first equals sign inside the value", () => {
    expect(
      parseEnvironmentFile("ZENIGATA_MEMORY_URL=http://mcp/mcp?a=b&c=d"),
    ).toEqual({ ZENIGATA_MEMORY_URL: "http://mcp/mcp?a=b&c=d" });
  });

  it("throws on a non-empty line without an equals sign, instead of losing it", () => {
    expect(() => parseEnvironmentFile("GARBAGE")).toThrow(
      /environment file line 'GARBAGE' is not KEY=VALUE/,
    );
  });
});

describe("file readers", () => {
  const writeTemp = async (name: string, content: string): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), "zenigata-check-"));
    const path = join(dir, name);
    await writeFile(path, content);
    return path;
  };

  it("reads a rendered environment of strings only, naming a non-string value", async () => {
    expect(
      readRenderedEnvironment(
        await writeTemp("env.json", JSON.stringify({ A: "1", B: "2" })),
      ),
    ).toEqual({ A: "1", B: "2" });
    const numeric = await writeTemp("env.json", JSON.stringify({ A: 1 }));
    expect(() => readRenderedEnvironment(numeric)).toThrow(
      /'A' is not an environment string/,
    );
    const array = await writeTemp("env.json", JSON.stringify([1]));
    expect(() => readRenderedEnvironment(array)).toThrow(
      /expected a JSON object/,
    );
  });

  it("reads identity expectations of an array of account names, naming a foreign entry", async () => {
    expect(
      readIdentityExpectations(
        await writeTemp("want.json", JSON.stringify(want)),
      ),
    ).toEqual(want);
    const nonArray = await writeTemp(
      "want.json",
      JSON.stringify({ ...want, humans: "example-user" }),
    );
    expect(() => readIdentityExpectations(nonArray)).toThrow(
      /'humans' must be an array/,
    );
    const nonString = await writeTemp(
      "want.json",
      JSON.stringify({ humans: [3] }),
    );
    expect(() => readIdentityExpectations(nonString)).toThrow(
      /'humans' must be an array/,
    );
  });
});
