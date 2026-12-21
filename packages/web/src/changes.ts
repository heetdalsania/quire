import diff from "fast-diff";
import { button, el, openDialog } from "./dialog.js";

/**
 * What changed, as sentences rather than lines.
 *
 * Someone who does not use git reads a document, not a diff, so changes are shown as the
 * paragraphs that changed, with added words underlined and removed words struck through.
 */

export interface Piece { kind: "same" | "added" | "removed"; text: string }

export interface ChangeSummary {
  added: number;
  removed: number;
  /** Each changed paragraph, with a little unchanged text around the change. */
  paragraphs: Piece[][];
  /** Where added text sits in the newer version, as [from, to) offsets. */
  insertions: Array<[number, number]>;
}

const words = (text: string): number => (text.match(/[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu) ?? []).length;

/** Word-by-word differences: each word becomes one character so the diff cannot split it. */
export function wordDiff(before: string, after: string): Piece[] {
  const vocabulary = new Map<string, string>();
  const tokens: string[] = [];
  const encode = (text: string): string => {
    let out = "";
    for (const token of text.match(/\s+|[\p{L}\p{N}'’_-]+|[^\s\p{L}\p{N}]/gu) ?? []) {
      let code = vocabulary.get(token);
      if (code === undefined) {
        // Characters past the basic plane would be split in two by the diff, so stay below it.
        if (tokens.length >= 0xd7ff) return text;
        code = String.fromCharCode(tokens.length + 1);
        vocabulary.set(token, code);
        tokens.push(token);
      }
      out += code;
    }
    return out;
  };
  const a = encode(before);
  const b = encode(after);
  const decode = (codes: string): string => [...codes].map((c) => tokens[c.charCodeAt(0) - 1] ?? "").join("");
  return diff(a, b).map(([op, codes]) => ({
    kind: op === diff.INSERT ? "added" as const : op === diff.DELETE ? "removed" as const : "same" as const,
    text: decode(codes),
  }));
}

export function summarize(before: string, after: string, context = 160): ChangeSummary {
  const pieces = wordDiff(before, after);
  const insertions: Array<[number, number]> = [];
  let at = 0;
  let added = 0;
  let removed = 0;
  for (const piece of pieces) {
    if (piece.kind === "added") {
      insertions.push([at, at + piece.text.length]);
      added += words(piece.text);
    }
    if (piece.kind === "removed") removed += words(piece.text);
    if (piece.kind !== "removed") at += piece.text.length;
  }

  // Cut the stream into paragraphs at blank lines in unchanged text, and keep the changed ones.
  const paragraphs: Piece[][] = [];
  let current: Piece[] = [];
  const flush = (): void => {
    if (current.some((p) => p.kind !== "same")) paragraphs.push(trim(current, context));
    current = [];
  };
  for (const piece of pieces) {
    if (piece.kind !== "same") { current.push(piece); continue; }
    const parts = piece.text.split(/(\n\s*\n)/);
    parts.forEach((part, i) => {
      if (i % 2 === 1) flush();
      else if (part) current.push({ kind: "same", text: part });
    });
  }
  flush();
  return { added, removed, paragraphs, insertions };
}

/** Long unchanged stretches inside a paragraph shrink to their ends. */
function trim(pieces: Piece[], context: number): Piece[] {
  return pieces.map((piece, i) => {
    if (piece.kind !== "same" || piece.text.length <= context * 2) return piece;
    const first = i === 0;
    const last = i === pieces.length - 1;
    if (first) return { kind: "same", text: `…${piece.text.slice(-context)}` };
    if (last) return { kind: "same", text: `${piece.text.slice(0, context)}…` };
    return { kind: "same", text: `${piece.text.slice(0, context)} … ${piece.text.slice(-context)}` };
  });
}

export function describeCounts(summary: Pick<ChangeSummary, "added" | "removed">): string {
  const parts = [];
  if (summary.added) parts.push(`${summary.added} word${summary.added === 1 ? "" : "s"} added`);
  if (summary.removed) parts.push(`${summary.removed} removed`);
  return parts.length ? parts.join(", ") : "Only spacing or punctuation changed";
}

export function renderRedline(summary: ChangeSummary): HTMLElement {
  const list = el("div", "", "redline");
  if (summary.paragraphs.length === 0) list.append(el("p", "Nothing changed.", "sheet-note"));
  for (const paragraph of summary.paragraphs.slice(0, 200)) {
    const p = el("p");
    for (const piece of paragraph) {
      p.append(piece.kind === "same" ? document.createTextNode(piece.text) : el(piece.kind === "added" ? "ins" : "del", piece.text));
    }
    list.append(p);
  }
  if (summary.paragraphs.length > 200) list.append(el("p", `And ${summary.paragraphs.length - 200} more changed paragraphs.`, "sheet-note"));
  return list;
}

export function openChanges(title: string, intro: string, before: string, after: string, extra: HTMLButtonElement[] = []): void {
  const summary = summarize(before, after);
  const dialog = openDialog("changes-dialog", title, [
    el("p", `${intro} ${describeCounts(summary)}.`),
    renderRedline(summary),
  ]);
  dialog.actions.append(...extra.map((b) => { const run = b.onclick; b.onclick = (e) => { dialog.close(); run?.call(b, e); }; return b; }), button("Close", dialog.close));
}
