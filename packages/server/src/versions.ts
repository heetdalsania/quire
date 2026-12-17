import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Earlier copies of each document, as plain Markdown files.
 *
 * Reverting an agent removes what it added. It cannot bring back what the agent deleted,
 * nor what another program overwrote on disk, because by then nothing holds that text. So
 * a copy is kept just before those moments, and now and then while people write.
 *
 * They are ordinary files under `.quire/versions/<document path>/`, so they can be read and
 * copied back by hand even if Quire itself will not start. They never leave this machine.
 */

export type VersionReason = "agent" | "disk" | "revert" | "restore" | "auto" | "saved" | "deleted" | "review";
const REASONS = new Set<string>(["agent", "disk", "revert", "restore", "auto", "saved", "deleted", "review"]);

export interface VersionInfo {
  id: string;
  at: number;
  reason: VersionReason;
}

export const VERSIONS_DIR = join(".quire", "versions");
const ID = /^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)(?:-(\d+))?\.([a-z]+)$/;
const MAX_CHARS = 2_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Copies a person asked for are kept beyond thinning, up to this many. */
const MAX_SAVED = 100;
/** Counted separately, so a busy hour cannot push out last week. */
const MAX_RECENT = 100;
const MAX_OLDER = 100;
/** While one agent only adds text, copies closer together than this add nothing. */
const AGENT_GAP = 60_000;
const AUTO_GAP = 10 * 60_000;
/** An agent removing this much is worth a copy even in the middle of its own run. */
const LARGE_LOSS = 200;

export class VersionStore {
  private readonly root: string;
  private readonly lastSaved = new Map<string, number>();
  private readonly lastAgentText = new Map<string, string>();

  constructor(vaultRoot: string, private readonly now: () => number = Date.now, directory = VERSIONS_DIR) {
    this.root = join(vaultRoot, directory);
  }

  /** Keep a copy unless the newest one already says the same. */
  save(path: string, content: string, reason: VersionReason): VersionInfo | null {
    if (content.length > MAX_CHARS) return null;
    const newest = this.list(path)[0];
    // A copy someone asked for outlives thinning, so an automatic twin does not stand in for it.
    // Nor for the one made on deletion, which is what says when the file went.
    const distinct = reason === "saved" || reason === "deleted";
    if (newest && (!distinct || newest.reason === reason) && this.read(path, newest.id) === content) {
      this.lastSaved.set(path, this.now());
      return newest;
    }
    const dir = join(this.root, path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Earlier drafts can hold things deleted on purpose; they must not ride along in a commit.
    const ignore = join(this.root, ".gitignore");
    if (!existsSync(ignore)) writeFileSync(ignore, "*\n");

    const at = this.now();
    const stamp = new Date(at).toISOString().replace(/[:.]/g, "-");
    for (let n = 0; ; n++) {
      const id = `${stamp}${n ? `-${n}` : ""}.${reason}`;
      try {
        writeFileSync(join(dir, `${id}.md`), content, { flag: "wx", mode: 0o600 });
        this.lastSaved.set(path, at);
        this.thin(path);
        return { id, at, reason };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  }

  /** An agent is about to turn `before` into `after`. */
  beforeAgent(path: string, before: string, after: string): void {
    const othersWrote = this.lastAgentText.get(path) !== before;
    this.lastAgentText.set(path, after);
    const recent = this.now() - (this.lastSaved.get(path) ?? 0) < AGENT_GAP;
    const lost = before.length - after.length;
    if (lost >= LARGE_LOSS || (othersWrote && (lost > 0 || !recent))) this.save(path, before, "agent");
  }

  /** A document's file was replaced; if it has been a while, keep what it said before. */
  afterWrite(path: string, previous: string): void {
    const last = this.lastSaved.get(path) ?? this.list(path)[0]?.at ?? 0;
    if (this.now() - last >= AUTO_GAP) this.save(path, previous, "auto");
  }

  /** Newest first. */
  list(path: string): VersionInfo[] {
    let names: string[];
    try {
      names = readdirSync(join(this.root, path));
    } catch {
      return [];
    }
    const out: Array<VersionInfo & { n: number }> = [];
    for (const name of names) {
      const id = name.endsWith(".md") ? name.slice(0, -3) : "";
      const match = ID.exec(id);
      if (!match || !REASONS.has(match[3]!)) continue;
      const at = Date.parse(match[1]!.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/, "T$1:$2:$3.$4Z"));
      out.push({ id, at, reason: match[3] as VersionReason, n: Number(match[2] ?? 0) });
    }
    return out.sort((a, b) => b.at - a.at || b.n - a.n).map(({ n: _n, ...info }) => info);
  }

  read(path: string, id: string): string | null {
    // The id names a file, so only the exact shape this class produces is accepted.
    if (!ID.test(id)) return null;
    try {
      return readFileSync(join(this.root, path, `${id}.md`), "utf8");
    } catch {
      return null;
    }
  }

  rename(from: string, to: string): void {
    const source = join(this.root, from);
    const target = join(this.root, to);
    try {
      if (!existsSync(target)) {
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        renameSync(source, target);
        return;
      }
      // A document of this name existed before. Both histories are worth having, and one
      // left behind would look like a deleted document.
      for (const { id } of this.list(from)) {
        if (!existsSync(join(target, `${id}.md`))) renameSync(join(source, `${id}.md`), join(target, `${id}.md`));
      }
    } catch { /* Nothing kept for it yet. */ }
  }

  /** Every document anything is kept for, whether or not its file still exists. */
  documents(): string[] {
    const out: string[] = [];
    const walk = (path: string): void => {
      let entries;
      try {
        entries = readdirSync(join(this.root, path), { withFileTypes: true });
      } catch {
        return;
      }
      if (path && entries.some((e) => e.isFile() && e.name.endsWith(".md") && ID.test(e.name.slice(0, -3)))) out.push(path);
      for (const entry of entries) if (entry.isDirectory()) walk(path ? `${path}/${entry.name}` : entry.name);
    };
    walk("");
    return out.sort();
  }

  /** Remove every copy of one document. There is no way back from this. */
  forget(path: string): void {
    for (const { id } of this.list(path)) rmSync(join(this.root, path, `${id}.md`), { force: true });
    this.lastSaved.delete(path);
    this.lastAgentText.delete(path);
  }

  /** Everything from the last hour, then one an hour for a day, then one a day. */
  thin(path: string): void {
    const now = this.now();
    const buckets = new Set<string>();
    let recent = 0;
    let older = 0;
    let saved = 0;
    for (const version of this.list(path)) {
      const age = now - version.at;
      let keep: boolean;
      if (version.reason === "saved") keep = ++saved <= MAX_SAVED;
      else if (age < HOUR) keep = ++recent <= MAX_RECENT;
      else {
        const bucket = age < DAY ? `h${Math.floor(version.at / HOUR)}` : `d${Math.floor(version.at / DAY)}`;
        keep = !buckets.has(bucket) && ++older <= MAX_OLDER;
        buckets.add(bucket);
      }
      if (!keep) rmSync(join(this.root, path, `${version.id}.md`), { force: true });
    }
  }
}
