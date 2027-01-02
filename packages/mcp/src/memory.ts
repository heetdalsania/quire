import { isDay } from "@quire/server";

/**
 * Memory an agent may rely on is an ordinary Markdown list that people have approved.
 *
 * An agent that writes its own memory believes whatever it, or a page it read, once put there.
 * Here it can only suggest a line. Each says where it came from and, if it will stop being true,
 * the last day it holds.
 */

export const MEMORY_FILE = "MEMORY.md";
export const MEMORY_HEADING = "# Memory\n\nWhat agents may rely on. They suggest lines, and a person accepts them.\n\n";

const UNTIL = /(?<=^|\s)until:(\d{4}-\d{2}-\d{2})(?![\w-])/;

/** One list line, or an Error saying what is wrong with it. */
export function memoryLine(text: string, source: string | undefined, until: string | undefined, today: string): string {
  const fact = text.trim().replace(/^(?:[-*+]\s*)+/, "").trim();
  if (!fact) throw new Error("Say what to remember.");
  if (/[\x00-\x1f\x7f\u2028\u2029]/.test(fact) || /[\x00-\x1f\x7f\u2028\u2029]/.test(source ?? "")) throw new Error("A memory is one line. Suggest several separately, so each can be accepted or rejected.");
  if (until !== undefined && !isDay(until)) throw new Error("until must be a date like 2027-12-31.");
  if (until !== undefined && until < today) throw new Error("until is in the past, so this would never be given back.");
  return `- ${fact}${source?.trim() ? ` (source: ${source.trim()})` : ""}${until ? ` until:${until}` : ""}\n`;
}

/** What makes two memories the same, whatever their source or date. */
export const sameFact = (line: string): string =>
  line.replace(/^\s*[-*+]\s+/, "").replace(UNTIL, "").replace(/\s*\(source: [^)]*\)/, "").replace(/\s+/g, " ").trim().toLowerCase();

/** The text without lines whose last day has passed, or anything indented under them. */
export function withoutEnded(markdown: string, today: string): string {
  const out: string[] = [];
  let skipping: number | null = null;
  for (const line of markdown.split("\n")) {
    const depth = line.length - line.trimStart().length;
    if (skipping !== null && (line.trim() === "" || depth > skipping)) continue;
    skipping = null;
    const day = UNTIL.exec(line)?.[1];
    if (day && isDay(day) && day < today) skipping = depth;
    else out.push(line);
  }
  return `${out.join("\n").trimEnd()}\n`;
}

/** The blocks that contain every word asked for: a list item with what is under it, or a paragraph. */
export function matching(markdown: string, query: string): string[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const blocks: string[] = [];
  let open = false;
  for (const line of markdown.split("\n")) {
    if (line.trim() === "") { open = false; continue; }
    if (/^#{1,6}\s/.test(line)) { open = false; continue; }
    if (!open || /^(?:[-*+]|\d+[.)])\s/.test(line)) blocks.push(line);
    else blocks[blocks.length - 1] += `\n${line}`;
    open = true;
  }
  return blocks.filter((block) => words.every((word) => block.toLowerCase().includes(word)));
}
