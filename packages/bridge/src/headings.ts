/** The headings of a Markdown document, for finding your way around it and for locking parts of it. */

export interface Heading { level: number; text: string; line: number; from: number }

/** Follows fenced code blocks down a document, one line at a time. */
export function fenceReader(): (line: string) => "open" | "close" | "inside" | "outside" {
  let fence: string | null = null;
  return (line) => {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
    if (fence === null) {
      // A backtick after the marks makes this inline code rather than the start of a block.
      if (!mark || (mark[1]![0] === "`" && mark[2]!.includes("`"))) return "outside";
      fence = mark[1]!;
      return "open";
    }
    if (!mark || mark[1]![0] !== fence[0] || mark[1]!.length < fence.length || mark[2] !== "") return "inside";
    fence = null;
    return "close";
  };
}

/**
 * Every line written like a heading, including ones that are not because they sit in a code
 * block or front matter, such as a `# comment` in a shell script.
 */
export function headingLines(text: string): Array<Heading & { real: boolean }> {
  const out: Array<Heading & { real: boolean }> = [];
  const lines = text.split("\n");
  // Only front matter that ends is front matter; otherwise the first line is a rule.
  const end = /^---\s*$/.test(lines[0]!) ? lines.findIndex((line, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(line)) : -1;
  const fence = fenceReader();
  let offset = 0;
  lines.forEach((line, i) => {
    const from = offset;
    offset += line.length + 1;
    const place = i > end ? fence(line) : "outside";
    if (place === "open" || place === "close") return;
    const match = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*$/.exec(line.trimEnd());
    const title = match?.[2]!.replace(/(^|[ \t]+)#+$/, "").replace(/[*_`]/g, "");
    if (title) out.push({ level: match![1]!.length, text: title, line: i + 1, from, real: i > end && place === "outside" });
  });
  return out;
}

export const headings = (text: string): Heading[] =>
  headingLines(text).filter((h) => h.real).map(({ real: _real, ...heading }) => heading);
