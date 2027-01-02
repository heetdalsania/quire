import { fenceReader } from "./headings.js";

/**
 * The parts of a document that are wrong if they are only nearly right.
 *
 * An agent asked to reword a paragraph can change a figure or a link on the way, and nobody
 * notices, because the paragraph was meant to change. These are found by how they are written,
 * so they can be compared before and after without understanding the text.
 */

export const KEPT_KINDS = ["numbers", "links", "quotes", "code"] as const;
export type KeptKind = (typeof KEPT_KINDS)[number];

export const isKeptKind = (value: unknown): value is KeptKind => (KEPT_KINDS as readonly unknown[]).includes(value);

interface Found { at: number; value: string }

/** The text with its fenced code blocks blanked out, so offsets still match, and the blocks. */
function splitCode(markdown: string): { prose: string; blocks: Found[] } {
  const fence = fenceReader();
  const blocks: Found[] = [];
  const prose: string[] = [];
  let open: { at: number; lines: string[] } | null = null;
  let offset = 0;
  for (const line of markdown.split("\n")) {
    const place = fence(line);
    if (place === "open") open = { at: offset, lines: [line.trim().replace(/^[`~]+\s*/, "")] };
    else if (place === "inside") open!.lines.push(line);
    if (place === "close" || place === "outside") {
      if (open) blocks.push({ at: open.at, value: open.lines.join("\n") });
      open = null;
    }
    prose.push(place === "outside" ? line : " ".repeat(line.length));
    offset += line.length + 1;
  }
  if (open) blocks.push({ at: open.at, value: open.lines.join("\n") });
  return { prose: prose.join("\n"), blocks };
}

const NUMBER = /(?<![\p{L}\p{N}])[-+\u2212]?[$\u20ac\u00a3\u00a5]?\p{Nd}+(?:[.,:/-]\p{Nd}+)*%?|\p{Nd}+(?:[.,:/-]\p{Nd}+)*%?/gu;
/** Renumbering a list is not changing a fact in it. */
const LIST_NUMBER = /^[ \t>]*\p{Nd}+[.)](?=\s)/gmu;
// A link's target, a reference's target, [[a note]], or a bare address.
const LINK = /\]\(\s*<?((?:[^()\s<>]|\([^()\s]*\))+)|^ {0,3}\[[^\]\n]+\]:\s*<?([^\s<>]+)|\[\[([^\]|\n]+)|(https?:\/\/[^\s<>()"\]]+)/gm;
const QUOTE = /(?:^[ \t]*>.*(?:\n|$))+|(?<![\p{L}\p{N}])"(?=\S)((?:[^"\n]|\n(?![ \t]*\n))+)(?<=\S)"(?![\p{L}\p{N}])|\u201c((?:[^\u201c\u201d\n]|\n(?![ \t]*\n))+)\u201d/gmu;
const INLINE_CODE = /(?<!`)(`+)(?!`)((?:[^\n]|\n(?![ \t]*\n))+?)(?<!`)\1(?!`)/g;

const blank = (text: string): string => text.replace(/[^\n]/g, " ");
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

function find(markdown: string, kind: KeptKind): Found[] {
  if (kind === "numbers") {
    return [...markdown.replace(LIST_NUMBER, blank).matchAll(NUMBER)].map((m) => ({ at: m.index, value: m[0] }));
  }
  const { prose, blocks } = splitCode(markdown);
  if (kind === "links") {
    return [...prose.matchAll(LINK)].map((m) => ({ at: m.index, value: m[1] ?? m[2] ?? m[3] ?? m[4]!.replace(/[.,;:!?'*_]+$/, "") }));
  }
  if (kind === "quotes") {
    return [...prose.matchAll(QUOTE)].map((m) => ({ at: m.index, value: oneLine(m[1] ?? m[2] ?? m[0].replace(/^[ \t]*>/gm, "")) })).filter((q) => q.value !== "");
  }
  const inline = [...prose.matchAll(INLINE_CODE)].map((m) => ({ at: m.index, value: m[2]!.trim() }));
  return [...blocks, ...inline].sort((a, b) => a.at - b.at);
}

/** Everything of one kind in a document, in order. */
export const keptItems = (markdown: string, kind: KeptKind): string[] => find(markdown, kind).map((f) => f.value);

/** The two lists without what they share at each end, which is nearly all of a small edit. */
function differing(before: string[], after: string[]): [string[], string[]] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before.at(-1 - end) === after.at(-1 - end)) end++;
  return [before.slice(start, before.length - end), after.slice(start, after.length - end)];
}

function missing(before: string[], after: string[]): string[] {
  const left = new Map<string, number>();
  for (const item of after) left.set(item, (left.get(item) ?? 0) + 1);
  return before.filter((item) => {
    const count = left.get(item) ?? 0;
    left.set(item, count - 1);
    return count <= 0;
  });
}

/** What a change removed or altered. Things that only moved are still there. */
export function lostItems(before: string, after: string, kind: KeptKind): string[] {
  return before === after ? [] : missing(...differing(keptItems(before, kind), keptItems(after, kind)));
}

/**
 * The first thing a change lost or put in a different order, or null.
 *
 * Order matters here: swapping two figures keeps both of them and makes both wrong.
 */
export function firstLostOrMoved(before: string, after: string, kind: KeptKind): string | null {
  if (before === after) return null;
  const [was, now] = differing(keptItems(before, kind), keptItems(after, kind));
  let next = 0;
  for (const item of was) {
    while (next < now.length && now[next] !== item) next++;
    if (next === now.length) return missing(was, now)[0] ?? was[0]!;
    next++;
  }
  return null;
}
