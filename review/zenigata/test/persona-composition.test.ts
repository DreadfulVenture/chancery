/**
 * DV-617: the review body's shape contract, as the packaged persona
 * carries it. The contract block is the assertion spine: its label
 * list and order are read straight from the file. The sample checks
 * honor the contract's own shapes — a section with nothing to say is
 * left out, and a count bullet appears only when its count is not
 * zero, so each block's checks run only when the block exists. Nothing
 * pins prose sentences: rewording the persona stays green; a fusion
 * back into one running paragraph does not.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const persona = readFileSync(new URL("../persona.md", import.meta.url), "utf8");

/** Quote prefixes stripped, so the blockquote sound reads like a body. */
const lines = persona.split("\n").map((line) => line.replace(/^>\s?/, ""));

/** The contract block's labels, in the order the body reads. */
const CONTRACT_LABELS = [
  "**What this is:**",
  "**Scope:**",
  "**Verdict:**",
  "**Dark corners and open questions:**",
  "**What held:**",
];

/** Count bullets ride only when their count is not zero. */
const COUNT_LABELS = ["**Blocking,", "**Non-blocking,"];

/** The contract block: the file's first run of bolded bullets. */
const contractLabels = (): string[] => {
  const first = lines.findIndex((line) => line.startsWith("- **"));
  if (first < 0) {
    return [];
  }
  const labels: string[] = [];
  for (const line of lines.slice(first)) {
    if (line.trim() === "") {
      break;
    }
    const bullet = /^- (\*\*[^*]+:\*\*)/.exec(line);
    if (bullet !== null) {
      labels.push(bullet[1]);
    }
  }
  return labels;
};

/**
 * The block a label governs: its wrapped lines up to the next bolded
 * label, however far the rewrap carries them.
 */
const blockOf = (label: string): string[] => {
  const start = lines.findIndex((line) => line.startsWith(label));
  if (start < 0) {
    return [];
  }
  const rest = lines.slice(start + 1, start + 12);
  const next = rest.findIndex((line) => line.startsWith("**"));
  return next < 0 ? rest : rest.slice(0, next);
};

/**
 * The opener every posted payload carries, per review-pr's prefix
 * rule: the first non-blank line above a sample's first label.
 */
const opensWithGenerated = (start: number): boolean => {
  for (let i = start - 1; i >= 0; i--) {
    if (lines[i].trim() === "") {
      continue;
    }
    return lines[i].startsWith("Agent-generated:");
  }
  return false;
};

describe("the persona's review body shape", () => {
  it("contracts the label list and its order directly", () => {
    expect(contractLabels()).toEqual(CONTRACT_LABELS);
  });

  it("never fuses two labels into one line", () => {
    for (const line of lines) {
      const carried = [...CONTRACT_LABELS, ...COUNT_LABELS].filter((label) =>
        line.includes(label),
      );
      expect(carried.length).toBeLessThanOrEqual(1);
    }
  });

  it("opens each sample payload with the agent-generated line", () => {
    const samples = lines.reduce<number[]>((starts, line, index) => {
      if (line.startsWith("**What this is:**")) {
        starts.push(index);
      }
      return starts;
    }, []);
    expect(samples.length).toBeGreaterThan(0);
    for (const start of samples) {
      expect(opensWithGenerated(start)).toBe(true);
    }
  });

  it("names the state on each verdict label line", () => {
    const verdicts = lines.filter((line) => line.startsWith("**Verdict:**"));
    expect(verdicts.length).toBeGreaterThan(0);
    for (const verdict of verdicts) {
      expect(verdict).toMatch(/^\*\*Verdict:\*\* \S/);
    }
  });

  it("anchors each present count bullet's threads by file:line", () => {
    for (const label of COUNT_LABELS) {
      const block = blockOf(label);
      if (block.length === 0) {
        continue;
      }
      expect(block.some((line) => /`[^`]+:\d+`/.test(line))).toBe(true);
    }
  });

  it("keeps present dark corners and open questions as bullets", () => {
    const block = blockOf("**Dark corners and open questions:**");
    if (block.length === 0) {
      return;
    }
    expect(block.some((line) => line.startsWith("- "))).toBe(true);
  });

  it("keeps present what held as short bullets, not a closing paragraph", () => {
    const block = blockOf("**What held:**");
    if (block.length === 0) {
      return;
    }
    expect(block.some((line) => line.startsWith("- "))).toBe(true);
  });
});
