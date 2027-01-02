import { mkdirSync, renameSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * What happened in the vault, and who said they did it.
 *
 * A team trial kept asking "did that actually get recorded?". This answers it from what the
 * host itself observed: edits it applied, refusals it sent, people arriving and leaving,
 * reverts, task changes and files changed outside Quire. Names are whatever the person or
 * agent called themselves. Quire has no accounts, so nothing here is a verified identity,
 * and every entry says how it arrived rather than claiming more than the host saw.
 */

export type ActivityKind =
  | "edit" | "comment" | "joined" | "left" | "refused" | "revert" | "restore" | "task" | "external" | "version"
  | "claim" | "deleted" | "recovered" | "review" | "signoff";
export type ActivityVia = "browser" | "mcp" | "filesystem" | "host";

export interface ActivityEvent {
  id: number;
  at: number;
  kind: ActivityKind;
  path: string;
  /** Self-reported display name; the empty string when nobody announced one. */
  actor: string;
  actorKind: "human" | "agent" | "unknown";
  via: ActivityVia;
  detail?: string;
  inserted?: number;
  deleted?: number;
  /** Numbers, links, quotes and code an agent's edit changed or removed, the first few. */
  lost?: string[];
}

export type ActivityInput = Omit<ActivityEvent, "id" | "at"> & { at?: number };

/** Consecutive edits by one actor in one document fold into one entry this long. */
const COALESCE_MS = 60_000;
/** A reconnect inside this window is a blip, not someone leaving and coming back. */
const REJOIN_MS = 15_000;
const LIMIT = 1000;
/** Enough to make someone look, without keeping a second copy of the document. */
export const MAX_LOST = 5;

export class ActivityLog {
  private events: ActivityEvent[] = [];
  private nextId = 1;
  private saveTimer: NodeJS.Timeout | null = null;
  private readonly listeners = new Set<(event: ActivityEvent) => void>();

  constructor(private readonly file: string | null = null) {
    if (!file) return;
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as { events?: unknown };
      if (Array.isArray(saved.events)) {
        this.events = saved.events.filter(isEvent).slice(-LIMIT);
        this.nextId = Math.max(0, ...this.events.map((e) => e.id)) + 1;
      }
    } catch {
      // Missing or unreadable history starts empty. It is a convenience, not a ledger.
    }
  }

  onRecord(listener: (event: ActivityEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  record(input: ActivityInput): ActivityEvent | null {
    const at = input.at ?? Date.now();
    const last = [...this.events].reverse().find((e) => e.path === input.path && e.actor === input.actor);

    if (input.kind === "joined" && last?.kind === "left" && at - last.at < REJOIN_MS) {
      this.events.splice(this.events.indexOf(last), 1);
      this.changed(null);
      return null;
    }
    if (input.kind === "edit" && last?.kind === "edit" && last.via === input.via && at - last.at < COALESCE_MS) {
      last.inserted = (last.inserted ?? 0) + (input.inserted ?? 0);
      last.deleted = (last.deleted ?? 0) + (input.deleted ?? 0);
      const lost = [...new Set([...(last.lost ?? []), ...(input.lost ?? [])])].slice(0, MAX_LOST);
      if (lost.length) last.lost = lost;
      last.at = at;
      this.changed(last);
      return last;
    }

    const event: ActivityEvent = { ...input, at, id: this.nextId++ };
    this.events.push(event);
    if (this.events.length > LIMIT) this.events.splice(0, this.events.length - LIMIT);
    this.changed(event);
    return event;
  }

  /** Newest first. `paths` limits the result to documents a share link may see. */
  list(options: { path?: string | null; paths?: string[] | null; limit?: number } = {}): ActivityEvent[] {
    const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
    const out: ActivityEvent[] = [];
    for (let i = this.events.length - 1; i >= 0 && out.length < limit; i--) {
      const event = this.events[i]!;
      if (options.path && event.path !== options.path) continue;
      if (options.paths && !options.paths.includes(event.path)) continue;
      out.push({ ...event });
    }
    return out;
  }

  rename(from: string, to: string): void {
    for (const event of this.events) if (event.path === from) event.path = to;
    this.changed(null);
  }

  flush(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const temp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify({ version: 1, events: this.events }), { mode: 0o600 });
      renameSync(temp, this.file);
    } catch {
      // Losing recent history is preferable to failing an edit because a log could not save.
    }
  }

  private changed(event: ActivityEvent | null): void {
    if (event) for (const listener of this.listeners) listener({ ...event });
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), 2000);
    this.saveTimer.unref?.();
  }
}

function isEvent(value: unknown): value is ActivityEvent {
  const e = value as ActivityEvent;
  return !!e && typeof e.id === "number" && typeof e.at === "number" && typeof e.kind === "string" &&
    typeof e.path === "string" && typeof e.actor === "string";
}
