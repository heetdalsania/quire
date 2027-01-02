import * as Y from "yjs";
import { acceptedText, committedText } from "./attribution.js";
import { firstLostOrMoved, isKeptKind, KEPT_KINDS, type KeptKind } from "./facts.js";
import { headingLines, headings } from "./headings.js";

/**
 * Agent leashes.
 *
 * A constraint written into a prompt is advice: the model can talk itself out of it, and
 * frequently does. A constraint enforced by the document cannot be argued with. Everything
 * here is checked where writes actually land, so it holds regardless of which agent
 * connects or what it was told.
 *
 * The policy lives in the document, so it travels with the file and applies to every
 * session rather than to whoever happened to configure their client.
 */

const POLICY_KEY = "agentPolicy";

export type AgentMode =
  /** Agents may edit directly. */
  | "edit"
  /** Agents may only propose; every write is marked as a suggestion. */
  | "propose"
  /** Agents may read but not write at all. */
  | "read-only";

export interface AgentPolicy {
  mode: AgentMode;
  /** Characters one agent may insert before a person has to step in. See BudgetLedger. */
  maxInserts: number;
  /** Characters one agent may delete before a person has to step in. */
  maxDeletes: number;
  /**
   * Headings whose sections agents must not touch, matched on heading text. A section
   * includes the smaller headings under it.
   * Empty means no locked sections.
   */
  lockedSections: string[];
  /**
   * The only sections agents may change, matched like locked ones. Everything else has to come
   * out of an edit exactly as it went in. Empty means agents may change any section.
   */
  onlySections: string[];
  /**
   * What has to survive an agent's edit wherever it is: the numbers, links, quotes or code
   * already in the document, in the same order. Adding more is fine.
   */
  keep: KeptKind[];
  /**
   * Unresolved comments one agent may have open on the document; 0 means no limit.
   *
   * Agents comment far more readily than people, and a page of agent comments is a page
   * nobody reads. Past the limit an agent has to wait for answers, or resolve its own.
   */
  maxOpenComments: number;
}

export const DEFAULT_POLICY: AgentPolicy = {
  mode: "edit",
  maxInserts: 20_000,
  // Deliberately far tighter than inserts. Runaway deletion is the failure that loses
  // work; runaway insertion is merely noisy and is trivially reverted by author.
  maxDeletes: 2_000,
  lockedSections: [],
  onlySections: [],
  keep: [],
  maxOpenComments: 10,
};

const STRICTNESS: Record<AgentMode, number> = { edit: 0, propose: 1, "read-only": 2 };

export const isAgentMode = (value: unknown): value is AgentMode => typeof value === "string" && Object.hasOwn(STRICTNESS, value);

/**
 * The document's policy, with anything unusable replaced by something safe.
 *
 * Any client can write this map, and a value that is not understood must not count as
 * permission: compared with a budget, a word or NaN would never be exceeded. A mode nobody
 * knows is read-only, and a number that is not a whole one is the default. So is a contract that
 * cannot be read: guessing at what it allowed would be guessing at permission.
 */
export function readPolicy(doc: Y.Doc): AgentPolicy {
  const stored = doc.getMap<unknown>(POLICY_KEY);
  const count = (key: "maxInserts" | "maxDeletes" | "maxOpenComments"): number => {
    const value = stored.get(key);
    return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : DEFAULT_POLICY[key];
  };
  const mode = stored.get("mode") ?? DEFAULT_POLICY.mode;
  const locked = stored.get("lockedSections");
  const only = stored.get("onlySections") ?? [];
  const keep = stored.get("keep") ?? [];
  const onlyReads = Array.isArray(only) && only.every((s) => typeof s === "string");
  const keepReads = Array.isArray(keep) && keep.every(isKeptKind);
  return {
    mode: isAgentMode(mode) && onlyReads && keepReads ? mode : "read-only",
    maxInserts: count("maxInserts"),
    maxDeletes: count("maxDeletes"),
    lockedSections: Array.isArray(locked) ? locked.filter((s): s is string => typeof s === "string") : [],
    onlySections: onlyReads ? only : [],
    // In one order, so the same choice always reads the same.
    keep: keepReads ? KEPT_KINDS.filter((kind) => keep.includes(kind)) : [],
    maxOpenComments: count("maxOpenComments"),
  };
}

