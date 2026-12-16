import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import { readSyncMessage, writeSyncStep1, writeUpdate } from "y-protocols/sync";
import * as Y from "yjs";

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
const MSG_EPOCH = 2;
const MSG_NOTICE = 3;
/** Echoed by the host in order, so an answer proves it processed everything sent before. */
const MSG_PING = 4;
const SYNC_STEP_1 = 0;
const SYNC_STEP_2 = 1;

const PING_EVERY_MS = 5_000;
/** Confirm soon after typing, so little is ever in doubt. */
const PING_AFTER_EDIT_MS = 300;
const PONG_TIMEOUT_MS = 8_000;

/**
 * Whether a restarted host still holds the history this document was built on.
 *
 * The host saves full document state, so after an ordinary restart it has every item the
 * old one had and this copy can simply carry on: its unsent edits, suggestions and comments
 * merge exactly. If anything is missing -- a crash before the save, or persistence off --
 * the host rebuilt the text from the file as new items, and merging would double it.
 *
 * Only this client's own unconfirmed edits may be unknown to the host.
 */
export function sharesHistory(hostVector: Uint8Array, doc: Y.Doc, confirmed: Y.Doc): boolean {
  const host = Y.decodeStateVector(hostVector);
  const holds = (clocks: Map<number, number>, skip?: number): boolean =>
    [...clocks].every(([client, clock]) => client === skip || (host.get(client) ?? 0) >= clock);
  return holds(Y.decodeStateVector(Y.encodeStateVector(confirmed))) &&
    holds(Y.decodeStateVector(Y.encodeStateVector(doc)), doc.clientID);
}

/**
 * Minimal Yjs websocket client speaking the same protocol as @quire/server.
 * Deliberately not y-websocket: that package assumes a room-name-in-path URL scheme,
 * and a document path is not a room name.
 */
export class SyncProvider {
  readonly awareness: Awareness;
  private ws: WebSocket | null = null;
  private retry = 0;
  private closed = false;

  private epoch: string | null = null;
  /** A lineage this copy has not been checked against yet. */
  private newEpoch: string | null = null;
  /** False until the host's opening request is answered; only then does it have our edits. */
  private ready = false;
  private readonly timers: number[] = [];
  private soon: number | null = null;
  private pingId = 0;
  private awaiting: { id: number; covers: number; timer: number } | null = null;

  /**
   * The document exactly as the host is known to hold it.
   *
   * A socket can be dead for a long while before anything says so, and everything typed in
   * that time looks sent. This is what separates "typed" from "received".
   */
  readonly confirmed = new Y.Doc();
  private unconfirmed: Uint8Array[] = [];
  /** Called when a restarted host proved to share this document's history. */
  onEpoch: (epoch: string) => void = () => {};
  private resolveSynced: () => void = () => {};
  /** Resolves once the server's copy of the document has been received. */
  readonly synced = new Promise<void>((resolve) => { this.resolveSynced = resolve; });

