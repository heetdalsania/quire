/** The headings of a Markdown document, for finding your way around a long one. */

export interface Heading { level: number; text: string; line: number; from: number }

export function headings(text: string): Heading[] {
  const out: Heading[] = [];
  let fence: string | null = null;
  let offset = 0;
  let frontmatter = text.startsWith("---\n");
  text.split("\n").forEach((line, i) => {
    const from = offset;
    offset += line.length + 1;
    if (frontmatter) {
      if (i > 0 && /^(---|\.\.\.)\s*$/.test(line)) frontmatter = false;
      return;
    }
    const fenceMark = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fenceMark) {
      if (fence === null) fence = fenceMark[0]!;
      else if (fenceMark[0] === fence) fence = null;
      return;
    }
    if (fence !== null) return;
    const match = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (!match || !match[2]) return;
    out.push({ level: match[1]!.length, text: match[2].replace(/[*_`]/g, ""), line: i + 1, from });
  });
  return out;
}

/** Which heading a position falls under, or -1 above the first. */
export function sectionAt(list: Heading[], position: number): number {
  let found = -1;
  for (let i = 0; i < list.length && list[i]!.from <= position; i++) found = i;
  return found;
}
