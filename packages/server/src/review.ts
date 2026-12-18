import { createHash } from "node:crypto";
import {
  ATTR_AUTHOR, ATTR_PROPOSED_BY, ATTR_RUN, ATTR_SUGGEST_DELETE, ATTR_SUGGEST_INSERT,
  type DocHandle, acceptSuggestion, getRun, knownAuthors, rejectSuggestion,
} from "@quire/bridge";

/**
 * Deciding on many suggestions at once, across documents.
 *
 * An agent's work arrives as one suggestion per edit, so a person reviewing it was left to
 * open every file and press Accept on every card. The risk in deciding in bulk is approving
 * something nobody looked at, so each decision names the exact suggestion it was made about:
 * one that arrived or changed since the list was read is left waiting.
 */

const SHOWN = 2000;

export interface PendingSuggestion {
  path: string;
  id: string;
  /** Fingerprint of everything the suggestion would do. */
  digest: string;
  authorId: string | null;
  authorName: string;
  kind: "human" | "agent";
  line: number;
  removed: string;
  inserted: string;
  /** True when the text above was shortened for display. */
  shortened: boolean;
  /** Why, in the proposer's own words, when they said. */
  reason: string | null;
  at: number | null;
}

interface Gathered {
  by: string | null;
  run: string | null;
  from: number;
  deletesTo: number;
  removed: string;
  inserted: string;
}

function gather(handle: DocHandle): Map<string, Gathered> {
  const found = new Map<string, Gathered>();
  let offset = 0;
  for (const op of handle.text.toDelta() as Array<{ insert?: string; attributes?: Record<string, string> }>) {
    if (typeof op.insert !== "string") continue;
    const from = offset;
    offset += op.insert.length;
    const marks = op.attributes ?? {};
    const inserting = marks[ATTR_SUGGEST_INSERT];
    const deleting = marks[ATTR_SUGGEST_DELETE];
    // One person's proposed text can itself be proposed for deletion by another.
    for (const id of new Set([inserting, deleting])) {
      if (!id) continue;
      const entry = found.get(id) ?? { by: null, run: null, from, deletesTo: 0, removed: "", inserted: "" };
      if (id === deleting) {
        entry.removed += op.insert;
        entry.deletesTo = offset;
        entry.by ??= marks[ATTR_PROPOSED_BY] ?? marks[ATTR_AUTHOR] ?? null;
      } else {
        entry.inserted += op.insert;
        entry.by = marks[ATTR_AUTHOR] ?? entry.by;
        entry.run ??= marks[ATTR_RUN] ?? null;
      }
      found.set(id, entry);
    }
  }
  return found;
}

const digestOf = (entry: Gathered): string =>
  createHash("sha256").update(JSON.stringify([entry.by, entry.removed, entry.inserted])).digest("hex").slice(0, 24);

export function listPending(handle: DocHandle): PendingSuggestion[] {
  const entries = gather(handle);
  if (entries.size === 0) return [];
  const authors = knownAuthors(handle.doc);
  const full = handle.text.toString();
  return [...entries].map(([id, entry]) => {
    const author = entry.by ? authors[entry.by] : undefined;
    const run = entry.run ? getRun(handle.doc, entry.run) : null;
    return {
      path: handle.path, id, digest: digestOf(entry),
      authorId: entry.by,
      authorName: author?.name ?? "Someone",
      kind: author?.kind === "agent" ? "agent" : "human",
      line: full.slice(0, entry.from).split("\n").length,
      removed: entry.removed.slice(0, SHOWN), inserted: entry.inserted.slice(0, SHOWN),
      shortened: entry.removed.length > SHOWN || entry.inserted.length > SHOWN,
      reason: run?.prompt?.slice(0, 500) ?? null,
      at: run?.startedAt ?? null,
    };
  });
}

export interface Decision { id: string; digest: string }
export interface DecisionResult { done: PendingSuggestion[]; skipped: Array<{ id: string; why: string }> }

/**
 * Apply decisions to one document. `beforeChange` runs once, only if something will change.
 * `protectedStart` is where an append-only log begins; nothing is deleted from there on.
 */
export function decide(
  handle: DocHandle, action: "accept" | "reject", decisions: Decision[],
  options: { protectedStart?: number; beforeChange?: () => void } = {},
): DecisionResult {
  const entries = gather(handle);
  const listed = new Map(listPending(handle).map((item) => [item.id, item]));
  const result: DecisionResult = { done: [], skipped: [] };
  for (const { id, digest } of decisions) {
    const entry = entries.get(id);
    if (!entry) result.skipped.push({ id, why: "already decided or withdrawn" });
    else if (digestOf(entry) !== digest) result.skipped.push({ id, why: "changed since you looked at it" });
    else if (action === "accept" && entry.removed && entry.deletesTo > (options.protectedStart ?? Infinity)) {
      result.skipped.push({ id, why: "it would remove text from the append-only log" });
    } else if (!result.done.some((item) => item.id === id)) result.done.push(listed.get(id)!);
  }
  if (result.done.length === 0) return result;
  options.beforeChange?.();
  handle.doc.transact(() => {
    for (const { id } of result.done) (action === "accept" ? acceptSuggestion : rejectSuggestion)(handle.text, id);
  }, `suggestion:${action}`);
  return result;
}