/** 0 means no limit, so it is the loosest value rather than the tightest. */
const limitOf = (n: number): number => (n > 0 ? n : Number.POSITIVE_INFINITY);

/**
 * What an agent would loosen by moving from one policy to another, or [] if nothing.
 *
 * An agent may tighten its own leash, never loosen it; otherwise an agent that ran out of
 * budget could raise the budget and carry on, which is the failure the budget exists for.
 */
export function loosenedBy(before: AgentPolicy, after: AgentPolicy): string[] {
  const out: string[] = [];
  if (STRICTNESS[after.mode] < STRICTNESS[before.mode]) out.push("mode");
  if (after.maxInserts > before.maxInserts) out.push("insert budget");
  if (after.maxDeletes > before.maxDeletes) out.push("delete budget");
  if (limitOf(after.maxOpenComments) > limitOf(before.maxOpenComments)) out.push("open comment limit");
  if (before.lockedSections.some((s) => !after.lockedSections.includes(s))) out.push("locked sections");
  const allowed = new Set(before.onlySections.map(headingName));
  if (allowed.size > 0 && (after.onlySections.length === 0 || after.onlySections.some((s) => !allowed.has(headingName(s))))) out.push("sections it may change");
  if (before.keep.some((kind) => !after.keep.includes(kind))) out.push("what it must keep");
  return out;
}

export function writePolicy(doc: Y.Doc, policy: Partial<AgentPolicy>): AgentPolicy {
  const next = { ...readPolicy(doc), ...policy };
  const stored = doc.getMap<unknown>(POLICY_KEY);
  doc.transact(() => {
    stored.set("mode", next.mode);
    stored.set("maxInserts", next.maxInserts);
    stored.set("maxDeletes", next.maxDeletes);
    stored.set("lockedSections", next.lockedSections);
    stored.set("onlySections", next.onlySections);
    stored.set("keep", next.keep);
    stored.set("maxOpenComments", next.maxOpenComments);
  }, "policy");
  return next;
}

export interface UpdateShape {
  inserted: number;
  deleted: number;
}

/**
 * Measure what an incoming update would do, without applying it.
 *
 * Yjs updates are opaque bytes on the wire, so enforcing a budget means decoding them
 * first. Insertions are counted from string content in the struct list; deletions come
 * from the delete set, which records ranges of clocks rather than characters -- close
 * enough to a character count for budgeting, and it errs high, which is the safe
 * direction for a limit.
 *
 * Given the document, only what is new to it counts. A client that reconnects resends every
 * deletion it knows of, and paying for those again would use up a budget by reconnecting.
 */
export function measureUpdate(update: Uint8Array, doc?: Y.Doc): UpdateShape {
  let inserted = 0;
  let deleted = 0;
  try {
    const decoded = Y.decodeUpdate(update);
    for (const struct of decoded.structs) {
      const content = (struct as { content?: { str?: string; getLength?: () => number } }).content;
      if (typeof content?.str !== "string") continue;
      const known = doc ? Y.getState(doc.store, struct.id.client) - struct.id.clock : 0;
      inserted += Math.max(0, content.str.length - Math.max(0, known));
    }
    // ds.clients is a Map keyed by client id, not a plain object -- Object.values on it
    // silently yields nothing, which reads as "no deletions" and disables the budget.
    const clients = decoded.ds.clients as unknown as
      | Map<number, Array<{ clock: number; len: number }>>
      | Record<string, Array<{ clock: number; len: number }>>;
    const buckets: Array<[number, Array<{ clock: number; len: number }>]> =
      clients instanceof Map ? [...clients.entries()] : Object.entries(clients ?? {}).map(([k, v]) => [Number(k), v]);
    for (const [client, ranges] of buckets) {
      for (const range of ranges) deleted += doc ? notYetDeleted(doc, client, range) : range.len;
    }
  } catch {
    // Undecodable updates are rejected elsewhere; report nothing rather than guessing.
  }
  return { inserted, deleted };
}

