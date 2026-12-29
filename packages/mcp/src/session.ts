import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import WebSocket from "ws";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import { readSyncMessage, writeSyncStep1, writeUpdate } from "y-protocols/sync";
import * as Y from "yjs";
import { type AgentPolicy, type Author, readPolicy, registerAuthor, registerRun, newRunId } from "@quire/bridge";

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
const MSG_EPOCH = 2;
const MSG_NOTICE = 3;
const SYNC_STEP_2 = 1;
const SYNC_UPDATE = 2;

/**
 * A live editing session held by an agent against one Quire document.
 *
 * The point of the whole wedge: the agent is not rewriting a file behind everyone's
 * back, it is a peer in the same CRDT session as the humans -- so its cursor is
 * visible, its edits are attributed, and a human can type straight through them.
 */
export class AgentSession {
  readonly doc = new Y.Doc();
  readonly text: Y.Text;
  readonly awareness: Awareness;
  private ws: WebSocket | null = null;
  private synced = false;
  private closed = false;
  /**
   * Set once the server has refused one of this session's updates.
   *
   * Yjs needs every update from a client in order, so the server holds each later update
   * back waiting for the refused one, which never comes. A diverged session would keep
   * reporting edits that nobody else ever sees; it has to be replaced, not reused.
   */
  private diverged = false;
  private readonly confirmations: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  /** Refusals from the server, e.g. an exhausted leash. Surfaced to the agent verbatim. */
  readonly notices: string[] = [];

