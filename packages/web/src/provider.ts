import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import { readSyncMessage, writeSyncStep1, writeUpdate } from "y-protocols/sync";
import type * as Y from "yjs";

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
const MSG_EPOCH = 2;
const MSG_NOTICE = 3;
const SYNC_STEP_2 = 1;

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
  private resolveSynced: () => void = () => {};
  /** Called whenever the server's copy has been received, including after a reconnect. */
  onSynced: () => void = () => {};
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
      if (origin === this) return;
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      writeUpdate(enc, update);
      this.send(encoding.toUint8Array(enc));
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

    this.connect();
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
      const decoder = decoding.createDecoder(new Uint8Array(event.data));
      const enc = encoding.createEncoder();
      const type = decoding.readVarUint(decoder);
      if (type === MSG_SYNC) {
        encoding.writeVarUint(enc, MSG_SYNC);
        const step = readSyncMessage(decoder, enc, this.doc, this);
        if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
        if (step === SYNC_STEP_2) {
          this.resolveSynced();
          this.onSynced();
        }
      } else if (type === MSG_AWARENESS) {
        applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(decoder), this);
      } else if (type === MSG_NOTICE) {
        this.onRefused(decoding.readVarString(decoder));
      } else if (type === MSG_EPOCH) {
        const epoch = decoding.readVarString(decoder);
        if (this.epoch === null) {
          this.epoch = epoch;
        } else if (this.epoch !== epoch) {
          // The server restarted. Merging our stale doc would duplicate the document,
          // so drop it and rebuild from the server instead.
          this.closed = true;
          ws.close();
          this.onStale();
        }
      }
    };

    ws.onclose = () => {
      this.onStatus(false);
      // While offline we cannot know who is still here; showing them would be a guess.
      const others = [...this.awareness.getStates().keys()].filter((id) => id !== this.doc.clientID);
      if (others.length > 0) removeAwarenessStates(this.awareness, others, this);
      if (this.closed) return;
      // Back off, but stay responsive: a dropped laptop lid should reconnect quickly.
      const delay = Math.min(1000 * 2 ** this.retry++, 10_000);
      setTimeout(() => this.connect(), delay);
    };
    ws.onerror = () => ws.close();
  }

  private send(payload: Uint8Array): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(new Uint8Array(payload));
  }

  destroy(): void {
    this.closed = true;
    removeAwarenessStates(this.awareness, [this.doc.clientID], "destroy");
    this.awareness.destroy();
    this.ws?.close();
  }
}