/** How much of a range of clocks the document still has, counting what it has never seen. */
function notYetDeleted(doc: Y.Doc, client: number, range: { clock: number; len: number }): number {
  const end = range.clock + range.len;
  let live = 0;
  for (let clock = range.clock; clock < end; ) {
    const found = structAt(doc, client, clock);
    if (!found) return live + end - clock;
    const next = Math.min(end, found.id.clock + Math.max(1, found.length));
    if (!found.deleted) live += next - clock;
    clock = next;
  }
  return live;
}

/** Running totals for one agent on one document. */
export class AgentBudget {
  private inserted = 0;
  private deleted = 0;

  constructor(private policy: AgentPolicy) {}

  update(policy: AgentPolicy): void {
    this.policy = policy;
  }

  /** Start again from nothing spent. Only ever on a person's say-so. */
  reset(): void {
    this.inserted = 0;
    this.deleted = 0;
  }

  get spent(): UpdateShape {
    return { inserted: this.inserted, deleted: this.deleted };
  }

  get remaining(): UpdateShape {
    return {
      inserted: Math.max(0, this.policy.maxInserts - this.inserted),
      deleted: Math.max(0, this.policy.maxDeletes - this.deleted),
    };
  }

  /**
   * Decide whether an update may be applied, and account for it if so.
   *
   * Rejected updates are not counted: an agent that hits its ceiling should not also be
   * punished for the attempt.
   */
  admit(shape: UpdateShape): { allowed: boolean; reason?: string } {
    if (this.policy.mode === "read-only") {
      return { allowed: false, reason: "This document is read-only for agents." };
    }
    if (this.deleted + shape.deleted > this.policy.maxDeletes) {
      return {
        allowed: false,
        reason: `Deletion budget exhausted (${this.policy.maxDeletes} characters). A person can raise or reset it in the Insight panel.`,
      };
    }
    if (this.inserted + shape.inserted > this.policy.maxInserts) {
      return {
        allowed: false,
        reason: `Insertion budget exhausted (${this.policy.maxInserts} characters). A person can raise or reset it in the Insight panel.`,
      };
    }
    this.inserted += shape.inserted;
    this.deleted += shape.deleted;
    return { allowed: true };
  }
}

/** Agents remembered per document, and the longest id one may give itself. */
const MAX_AGENTS = 200;
const MAX_AGENT_ID = 128;

/**
 * What each agent has spent on one document, for as long as the host runs.
 *
 * A budget kept with the connection starts again whenever the agent reconnects, and a refused
 * agent has to reconnect, so it never really ran out. This outlives connections instead.
 *
 * Nothing is ever forgotten to make room, since that would hand an agent over its limit a new
 * budget. Agents past the limit share one, as do those that do not say who they are.
 */
export class BudgetLedger {
  private readonly agents = new Map<string, AgentBudget>();
  private readonly shared = new AgentBudget(DEFAULT_POLICY);

  budgetFor(agentId: string | null | undefined): AgentBudget {
    if (!agentId?.trim() || agentId.length > MAX_AGENT_ID || /[\x00-\x1f\x7f]/.test(agentId)) return this.shared;
    const known = this.agents.get(agentId);
    if (known) return known;
    if (this.agents.size >= MAX_AGENTS) return this.shared;
    const budget = new AgentBudget(DEFAULT_POLICY);
    this.agents.set(agentId, budget);
    return budget;
  }

  /** What has been used so far. The shared budget has no agent id. */
  spent(): Array<UpdateShape & { agentId: string | null }> {
    const all: Array<[string | null, AgentBudget]> = [...this.agents, [null, this.shared]];
    return all.map(([agentId, budget]) => ({ agentId, ...budget.spent })).filter((s) => s.inserted > 0 || s.deleted > 0);
  }