  constructor(
    private readonly baseUrl: string,
    readonly path: string,
    private readonly author: Author,
    private readonly shareToken?: string,
  ) {
    this.text = this.doc.getText("content");
    this.awareness = new Awareness(this.doc);
    this.awareness.on("update", ({ added, updated, removed }: Record<string, number[]>) => {
      if (![...(added ?? []), ...(updated ?? []), ...(removed ?? [])].includes(this.doc.clientID)) return;
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_AWARENESS);
      encoding.writeVarUint8Array(enc, encodeAwarenessUpdate(this.awareness, [this.doc.clientID]));
      this.send(encoding.toUint8Array(enc));
    });
  }

  /** False once the connection has dropped or the server has refused an update. */
  get usable(): boolean {
    return !this.closed && !this.diverged && this.ws?.readyState === WebSocket.OPEN;
  }

  /**
   * Wait until the server has processed everything sent so far.
   *
   * The server answers a sync request in order with everything else on the socket, so
   * once the answer arrives any refusal of an earlier write has arrived too. This replaces
   * guessing at a delay, which reported success whenever a refusal was slow.
   */
  async confirm(timeoutMs = 5000): Promise<void> {
    // A refused session can still answer; only a closed one cannot. The refusal itself is
    // what the caller needs to hear about.
    if (this.closed || this.ws?.readyState !== WebSocket.OPEN) {
      throw new Error("Lost the connection to the Quire host. Retry the call.");
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.confirmations.indexOf(waiter);
        if (index !== -1) this.confirmations.splice(index, 1);
        // A socket that stopped answering is as gone as a closed one. Give it up, so the
        // next call rejoins instead of waiting out this same timeout again.
        this.closed = true;
        this.ws?.terminate();
        reject(new Error("The Quire host did not confirm the edit in time. Read the document before retrying."));
      }, timeoutMs);
      const waiter = {
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (error: Error) => { clearTimeout(timer); reject(error); },
      };
      this.confirmations.push(waiter);
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      writeSyncStep1(enc, this.doc);
      this.send(encoding.toUint8Array(enc));
    });
  }

  async connect(timeoutMs = 8000, create = false): Promise<void> {
    const url = new URL(`/sync?doc=${encodeURIComponent(this.path)}`, this.baseUrl);
    // Declaring itself an agent is what puts this connection on a leash. It is declared
    // rather than sniffed because an agent that hides is a worse failure than one that
    // is trusted to say so and then constrained by the server regardless.
    url.searchParams.set("kind", "agent");
    // Budgets belong to the agent, so the host has to know it is the same one coming back.
    url.searchParams.set("agent", this.author.id);
    if (create) url.searchParams.set("create", "1");
    if (this.shareToken) url.searchParams.set("share", this.shareToken);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url.toString());
    this.ws = ws;

    this.doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === this) return;
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      writeUpdate(enc, update);
      this.send(encoding.toUint8Array(enc));
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out connecting to ${this.baseUrl}`)), timeoutMs);

      ws.on("open", () => {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_SYNC);
        writeSyncStep1(enc, this.doc);
        ws.send(encoding.toUint8Array(enc));
        this.announce();
      });

      ws.on("message", (data: Buffer) => {
        const decoder = decoding.createDecoder(new Uint8Array(data));
        const enc = encoding.createEncoder();
        const type = decoding.readVarUint(decoder);
        if (type === MSG_NOTICE) {
          this.notices.push(decoding.readVarString(decoder));
          this.diverged = true;
          return;
        }
        if (type === MSG_EPOCH) return;
        if (type === MSG_AWARENESS) {
          applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(decoder), this);
          return;
        }
        if (type === MSG_SYNC) {
          encoding.writeVarUint(enc, MSG_SYNC);
          const step = readSyncMessage(decoder, enc, this.doc, this);
          if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));

          // Only step 2 (or a subsequent update) actually carries the document. The
          // server opens with step 1, and resolving on that would hand the agent an
          // empty document to edit.
          if (!this.synced && (step === SYNC_STEP_2 || step === SYNC_UPDATE)) {
            this.synced = true;
            clearTimeout(timer);
            resolve();
          } else if (step === SYNC_STEP_2) {
            this.confirmations.shift()?.resolve();
          }
        }
      });

      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      ws.on("close", () => {
        this.closed = true;
        clearTimeout(timer);
        reject(new Error(`The Quire host at ${this.baseUrl} closed the connection`));
        for (const waiter of this.confirmations.splice(0)) {
          waiter.reject(new Error("Lost the connection to the Quire host before the edit was confirmed. Read the document before retrying."));
        }
      });
    });
  }

  /** Publish presence so the agent shows up in the UI with a cursor like anyone else. */
  announce(cursor?: { anchor: number; head: number }): void {
    // Durable identity, so the agent's spans stay attributed after it disconnects.
    registerAuthor(this.doc, this.author);
    this.awareness.setLocalStateField("user", {
      id: this.author.id,
      name: this.author.name,
      color: this.author.color,
      kind: this.author.kind,
    });
    if (cursor) {
      this.awareness.setLocalStateField("cursor", {
        anchor: Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(this.text, cursor.anchor)),
        head: Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(this.text, cursor.head)),
      });
    }
  }

  /** Ephemeral proof that this MCP process completed a read of this document. */
  markReadSucceeded(): void {
    this.awareness.setLocalStateField("mcpRead", true);
  }

  private send(payload: Uint8Array): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(payload);
  }

  /** Give the server a moment to broadcast and the vault to write to disk. */
  async settle(ms = 250): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** The leash this document puts on agents. */
  policy(): AgentPolicy {
    return readPolicy(this.doc);
  }

  /**
   * Record why this edit is happening, and return the run id to mark spans with.
   *
   * Provenance for prose usually stops at "who". Keeping the instruction alongside the
   * text answers "why", which for a spec or a policy is the more useful question.
   */
  beginRun(tool: string, prompt: string | null, model: string | null): string {
    const id = newRunId();
    registerRun(this.doc, { id, authorId: this.author.id, model, prompt, tool });
    return id;
  }

  /**
   * Where the humans are right now.
   *
   * Presence is broadcast continuously, so an agent can see a person's cursor before it
   * starts rewriting the paragraph they are sitting in.
   */
  humanCursors(): Array<{ name: string; index: number }> {
    const out: Array<{ name: string; index: number }> = [];
    for (const [clientId, state] of this.awareness.getStates()) {
      if (clientId === this.doc.clientID) continue;
      const peer = state as {
        user?: { name?: string; kind?: string };
        cursor?: { head?: unknown };
      };
      if (peer.user?.kind === "agent") continue;
      const head = peer.cursor?.head;
      if (!head) continue;
      try {
        const abs = Y.createAbsolutePositionFromRelativePosition(
          Y.decodeRelativePosition(new Uint8Array(Object.values(head as Record<string, number>))),
          this.doc,
        );
        if (abs) out.push({ name: peer.user?.name ?? "Someone", index: abs.index });
      } catch {
        // A cursor we cannot resolve is one we cannot avoid; ignore it rather than throw.
      }
    }
    return out;
  }

  close(): void {
    this.closed = true;
    this.awareness.destroy();
    this.ws?.close();
    this.doc.destroy();
  }
}
