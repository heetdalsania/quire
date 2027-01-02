import * as decoding from "lib0/decoding";
import * as Y from "yjs";
import * as encoding from "lib0/encoding";
import type { WebSocket } from "ws";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import {
  messageYjsSyncStep1,
  readSyncMessage,
  writeSyncStep1,
  writeSyncStep2,
  writeUpdate,
} from "y-protocols/sync";
import { type AgentBudget, type ClaimedSection, BudgetLedger, brokenLimit, KEPT_KINDS, lostItems, type DocHandle, isCommentOnlyUpdate, loosenedBy, measureUpdate, openThreadsByAuthor, readPolicy, SIGNOFFS_KEY, updateTargets } from "@quire/bridge";
import { MAX_LOST } from "./activity.js";
import { SectionClaims } from "./claims.js";

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
/** Server -> client only: identifies the document state lineage. See Room.add. */
const MSG_EPOCH = 2;
/** Server -> client: a human-readable refusal, e.g. an exhausted agent budget. */
const MSG_NOTICE = 3;
/** Echoed straight back. Messages are handled in order, so it confirms all before it. */
const MSG_PING = 4;
const SYNC_STEP_2 = 1;
const SYNC_UPDATE = 2;
const ITERATION_LOG = /^## Iteration log[ \t]*$/m;

export interface RoomPerson {
  clientId: number;
  /** Stable id the client chose, when it sent one; used to follow someone across documents. */
  id: string | null;
  name: string;
  color: string;
  kind: "human" | "agent";
}

interface Applied {
  update: Uint8Array;
  text: boolean;
  comments: boolean;
  signoff: "approved" | "withdrew approval" | null;
}

export interface RoomActivity {
  kind: "edit" | "comment" | "joined" | "left" | "refused" | "signoff";
  actor: string;
  actorKind: "human" | "agent" | "unknown";
  via: "browser" | "mcp";
  detail?: string;
  inserted?: number;
  deleted?: number;
  lost?: string[];
}

/** What an edit changed or removed that a reader would want to check, each kept short. */
const factsLost = (before: string, after: string): string[] =>
  [...new Set(KEPT_KINDS.flatMap((kind) => lostItems(before, after, kind)))].slice(0, MAX_LOST).map((item) => (item.length > 80 ? `${item.slice(0, 80)}...` : item));

/** One collaborative session over a single document. */
export class Room {
  /** Called when someone arrives, leaves or renames; cursor movement does not count. */
  onPresenceChange: () => void = () => {};
  /** Called for everything the host applied or refused on someone's behalf. */
  onActivity: (activity: RoomActivity) => void = () => {};
  private presenceKey = "";
  /** Who each socket said it was, so leaving and edits can be attributed. */
  private readonly speakers = new Map<WebSocket, { name: string; kind: "human" | "agent" }>();
  private readonly agentSockets = new Set<WebSocket>();
  /** What the latest applied change really did, as the document saw it. */
  private applied: Applied | null = null;
  readonly awareness: Awareness;
  private readonly sockets = new Set<WebSocket>();
  /**
   * Which awareness client ids each socket speaks for.
   *
   * Presence has to be reaped per socket, not per room. Clearing everything only when
   * the last peer leaves strands a departed collaborator's avatar on everyone else's
   * screen for the rest of the session.
   */
  private readonly ownedClients = new Map<WebSocket, Set<number>>();
  /** Role each socket connected with. View links are enforced here, not in the UI. */
  private readonly roles = new Map<WebSocket, "view" | "comment" | "edit">();
  /** The ID each agent connection gave, which decides whose claims bind it. */
  private readonly agentIds = new Map<WebSocket, string | null>();
  /** The budget each agent connection draws on. It belongs to the agent, not the connection. */
  private readonly budgets = new Map<WebSocket, AgentBudget>();

