import { createReadStream, existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { basename, extname, join, normalize } from "node:path";
import { type WebSocket, WebSocketServer } from "ws";
import {
  GitSnapshotter,
  type GitSnapshotOptions,
  Vault,
  type VaultOptions,
  applyCommittedDiff,
  buildReplay,
  insertAttributed,
  knownAuthors,
  replayFrameText,
  BudgetLedger,
  headingName,
  isAgentMode, isKeptKind, KEPT_KINDS,
  type DocHandle,
  readPolicy,
  registerAuthor,
  summarise,
  writePolicy,
} from "@quire/bridge";
import { buildLinkGraph } from "./links.js";
import {
  RegistryFetchError,
  fetchEntry,
  findEntry,
  loadRegistry,
  resolveInstallPath,
  sourceUrl,
} from "./registry.js";
import { GithubSearchError, listMarkdown, searchGithub } from "./github.js";
import {
  type DriftReport,
  type LockedDocument,
  checkDrift,
  readLockfile,
  recordInstall,
  stripProvenanceHeader,
} from "./lockfile.js";
import { ExecRefused, formatResult, runBlock, supportedLanguages } from "./exec.js";
import { collectReceipt, renderReceipt } from "./receipt.js";
import { ClaimError, DEFAULT_MINUTES, MAX_MINUTES, SectionClaims } from "./claims.js";
import { makeRecord, signingKey, signRecord } from "./record.js";
import { agentTrace, committedRevision, VERSION } from "./trace.js";
import { workFor } from "./work.js";
import { isLocalOwnerRequest, isRequestAllowed, isSafeDocPath } from "./security.js";
import { ShareRegistry, type Share, type ShareRole } from "./sharing.js";
import { searchDocuments, searchVault } from "./search.js";
import { Room } from "./room.js";
import { appliedRequest, listReverts, restoreAgentEdits, revertAgentEdits, type RevertSummary } from "./reverts.js";
import { ActivityLog } from "./activity.js";
import { checkInstructions, isInstructionFile } from "./instructions.js";
import { byDueDate, changeTask, isDay, locateTask, ownedBy, parseTasks, stateWhenFinished, writeTask, type TaskState } from "./tasks.js";
import { findSecrets } from "./secrets.js";
import { decide, listPending, type Decision } from "./review.js";
import { Backups } from "./backup.js";
import type { RoomPerson } from "./room.js";
import { VersionStore } from "./versions.js";
import fastDiff from "fast-diff";
import { ArtifactConversations, NativeConversationProvider, parseOrigin, type ConversationOrigin, type ConversationProvider } from "@quire/agent";

export interface QuireServerOptions extends VaultOptions {
  port?: number;
  host?: string;
  /** Directory containing the built web client. */
  webRoot?: string;
  /** How often to check that connected sockets are still there. Default 30 seconds. */
  heartbeatMs?: number;
  /** Periodic git snapshots. Disabled when the vault is not a git repository. */
  git?: GitSnapshotOptions | false;
  /**
   * Extra hostnames permitted to reach this server, beyond loopback. Set this only when
   * deliberately exposing the vault, e.g. through a tunnel.
   */
  allowedHosts?: string[];
  /** Optional private file for preserving capability links across restarts. */
  shareStorePath?: string;
  /** Vault-relative Markdown paths whose Iteration log section may only grow at its end. */
  appendOnlyLogs?: string[];
  /** Optional append-only document receiving automatic records of committed agent edits. */
  agentActivityLog?: string;
  /** An existing folder outside the vault to keep backups in. */
  backupDir?: string;
  /** Persist collaboration state beside the vault so it survives a restart. */
  persist?: boolean;
  /** Path to the registry index. Omit to disable Discover entirely. */
  registryPath?: string;
  /** Allow live GitHub search from Discover. */
  githubSearch?: boolean;
  /**
   * Allow running fenced code blocks. Off by default, and refused at request time when
   * the server is bound beyond loopback -- see exec.ts.
   */
  allowExec?: boolean;
  conversationProvider?: ConversationProvider;
  bindAtStartup?: { doc: string; origin: ConversationOrigin; label?: string };
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

/** Under the minute after which many clients give up on a request. */
const MAX_WAIT_S = 50;
/** Changes that were not recorded as activity are still seen this soon. */
const RECHECK_MS = 10_000;
const SETTLE_MS = 500;
const MAX_WAITING = 64;

export class QuireServer {
  /** Capability links. Ephemeral unless an explicit private store is configured. */
  readonly shares: ShareRegistry;

  /** Open server-sent-event streams, used to push vault changes to connected clients. */
  private readonly eventStreams = new Map<import("node:http").ServerResponse, string | null>();
  /** A ceiling so a misbehaving client cannot open streams until the server runs out. */
  private static readonly MAX_EVENT_STREAMS = 64;
  private roomSweep: NodeJS.Timeout | null = null;
  private readonly ledgers = new WeakMap<DocHandle, BudgetLedger>();
  private readonly claimed = new WeakMap<DocHandle, SectionClaims>();
  /** Agents waiting for something to do, each ended by calling it. */
  private readonly waiting = new Set<() => void>();
  private readonly pendingAgentEdits = new Map<string, Set<string>>();
  /** What the host observed happening, newest last. See ActivityLog. */
  readonly activity: ActivityLog;
  /** Earlier copies of documents; null when nothing is to be persisted. */
  readonly versions: VersionStore | null;
  /** Copies of the vault elsewhere; null unless the owner chose a folder. */
  backups: Backups | null = null;
  private presenceTimer: NodeJS.Timeout | null = null;
  /** The share link each open socket and event stream came in with. */
  private readonly grants = new Map<WebSocket | import("node:http").ServerResponse, string>();
  /** Sockets heard from since the last heartbeat. */
  private readonly answered = new Set<WebSocket>();
  private heartbeat: NodeJS.Timeout | null = null;
  /** Set once close() begins; see there. */
  private closing = false;
  private activityTimer: NodeJS.Timeout | null = null;
  private readonly activityPaths = new Set<string>();

  /** Identifies this process's document lineage; see Room.add. */
  readonly epoch = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  /** Live rooms by document path. Exposed for tests and for embedding hosts. */
  readonly rooms = new Map<string, Room>();
  readonly conversations: ArtifactConversations;
  private http: Server | null = null;
  private wss: WebSocketServer | null = null;

  readonly git: GitSnapshotter | null;
  /** Whether the vault is a git repository, so the UI can hide snapshotting when it is not. */
  private gitReady = false;

  private constructor(
    readonly vault: Vault,
    private readonly opts: QuireServerOptions,
  ) {
    this.shares = new ShareRegistry(opts.shareStorePath);
    this.activity = new ActivityLog(opts.persist === false ? null : join(vault.root, ".quire", "state", "activity.json"));
    this.versions = opts.persist === false ? null : new VersionStore(vault.root);
    vault.on("doc:external", ({ path, previous }: { path: string; previous: string }) =>
      this.keep(() => this.versions?.save(path, previous, "disk")));
    vault.on("doc:written", ({ path, previous }: { path: string; previous: string | null }) => {
      if (previous) this.keep(() => this.versions?.afterWrite(path, previous));
    });
    vault.on("doc:rename", ({ from, to }: { from: string; to: string }) => {
      this.versions?.rename(from, to);
      this.publish("renamed", { from, to });
    });
    vault.on("doc:delete", ({ path, content }: { path: string; content: string }) => this.recordDeletion(path, content));
    for (const { path, content } of vault.lostWhileStopped) {
      // Moved while Quire was stopped looks the same as deleted, except that it is still here.
      const moved = vault.list().find((other) => vault.getDoc(other).getContent() === content);
      if (moved && content) this.versions?.rename(path, moved);
      else this.recordDeletion(path, content);
    }
    this.activity.onRecord((event) => this.scheduleActivity(event.path));
    vault.on("doc:rename", ({ from, to }: { from: string; to: string }) => this.activity.rename(from, to));
    vault.on("doc:change", ({ path, source }: { path: string; source?: string }) => {
      if (source === "disk") {
        this.activity.record({ kind: "external", path, actor: "", actorKind: "unknown", via: "filesystem", detail: "Changed on disk outside Quire" });
      }
    });
    this.git = opts.git ? new GitSnapshotter(vault, opts.git) : null;
    this.conversations = new ArtifactConversations(vault, opts.conversationProvider ?? new NativeConversationProvider(vault.root), path => this.publish("conversation", { path }));
    vault.on("doc:rename", ({ from, to }: { from: string; to: string }) => {
      const room = this.rooms.get(from);
      if (room && !this.rooms.has(to)) { this.rooms.delete(from); this.rooms.set(to, room); }
    });

    // Files created by an agent, by the registry, or by another tool used to require a
    // reload before they appeared in the sidebar -- which reads as the app being stale
    // exactly when something interesting just happened.
    for (const event of ["doc:written", "doc:open", "doc:delete", "doc:rename"]) {
      vault.on(event, () => this.publish("files"));
    }
    vault.on("doc:written", ({ path }: { path: string }) => this.recordAgentEdits(path));
  }

  /**
   * Release rooms nobody is in.
   *
   * A room is cheap but not free -- it holds an Awareness and a document listener -- and
   * over a long session with many documents they would otherwise accumulate for every
   * file anyone ever opened. The document itself stays in the vault, so reconnecting just
   * builds a fresh room.
   */
  private startRoomSweep(): void {
    this.roomSweep = setInterval(() => {
      for (const [path, room] of this.rooms) {
        if (room.size === 0 && !this.conversations.owns(path)) {
          this.conversations.detach(room);
          room.destroy();
          this.rooms.delete(path);
        }
      }
    }, 60_000);
    this.roomSweep.unref?.();
  }

  private publish(kind: string, detail: Record<string, unknown> = {}): void {
    for (const [stream, scope] of this.eventStreams) {
      if (scope && typeof detail.path === "string" && detail.path !== scope) continue;
      // A link to one document says nothing about the names of others.
      if (scope && kind === "renamed") continue;
      const files = scope ? this.vault.list().filter((path) => path === scope) : this.vault.list();
      const payload = `data: ${JSON.stringify({ kind, files, ...detail })}\n\n`;
      try {
        stream.write(payload);
      } catch {
        this.eventStreams.delete(stream);
      }
    }
  }

  static async start(options: QuireServerOptions): Promise<QuireServer> {
    const vault = await Vault.open(options);
    const server = new QuireServer(vault, options);
    try {
      if (options.agentActivityLog && (
        !isSafeDocPath(options.agentActivityLog) ||
        !options.appendOnlyLogs?.includes(options.agentActivityLog) ||
        !vault.list().includes(options.agentActivityLog) ||
        !/^## Iteration log[ \t]*$/m.test(vault.getDoc(options.agentActivityLog).getContent())
      )) throw new Error("Agent activity log must be an existing append-only document with an Iteration log heading");
      await server.conversations.load();
      if (options.persist === false && server.conversations.paths().length) throw new Error("Bound native conversations require persistent collaboration state");
      await server.listen();
      for (const path of server.conversations.paths()) if (vault.list().includes(path)) server.room(path);
      if (options.bindAtStartup) server.bindAtStartup(options.bindAtStartup);
      server.gitReady = Boolean(server.git && (await server.git.isRepo()));
      if (server.gitReady) server.git?.start();
      server.startRoomSweep();
      if (options.backupDir) {
        server.backups = await Backups.open(vault, options.backupDir, { includeState: options.persist !== false });
        server.backups.start();
      }
      return server;
    } catch (error) { await server.close(); throw error; }
  }

  get port(): number {
    const address = this.http?.address();
    return typeof address === "object" && address ? address.port : 0;
  }

  bindAtStartup(input: { doc: string; origin: ConversationOrigin; label?: string }): void {
    const origin = parseOrigin(input.origin);
    if (!isSafeDocPath(input.doc) || !this.vault.list().includes(input.doc)) throw new Error("Handoff document not found");
    if (this.opts.persist === false) throw new Error("Native handoff requires persistent collaboration state");
    if (this.conversations.owns(input.doc)) throw new Error("Document already bound; restart without origin flags or Disconnect first");
    if (input.label !== undefined && (!input.label.trim() || input.label.length > 80 || /[\r\n\x00-\x1f]/.test(input.label) || input.label.includes(origin.sessionId))) throw new Error("Invalid origin label");
    void this.conversations.bind(this.room(input.doc), origin, true, undefined, input.label ?? null).catch(() => {});
  }

  /** Live contents of every document, straight from the CRDTs. */
  private documents(): Array<{ path: string; text: string }> {
    return this.vault.list().map((path) => ({ path, text: this.vault.getDoc(path).getContent() }));
  }

  /** A full disk must not stop anyone editing, but it should not be a secret either. */
  private keep(save: () => unknown): void {
    try {
      save();
    } catch (error) {
      if (!this.versionsFailed) console.error(`  Quire could not keep an earlier version: ${(error as Error).message}`);
      this.versionsFailed = true;
    }
  }
  private versionsFailed = false;

  private recordDeletion(path: string, content: string): void {
    if (content) this.keep(() => this.versions?.save(path, content, "deleted"));
    this.activity.record({ kind: "deleted", path, actor: "", actorKind: "unknown", via: "filesystem" });
  }

  /** Documents that are gone but not forgotten, limited to what a share link may see. */
  private deletedDocuments(scope: string | null): Array<{ path: string; at: number; id: string }> {
    const live = new Set(this.vault.list());
    return (this.versions?.documents() ?? [])
      .filter((path) => !live.has(path) && isSafeDocPath(path) && (!scope || path === scope))
      .map((path) => ({ path, newest: this.versions!.list(path)[0]! }))
      .map(({ path, newest }) => ({ path, at: newest.at, id: newest.id }))
      .sort((a, b) => b.at - a.at);
  }

  /** Put a change on disk before saying it succeeded, as far as this host saves anything. */
  private async saveNow(path: string): Promise<void> {
    if (this.opts.persist === false) await this.vault.flush();
    else await this.vault.persistDocumentNow(path);
  }

  /** Where an append-only document stops being freely editable. */
  private protectedStart(path: string): number {
    if (!this.opts.appendOnlyLogs?.includes(path)) return Infinity;
    return Math.max(0, this.vault.getDoc(path).text.toString().search(/^## Iteration log[ \t]*$/m));
  }

  /** Kept by document, not by room: rooms come and go with their connections. */
  private budgets(path: string): BudgetLedger {
    const handle = this.vault.getDoc(path);
    let ledger = this.ledgers.get(handle);
    if (!ledger) this.ledgers.set(handle, ledger = new BudgetLedger());
    return ledger;
  }

  /** Kept per document rather than per path, so a rename does not lose them. */
  private claims(path: string): SectionClaims {
    const handle = this.vault.getDoc(path);
    let claims = this.claimed.get(handle);
    if (!claims) this.claimed.set(handle, claims = new SectionClaims());
    return claims;
  }

  /** Until something happens in the vault, the time is up, or whoever is waiting has gone. */
  private somethingHappens(res: ServerResponse, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const end = (): void => {
        clearTimeout(timer);
        stop();
        res.off("close", end);
        this.waiting.delete(end);
        resolve();
      };
      let timer = setTimeout(end, ms);
      // A moment later rather than at once, so someone typing does not mean a look per keystroke.
      const stop = this.activity.onRecord(() => {
        stop();
        clearTimeout(timer);
        timer = setTimeout(end, Math.min(ms, SETTLE_MS));
      });
      res.on("close", end);
      this.waiting.add(end);
    });
  }

  /** What agents have used of their budgets, by the name each registered in the document. */
  private agentUsage(path: string): Array<{ name: string | null; inserted: number; deleted: number }> {
    const authors = knownAuthors(this.vault.getDoc(path).doc);
    return this.budgets(path).spent().map(({ agentId, inserted, deleted }) => {
      const name: unknown = agentId === null ? null : authors[agentId]?.name;
      return { name: agentId === null ? null : typeof name === "string" && name.trim() ? name.slice(0, 80) : agentId, inserted, deleted };
    });
  }

  private room(path: string): Room {
    let room = this.rooms.get(path);
    if (!room) {
      room = new Room(
        this.vault.getDoc(path), this.epoch, this.opts.appendOnlyLogs?.includes(path) ?? false,
        (editedPath, name, before, after) => {
          this.keep(() => this.versions?.beforeAgent(editedPath, before, after));
          if (!this.opts.agentActivityLog) return;
          // A manual iteration entry is itself the record; do not log the log.
          if (editedPath === this.opts.agentActivityLog && after.startsWith(before)) return;
          const names = this.pendingAgentEdits.get(editedPath) ?? new Set<string>();
          names.add(name);
          this.pendingAgentEdits.set(editedPath, names);
        },
        this.budgets(path),
        this.claims(path),
      );
      const opened = room;
      opened.onPresenceChange = () => this.schedulePresence();
      opened.onActivity = (activity) => this.activity.record({ ...activity, path: opened.handle.path });
      this.rooms.set(path, room);
      this.conversations.attach(room);
    }
    return room;
  }

  /** Who is in which document, limited to what a share link may see. */
  presence(scope: string | null = null): Record<string, RoomPerson[]> {
    const out: Record<string, RoomPerson[]> = {};
    for (const [path, room] of this.rooms) {
      if (scope && path !== scope) continue;
      const people = room.people();
      if (people.length > 0) out[path] = people;
    }
    return out;
  }

  /**
   * Tell clients there is new activity, at most once a second.
   *
   * Edits coalesce into one entry per person per minute, but each keystroke still updates
   * that entry; announcing every one would send a message per keystroke to everyone. A
   * link scoped to one document only hears about that document.
   */
  private scheduleActivity(path: string): void {
    this.activityPaths.add(path);
    if (this.activityTimer) return;
    this.activityTimer = setTimeout(() => {
      this.activityTimer = null;
      const paths = [...this.activityPaths];
      this.activityPaths.clear();
      for (const [stream, scope] of this.eventStreams) {
        if (scope && !paths.includes(scope)) continue;
        try {
          stream.write(`data: ${JSON.stringify({ kind: "activity", files: scope ? [scope] : this.vault.list(), paths: scope ? [scope] : paths })}\n\n`);
        } catch {
          this.eventStreams.delete(stream);
        }
      }
    }, 1000);
    this.activityTimer.unref?.();
  }

  /** Presence changes come in bursts (a tab reconnecting touches several); send one update. */
  private schedulePresence(): void {
    if (this.presenceTimer) return;
    this.presenceTimer = setTimeout(() => {
      this.presenceTimer = null;
      for (const [stream, scope] of this.eventStreams) {
        try {
          stream.write(`data: ${JSON.stringify({ kind: "presence", files: scope ? this.vault.list().filter((p) => p === scope) : this.vault.list(), presence: this.presence(scope) })}\n\n`);
        } catch {
          this.eventStreams.delete(stream);
        }
      }
    }, 150);
    this.presenceTimer.unref?.();
  }

  private recordAgentEdits(path: string): void {
    const logPath = this.opts.agentActivityLog;
    const names = this.pendingAgentEdits.get(path);
    if (!logPath || !names?.size) return;
    this.pendingAgentEdits.delete(path);
    const log = this.vault.getDoc(logPath);
    const safe = (value: string): string => value.replace(/[\r\n|`]/g, " ").slice(0, 120);
    const at = new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
    const actor = [...names].map(safe).join(", ");
    const entry = `${at} | ${actor} | AUTO | Committed edit to ${safe(path)} | Saved by Quire; task and checks not inferred | ${safe(path)}\n`;
    const prefix = log.getContent().endsWith("\n") ? "" : "\n";
    log.doc.transact(() => log.text.insert(log.text.length, prefix + entry), "quire:agent-activity");
  }

  private appendRevertAudit(actor: string, action: "REVERT" | "RESTORE", path: string, agentName: string, chars: number, id: string): void {
    const logPath = this.opts.agentActivityLog;
    if (!logPath) return;
    const safe = (value: string): string => value.replace(/[\r\n|`]/g, " ").slice(0, 120);
    const at = new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
    const detail = action === "REVERT" ? "Removed" : "Restored";
    const log = this.vault.getDoc(logPath);
    const prefix = log.getContent().endsWith("\n") ? "" : "\n";
    const entry = `${at} | ${safe(actor)} | ${action} | ${detail} ${chars} attributed characters from ${safe(agentName)} in ${safe(path)} | Revert ID ${id} | ${safe(path)}\n`;
    log.doc.transact(() => log.text.insert(log.text.length, prefix + entry), "quire:revert-audit");
  }

  private async listen(): Promise<void> {
    const http = createServer((req, res) => {
      // An async handler that throws becomes an unhandled rejection, and Node's default
      // is to kill the process -- so a single malformed request could end everyone's
      // session. Every request is contained, whatever the endpoint does.
      void this.onRequest(req, res).catch((error: unknown) => {
        console.error(`[quire] request failed: ${(error as Error).message}`);
        if (res.headersSent) return res.destroy();
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Request failed" }));
      });
    });
    const wss = new WebSocketServer({ noServer: true });

    http.on("upgrade", (req, socket, head) => {
      const reject = (status: string): void => {
        socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
      };

      if (this.closing) return reject("503 Service Unavailable");
      if (!isRequestAllowed(req, { allowedHosts: this.opts.allowedHosts ?? [] })) {
        return reject("403 Forbidden");
      }

      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== "/sync") return reject("404 Not Found");

      const path = url.searchParams.get("doc");
      if (!path || !isSafeDocPath(path)) return reject("400 Bad Request");

      const token = url.searchParams.get("share");
      const share = this.shares.resolve(token);
      if (token ? !share || !this.shareAllows(share, path) : !isLocalOwnerRequest(req)) {
        return reject("403 Forbidden");
      }
      const role = share?.role ?? "edit";

      const isAgent = url.searchParams.get("kind") === "agent";
      if (url.searchParams.get("create") === "1" && role === "edit") this.startAfresh(path);
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.answered.add(ws);
        ws.on("pong", () => this.answered.add(ws));
        if (token) this.grants.set(ws, token);
        ws.on("close", () => { this.answered.delete(ws); this.grants.delete(ws); });
        this.room(path).add(ws, role, isAgent, url.searchParams.get("agent"));
      });
    });

    this.http = http;
    this.wss = wss;
    // A laptop that slept or a tunnel that died leaves its socket open here, and its owner's
    // cursor on everyone's screen. Two missed beats and it is gone.
    const every = this.opts.heartbeatMs ?? 30_000;
    let last = Date.now();
    this.heartbeat = setInterval(() => {
      const now = Date.now();
      // A beat this late means the host itself was asleep or stalled, and people's answers may
      // be waiting unread. Ask again rather than disconnecting everyone for the host's pause.
      const paused = now - last > every * 1.5;
      last = now;
      this.dropEndedShares();
      for (const client of wss.clients) {
        if (!this.answered.delete(client) && !paused) client.terminate();
        else client.ping();
      }
    }, every);
    this.heartbeat.unref?.();

    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(this.opts.port ?? 4321, this.opts.host ?? "127.0.0.1", () => { http.removeListener("error", reject); resolve(); });
    });
  }

  /**
   * Prepare a path for a new document.
   *
   * If one of that name was deleted while Quire ran, it is still held in memory, and edits
   * to it go nowhere. Starting afresh empties it and lets it be written again.
   */
  private startAfresh(path: string): void {
    if (!this.vault.has(path) || !this.vault.getDoc(path).deleted) return;
    const handle = this.vault.undelete(path);
    this.ledgers.get(handle)?.reset();
    handle.doc.transact(() => handle.text.delete(0, handle.text.length), "document:new");
  }

  /**
   * Cut off whoever came in on a link that was revoked or has expired.
   *
   * The link is only checked when a connection opens, so without this someone already
   * inside would keep reading and writing for as long as they stayed connected.
   */
  private dropEndedShares(): void {
    for (const [connection, token] of this.grants) {
      if (this.shares.resolve(token)) continue;
      this.grants.delete(connection);
      if ("terminate" in connection) connection.terminate();
      else { this.eventStreams.delete(connection); connection.end(); }
    }
  }

  private async onRequest(req: IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
    if (this.closing) {
      res.writeHead(503, { "content-type": "text/plain; charset=utf-8", connection: "close", "retry-after": "2" });
      res.end("Quire is shutting down.");
      return;
    }
    if (!isRequestAllowed(req, { allowedHosts: this.opts.allowedHosts ?? [] })) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("Forbidden: this Quire server only answers its own origin.");
      return;
    }

    const url = new URL(req.url ?? "/", "http://localhost");

    const json = (body: unknown, status = 200): void => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body));
    };

    // The app shell is public, but vault APIs require either the loopback owner URL or
    // a capability. Share metadata is the one exception: a recipient needs it to learn
    // what their link grants before the app requests any document data.
    if (url.pathname === "/api/share/info") {
      const share = this.shares.resolve(url.searchParams.get("token"));
      if (!share) return json({ error: "This link is not valid, or has expired." }, 404);
      json({
        role: share.role, path: share.path, brief: share.brief,
        requestedBy: share.requestedBy, expiresAt: share.expiresAt,
      });
      return;
    }

    const shareToken = url.searchParams.get("share");
    const share = this.shares.resolve(shareToken);
    const owner = !shareToken && isLocalOwnerRequest(req);
    if (url.pathname.startsWith("/api/") && !owner && !share) {
      json({ error: "A valid Quire share link is required." }, 403);
      return;
    }
    const ownerOnly = (): boolean => {
      if (owner) return true;
      json({ error: "This action is available only from the local owner session." }, 403);
      return false;
    };
    const allows = (path: string): boolean => {
      if (owner || (share && this.shareAllows(share, path))) return true;
      json({ error: "This share link does not grant access to that document." }, 403);
      return false;
    };
    const visibleFiles = (): string[] => {
      const files = this.vault.list();
      return share?.path ? files.filter((path) => path === share.path) : files;
    };

    if (url.pathname === "/api/presence" && req.method === "GET") {
      res.setHeader("Cache-Control", "no-store");
      const claims = Object.fromEntries(visibleFiles().map((path) => [path, this.claims(path).list()] as const).filter(([, held]) => held.length > 0));
      return json({ presence: this.presence(share?.path ?? null), claims });
    }

    if (url.pathname === "/api/work" && req.method === "POST") {
      res.setHeader("Cache-Control", "no-store");
      const input = await readBody(req, 262_144).then((body) => JSON.parse(body) as Record<string, unknown>).catch(() => null);
      const { agentId, name } = input ?? {};
      if (!input || typeof agentId !== "string" || typeof name !== "string" || !agentId || !name || agentId.length > 100 || name.length > 80) {
        return json({ error: "agentId and name are required" }, 400);
      }
      const known = new Set(Array.isArray(input.known) ? input.known : []);
      const until = Date.now() + Math.min(Math.max(Number(input.wait) || 0, 0), MAX_WAIT_S) * 1000;
      for (;;) {
        // A link can be revoked while its holder waits, and then it covers nothing.
        const allowed = owner || this.shares.resolve(shareToken) !== null;
        if (!allowed) return json({ error: "A valid Quire share link is required." }, 403);
        const items = workFor(visibleFiles().map((path) => this.vault.getDoc(path)), agentId, name);
        const left = until - Date.now();
        const answer = left <= 0 || this.closing || this.waiting.size >= MAX_WAITING || items.some((item) => !known.has(item.key));
        if (answer) return json({ items });
        await this.somethingHappens(res, Math.min(left, RECHECK_MS));
        if (res.destroyed) return;
      }
    }

    if (url.pathname === "/api/claims" && req.method === "POST") {
      res.setHeader("Cache-Control", "no-store");
      if (!owner && share?.role !== "edit") return json({ error: "An Edit link is required to claim a section" }, 403);
      try {
        const input = JSON.parse(await readBody(req, 8192)) as Record<"path" | "heading" | "action" | "agentId" | "name" | "note" | "minutes", unknown>;
        if (typeof input.path !== "string" || !isSafeDocPath(input.path)) return json({ error: "Invalid document path" }, 400);
        if (!allows(input.path)) return;
        if (!this.vault.list().includes(input.path)) return json({ error: "Document not found" }, 404);
        const said = (value: unknown, most: number): value is string => typeof value === "string" && value.trim() !== "" && value.length <= most && !/[\x00-\x1f]/.test(value);
        if (!said(input.heading, 500)) return json({ error: "heading must be a heading in the document" }, 400);
        // The owner may leave the agent out, to end a claim that is in the way.
        const byOwner = owner && input.agentId === undefined && input.action === "release";
        if (!byOwner && (!said(input.agentId, 100) || !said(input.name, 80))) return json({ error: "agentId and name are required" }, 400);
        const claims = this.claims(input.path);
        const report = (detail: string) => this.activity.record({
          kind: "claim", path: input.path as string, detail, via: byOwner ? "browser" : "mcp",
          actor: byOwner ? "" : input.name as string, actorKind: byOwner ? "human" : "agent",
        });
        if (input.action === "release") {
          if (claims.release(input.heading, byOwner ? null : input.agentId as string)) report(`Released "${input.heading}"`);
        } else if (input.action === "claim") {
          const minutes = input.minutes ?? DEFAULT_MINUTES;
          if (!Number.isInteger(minutes) || (minutes as number) < 1 || (minutes as number) > MAX_MINUTES) return json({ error: `minutes must be a whole number from 1 to ${MAX_MINUTES}` }, 400);
          if (input.note !== undefined && !said(input.note, 200)) return json({ error: "note must be one line of up to 200 characters" }, 400);
          const claim = claims.claim(this.vault.getDoc(input.path).text.toString(), {
            agentId: input.agentId as string, name: input.name as string, heading: input.heading, note: input.note as string ?? null, minutes: minutes as number,
          });
          report(`Working on "${claim.heading}" for up to ${minutes as number} minutes${claim.note ? `: ${claim.note}` : ""}`);
        } else return json({ error: "action must be claim or release" }, 400);
        return json({ claims: claims.list() });
      } catch (error) {
        if (error instanceof ClaimError) return json({ error: error.message }, error.status);
        return json({ error: "Invalid request body" }, 400);
      }
    }

    if (url.pathname === "/api/activity" && req.method === "GET") {
      res.setHeader("Cache-Control", "no-store");
      const doc = url.searchParams.get("doc");
      if (doc && !isSafeDocPath(doc)) return json({ error: "Invalid document path" }, 400);
      if (doc && !allows(doc)) return;
      return json({
        events: this.activity.list({
          path: doc, paths: share?.path ? [share.path] : null, limit: Number(url.searchParams.get("limit") ?? 100) || 100,
        }),
      });
    }

    if (url.pathname === "/api/export" && req.method === "GET") {
      res.setHeader("Cache-Control", "no-store");
      // Exactly what the link may already read, as it is on disk.
      return json({ name: basename(this.vault.root), documents: visibleFiles().map((path) => ({ path, text: this.vault.getDoc(path).getContent() })) });
    }

    if (url.pathname === "/api/instructions" && req.method === "GET") {
      res.setHeader("Cache-Control", "no-store");
      // Only instruction files are read; the rest only need to exist for imports to resolve.
      const documents = visibleFiles().map((path) => ({ path, text: isInstructionFile(path) ? this.vault.getDoc(path).getContent() : "" }));
      return json({ findings: checkInstructions(documents) });
    }

    if (url.pathname === "/api/tasks" && req.method === "GET") {
      res.setHeader("Cache-Control", "no-store");
      const owner = url.searchParams.get("owner");
      const state = url.searchParams.get("state") ?? "open";
      const tasks = visibleFiles()
        .flatMap((path) => parseTasks(path, this.vault.getDoc(path).getContent()))
        .filter((task) => state === "all" || (state === "open" ? !task.done : task.state === state))
        .filter((task) => !owner || ownedBy(task, owner))
        .sort(byDueDate);
      return json({ tasks: tasks.slice(0, 1000), truncated: tasks.length > 1000 });
    }

    if (url.pathname === "/api/tasks" && req.method === "POST") {
      res.setHeader("Cache-Control", "no-store");
      if (!owner && share?.role !== "edit") return json({ error: "An Edit link is required to change tasks" }, 403);
      try {
        const input = JSON.parse(await readBody(req, 8192)) as {
          path?: unknown; line?: unknown; source?: unknown; done?: unknown; state?: unknown; due?: unknown; actor?: { id?: unknown; name?: unknown; color?: unknown };
        };
        if (typeof input.path !== "string" || !isSafeDocPath(input.path)) return json({ error: "Invalid document path" }, 400);
        if (!allows(input.path)) return;
        if (!this.vault.list().includes(input.path)) return json({ error: "Document not found" }, 404);
        if (typeof input.source !== "string" || typeof input.line !== "number") return json({ error: "Invalid task" }, 400);
        // `done` is the older form, which left out anything but finished or not.
        const wanted = input.state ?? (input.done === undefined ? undefined : input.done ? "done" : "open");
        if (wanted !== undefined && !["open", "review", "done"].includes(String(wanted))) return json({ error: "Invalid task" }, 400);
        if (input.due !== undefined && input.due !== null && !(typeof input.due === "string" && isDay(input.due))) return json({ error: "Use a date like 2026-12-31" }, 400);
        if (wanted === undefined && input.due === undefined) return json({ error: "Invalid task" }, 400);
        const actorId = typeof input.actor?.id === "string" && /^u_[a-z0-9]{4,24}$/.test(input.actor.id) ? input.actor.id : null;
        const actorName = typeof input.actor?.name === "string" ? input.actor.name.trim() : "";
        if (!actorId || !/^[^\r\n|`\x00-\x1f]{1,40}$/.test(actorName)) return json({ error: "Set your name before changing tasks" }, 400);
        const handle = this.vault.getDoc(input.path);
        const markdown = handle.text.toString();
        const found = locateTask(markdown, input.line, input.source);
        if (!found) return json({ error: "That task has changed since the list was loaded. Refresh and try again." }, 409);
        const state = wanted === "done" ? stateWhenFinished(found.task, actorName) : wanted as TaskState | undefined;
        const next = changeTask(input.source, { state, due: input.due as string | null | undefined });
        if (next === input.source) return json({ ok: true, unchanged: true, state: found.task.state });
        if (found.start >= this.protectedStart(input.path)) return json({ error: "The iteration log is append-only" }, 409);
        const author = {
          id: actorId, name: actorName, kind: "human" as const,
          color: typeof input.actor?.color === "string" && /^#[0-9a-f]{6}$/i.test(input.actor.color) ? input.actor.color : "#3b5bdb",
        };
        registerAuthor(handle.doc, author);
        writeTask(handle.text, found.start, input.source, next, author);
        const did = state === undefined ? input.due ? `Due ${String(input.due)}` : "Removed the due date"
          : state === "review" ? "Ready for review" : state === "done" ? found.task.state === "review" ? "Reviewed and completed" : "Completed"
          : found.task.state === "review" ? "Sent back" : "Reopened";
        this.activity.record({
          kind: "task", path: input.path, actor: actorName, actorKind: "human", via: "browser",
          detail: `${did}: ${found.task.text.slice(0, 120)}`,
        });
        await this.saveNow(input.path);
        return json({ ok: true, state: state ?? found.task.state });
      } catch (error) {
        return json({ error: error instanceof SyntaxError ? "Invalid request body" : (error as Error).message }, 400);
      }
    }

    if (url.pathname === "/api/versions") {
      res.setHeader("Cache-Control", "no-store");
      // Earlier drafts can hold what someone deleted before sharing, so reading them takes
      // the same access as changing the document.
      if (!owner && share?.role !== "edit") return json({ error: "An Edit link is required to see earlier versions" }, 403);
      const versions = this.versions;
      if (!versions) return json({ error: "Version history is off while Quire runs with --no-persist" }, 409);
      let input: { doc?: unknown; action?: unknown; id?: unknown; actor?: unknown } = {
        doc: url.searchParams.get("doc"), id: url.searchParams.get("id"),
      };
      if (req.method === "POST") {
        try {
          input = JSON.parse(await readBody(req, 4096)) ?? {};
        } catch {
          return json({ error: "Invalid request body" }, 400);
        }
      } else if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);

      const path = input.doc;
      if (typeof path !== "string" || !isSafeDocPath(path)) return json({ error: "Invalid document path" }, 400);
      if (!allows(path)) return;
      const exists = this.vault.list().includes(path);
      if (req.method === "GET" && !exists && versions.list(path).length > 0) {
        if (!input.id) return json({ versions: versions.list(path) });
        const content = versions.read(path, String(input.id));
        return content === null ? json({ error: "That version is no longer kept" }, 404) : json({ content, current: "" });
      }
      if (!exists) return json({ error: "Document not found" }, 404);
      const handle = this.vault.getDoc(path);

      if (req.method === "GET") {
        if (!input.id) return json({ versions: versions.list(path) });
        const content = versions.read(path, String(input.id));
        return content === null ? json({ error: "That version is no longer kept" }, 404) : json({ content, current: handle.getContent() });
      }

      const actor = typeof input.actor === "string" ? input.actor.trim() : "";
      if (!/^[^\r\n|`\x00-\x1f]{1,40}$/.test(actor)) return json({ error: "Set your name first" }, 400);
      try {
        if (input.action === "save") {
          const version = versions.save(path, handle.getContent(), "saved");
          if (!version) return json({ error: "This document is too large to keep versions of" }, 413);
          this.activity.record({ kind: "version", path, actor, actorKind: "human", via: "browser", detail: "Saved a version" });
          return json({ version });
        }
        if (input.action !== "restore") return json({ error: "Invalid action" }, 400);
        const target = versions.read(path, String(input.id ?? ""));
        if (target === null) return json({ error: "That version is no longer kept" }, 404);
        const current = handle.getContent();
        if (this.opts.appendOnlyLogs?.includes(path)) {
          const log = /^## Iteration log[ \t]*$/m;
          const from = current.search(log);
          const at = target.search(log);
          if (from !== -1 && (at === -1 || !target.slice(at).startsWith(current.slice(from)))) {
            return json({ error: "This version is missing entries from the append-only log. Copy what you need from it instead." }, 409);
          }
        }
        // Restoring is itself undoable, and merges like any other edit: people typing
        // elsewhere keep their cursors, and pending suggestions stay pending.
        if (!versions.save(path, current, "restore")) return json({ error: "This document is too large to restore safely" }, 413);
        handle.doc.transact(() => applyCommittedDiff(handle.text, target, fastDiff), "version:restore");
        this.activity.record({ kind: "version", path, actor, actorKind: "human", via: "browser", detail: "Restored an earlier version" });
        await this.saveNow(path);
        return json({ ok: true });
      } catch (error) {
        return json({ error: `Could not finish: ${(error as Error).message}` }, 500);
      }
    }

    if (url.pathname === "/api/deleted") {
      res.setHeader("Cache-Control", "no-store");
      if (!owner && share?.role !== "edit") return json({ error: "An Edit link is required to see deleted documents" }, 403);
      if (req.method === "GET") return json({ documents: this.deletedDocuments(share?.path ?? null) });
      if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
      let input: { doc?: unknown; action?: unknown; id?: unknown; actor?: unknown };
      try {
        input = JSON.parse(await readBody(req, 4096)) ?? {};
      } catch {
        return json({ error: "Invalid request body" }, 400);
      }
      const path = input.doc;
      if (typeof path !== "string" || !isSafeDocPath(path)) return json({ error: "Invalid document path" }, 400);
      if (!allows(path)) return;
      if (this.vault.list().includes(path) || existsSync(join(this.vault.root, path))) return json({ error: `${path} is already here` }, 409);
      try {
        if (input.action === "forget") {
          if (!ownerOnly()) return;
          this.versions?.forget(path);
          return json({ ok: true });
        }
        const actor = typeof input.actor === "string" ? input.actor.trim() : "";
        if (!/^[^\r\n|`\x00-\x1f]{1,40}$/.test(actor)) return json({ error: "Set your name first" }, 400);
        if (input.action !== "recover") return json({ error: "Invalid action" }, 400);
        // Without a chosen copy, a document still open somewhere comes back as it is there,
        // including anything typed since its file went.
        const held = this.vault.has(path) && this.vault.getDoc(path).deleted;
        const id = input.id ?? (held ? null : this.versions?.list(path)[0]?.id ?? "");
        const content = id === null ? null : this.versions?.read(path, String(id)) ?? undefined;
        if (content === undefined) return json({ error: "Nothing is kept of that document" }, 404);
        const handle = this.vault.undelete(path);
        if (content !== null) handle.doc.transact(() => applyCommittedDiff(handle.text, content, fastDiff), "version:recover");
        await this.saveNow(path);
        this.activity.record({ kind: "recovered", path, actor, actorKind: "human", via: "browser" });
        this.publish("files");
        return json({ ok: true, path });
      } catch (error) {
        return json({ error: `Could not finish: ${(error as Error).message}` }, 500);
      }
    }

    if (url.pathname === "/api/review") {
      res.setHeader("Cache-Control", "no-store");
      if (req.method === "GET") {
        const all = visibleFiles().flatMap((path) => listPending(this.vault.getDoc(path)));
        if (url.searchParams.get("count") === "1") return json({ count: all.length });
        return json({ suggestions: all.slice(0, 500), count: all.length });
      }
      if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
      if (!owner && share?.role !== "edit") return json({ error: "An Edit link is required to decide on suggestions" }, 403);
      let input: { action?: unknown; actor?: unknown; items?: unknown };
      try {
        input = JSON.parse(await readBody(req, 256 * 1024)) ?? {};
      } catch {
        return json({ error: "Invalid request body" }, 400);
      }
      const { action } = input;
      const actor = typeof input.actor === "string" ? input.actor.trim() : "";
      if (action !== "accept" && action !== "reject") return json({ error: "Invalid action" }, 400);
      if (!/^[^\r\n|`\x00-\x1f]{1,40}$/.test(actor)) return json({ error: "Set your name first" }, 400);
      if (!Array.isArray(input.items) || input.items.length > 500) return json({ error: "Invalid list of suggestions" }, 400);
      const byPath = new Map<string, Decision[]>();
      for (const item of input.items as Array<{ path?: unknown; id?: unknown; digest?: unknown } | null>) {
        if (typeof item?.path !== "string" || typeof item.id !== "string" || typeof item.digest !== "string" || !isSafeDocPath(item.path)) {
          return json({ error: "Invalid list of suggestions" }, 400);
        }
        if (!allows(item.path)) return;
        byPath.set(item.path, [...(byPath.get(item.path) ?? []), { id: item.id, digest: item.digest }]);
      }
      let done = 0;
      const skipped: Array<{ path: string; id: string; why: string }> = [];
      const unsaved: string[] = [];
      for (const [path, decisions] of byPath) {
        if (!this.vault.list().includes(path)) {
          skipped.push(...decisions.map(({ id }) => ({ path, id, why: "the document is gone" })));
          continue;
        }
        const handle = this.vault.getDoc(path);
        const result = decide(handle, action, decisions, {
          protectedStart: this.protectedStart(path),
          beforeChange: () => { if (action === "accept") this.keep(() => this.versions?.save(path, handle.getContent(), "review")); },
        });
        done += result.done.length;
        skipped.push(...result.skipped.map((item) => ({ path, ...item })));
        if (result.done.length === 0) continue;
        const from = [...new Set(result.done.map((item) => item.authorName))].join(", ").slice(0, 120);
        this.activity.record({
          kind: "review", path, actor, actorKind: "human", via: "browser",
          detail: `${action === "accept" ? "Accepted" : "Rejected"} ${result.done.length} suggestion${result.done.length === 1 ? "" : "s"} by ${from}`,
        });
        try { await this.saveNow(path); } catch { unsaved.push(path); }
      }
      if (unsaved.length) return json({ error: `Applied, but could not be saved to disk: ${unsaved.join(", ")}`, done, skipped }, 500);
      return json({ done, skipped });
    }

    if (url.pathname === "/api/backup") {
      if (!ownerOnly()) return;
      res.setHeader("Cache-Control", "no-store");
      if (!this.backups) return json({ enabled: false });
      if (req.method === "POST") await this.backups.run();
      return json({ enabled: true, ...this.backups.status() });
    }

    if (url.pathname === "/api/invite" && req.method === "GET") {
      if (!ownerOnly()) return;
      res.setHeader("Cache-Control", "no-store");
      const path = url.searchParams.get("path");
      if (path && !isSafeDocPath(path)) return json({ error: "Unsafe path" }, 400);
      const documents = this.documents().filter((item) => !path || item.path === path);
      return json({
        // The owner's own page is on localhost, which is no use to anyone else.
        hosts: [...new Set(this.opts.allowedHosts ?? [])],
        port: this.port,
        documents: documents.length,
        secrets: documents.flatMap((item) => findSecrets(item.path, item.text)).slice(0, 50),
      });
    }

    if (url.pathname === "/api/reverts") {
      res.setHeader("Cache-Control", "no-store");
      const path = req.method === "GET" ? url.searchParams.get("doc") : null;
      if (req.method === "GET") {
        if (!path || !isSafeDocPath(path)) return json({ error: "Invalid document path" }, 400);
        if (!allows(path)) return;
        if (!this.vault.list().includes(path)) return json({ error: "Document not found" }, 404);
        return json({ reverts: listReverts(this.vault.getDoc(path)) });
      }
      if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
      if (!owner && share?.role !== "edit") return json({ error: "An Edit link is required" }, 403);
      if (this.opts.persist === false) return json({ error: "Reversible edits require persistent collaboration state" }, 409);
      let record: RevertSummary | null = null;
      try {
        const input = JSON.parse(await readBody(req, 4096));
        if (typeof input?.doc !== "string" || !isSafeDocPath(input.doc)) throw new Error("Invalid document path");
        if (!allows(input.doc)) return;
        if (!this.vault.list().includes(input.doc)) return json({ error: "Document not found" }, 404);
        if (typeof input.actor !== "string" || !/^[^\r\n|`\x00-\x1f]{2,80}$/.test(input.actor.trim())) throw new Error("Enter your name for the audit record");
        const request: unknown = input.request;
        if (request !== undefined && (typeof request !== "string" || !/^[\w-]{8,64}$/.test(request))) throw new Error("Invalid request ID");
        const action: unknown = input.action;
        if (action !== "revert" && action !== "restore") throw new Error("Invalid revert action");
        const actor = input.actor.trim();
        const handle = this.vault.getDoc(input.doc);
        // Asked again after a failed save, or a lost answer: only the saving is left to do.
        record = request ? appliedRequest(handle, action, request) : null;
        if (!record) {
          const protectedStart = this.protectedStart(input.doc);
          if (action === "revert") {
            if (typeof input.agentId !== "string") throw new Error("Invalid agent");
            const agent = knownAuthors(handle.doc)[input.agentId];
            if (!agent || agent.kind !== "agent") throw new Error("Unknown agent");
            this.keep(() => this.versions?.save(input.doc, handle.getContent(), "revert"));
            record = revertAgentEdits(handle, input.agentId, agent.name, actor, protectedStart, request);
            this.appendRevertAudit(actor, "REVERT", input.doc, agent.name, record.chars, record.id);
            this.activity.record({ kind: "revert", path: input.doc, actor, actorKind: "human", via: "browser", detail: `Reverted ${record.chars} characters by ${agent.name}`, deleted: record.chars });
          } else {
            if (typeof input.id !== "string") throw new Error("Invalid revert ID");
            record = restoreAgentEdits(handle, input.id, actor, protectedStart, request);
            this.appendRevertAudit(actor, "RESTORE", input.doc, record.agentName, record.chars, record.id);
            this.activity.record({ kind: "restore", path: input.doc, actor, actorKind: "human", via: "browser", detail: `Restored ${record.chars} characters by ${record.agentName}`, inserted: record.chars });
          }
        }
        await this.vault.persistDocumentNow(input.doc);
        if (this.opts.agentActivityLog) await this.vault.persistDocumentNow(this.opts.agentActivityLog);
        return json({ applied: true, saved: true, record });
      } catch (error) {
        if (record) {
          console.error(`[quire] could not save a revert or restore: ${error instanceof Error ? error.message : String(error)}`);
          return json({ applied: true, saved: false, record, error: "The change was applied but could not be saved, so it may be lost if Quire stops. Check the disk on the computer running Quire, then try saving again." }, 500);
        }
        return json({ error: error instanceof SyntaxError ? "Invalid request body" : error instanceof Error ? error.message : "Revert failed" }, 400);
      }
    }

    if (url.pathname.startsWith("/api/agent/conversation")) {
      res.setHeader("Cache-Control", "no-store");
      const address = req.socket.remoteAddress;
      if (!address || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address) || !isRequestAllowed(req) || url.searchParams.has("share")) {
        json({ error: "Native conversations are local-only" }, 403); return;
      }
      if (url.pathname === "/api/agent/conversation") {
        if (req.method !== "GET") { json({ error: "Bind through the CLI, not HTTP" }, 405); return; }
        const path = url.searchParams.get("path") ?? "";
        if (!isSafeDocPath(path)) { json({ error: "Invalid document path" }, 400); return; }
        json(this.conversations.status(path)); return;
      }
      if (!["decision", "retry", "disconnect"].some(action => url.pathname === `/api/agent/conversation/${action}`)) {
        json({ error: "Unknown conversation endpoint" }, 404); return;
      }
      if (req.method !== "POST") { json({ error: "POST required" }, 405); return; }
      try {
        const input = JSON.parse(await readBody(req, 32768));
        if (typeof input?.doc !== "string" || !isSafeDocPath(input.doc)) throw new Error("Invalid document path");
        if (url.pathname.endsWith("/decision")) {
          if (typeof input.id !== "string" || typeof input.accepted !== "boolean") throw new Error("Invalid approval decision");
          this.conversations.decide(input.doc, input.id, input.accepted);
        } else if (url.pathname.endsWith("/retry")) {
          if (this.vault.list().includes(input.doc)) this.room(input.doc);
          await this.conversations.retry(input.doc);
        } else await this.conversations.unbind(input.doc);
        json({ ok: true });
      } catch (error) { json({ error: error instanceof SyntaxError ? "Invalid request body" : error instanceof Error ? error.message : "Conversation request failed" }, 400); }
      return;
    }

    if (url.pathname === "/api/files") {
      json({
        files: visibleFiles(),
        epoch: this.epoch,
        git: owner && this.gitReady,
        githubSearch: owner && Boolean(this.opts.githubSearch),
        exec: owner && Boolean(this.opts.allowExec),
        history: this.opts.history === true,
        // A link for some documents cannot start others.
        canCreate: owner || (share?.role === "edit" && !share.path),
      });
      return;
    }

    if (url.pathname === "/api/search") {
      const query = url.searchParams.get("q") ?? "";
      const limit = Number(url.searchParams.get("limit") ?? 60);
      if (share) {
        json({ results: searchDocuments(this.documents().filter(({ path }) => visibleFiles().includes(path)), query, limit) });
        return;
      }
      const viaRipgrep = await searchVault(this.vault.root, query, limit);
      if (viaRipgrep.engine === "ripgrep") {
        // Trust an empty ripgrep result. Re-scanning every document because a query
        // legitimately matched nothing turned the common case into the slow path.
        json({ results: viaRipgrep.results });
        return;
      }
      json({ results: searchDocuments(this.documents(), query, limit) });
      return;
    }

    if (url.pathname === "/api/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      if (this.eventStreams.size >= QuireServer.MAX_EVENT_STREAMS) {
        res.end("event: error\ndata: too many event streams\n\n");
        return;
      }
      const scope = share?.path ?? null;
      res.write(`data: ${JSON.stringify({ kind: "files", files: visibleFiles() })}\n\n`);
      this.eventStreams.set(res, scope);
      if (shareToken) this.grants.set(res, shareToken);
      req.on("close", () => { this.eventStreams.delete(res); this.grants.delete(res); });
      return;
    }

    if (url.pathname === "/api/registry") {
      if (!ownerOnly()) return;
      if (!this.opts.registryPath) {
        json({ available: false, categories: [], entries: [] });
        return;
      }
      const index = await loadRegistry(this.opts.registryPath);
      json({
        available: true,
        note: index.note,
        categories: index.categories,
        entries: index.entries.map((e) => ({ ...e, source: sourceUrl(e) })),
      });
      return;
    }

    if (url.pathname === "/api/registry/preview") {
      if (!ownerOnly()) return;
      const entry = this.opts.registryPath
        ? findEntry(await loadRegistry(this.opts.registryPath), url.searchParams.get("id") ?? "")
        : null;
      if (!entry) return json({ error: "Unknown registry entry" }, 404);
      try {
        json({ content: await fetchEntry(entry), source: sourceUrl(entry) });
      } catch (error) {
        json({ error: (error as RegistryFetchError).message }, 502);
      }
      return;
    }

    if (url.pathname === "/api/registry/install" && req.method === "POST") {
      if (!ownerOnly()) return;
      const entry = this.opts.registryPath
        ? findEntry(await loadRegistry(this.opts.registryPath), url.searchParams.get("id") ?? "")
        : null;
      if (!entry) return json({ error: "Unknown registry entry" }, 404);

      const target = resolveInstallPath(entry, url.searchParams.get("as") ?? undefined);
      if (!target) return json({ error: "Unsafe install path" }, 400);
      if (this.vault.list().includes(target)) {
        return json({ error: `${target} already exists in this vault` }, 409);
      }

      try {
        const content = await fetchEntry(entry);
        // Write through the vault so the document is a live CRDT immediately, rather
        // than a file that only becomes collaborative after the watcher notices it.
        this.startAfresh(target);
        const handle = this.vault.getDoc(target);
        handle.doc.transact(() => handle.text.insert(0, attribute(entry, content)));
        await this.vault.flush();
        // Remember what upstream looked like, so drift can be told from local editing.
        await recordInstall(this.vault.root, entry, target, content);
        json({ path: target });
      } catch (error) {
        json({ error: (error as RegistryFetchError).message }, 502);
      }
      return;
    }

    if (url.pathname === "/api/share" && req.method === "POST") {
      if (!ownerOnly()) return;
      const role = (url.searchParams.get("role") ?? "view") as ShareRole;
      if (!["view", "comment", "edit"].includes(role)) return json({ error: "Unknown role" }, 400);

      const path = url.searchParams.get("path");
      if (path && !isSafeDocPath(path)) return json({ error: "Unsafe path" }, 400);

      const hours = Number(url.searchParams.get("hours") ?? 0);
      if (!Number.isFinite(hours) || hours < 0) {
        return json({ error: "hours must be zero (no expiry) or positive" }, 400);
      }
      const share = this.shares.create({
        role,
        path: path ?? null,
        ttlMs: hours > 0 ? hours * 3_600_000 : null,
        label: (url.searchParams.get("for") ?? "").trim().slice(0, 40) || (path ?? "whole vault"),
        brief: (url.searchParams.get("brief") ?? "").slice(0, 600) || null,
        requestedBy: (url.searchParams.get("by") ?? "").slice(0, 80) || null,
      });
      json({
        token: share.token, role: share.role, path: share.path,
        expiresAt: share.expiresAt, brief: share.brief,
      });
      return;
    }

    if (url.pathname === "/api/share" && req.method === "GET") {
      if (!ownerOnly()) return;
      json({ shares: this.shares.list() });
      return;
    }

    if (url.pathname === "/api/share" && req.method === "DELETE") {
      if (!ownerOnly()) return;
      const revoked = this.shares.revoke(url.searchParams.get("token") ?? "");
      this.dropEndedShares();
      json({ revoked });
      return;
    }

    if (url.pathname === "/api/discover/search") {
      if (!ownerOnly()) return;
      if (!this.opts.githubSearch) return json({ hits: [], available: false });
      try {
        json({ hits: await searchGithub(url.searchParams.get("q") ?? ""), available: true });
      } catch (error) {
        json({ error: (error as GithubSearchError).message, available: true }, 503);
      }
      return;
    }

    if (url.pathname === "/api/discover/files") {
      if (!ownerOnly()) return;
      if (!this.opts.githubSearch) return json({ files: [] });
      try {
        json({
          files: await listMarkdown(
            url.searchParams.get("repo") ?? "",
            url.searchParams.get("branch") ?? "main",
          ),
        });
      } catch (error) {
        json({ error: (error as GithubSearchError).message }, 503);
      }
      return;
    }

    if (url.pathname === "/api/discover/install" && req.method === "POST") {
      if (!ownerOnly()) return;
      const repo = url.searchParams.get("repo") ?? "";
      const branch = url.searchParams.get("branch") ?? "main";
      const path = url.searchParams.get("path") ?? "";
      const target = url.searchParams.get("as") ?? (path.split("/").pop() ?? "");

      if (!this.opts.githubSearch) return json({ error: "GitHub search is disabled" }, 403);
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return json({ error: "Bad repository" }, 400);
      if (!isSafeDocPath(target) || !/\.(md|markdown)$/i.test(target)) {
        return json({ error: "Unsafe install path" }, 400);
      }
      if (this.vault.list().includes(target)) return json({ error: `${target} already exists` }, 409);

      const entry = {
        id: `gh:${repo}`, title: target, byline: repo.split("/")[0] ?? "",
        description: "", category: "", repo, branch, path,
        installAs: target, license: "See repository", stars: 0,
      };
      try {
        const content = await fetchEntry(entry);
        this.startAfresh(target);
        const handle = this.vault.getDoc(target);
        handle.doc.transact(() => handle.text.insert(0, attribute(entry, content)));
        await this.vault.flush();
        json({ path: target });
      } catch (error) {
        json({ error: (error as Error).message }, 502);
      }
      return;
    }

    if (url.pathname === "/api/replay") {
      const path = url.searchParams.get("doc") ?? "";
      if (!isSafeDocPath(path)) return json({ error: "Unsafe path" }, 400);
      if (!allows(path)) return;
      if (this.opts.history !== true) {
        return json(
          {
            error:
              "Replay needs edit history, which is off by default because retaining it " +
              "makes document state grow without bound. Restart with --history to enable it.",
          },
          409,
        );
      }
      const handle = this.vault.getDoc(path);
      // Metadata only. Frame text is fetched one at a time, because shipping every
      // frame's full text scales with document size multiplied by frame count.
      json({
        frames: buildReplay(handle.doc, "content", {
          frames: Math.min(Number(url.searchParams.get("frames") ?? 48), 160),
        }),
        authors: knownAuthors(handle.doc),
      });
      return;
    }

    if (url.pathname === "/api/replay/frame") {
      const path = url.searchParams.get("doc") ?? "";
      if (!isSafeDocPath(path)) return json({ error: "Unsafe path" }, 400);
      if (!allows(path)) return;
      const at = Number(url.searchParams.get("at") ?? 1);
      if (!Number.isFinite(at)) return json({ error: "at must be a number" }, 400);
      json({ text: replayFrameText(this.vault.getDoc(path).doc, at) });
      return;
    }

    if (url.pathname === "/api/provenance") {
      const path = url.searchParams.get("doc") ?? "";
      if (!isSafeDocPath(path)) return json({ error: "Unsafe path" }, 400);
      if (!allows(path)) return;
      const handle = this.vault.getDoc(path);
      const authors = knownAuthors(handle.doc);
      json({
        summary: summarise(handle.doc, handle.text, authors as never),
        policy: readPolicy(handle.doc),
        usage: this.agentUsage(path),
        claims: this.claims(path).list(),
      });
      return;
    }

    if (url.pathname === "/api/policy" && req.method === "POST") {
      if (!ownerOnly()) return;
      const path = url.searchParams.get("doc") ?? "";
      if (!isSafeDocPath(path)) return json({ error: "Unsafe path" }, 400);
      if (!this.vault.list().includes(path)) return json({ error: "Document not found" }, 404);
      const handle = this.vault.getDoc(path);
      const asked = (name: string): string | null => url.searchParams.get(name);
      const mode = asked("mode");
      const locked = asked("locked");
      const comments = asked("comments");
      if (mode !== null && !isAgentMode(mode)) return json({ error: "mode must be edit, propose or read-only" }, 400);
      if (comments !== null && !/^\d{1,4}$/.test(comments)) return json({ error: "comments must be a whole number; 0 means no limit" }, 400);
      const budgets: { maxInserts?: number; maxDeletes?: number } = {};
      for (const [name, key] of [["inserts", "maxInserts"], ["deletes", "maxDeletes"]] as const) {
        const value = asked(name);
        if (value === null) continue;
        if (!/^\d{1,7}$/.test(value) || Number(value) > 1_000_000) return json({ error: `${name} must be a whole number from 0 to 1000000` }, 400);
        budgets[key] = Number(value);
      }
      // One heading at a time, so two people changing locks do not undo each other. A heading
      // may contain the | that separates the older parameter's list.
      let sections = locked === null ? readPolicy(handle.doc).lockedSections : locked ? locked.split("|") : [];
      const [lock, unlock] = [asked("lock"), asked("unlock")];
      if (lock !== null && !headingName(lock)) return json({ error: "lock must be a heading" }, 400);
      if (unlock !== null) sections = sections.filter((s) => headingName(s) !== headingName(unlock));
      if (lock !== null && !sections.some((s) => headingName(s) === headingName(lock))) sections = [...sections, lock];
      const current = readPolicy(handle.doc);
      let only = current.onlySections;
      const [allow, disallow] = [asked("allow"), asked("disallow")];
      if (allow !== null && !headingName(allow)) return json({ error: "allow must be a heading" }, 400);
      if (disallow !== null) only = only.filter((s) => headingName(s) !== headingName(disallow));
      if (allow !== null && !only.some((s) => headingName(s) === headingName(allow))) only = [...only, allow];
      if ([sections, only].some((list) => list.length > 200 || list.some((s) => s.length > 500))) return json({ error: "Too many sections, or a heading that is too long" }, 400);
      const [keep, unkeep] = [asked("keep"), asked("unkeep")];
      if ([keep, unkeep].some((kind) => kind !== null && !isKeptKind(kind))) return json({ error: `keep and unkeep must be one of ${KEPT_KINDS.join(", ")}` }, 400);
      const policy = writePolicy(handle.doc, {
        ...budgets,
        ...(comments !== null ? { maxOpenComments: Number(comments) } : {}),
        ...(mode !== null ? { mode } : {}),
        lockedSections: sections,
        onlySections: only,
        keep: KEPT_KINDS.filter((kind) => kind === keep || (kind !== unkeep && current.keep.includes(kind))),
      });
      if (asked("reset") === "1") this.budgets(path).reset();
      json({ policy, usage: this.agentUsage(path) });
      return;
    }

    if (url.pathname === "/api/drift") {
      if (!ownerOnly()) return;
      if (!this.opts.registryPath) return json({ documents: [] });
      const index = await loadRegistry(this.opts.registryPath);
      const lock = await readLockfile(this.vault.root);
      const entryFor = (locked: LockedDocument) => ({
        id: locked.path, title: locked.title, byline: locked.repo.split("/")[0] ?? "",
        description: "", category: "", repo: locked.repo, branch: locked.branch,
        path: locked.sourcePath, installAs: locked.path, license: locked.license, stars: 0,
      });
      const reports = await Promise.all(
        Object.values(lock.documents).map(async (locked): Promise<DriftReport> => {
          // A lockfile ships inside a vault, so it can arrive from an untrusted
          // repository. One malformed or hostile entry must not take out the listing.
          if (!isSafeDocPath(locked.path)) {
            return {
              path: locked.path, title: locked.title, repo: locked.repo,
              state: "unknown", detail: "Ignored: path escapes the vault.",
            };
          }
          return checkDrift(
            (l) => fetchEntry(entryFor(l)),
            locked,
            this.vault.getDoc(locked.path).getContent(),
          );
        }),
      );
      json({ documents: reports.map(({ upstreamText, ...rest }) => rest), indexed: index.entries.length });
      return;
    }

    if (url.pathname === "/api/drift/update" && req.method === "POST") {
      if (!ownerOnly()) return;
      const path = url.searchParams.get("doc") ?? "";
      const lock = await readLockfile(this.vault.root);
      const locked = lock.documents[path];
      if (!locked) return json({ error: `${path} is not a tracked document` }, 404);
      if (!isSafeDocPath(locked.path) || !isSafeDocPath(path)) {
        return json({ error: "Refusing a lockfile path that escapes the vault" }, 400);
      }

      const entryFor = (l: LockedDocument) => ({
        id: l.path, title: l.title, byline: "", description: "", category: "",
        repo: l.repo, branch: l.branch, path: l.sourcePath, installAs: l.path,
        license: l.license, stars: 0,
      });
      const report = await checkDrift((l) => fetchEntry(entryFor(l)), locked, this.vault.getDoc(path).getContent());
      if (!report.upstreamText) return json({ error: report.detail }, 502);

      // Apply upstream as a CRDT delta, exactly as an external edit would arrive, so any
      // local changes outside the changed region survive.
      const handle = this.vault.getDoc(path);
      handle.applyFromDisk(attribute(entryFor(locked), report.upstreamText));
      await this.vault.flush();
      await recordInstall(this.vault.root, entryFor(locked), path, report.upstreamText);
      json({ path, state: report.state });
      return;
    }

    if (url.pathname === "/api/exec" && req.method === "POST") {
      if (!ownerOnly()) return;
      const host = this.opts.host ?? "127.0.0.1";
      const exposed = !["127.0.0.1", "localhost", "::1"].includes(host);
      let parsed: { language?: string; source?: string; path?: string };
      try {
        parsed = JSON.parse((await readBody(req)) || "{}") as typeof parsed;
      } catch {
        return json({ error: "Body must be JSON" }, 400);
      }
      const { language, source, path } = parsed;
      if (typeof language !== "string" || typeof source !== "string" || !language || !source) {
        return json({ error: "language and source are required, as strings" }, 400);
      }

      try {
        const result = await runBlock(language, source, {
          enabled: Boolean(this.opts.allowExec),
          exposed,
          cwd: this.vault.root,
        });
        // Log every execution. A feature that runs arbitrary code should never do so
        // quietly.
        console.log(
          `[quire] ran ${language} block from ${path ?? "(unknown)"} -> ${result.exitCode === 0 ? "ok" : `exit ${result.exitCode}`} in ${result.durationMs}ms`,
        );
        json({ result, markdown: formatResult(result) });
      } catch (error) {
        json(
          {
            error: (error as ExecRefused).message,
            supported: supportedLanguages(),
          },
          error instanceof ExecRefused ? 403 : 500,
        );
      }
      return;
    }

    if ((url.pathname === "/api/record" || url.pathname === "/api/trace") && req.method === "GET") {
      res.setHeader("Cache-Control", "no-store");
      const path = url.searchParams.get("doc") ?? "";
      if (!isSafeDocPath(path)) return json({ error: "Unsafe path" }, 400);
      if (!allows(path)) return;
      if (!this.vault.list().includes(path)) return json({ error: "Document not found" }, 404);
      const handle = this.vault.getDoc(path);
      if (url.pathname === "/api/trace") {
        return json(agentTrace(handle, VERSION, await committedRevision(this.vault.root, path, handle.getContent())));
      }
      if (this.opts.persist === false) return json({ error: "This host keeps nothing (--no-persist), so it has no key to sign with." }, 409);
      try {
        return json(signRecord(makeRecord(handle), signingKey(join(this.vault.root, ".quire", "keys", "signing-key.pem"))));
      } catch (error) {
        return json({ error: (error as Error).message }, 500);
      }
    }

    if (url.pathname === "/api/receipt") {
      const path = url.searchParams.get("doc") ?? "";
      if (!isSafeDocPath(path)) return json({ error: "Unsafe path" }, 400);
      if (!allows(path)) return;
      const handle = this.vault.getDoc(path);
      const data = collectReceipt(handle, {
        // Replay frames are only available when history is retained.
        replay: this.opts.history === true && url.searchParams.get("replay") !== "0",
        maxFrames: 24,
      });

      if (url.searchParams.get("format") === "json") {
        json(data);
        return;
      }
      const html = renderReceipt(data);
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        // A receipt is meant to be saved and sent on, not viewed once.
        "content-disposition": `inline; filename="${path.replace(/[^\w.-]/g, "_")}-receipt.html"`,
      });
      res.end(html);
      return;
    }

    if (url.pathname === "/api/links") {
      json(buildLinkGraph(this.documents().filter(({ path }) => visibleFiles().includes(path))));
      return;
    }

    if (url.pathname === "/api/history") {
      if (!ownerOnly()) return;
      json({ commits: (await this.git?.history(40)) ?? [] });
      return;
    }

    if (url.pathname === "/api/snapshot" && req.method === "POST") {
      if (!ownerOnly()) return;
      const sha = await this.git?.commit();
      json({ sha: sha ?? null });
      return;
    }

    const webRoot = this.opts.webRoot;
    if (!webRoot) {
      res.writeHead(404).end("web client not built");
      return;
    }

    // Serve the SPA, falling back to index.html. normalize() prevents path escape.
    const requested = normalize(url.pathname).replace(/^(\.\.[/\\])+/, "");
    let file = join(webRoot, requested === "/" ? "index.html" : requested);
    try {
      if ((await stat(file)).isDirectory()) file = join(file, "index.html");
    } catch {
      file = join(webRoot, "index.html");
    }
    if (!file.startsWith(webRoot)) {
      res.writeHead(403).end("forbidden");
      return;
    }

    try {
      await stat(file);
    } catch {
      res.writeHead(404).end("not found");
      return;
    }

    res.writeHead(200, {
      "content-type": MIME[extname(file)] ?? "application/octet-stream",
      "referrer-policy": "no-referrer",
    });
    createReadStream(file).pipe(res);
  }

  private shareAllows(share: Share, path: string): boolean {
    return share.path === null || share.path === path;
  }

  async close(): Promise<void> {
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    if (this.activityTimer) clearTimeout(this.activityTimer);
    this.activity.flush();
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.roomSweep) clearInterval(this.roomSweep);
    this.roomSweep = null;
    // From here on nothing new is served. Browsers reconnect their event stream and
    // sockets the moment the old ones end, often over a connection the server has already
    // accepted, and each of those would hold shutdown open: Ctrl+C on a host with
    // teammates' tabs open waited half a minute, or for good.
    this.closing = true;
    for (const end of [...this.waiting]) end();
    await this.conversations.close();
    for (const stream of this.eventStreams.keys()) stream.end();
    this.eventStreams.clear();
    this.git?.stop();
    for (const room of this.rooms.values()) room.destroy();
    this.rooms.clear();
    for (const client of this.wss?.clients ?? []) client.terminate();
    this.wss?.close();
    await new Promise<void>((resolve) => {
      if (!this.http) return resolve();
      const http = this.http;
      http.close(() => resolve());
      http.closeIdleConnections();
      // Anything still open after a moment is a request that arrived as we were closing.
      setTimeout(() => http.closeAllConnections(), 500).unref();
    });
    await this.backups?.stop();
    await this.vault.close();
  }
}

/**
 * Prepend provenance to an installed document.
 *
 * Someone reading this file in six months should be able to tell where it came from and
 * under what terms, without going back to whoever installed it.
 */
function attribute(
  entry: { title: string; byline: string; repo: string; license: string },
  content: string,
): string {
  const header =
    `<!-- Installed by Quire from ${entry.repo} (${entry.license}). ` +
    `"${entry.title}" by ${entry.byline}. Source: https://github.com/${entry.repo} -->\n\n`;
  return header + content;
}

/** Read a request body with a hard ceiling, so a stream cannot exhaust memory. */
async function readBody(req: IncomingMessage, limit = 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error("Request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}