  constructor(
    private readonly url: string,
    readonly doc: Y.Doc,
    private readonly onStatus: (connected: boolean) => void,
    /** Called when the server's document lineage changed and local state must be dropped. */
    private readonly onStale: () => void = () => location.reload(),
    /**
     * Called when the server refused an update from this client.
     *
     * Yjs needs a client's updates in order, so the host holds every later edit back
     * waiting for the refused one. Without discarding the local copy, this person goes on
     * typing text that nobody else will ever see.
     */
    private readonly onRefused: (message: string) => void = () => {},
  ) {
    this.awareness = new Awareness(doc);

    doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === this) {
        Y.applyUpdate(this.confirmed, update);
        return;
      }
      this.unconfirmed.push(update);
      // Before the host's opening request is answered, the answer itself will carry this.
      if (!this.ready) return;
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      writeUpdate(enc, update);
      this.send(encoding.toUint8Array(enc));
      this.soon ??= window.setTimeout(() => { this.soon = null; this.ping(); }, PING_AFTER_EDIT_MS);
    });

    this.awareness.on("update", ({ added, updated, removed }: Record<string, number[]>, origin: unknown) => {
      // Presence that arrived from the host goes back to nobody. Echoing it made every
      // cursor move cost one message per person in the room.
      if (origin === this) return;
      const changed = [...(added ?? []), ...(updated ?? []), ...(removed ?? [])];
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_AWARENESS);
      encoding.writeVarUint8Array(enc, encodeAwarenessUpdate(this.awareness, changed));
      this.send(encoding.toUint8Array(enc));
    });

    window.addEventListener("beforeunload", () => {
      removeAwarenessStates(this.awareness, [this.doc.clientID], "unload");
    });

    this.timers.push(window.setInterval(() => this.ping(), PING_EVERY_MS));
    this.connect();
  }

  /** Ask the host to confirm it has everything sent so far, and notice if it cannot. */
  private ping(): void {
    const ws = this.ws;
    if (!this.ready || this.awaiting || ws?.readyState !== WebSocket.OPEN) return;
    const id = ++this.pingId;
    const timer = window.setTimeout(() => {
      // Closing a dead socket politely waits on the other end, which is the thing that is
      // gone. Treat it as dropped now and let the browser finish with it in its own time.
      if (this.ws === ws) this.dropped(ws);
      ws.close();
    }, PONG_TIMEOUT_MS);
    this.awaiting = { id, covers: this.unconfirmed.length, timer };
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_PING);
    encoding.writeVarUint(enc, id);
    ws.send(encoding.toUint8Array(enc));
  }

  private pong(id: number): void {
    if (this.awaiting?.id !== id) return;
    const { covers, timer } = this.awaiting;
    window.clearTimeout(timer);
    this.awaiting = null;
    for (const update of this.unconfirmed.splice(0, covers)) Y.applyUpdate(this.confirmed, update);
    // Typed while that was in flight: confirm it promptly too.
    if (this.unconfirmed.length > 0) {
      this.soon ??= window.setTimeout(() => { this.soon = null; this.ping(); }, PING_AFTER_EDIT_MS);
    }
  }

  private dropped(ws: WebSocket): void {
    if (this.ws !== ws) return;
    this.ws = null;
    this.ready = false;
    if (this.awaiting) window.clearTimeout(this.awaiting.timer);
    this.awaiting = null;
    this.onStatus(false);
    // While offline we cannot know who is still here; showing them would be a guess.
    const others = [...this.awareness.getStates().keys()].filter((id) => id !== this.doc.clientID);
    if (others.length > 0) removeAwarenessStates(this.awareness, others, this);
    if (this.closed) return;
    // Back off, but stay responsive: a dropped laptop lid should reconnect quickly.
    const delay = Math.min(1000 * 2 ** this.retry++, 10_000);
    setTimeout(() => this.connect(), delay);
  }

  private connect(): void {
    if (this.closed) return;
    const ws = new WebSocket(this.url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onopen = () => {
      this.retry = 0;
      this.onStatus(true);
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      writeSyncStep1(enc, this.doc);
      ws.send(encoding.toUint8Array(enc));
      // The host forgot this person when the old socket closed. Announce again now rather
      // than at the next periodic renewal, which leaves them invisible for fifteen seconds.
      // Re-setting the state advances its clock; the host bumped the old one on removal and
      // would ignore a resend of it.
      const local = this.awareness.getLocalState();
      if (local !== null) this.awareness.setLocalState(local);
    };

    ws.onmessage = (event: MessageEvent<ArrayBuffer>) => {
      // A socket already given up on, or a document already closed, has nothing to say.
      if (this.ws !== ws || this.closed) return;
      const decoder = decoding.createDecoder(new Uint8Array(event.data));
      const enc = encoding.createEncoder();
      const type = decoding.readVarUint(decoder);
      if (type === MSG_SYNC) {
        if (this.newEpoch !== null) {
          // The host's opening request says what it holds, and comes before any content.
          const peek = decoding.clone(decoder);
          const shared = decoding.readVarUint(peek) === SYNC_STEP_1 &&
            sharesHistory(decoding.readVarUint8Array(peek), this.doc, this.confirmed);
          if (!shared) {
            // Merging this copy would duplicate the document, so drop it and rebuild.
            this.closed = true;
            ws.close();
            this.onStale();
            return;
          }
          this.epoch = this.newEpoch;
          this.newEpoch = null;
          this.onEpoch(this.epoch);
        }
        encoding.writeVarUint(enc, MSG_SYNC);
        const step = readSyncMessage(decoder, enc, this.doc, this);
        if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
        if (step === SYNC_STEP_1) {
          this.ready = true;
          this.ping();
        }
        if (step === SYNC_STEP_2) this.resolveSynced();
      } else if (type === MSG_AWARENESS) {
        applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(decoder), this);
      } else if (type === MSG_PING) {
        this.pong(decoding.readVarUint(decoder));
      } else if (type === MSG_NOTICE) {
        this.onRefused(decoding.readVarString(decoder));
      } else if (type === MSG_EPOCH) {
        const epoch = decoding.readVarString(decoder);
        if (this.epoch === null) {
          this.epoch = epoch;
        } else if (this.epoch !== epoch) {
          // The host restarted. Its next message shows whether it kept our history.
          this.newEpoch = epoch;
        }
      }
    };

    ws.onclose = () => this.dropped(ws);
    ws.onerror = () => ws.close();
  }

  private send(payload: Uint8Array): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(new Uint8Array(payload));
  }

  destroy(): void {
    this.closed = true;
    for (const timer of this.timers) window.clearInterval(timer);
    if (this.soon !== null) window.clearTimeout(this.soon);
    if (this.awaiting) window.clearTimeout(this.awaiting.timer);
    removeAwarenessStates(this.awareness, [this.doc.clientID], "destroy");
    this.awareness.destroy();
    this.ws?.close();
    this.confirmed.destroy();
  }
}
