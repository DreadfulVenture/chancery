import { UNATTENDED_PERMISSIONS } from "../src/adapters/stamp.js";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The reviewer definition is authored in this tree and packaged verbatim
 * (package.nix ships ./agent). Its permission rows are load-bearing: an
 * agent ruleset denies every action it does not name, so these rows are
 * what keeps the skills loadable, the working tools granted, and the
 * no-push fence intact.
 */
const definition = readFileSync(
  new URL("../agent/reviewer.md", import.meta.url),
  "utf8",
);
const frontmatter = definition.slice(
  definition.indexOf("---") + 3,
  definition.indexOf("---", 4),
);

describe("the reviewer definition's permission rows", () => {
  it("allows the skill action over the deployment's whole skills tree", () => {
    expect(frontmatter).toContain(
      '{ action: "skill", resource: "*", effect: "allow" }',
    );
  });

  it("keeps the shell allow and the no-push deny beside it", () => {
    expect(frontmatter).toContain(
      '{ action: "shell", resource: "*", effect: "allow" }',
    );
    expect(frontmatter).toContain(
      '{ action: "shell", resource: "git push*", effect: "deny" }',
    );
  });
});

/**
 * The unattended session stamp's allow-all outranks every earlier row it
 * matches, agent-level included, so the definition's deny rows survive it
 * only by restatement (review 885): a deny added to this frontmatter
 * retires silently under the allow-all unless the stamp's restatement
 * carries it. The restatement rows are shipped as the stamp's own module
 * exactly so this assertion can hold them to the definition.
 */
describe("the stamp's restatement contains the reviewer's denies", () => {
  it("restates every deny row the reviewer definition carries", () => {
    const denies = [
      ...frontmatter.matchAll(
        /\{ action: "([^"]+)", resource: "([^"]+)", effect: "deny" \}/g,
      ),
    ].map((match) => ({ action: match[1], resource: match[2] }));
    expect(
      denies.length,
      "no deny row parsed from the definition's frontmatter: the containment must read the definition's real rows, not an empty read",
    ).not.toBe(0);
    for (const row of denies) {
      const restated = UNATTENDED_PERMISSIONS.some(
        (stampRow) =>
          stampRow.effect === "deny" &&
          stampRow.action === row.action &&
          stampRow.resource === row.resource,
      );
      expect(
        restated,
        `the stamp's restatement does not carry the definition's deny row (action ${row.action}, resource ${row.resource}): under the allow-all that row retires without a record`,
      ).toBe(true);
    }
  });
});

/**
 * The definition defers the posted format to the shipped `review-pr` skill:
 * the #189 refactor made that skill the format's sole carrier, so the
 * definition restating its rules would duplicate the skill's contract
 * (PRJ-539). Deployment-configuration duties do not belong in the agent's
 * definition — the deployment guarantees the skills tree, and the compat
 * check proves the delivery.
 */
describe("the reviewer definition's skill deferral", () => {
  it("defers the posted format to the shipped review-pr skill", () => {
    expect(definition).toContain("You use the `@review-pr` skill");
    expect(definition).not.toContain("Conventional Comment");
  });
});

/**
 * The bookkeeping guard refuses a contentless landed review (settling the
 * run failed); the definition's sentence is the same contract said where
 * the posting happens, so the session declines the empty post itself.
 */
describe("the reviewer definition's posting contract", () => {
  it("states that a contentless review is a failure, never a post", () => {
    // The prose reflows with the markdown wrap, so the read is
    // whitespace-normalized before the phrase match.
    const prose = definition.replace(/\s+/g, " ");
    expect(prose).toContain("Never post an official review without content");
    expect(prose).toContain("empty body and no inline comments");
  });
});