  /** Give every agent a new budget. Emptied in place, because open connections hold them. */
  reset(): void {
    for (const budget of [...this.agents.values(), this.shared]) budget.reset();
  }
}

export interface Section {
  heading: string;
  from: number;
  to: number;
}

/** Split a Markdown document at every heading, so each stretch of text is in one section. */
export function sections(markdown: string): Section[] {
  const found = headings(markdown);
  return found.map(({ text, from }, i) => ({ heading: text, from, to: found[i + 1]?.from ?? markdown.length }));
}

/** Headings are matched on their words, not on case, emphasis or closing marks. */
export const headingName = (heading: string): string =>
  heading.replace(/[ \t]+#+[ \t]*$/, "").replace(/[*_`]/g, "").trim().toLowerCase();

/**
 * Character ranges an agent must not touch, given the document's locked headings.
 *
 * A locked section runs to the next heading of the same or a higher level, so what is nested
 * in it is locked too, and a `# comment` in a code block does not end it.
 *
 * A locked heading counts even when it is inside a code block. Someone typing the opening
 * marks of a block above it would otherwise unlock everything below until they typed the
 * closing ones.
 */
export function lockedRanges(markdown: string, locked: string[]): Section[] {
  if (locked.length === 0) return [];
  const wanted = new Set(locked.map(headingName));
  const lines = headingLines(markdown);
  return lines.filter((h) => wanted.has(headingName(h.text))).map(({ text, from, level }) => ({
    heading: text,
    from,
    to: lines.find((h) => h.real && h.from > from && h.level <= level)?.from ?? markdown.length,
  }));
}

export function isRangeLocked(
  markdown: string,
  locked: string[],
  from: number,
  to: number,
): Section | null {
  return lockedRanges(markdown, locked).find((s) => from < s.to && to > s.from) ?? null;
}

export const lockedMessage = (heading: string): string => `"${heading}" is locked against agent edits in this document.`;

interface Chunk {
  text: string;
  /** Everything else recorded on this stretch, in one comparable string. */
  marks: string;
}

/** A document as stretches of text with their marks; neighbours that match are joined. */
function chunksOf(text: Y.Text): Chunk[] {
  const out: Chunk[] = [];
  for (const op of text.toDelta() as Array<{ insert?: unknown; attributes?: Record<string, unknown> }>) {
    if (typeof op.insert !== "string" || op.insert.length === 0) continue;
    const marks = JSON.stringify(Object.entries(op.attributes ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));
    const last = out.at(-1);
    if (last?.marks === marks) last.text += op.insert;
    else out.push({ text: op.insert, marks });
  }
  return out;
}

const readChunks = (text: Y.Text | string): Chunk[] => (typeof text === "string" ? [{ text, marks: "" }] : chunksOf(text));

function chunksBetween(chunks: Chunk[], from: number, to: number): Chunk[] {
  const inside: Chunk[] = [];
  let at = 0;
  for (const chunk of chunks) {
    const text = chunk.text.slice(Math.max(0, from - at), Math.max(0, to - at));
    if (text) inside.push({ text, marks: chunk.marks });
    at += chunk.text.length;
  }
  return inside;
}

/** Each locked section's heading, with its content in a form that can be compared. */
function lockedContents(chunks: Chunk[], locked: string[]): Array<{ heading: string; content: string }> {
  return lockedRanges(chunks.map((c) => c.text).join(""), locked)
    .map(({ heading, from, to }) => ({ heading, content: JSON.stringify(chunksBetween(chunks, from, to)) }));
}

/**
 * The first locked section that is not the same afterwards, or null when all of them are.
 *
 * Text that ends up inside a section counts as changing it, wherever it was typed. Losing the
 * heading counts too, since the heading is what the lock is attached to. Given live text, the
 * marks are compared as well: a proposed deletion changes a section without changing its words.
 */
export function changedLockedSection(before: Y.Text | string, after: Y.Text | string, locked: string[]): string | null {
  if (locked.length === 0) return null;
  const read = (text: Y.Text | string) => lockedContents(readChunks(text), locked);
  const now = read(after);
  let next = 0;
  for (const section of read(before)) {
    while (next < now.length && now[next]!.content !== section.content) next++;
    if (next === now.length) return section.heading;
    next++;
  }
  return null;
}

/**
 * The parts of a document agents may not change, when only some sections are open to them.
 *
 * An open section is marked by a null, so taking one away is a change even at the end of the
 * document. Unlike a lock, a heading in a code block does not count: here it would open text
 * rather than close it.
 */
function closedParts(chunks: Chunk[], open: string[]): Array<Chunk[] | null> {
  const markdown = chunks.map((c) => c.text).join("");
  const wanted = new Set(open.map(headingName));
  const found = headings(markdown);
  const closed: Array<{ from: number; to: number } | null> = [];
  let at = 0;
  for (const h of found) {
    // Inside an open section already, as a smaller heading in it or another of the same name.
    if (!wanted.has(headingName(h.text)) || h.from < at) continue;
    if (h.from > at || closed.at(-1) !== null) closed.push({ from: at, to: h.from }, null);
    at = found.find((next) => next.from > h.from && next.level <= h.level)?.from ?? markdown.length;
  }
  closed.push({ from: at, to: markdown.length });
  return closed.map((range) => range && chunksBetween(chunks, range.from, range.to));
}

const mayOnlyChange = (open: string[]): string => `Agents may only change ${open.map((s) => `"${s}"`).join(", ")} in this document.`;

const mustKeep = (kind: KeptKind, lost: string): string =>
  `Agents must keep the ${kind} in this document as they are, in the same order. This edit loses or moves "${lost.length > 80 ? `${lost.slice(0, 80)}...` : lost}".`;

/**
 * Which rule about content a change breaks, in words for whoever made it, or null.
 *
 * Given live text, suggestions count as well: a section has to keep its marks, and what must be
 * kept has to survive both in the file and once every suggestion is accepted.
 */
export function brokenContract(
  before: Y.Text | string,
  after: Y.Text | string,
  policy: Pick<AgentPolicy, "lockedSections" | "onlySections" | "keep">,
): string | null {
  const locked = changedLockedSection(before, after, policy.lockedSections);
  if (locked !== null) return lockedMessage(locked);
  if (policy.onlySections.length > 0) {
    const closed = (text: Y.Text | string) => JSON.stringify(closedParts(readChunks(text), policy.onlySections));
    if (closed(before) !== closed(after)) return mayOnlyChange(policy.onlySections);
  }
  if (policy.keep.length === 0) return null;
  const views = (text: Y.Text | string) => (typeof text === "string" ? [text] : [committedText(text), acceptedText(text)]);
  const now = views(after);
  for (const [i, was] of views(before).entries()) {
    for (const kind of policy.keep) {
      const lost = firstLostOrMoved(was, now[i]!, kind);
      if (lost !== null) return mustKeep(kind, lost);
    }
  }
  return null;
}

/** A section one agent is working on. Others leave it alone until then; people need not. */
export interface ClaimedSection {
  heading: string;
  name: string;
  /** When the claim runs out, in milliseconds. */
  until: number;
}

export const minutesLeft = (until: number): number => Math.max(1, Math.ceil((until - Date.now()) / 60_000));

/** Which other agent's section a change would alter, in words, or null. */
export function brokenClaim(before: Y.Text | string, after: Y.Text | string, claims: ClaimedSection[]): string | null {
  const taken = claims.find((c) => changedLockedSection(before, after, [c.heading]) !== null);
  return taken ? `${taken.name} is working on "${taken.heading}" for up to ${minutesLeft(taken.until)} more minutes. Work on another section, or try again later.` : null;
}

/**
 * Why a document with a mode, locks or a contract to keep must refuse this agent update.
 *
 * The update is tried on a copy and judged by what it did, so it does not matter which tool
 * or client produced it. Null means it may be applied.
 */
export function brokenLimit(doc: Y.Doc, update: Uint8Array, claims: ClaimedSection[] = []): string | null {
  const policy = readPolicy(doc);
  // Read-only refuses everything elsewhere, and an ordinary document should not pay for a copy.
  const restricted = claims.length > 0 || policy.lockedSections.length > 0 || policy.onlySections.length > 0 || policy.keep.length > 0;
  if (policy.mode === "read-only" || (policy.mode === "edit" && !restricted)) return null;
  const copy = new Y.Doc();
  try {
    // This carries updates still waiting for an earlier one, so completing them is judged too.
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    Y.applyUpdate(copy, update);
    if (isIncomplete(update, copy)) return "This edit builds on one the document does not have. Read the document again before retrying.";
    const before = doc.getText("content");
    const after = copy.getText("content");
    if (policy.mode !== "edit" && committedText(after) !== committedText(before)) {
      return "Agents can only propose changes to this document. Send the edit as a suggestion for a person to accept.";
    }
    return brokenContract(before, after, policy) ?? brokenClaim(before, after, claims);
  } catch {
    return "This edit could not be read, so it was not applied.";
  } finally {
    copy.destroy();
  }
}

/**
 * Whether part of an update is still waiting after being applied.
 *
 * Yjs keeps such a part and applies it once whatever it depends on arrives, which may be
 * someone else's edit. Nobody would be checking it by then.
 */
function isIncomplete(update: Uint8Array, applied: Y.Doc): boolean {
  const decoded = Y.decodeUpdate(update);
  if (decoded.structs.some((s) => s.id.clock + s.length > Y.getState(applied.store, s.id.client))) return true;
  for (const [client, ranges] of decoded.ds.clients) {
    if (ranges.some((r) => r.clock + r.len > Y.getState(applied.store, client))) return true;
  }
  return false;
}

/**
 * Which root types an update touches.
 *
 * This is what makes a comment-only link enforceable rather than advisory, and it is
 * fiddlier than it looks. Yjs only encodes a parent's *name* for an item that has no
 * neighbour; an insert made next to existing text carries an origin instead, and the
 * parent is inferred at apply time from the item beside it. Classifying only the explicit
 * names therefore sees nothing for virtually every real edit -- which reads as "touches
 * nothing" and lets it straight through.
 *
 * So unnamed parents are resolved by following the origin back into the document, and
 * anything still unresolved is reported as unknown. Deletions get the same treatment:
 * they reference clock ranges rather than parents, so they are looked up too.
 */
export function updateTargets(update: Uint8Array, doc: Y.Doc): Set<string> {
  const targets = new Set<string>();
  try {
    const decoded = Y.decodeUpdate(update);
    // A new map inside a new array item names its parent by an id that only exists in this
    // same update, so look there as well as in the document.
    const incoming = decoded.structs as unknown as StructLike[];
    const find = (client: number, clock: number): StructLike | null =>
      structAt(doc, client, clock) ??
      incoming.find((s) => s.id.client === client && s.id.clock <= clock && clock < s.id.clock + Math.max(1, s.length)) ??
      null;

    for (const struct of decoded.structs) {
      const name = resolveTarget(struct, doc, 0, find);
      if (name) targets.add(name);
    }

    const clients = decoded.ds.clients as unknown as
      | Map<number, Array<{ clock: number; len: number }>>
      | Record<string, Array<{ clock: number; len: number }>>;
    const buckets: Array<[number, Array<{ clock: number; len: number }>]> =
      clients instanceof Map
        ? [...clients.entries()]
        : Object.entries(clients ?? {}).map(([k, v]) => [Number(k), v]);

    for (const [clientId, ranges] of buckets) {
      for (const range of ranges) {
        for (let clock = range.clock; clock < range.clock + range.len; ) {
          const found = structAt(doc, clientId, clock);
          if (!found) {
            // Deleting something this document has never seen is unattributable.
            targets.add(UNKNOWN_TARGET);
            break;
          }
          targets.add(resolveTarget(found, doc, 0, find) ?? UNKNOWN_TARGET);
          clock = found.id.clock + Math.max(1, found.length);
        }
      }
    }
  } catch {
    targets.add(UNKNOWN_TARGET);
  }
  return targets;
}

/** Reported when an update cannot be attributed to a root type. */
export const UNKNOWN_TARGET = "?";

interface StructLike {
  id: { client: number; clock: number };
  length: number;
  deleted?: boolean;
  parent?: unknown;
  origin?: { client: number; clock: number } | null;
  rightOrigin?: { client: number; clock: number } | null;
}

/** Find the struct covering a clock, by binary search over a client's ordered structs. */
function structAt(doc: Y.Doc, client: number, clock: number): StructLike | null {
  const structs = doc.store.clients.get(client) as unknown as StructLike[] | undefined;
  if (!structs || structs.length === 0) return null;

  let low = 0;
  let high = structs.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const struct = structs[mid]!;
    if (clock < struct.id.clock) high = mid - 1;
    else if (clock >= struct.id.clock + struct.length) low = mid + 1;
    else return struct;
  }
  return null;
}

