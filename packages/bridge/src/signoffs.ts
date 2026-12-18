import * as Y from "yjs";
import { committedText } from "./attribution.js";

/**
 * Sign-off: a person saying "this version is right".
 *
 * An approval is only worth something while the text is what was approved, so each one
 * records a digest of the text at that moment and is reported as out of date as soon as the
 * text differs. The approved text itself is kept, when it is not huge, so a reader can see
 * exactly what changed since. Names are self-reported, like everything else in Quire: this
 * records who said they approved, not proof of who did.
 */

export const SIGNOFFS_KEY = "signoffs";
/** Past this, the approved text is not kept; the digest still says whether it changed. */
const KEEP_TEXT_UP_TO = 200_000;

export interface Signoff {
  authorId: string;
  name: string;
  at: number;
  digest: string;
  note: string | null;
  /** The text that was approved, or null when it was too long to keep. */
  text: string | null;
}

export interface SignoffStatus extends Signoff {
  /** True while the document still says exactly what was approved. */
  current: boolean;
}

/** A short fingerprint of text, the same in every browser and on the host. */
export function contentDigest(text: string): string {
  // Two 32-bit FNV-1a passes with different seeds; this detects change, it is not a signature.
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
  }
  return `${a.toString(16).padStart(8, "0")}${b.toString(16).padStart(8, "0")}`;
}

export class SignoffStore {
  private readonly map: Y.Map<Signoff>;

  constructor(private readonly doc: Y.Doc) {
    this.map = doc.getMap<Signoff>(SIGNOFFS_KEY);
  }

  get ymap(): Y.Map<Signoff> {
    return this.map;
  }

  /** Approve what the document says now. Suggestions still waiting are not part of it. */
  approve(text: Y.Text, who: { id: string; name: string }, note: string | null = null): Signoff {
    const content = committedText(text);
    const entry: Signoff = {
      authorId: who.id,
      name: who.name.slice(0, 80),
      at: Date.now(),
      digest: contentDigest(content),
      note: note?.trim() ? note.trim().slice(0, 500) : null,
      text: content.length <= KEEP_TEXT_UP_TO ? content : null,
    };
    // One approval per person: approving again replaces the earlier one.
    this.doc.transact(() => this.map.set(who.id, entry), "signoffs");
    return entry;
  }

  withdraw(authorId: string): void {
    this.doc.transact(() => this.map.delete(authorId), "signoffs");
  }

  list(text: Y.Text): SignoffStatus[] {
    const now = contentDigest(committedText(text));
    const out: SignoffStatus[] = [];
    for (const value of this.map.values()) {
      if (!isSignoff(value)) continue;
      out.push({ ...value, current: value.digest === now });
    }
    return out.sort((x, y) => y.at - x.at);
  }
}

function isSignoff(value: unknown): value is Signoff {
  const v = value as Partial<Signoff> | null;
  return !!v && typeof v.authorId === "string" && typeof v.name === "string" && typeof v.at === "number" && typeof v.digest === "string";
}