  constructor(
    readonly handle: DocHandle,
    private readonly epoch: string,
    private readonly appendOnlyLog = false,
    private readonly onAgentEdit?: (path: string, name: string, before: string, after: string) => void,
    private readonly ledger = new BudgetLedger(),
    private readonly claims = new SectionClaims(),
  ) {
    this.awareness = new Awareness(handle.doc);
    this.awareness.setLocalState(null);

    const comments = handle.doc.getArray("comments");
    const signoffs = handle.doc.getMap(SIGNOFFS_KEY);
    handle.doc.on("update", (update: Uint8Array, origin: unknown, _doc: Y.Doc, change: Y.Transaction) => {
      const signed = [...(change.changed.get(signoffs as never) ?? [])].filter((key): key is string => typeof key === "string");
      this.applied = {
        update,
        text: change.changed.has(handle.text as never),
        comments: change.changedParentTypes.has(comments as never),
        signoff: signed.length === 0 ? null : signed.some((key) => signoffs.has(key)) ? "approved" : "withdrew approval",
      };
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MSG_SYNC);
      writeUpdate(encoder, update);
      this.broadcast(encoding.toUint8Array(encoder), origin instanceof Object ? origin : null);
    });

    this.awareness.on(
      "update",
      (
        { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
        origin: unknown,
      ) => {
        // Attribute these ids to the socket that announced them, so they can be reaped
        // when it goes away.
        const owner = this.ownedClients.get(origin as WebSocket);
        if (owner) {
          for (const id of added) owner.add(id);
          for (const id of updated) owner.add(id);
          for (const id of removed) owner.delete(id);
        }

        const changed = [...added, ...updated, ...removed];
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MSG_AWARENESS);
        encoding.writeVarUint8Array(encoder, encodeAwarenessUpdate(this.awareness, changed));
        this.broadcast(encoding.toUint8Array(encoder), null);

        if (owner) {
          const socket = origin as WebSocket;
          const user = [...owner]
            .map((id) => (this.awareness.getStates().get(id) as { user?: { name?: unknown; kind?: unknown } } | undefined)?.user)
            .find((u) => typeof u?.name === "string" && u.name.trim());
          if (user && !this.speakers.has(socket)) {
            const who = { name: String(user.name).slice(0, 80), kind: user.kind === "agent" ? "agent" as const : "human" as const };
            this.speakers.set(socket, who);
            this.onActivity({ kind: "joined", actor: who.name, actorKind: who.kind, via: this.via(socket) });
          } else if (user && this.speakers.has(socket)) {
            this.speakers.get(socket)!.name = String(user.name).slice(0, 80);
          }
        }
        const key = JSON.stringify(this.people().map((p) => [p.clientId, p.id, p.name, p.color, p.kind]));
        if (key !== this.presenceKey) {
          this.presenceKey = key;
          this.onPresenceChange();
        }
      },
    );
  }

  get size(): number {
    return this.sockets.size;
  }

  /** Everyone with a visible presence in this document, the host's own agents included. */
  people(): RoomPerson[] {
    const out: RoomPerson[] = [];
    for (const [clientId, state] of this.awareness.getStates()) {
      const user = (state as { user?: { id?: unknown; name?: unknown; color?: unknown; kind?: unknown } }).user;
      if (!user || typeof user.name !== "string" || !user.name.trim()) continue;
      out.push({
        clientId,
        id: typeof user.id === "string" ? user.id.slice(0, 64) : null,
        name: user.name.slice(0, 80),
        // Colours reach other people's CSS. Anything but a plain colour could make every
        // viewer's browser fetch a URL of the sender's choosing.
        color: typeof user.color === "string" && /^(#[0-9a-f]{3,8}|var\(--agent\))$/i.test(user.color) ? user.color : "#888888",
        kind: user.kind === "agent" ? "agent" : "human",
      });
    }
    return out;
  }

  private via(socket: WebSocket): "browser" | "mcp" {
    return this.agentSockets.has(socket) ? "mcp" : "browser";
  }

  private speaker(socket: WebSocket): { actor: string; actorKind: "human" | "agent" | "unknown"; via: "browser" | "mcp" } {
    const who = this.speakers.get(socket);
    return { actor: who?.name ?? "", actorKind: who?.kind ?? "unknown", via: this.via(socket) };
  }

  private refuse(socket: WebSocket, message: string): void {
    socket.send(this.notice(message));
    this.onActivity({ kind: "refused", ...this.speaker(socket), detail: message });
  }

  /** What the host's own agent has to stay out of, as agents that connect do. */
  claimsAgainst(agentId: string): ClaimedSection[] {
    return this.claims.heldByOthers(agentId);
  }

  /** The host's own agents draw on the same budgets as agents that connect. */
  budgetFor(agentId: string): AgentBudget {
    return this.ledger.budgetFor(agentId);
  }

  setAgentPresence(name: string | null): void {
    this.awareness.setLocalState(name ? { user: { name, kind: "agent", color: "var(--agent)" } } : null);
  }

  humanCursors(): Array<{ name: string; index: number }> {
    const cursors: Array<{ name: string; index: number }> = [];
    for (const state of this.awareness.getStates().values()) {
      const peer = state as { user?: { name?: string; kind?: string }; cursor?: { head?: Record<string, number> } };
      if (peer.user?.kind === "agent" || !peer.cursor?.head) continue;
      try {
        const position = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(new Uint8Array(Object.values(peer.cursor.head))), this.handle.doc);
        if (position?.type === this.handle.text) cursors.push({ name: peer.user?.name ?? "Someone", index: position.index });
      } catch { continue; }
    }
    return cursors;
  }

  add(socket: WebSocket, role: "view" | "comment" | "edit" = "edit", isAgent = false, agentId: string | null = null): void {
    this.sockets.add(socket);
    this.ownedClients.set(socket, new Set());
    this.roles.set(socket, role);
    // Agents get a leash. Humans do not: a person deleting a lot of text meant to.
    if (isAgent) {
      this.budgets.set(socket, this.ledger.budgetFor(agentId));
      this.agentIds.set(socket, agentId);
      this.agentSockets.add(socket);
    }

    // Epoch first, before any sync traffic.
    //
    // Each server process seeds its Y.Doc from disk with a fresh clientID, so a client
    // still holding state from a previous process would merge that state in as genuinely
    // concurrent content -- Yjs has no way to know the identical characters are the same
    // text, so it concatenates and the document silently doubles. Restarting the server
    // with a tab open used to corrupt every open file. The client compares this epoch and
    // discards its local doc instead of merging when the lineage has changed.
    const epochMsg = encoding.createEncoder();
    encoding.writeVarUint(epochMsg, MSG_EPOCH);
    encoding.writeVarString(epochMsg, this.epoch);
    socket.send(encoding.toUint8Array(epochMsg));

    // Sync step 1: ask the client what it has.
    const sync = encoding.createEncoder();
    encoding.writeVarUint(sync, MSG_SYNC);
    writeSyncStep1(sync, this.handle.doc);
    socket.send(encoding.toUint8Array(sync));

    // Seed the newcomer with everyone's presence.
    const states = this.awareness.getStates();
    if (states.size > 0) {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_AWARENESS);
      encoding.writeVarUint8Array(enc, encodeAwarenessUpdate(this.awareness, [...states.keys()]));
      socket.send(encoding.toUint8Array(enc));
    }

    socket.on("message", (data: ArrayBufferLike) => this.onMessage(socket, new Uint8Array(data as ArrayBuffer)));
    socket.on("close", () => this.remove(socket));
    socket.on("error", () => this.remove(socket));
  }

  private onMessage(socket: WebSocket, message: Uint8Array): void {
    try {
      const decoder = decoding.createDecoder(message);
      const encoder = encoding.createEncoder();
      const type = decoding.readVarUint(decoder);

      if (type === MSG_SYNC) {
        encoding.writeVarUint(encoder, MSG_SYNC);
        if (this.roles.get(socket) === "view") {
          // Read-only is enforced on the server, not by hiding buttons: a view-link
          // holder can send whatever they like and none of it lands. Their state
          // requests are still answered in full, so the document keeps streaming to
          // them; only their writes are dropped.
          if (decoding.readVarUint(decoder) === messageYjsSyncStep1) {
            writeSyncStep2(encoder, this.handle.doc, decoding.readVarUint8Array(decoder));
          } else if (this.wouldChange(message)) this.refuse(socket, "This share link is read-only.");
        } else if (this.roles.get(socket) === "comment" && !this.admitComment(message)) {
          // Comment links are enforced, not merely respected: an update that would touch
          // the prose is dropped, and the holder is told why.
          if (this.wouldChange(message)) this.refuse(socket, "This link allows comments, not edits to the document.");
          return;
        } else {
          if (this.appendOnlyLog && !this.admitAppendOnlyLog(message)) {
            if (this.wouldChange(message)) this.refuse(socket, "The iteration log is append-only. Add a new entry at the end; existing entries cannot be changed or removed.");
            return;
          }
          const budget = this.budgets.get(socket);
          if ((budget || this.agentSockets.has(socket)) && this.touchesSignoffs(message) && this.wouldChange(message)) {
            // Approval is the one thing here that means a person looked. An agent that could
            // approve its own work would make every sign-off meaningless.
            this.refuse(socket, "Only a person can sign off a document.");
            return;
          }
          if (budget) {
            const loosened = this.loosensPolicy(message);
            if (loosened) {
              this.refuse(socket, loosened);
              return;
            }
            const crowded = this.tooManyOpenComments(message);
            if (crowded) {
              this.refuse(socket, crowded);
              return;
            }
            const broken = this.breaksLimit(message, this.agentIds.get(socket) ?? null);
            if (broken) {
              this.refuse(socket, broken);
              return;
            }
            const verdict = this.admitAgentUpdate(socket, budget, message);
            if (!verdict.allowed) {
              // Tell the agent why, so it can fall back to proposing rather than
              // silently believing its edit landed.
              this.refuse(socket, verdict.reason ?? "Refused");
              return;
            }
          }
          const before = budget ? this.handle.getContent() : null;
          this.applied = null;
          // `socket` as origin keeps the update from being echoed to its sender.
          readSyncMessage(decoder, encoder, this.handle.doc, socket);
          // Judged by what changed, not by what was sent: a page registers its author when it
          // opens, and a reconnecting one resends every deletion it knows of.
          const after = before === null ? null : this.handle.getContent();
          this.reportApplied(socket, before === null ? [] : factsLost(before, after!));
          if (before !== null && after !== null) {
            if (after !== before) {
              const names = [...(this.ownedClients.get(socket) ?? [])]
                .map((id) => this.awareness.getStates().get(id) as { user?: { name?: string; kind?: string } } | undefined)
                .filter((state) => state?.user?.kind === "agent" && state.user.name)
                .map((state) => state!.user!.name!);
              this.onAgentEdit?.(this.handle.path, names[0] ?? "Agent", before, after);
            }
          }
        }
        if (encoding.length(encoder) > 1) socket.send(encoding.toUint8Array(encoder));
      } else if (type === MSG_PING) {
        encoding.writeVarUint(encoder, MSG_PING);
        encoding.writeVarUint(encoder, decoding.readVarUint(decoder));
        socket.send(encoding.toUint8Array(encoder));
      } else if (type === MSG_AWARENESS) {
        applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(decoder), socket);
      }
    } catch {
      // A malformed frame from one client must never take the room down.
    }
  }

  /**
   * Whether a sync message carries anything the document does not already have.
   *
   * A notice makes the client discard its copy and reload, so it is reserved for real
   * refusals. Every client answers the server's opening request with an update, usually
   * empty, and treating that as a refused edit would reload a read-only reader forever.
   */
  /**
   * Refuse an agent's new comment once it has as many open as the document allows.
   *
   * Tried on a copy, like the other checks here: only updates that touch comments pay for it,
   * and replies or resolving never count, since they answer comments rather than add them.
   */
  /** An agent may tighten the document's agent policy, and only a person may relax it. */
  private loosensPolicy(message: Uint8Array): string | null {
    try {
      const decoder = decoding.createDecoder(message);
      decoding.readVarUint(decoder);
      const syncType = decoding.readVarUint(decoder);
      if (syncType !== SYNC_STEP_2 && syncType !== SYNC_UPDATE) return null;
      const update = decoding.readVarUint8Array(decoder);
      if (!updateTargets(update, this.handle.doc).has("agentPolicy")) return null;
      const candidate = new Y.Doc();
      try {
        Y.applyUpdate(candidate, Y.encodeStateAsUpdate(this.handle.doc));
        Y.applyUpdate(candidate, update);
        const loosened = loosenedBy(readPolicy(this.handle.doc), readPolicy(candidate));
        return loosened.length
          ? `An agent cannot relax its own limits (${loosened.join(", ")}). A person can change them in the Insight panel.`
          : null;
      } finally {
        candidate.destroy();
      }
    } catch {
      // Unreadable is not admitted: the policy is the one thing an agent must not get round.
      return "An agent cannot relax its own limits. A person can change them in the Insight panel.";
    }
  }

  /** Propose mode, locked sections, contracts and claims, checked here so they hold for any client. */
  private breaksLimit(message: Uint8Array, agentId: string | null): string | null {
    try {
      const decoder = decoding.createDecoder(message);
      decoding.readVarUint(decoder);
      const syncType = decoding.readVarUint(decoder);
      if (syncType !== SYNC_STEP_2 && syncType !== SYNC_UPDATE) return null;
      return brokenLimit(this.handle.doc, decoding.readVarUint8Array(decoder), this.claims.heldByOthers(agentId));
    } catch {
      return "This edit could not be read, so it was not applied.";
    }
  }

  private tooManyOpenComments(message: Uint8Array): string | null {
    const limit = readPolicy(this.handle.doc).maxOpenComments;
    if (!limit || limit <= 0) return null;
    try {
      const decoder = decoding.createDecoder(message);
      decoding.readVarUint(decoder);
      const syncType = decoding.readVarUint(decoder);
      if (syncType !== SYNC_STEP_2 && syncType !== SYNC_UPDATE) return null;
      const update = decoding.readVarUint8Array(decoder);
      if (!updateTargets(update, this.handle.doc).has("comments")) return null;
      const before = openThreadsByAuthor(this.handle.doc);
      const candidate = new Y.Doc();
      try {
        Y.applyUpdate(candidate, Y.encodeStateAsUpdate(this.handle.doc));
        Y.applyUpdate(candidate, update);
        for (const [author, open] of openThreadsByAuthor(candidate)) {
          if (open > limit && open > (before.get(author) ?? 0)) {
            return `You already have ${limit} open comments on this document, the most it allows. Wait for people to answer them, or resolve the ones that are done, before adding more.`;
          }
        }
      } finally {
        candidate.destroy();
      }
    } catch {
      return null;
    }
    return null;
  }

  private wouldChange(message: Uint8Array): boolean {
    try {
      const decoder = decoding.createDecoder(message);
      decoding.readVarUint(decoder);
      const syncType = decoding.readVarUint(decoder);
      if (syncType !== SYNC_STEP_2 && syncType !== SYNC_UPDATE) return false;
      const candidate = new Y.Doc();
      try {
        Y.applyUpdate(candidate, Y.encodeStateAsUpdate(this.handle.doc));
        let changed = false;
        candidate.on("update", () => { changed = true; });
        Y.applyUpdate(candidate, decoding.readVarUint8Array(decoder));
        return changed;
      } finally {
        candidate.destroy();
      }
    } catch {
      return true;
    }
  }

  /** Check a prospective CRDT update without applying it to the authoritative document. */
  private admitAppendOnlyLog(message: Uint8Array): boolean {
    try {
      const decoder = decoding.createDecoder(message);
      decoding.readVarUint(decoder);
      const syncType = decoding.readVarUint(decoder);
      if (syncType !== SYNC_STEP_2 && syncType !== SYNC_UPDATE) return true;

      const before = this.handle.text.toString();
      const start = before.search(ITERATION_LOG);
      if (start === -1) return false;

      const candidate = new Y.Doc();
      try {
        Y.applyUpdate(candidate, Y.encodeStateAsUpdate(this.handle.doc));
        Y.applyUpdate(candidate, decoding.readVarUint8Array(decoder));
        const after = candidate.getText("content").toString();
        const nextStart = after.search(ITERATION_LOG);
        return nextStart !== -1 && after.slice(nextStart).startsWith(before.slice(start));
      } finally {
        candidate.destroy();
      }
    } catch {
      return false;
    }
  }

  /**
   * Weigh an agent's update against its leash.
   *
   * The message is re-decoded rather than inspected mid-parse: readSyncMessage consumes
   * the decoder, and a budget check that only runs after the write has landed is not a
   * budget at all.
   */
  private admitAgentUpdate(
    socket: WebSocket,
    budget: AgentBudget,
    message: Uint8Array,
  ): { allowed: boolean; reason?: string } {
    budget.update(readPolicy(this.handle.doc));
    try {
      const peek = decoding.createDecoder(message);
      decoding.readVarUint(peek); // MSG_SYNC
      const syncType = decoding.readVarUint(peek);
      if (syncType !== SYNC_STEP_2 && syncType !== SYNC_UPDATE) return { allowed: true };
      return budget.admit(measureUpdate(decoding.readVarUint8Array(peek), this.handle.doc));
    } catch {
      return { allowed: false, reason: "Malformed update" };
    }
  }

  private notice(message: string): Uint8Array {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MSG_NOTICE);
    encoding.writeVarString(encoder, message);
    return encoding.toUint8Array(encoder);
  }

  private reportApplied(socket: WebSocket, lost: string[]): void {
    const applied = this.applied as Applied | null;
    if (applied?.text) {
      const shape = measureUpdate(applied.update);
      this.onActivity({ kind: "edit", ...this.speaker(socket), inserted: shape.inserted, deleted: shape.deleted, ...(lost.length ? { lost } : {}) });
    } else if (applied?.comments) this.onActivity({ kind: "comment", ...this.speaker(socket) });
    if (applied?.signoff) this.onActivity({ kind: "signoff", ...this.speaker(socket), detail: applied.signoff });
  }

  private touchesSignoffs(message: Uint8Array): boolean {
    try {
      const peek = decoding.createDecoder(message);
      decoding.readVarUint(peek); // MSG_SYNC
      const syncType = decoding.readVarUint(peek);
      if (syncType !== SYNC_STEP_2 && syncType !== SYNC_UPDATE) return false;
      return updateTargets(decoding.readVarUint8Array(peek), this.handle.doc).has(SIGNOFFS_KEY);
    } catch {
      return true;
    }
  }

  /** True when this message only touches things a commenter is allowed to change. */
  private admitComment(message: Uint8Array): boolean {
    try {
      const peek = decoding.createDecoder(message);
      decoding.readVarUint(peek); // MSG_SYNC
      const syncType = decoding.readVarUint(peek);
      if (syncType !== SYNC_STEP_2 && syncType !== SYNC_UPDATE) return true;
      return isCommentOnlyUpdate(decoding.readVarUint8Array(peek), this.handle.doc);
    } catch {
      return false;
    }
  }

  private remove(socket: WebSocket): void {
    this.roles.delete(socket);
    this.budgets.delete(socket);
    this.agentIds.delete(socket);
    if (!this.sockets.delete(socket)) return;
    const who = this.speakers.get(socket);
    if (who) this.onActivity({ kind: "left", actor: who.name, actorKind: who.kind, via: this.via(socket) });
    this.speakers.delete(socket);
    this.agentSockets.delete(socket);
    const owned = this.ownedClients.get(socket);
    this.ownedClients.delete(socket);
    if (owned && owned.size > 0) {
      removeAwarenessStates(this.awareness, [...owned], "disconnect");
    }
  }

  private broadcast(payload: Uint8Array, exclude: unknown): void {
    for (const socket of this.sockets) {
      if (socket === exclude) continue;
      if (socket.readyState === 1) socket.send(payload);
    }
  }

  destroy(): void {
    this.speakers.clear();
    this.agentSockets.clear();
    this.budgets.clear();
    this.roles.clear();
    this.ownedClients.clear();
    this.awareness.destroy();
    for (const socket of this.sockets) socket.terminate();
    this.sockets.clear();
  }
}
