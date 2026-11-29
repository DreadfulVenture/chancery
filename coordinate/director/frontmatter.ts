// The shipped guidance files' frontmatter, parsed strictly. The grammar is
// the subset these files carry — line-based maps indented in two-space
// steps, quoted or bare scalars, numbers, and the folded or literal block
// scalars — and anything else is an error, not a guess. The host never
// re-parses these files (the plugin hands it the parsed values), so this
// parser is the single decoding step and every field it accepts is
// deliberate. Exported for the tests and the package load check.
export type FrontmatterValue =
  | string
  | number
  | { [key: string]: FrontmatterValue };

export class FrontmatterError extends Error {}

export function parseFrontmatter(text: string): {
  data: Record<string, FrontmatterValue>;
  body: string;
} {
  if (!text.startsWith("---\n"))
    throw new FrontmatterError("the file does not open with a --- fence");
  const lines = text.split("\n");
  let close = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === "---") {
      close = index;
      break;
    }
  }
  if (close === -1)
    throw new FrontmatterError("the frontmatter fence never closes");
  const data = parseMap(lines.slice(1, close), 0, 0).data;
  return { data, body: lines.slice(close + 1).join("\n") };
}

function parseMap(
  lines: string[],
  start: number,
  indent: number,
): { data: Record<string, FrontmatterValue>; next: number } {
  const data: Record<string, FrontmatterValue> = {};
  let index = start;
  while (index < lines.length) {
    const line = lines[index];
    if (line.trim() === "") {
      index += 1;
      continue;
    }
    const lineIndent = indentOf(lines, index);
    if (lineIndent < indent) return { data, next: index };
    if (lineIndent !== indent)
      throw new FrontmatterError(
        `unexpected frontmatter indentation (wanted ${indent}, found ${lineIndent}): ${JSON.stringify(line)}`,
      );
    const entry = parseEntry(line, indent);
    if (entry === null)
      throw new FrontmatterError(
        `unparsable frontmatter line: ${JSON.stringify(line)}`,
      );
    if (entry.block) {
      const [value, consumed] = parseBlockScalar(
        lines,
        index + 1,
        indent,
        entry.block,
      );
      data[entry.key] = value;
      index = consumed;
    } else if (entry.inline === undefined) {
      const nested = parseMap(lines, index + 1, indent + 2);
      data[entry.key] = nested.data;
      index = nested.next;
    } else {
      data[entry.key] = entry.inline;
      index += 1;
    }
  }
  return { data, next: index };
}

function indentOf(lines: string[], index: number): number {
  const line = lines[index];
  const spaces = line.length - line.trimStart().length;
  if (spaces % 2 !== 0)
    throw new FrontmatterError(
      `frontmatter indentation is not a two-space step: ${JSON.stringify(line)}`,
    );
  return spaces;
}

// One `key: value` line. Returns null when the line is not an entry; the
// inline value is undefined when the value continues on deeper lines or in
// a block scalar.
function parseEntry(
  line: string,
  indent: number,
): {
  key: string;
  inline?: FrontmatterValue;
  block?: { marker: ">" | "|"; chomp: "strip" | "clip" };
} | null {
  const rest = line.slice(indent);
  let key: string;
  let after: string;
  if (rest.startsWith('"') || rest.startsWith("'")) {
    const quote = rest[0];
    const end = rest.indexOf(quote, 1);
    if (end === -1) return null;
    key = rest.slice(1, end);
    after = rest.slice(end + 1);
  } else {
    const colon = rest.indexOf(":");
    if (colon === -1) return null;
    key = rest.slice(0, colon);
    after = rest.slice(colon);
  }
  if (!after.startsWith(":")) return null;
  const value = after.slice(1).trim();
  if (value === "") return { key };
  if (value === ">" || value === "|" || value === ">-" || value === "|-") {
    return {
      key,
      block: {
        marker: value[0] as ">" | "|",
        chomp: value.endsWith("-") ? "strip" : "clip",
      },
    };
  }
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    return { key, inline: value.slice(1, -1) };
  }
  if (/^-?\d+(\.\d+)?$/.test(value)) return { key, inline: Number(value) };
  // A plain scalar: the rest of the line. YAML bars the indicator
  // characters from starting one and reserves " #" for an inline comment;
  // both are errors here rather than reinterpretations.
  if (/^[&*!>%@`#[\]{},]|^-\s/.test(value)) return null;
  if (/(^|\s)#/.test(value)) return null;
  return { key, inline: value };
}

// A block scalar's lines: every line indented deeper than the key (blank
// lines included), stripped of their common indent, then kept (|) or
// folded (>) per the marker. Folding turns the break between two content
// lines into one space and a blank line into a newline; chomping strips
// (-) or clips one trailing newline.
function parseBlockScalar(
  lines: string[],
  start: number,
  keyIndent: number,
  block: { marker: ">" | "|"; chomp: "strip" | "clip" },
): [string, number] {
  let index = start;
  const collected: Array<string | null> = [];
  let contentIndent: number | null = null;
  while (index < lines.length) {
    const line = lines[index];
    if (line.trim() === "") {
      collected.push(null);
      index += 1;
      continue;
    }
    const lineIndent = line.length - line.trimStart().length;
    if (lineIndent <= keyIndent) break;
    contentIndent ??= lineIndent;
    if (lineIndent < contentIndent) break;
    collected.push(line.slice(contentIndent));
    index += 1;
  }
  while (collected.length && collected[collected.length - 1] === null)
    collected.pop();
  let value: string;
  if (block.marker === "|") {
    value = collected.map((line) => line ?? "").join("\n");
  } else {
    value = "";
    let pending = 0;
    for (const line of collected) {
      if (line === null) {
        pending += 1;
        continue;
      }
      if (value === "") value = line;
      else if (pending === 0) value += ` ${line}`;
      else value += `${"\n".repeat(pending)}${line}`;
      pending = 0;
    }
  }
  if (block.chomp === "clip") value += "\n";
  return [value, index];
}