/** The root type a struct belongs to, following origins when the parent is not encoded. */
function resolveTarget(
  struct: unknown,
  doc: Y.Doc,
  depth: number,
  find: (client: number, clock: number) => StructLike | null = (client, clock) => structAt(doc, client, clock),
): string | null {
  if (depth > 24) return UNKNOWN_TARGET;
  const item = struct as StructLike;

  if (typeof item.parent === "string") return item.parent;
  if (isId(item.parent)) {
    // Decoded from an update: the parent is the item holding the nested type, by id.
    const holder = find(item.parent.client, item.parent.clock);
    return holder ? resolveTarget(holder, doc, depth + 1, find) : UNKNOWN_TARGET;
  }
  if (item.parent) return rootNameOf(item.parent, doc) ?? UNKNOWN_TARGET;

  // No encoded parent: this item was inserted beside another, so ask that one.
  for (const origin of [item.origin, item.rightOrigin]) {
    if (!origin) continue;
    const neighbour = find(origin.client, origin.clock);
    if (neighbour) return resolveTarget(neighbour, doc, depth + 1, find);
  }
  return null;
}

function isId(value: unknown): value is { client: number; clock: number } {
  const v = value as { client?: unknown; clock?: unknown; _item?: unknown } | null;
  return !!v && typeof v.client === "number" && typeof v.clock === "number" && !("_item" in v);
}

