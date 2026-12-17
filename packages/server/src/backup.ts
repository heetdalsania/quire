import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, isAbsolute, sep } from "node:path";
import * as Y from "yjs";
import { STATE_DIR, type Vault, stateFileName } from "@quire/bridge";
import { VersionStore } from "./versions.js";

/**
 * Copies of the vault in another folder, for when this computer or its disk is lost.
 *
 * Each backup is a folder that is itself a working vault: the Markdown files, plus the
 * collaboration state that holds comments, suggestions and agent limits. Pointing Quire at
 * a copy of one is how you restore. Where that folder really lives (a USB drive, a synced
 * folder, another disk) is the owner's choice; Quire only writes files to it.
 */

const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;
const PARTIAL = ".partial-";
const MANIFEST = "quire-backup.json";
const DAY = 24 * 3_600_000;
const KEEP_RECENT = 24;
const KEEP_DAYS = 30;

export interface BackupStatus {
  /** Where this vault's backups go. */
  folder: string;
  /** When the newest complete backup was made, or the vault was last found unchanged. */
  lastAt: number | null;
  error: string | null;
}

export class Backups {
  private running: Promise<BackupStatus> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private lastAt: number | null = null;
  private error: string | null = null;

  private constructor(
    private readonly vault: Vault,
    private readonly parent: string,
    private readonly folder: string,
    private readonly includeState: boolean,
    private readonly now: () => number,
  ) {}

  static async open(vault: Vault, directory: string, options: { includeState?: boolean; now?: () => number } = {}): Promise<Backups> {
    const root = await realpath(vault.root);
    const parent = await existing(directory);
    const inside = relative(root, parent);
    if (inside === "" || (!inside.startsWith(`..${sep}`) && inside !== ".." && !isAbsolute(inside))) {
      throw new Error("The backup folder must be outside the folder being backed up");
    }
    // Two vaults called "docs" can share one backup folder without mixing.
    const name = `${basename(root)}-${createHash("sha256").update(root).digest("hex").slice(0, 6)}`;
    return new Backups(vault, parent, join(parent, name), options.includeState !== false, options.now ?? Date.now);
  }

  status(): BackupStatus {
    return { folder: this.folder, lastAt: this.lastAt, error: this.error };
  }

  start(everyMs = 15 * 60_000): void {
    void this.run();
    this.timer = setInterval(() => void this.run(), everyMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // Whatever was running may have started before the last edit.
    await this.running;
    await this.run();
  }

  /** Never rejects: a failed backup is reported, and must not take the vault down. */
  run(): Promise<BackupStatus> {
    this.running ??= this.backUp()
      .then(() => { this.error = null; }, (error: unknown) => {
        const message = (error as Error).message;
        if (message !== this.error) console.error(`  Quire could not back up: ${message}`);
        this.error = message;
      })
      .then(() => { this.running = null; return this.status(); });
    return this.running;
  }

  private async backUp(): Promise<void> {
    // Checked every time and never created. With an unplugged drive, making the missing
    // folder would quietly put the "backup" on the very disk it is meant to outlive.
    await existing(this.parent);
    await this.vault.flush();
    await this.copyVersions();

    const files = new Map<string, Buffer>();
    for (const path of this.vault.list()) {
      const handle = this.vault.getDoc(path);
      files.set(path, Buffer.from(handle.getContent(), "utf8"));
      if (this.includeState) files.set(`${STATE_DIR}/${stateFileName(path)}`, Buffer.from(Y.encodeStateAsUpdateV2(handle.doc)));
    }
    if (files.size === 0) throw new Error("There are no documents to back up, so earlier backups were left as they are");

    const hash = createHash("sha256");
    for (const [path, content] of files) hash.update(`${path}\0${content.length}\0`).update(content);
    const digest = hash.digest("hex");
    const at = this.now();
    // Compared with what is really in the folder, in case someone has cleared it.
    if (digest !== await this.newestHash()) {
      const stamp = new Date(at).toISOString().replace(/[:.]/g, "-");
      const partial = join(this.folder, `${PARTIAL}${stamp}`);
      files.set(MANIFEST, Buffer.from(`${JSON.stringify({ quire: 1, at: new Date(at).toISOString(), vault: basename(this.vault.root), hash: digest }, null, 2)}\n`));
      for (const [path, content] of files) {
        const target = join(partial, path);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, content, { mode: 0o600 });
      }
      // A backup nobody has read back is a hope. This is cheap for a folder of Markdown.
      for (const [path, content] of files) {
        if (!(await readFile(join(partial, path))).equals(content)) throw new Error(`The copy of ${path} does not match the original`);
      }
      // Only a finished backup gets its real name, so a crash never leaves half of one.
      await rename(partial, join(this.folder, stamp));
      await this.thin(at);
    }
    this.lastAt = at;
  }

  private async newestHash(): Promise<string | null> {
    const newest = (await this.stamps()).at(-1);
    if (!newest) return null;
    try {
      const manifest = JSON.parse(await readFile(join(this.folder, newest, MANIFEST), "utf8")) as { hash?: unknown };
      return typeof manifest.hash === "string" ? manifest.hash : null;
    } catch {
      return null;
    }
  }

  private async stamps(): Promise<string[]> {
    const names = await readdir(this.folder).catch(() => [] as string[]);
    return names.filter((name) => STAMP.test(name)).sort();
  }

  /**
   * Bring over earlier versions, once each.
   *
   * Only ever added to from here: if the vault's own history is wiped, by accident or not,
   * the next backup must not faithfully wipe this one too. Old copies thin out with age.
   */
  private async copyVersions(): Promise<void> {
    const source = new VersionStore(this.vault.root);
    const copies = join(this.folder, "version-history");
    const kept = new VersionStore(copies, this.now, "");
    for (const path of source.documents()) {
      const have = new Set(kept.list(path).map((v) => v.id));
      let added = false;
      for (const { id } of source.list(path)) {
        if (have.has(id)) continue;
        const content = source.read(path, id);
        if (content === null) continue;
        const target = join(copies, path, `${id}.md`);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(`${target}.tmp`, content, { mode: 0o600 });
        await rename(`${target}.tmp`, target);
        added = true;
      }
      if (added) kept.thin(path);
    }
  }

  /** The last day's worth or so, then one a day for a month. */
  private async thin(now: number): Promise<void> {
    const days = new Set<string>();
    for (const [index, stamp] of (await this.stamps()).reverse().entries()) {
      const day = stamp.slice(0, 10);
      const keep = index < KEEP_RECENT || (!days.has(day) && now - Date.parse(`${day}T00:00:00Z`) < KEEP_DAYS * DAY);
      days.add(day);
      if (!keep) await rm(join(this.folder, stamp), { recursive: true, force: true });
    }
    for (const name of await readdir(this.folder)) {
      if (name.startsWith(PARTIAL)) await rm(join(this.folder, name), { recursive: true, force: true });
    }
  }
}

async function existing(directory: string): Promise<string> {
  const path = await realpath(directory).catch(() => null);
  if (!path || !(await stat(path)).isDirectory()) throw new Error(`The backup folder is not there: ${directory}`);
  return path;
}