/** Walk up to the root type and report the name it is registered under. */
function rootNameOf(type: unknown, doc: Y.Doc): string | null {
  let current = type as { _item?: { parent?: unknown } | null } | null;
  for (let depth = 0; current && depth < 32; depth++) {
    const item = current._item;
    if (!item) break;
    current = item.parent as typeof current;
  }
  for (const [name, root] of doc.share.entries()) {
    if (root === (current as unknown)) return name;
  }
  return null;
}

/** Root types a comment-only participant may write to. */
/** What a comment link may change: comments, and approving a version, but never the text. */
export const COMMENT_ROLE_ROOTS = new Set(["comments", "authors", "signoffs"]);

export function isCommentOnlyUpdate(update: Uint8Array, doc: Y.Doc): boolean {
  const targets = updateTargets(update, doc);
  // An update that classifies as nothing is either genuinely empty or something we could
  // not read. Only the first is safe, so require it to be provably empty.
  if (targets.size === 0) return isEmptyUpdate(update);
  return [...targets].every((name) => COMMENT_ROLE_ROOTS.has(name));
}

/** True when an update carries neither content nor deletions. */
function isEmptyUpdate(update: Uint8Array): boolean {
  try {
    const decoded = Y.decodeUpdate(update);
    if (decoded.structs.length > 0) return false;
    const clients = decoded.ds.clients as unknown as Map<number, unknown[]> | Record<string, unknown[]>;
    const buckets = clients instanceof Map ? [...clients.values()] : Object.values(clients ?? {});
    return buckets.every((ranges) => (ranges as unknown[]).length === 0);
  } catch {
    return false;
  }
}
