import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, sign, verify } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { committedText, type DocHandle, SignoffStore } from "@quire/bridge";
import { collectReceipt } from "./receipt.js";

/**
 * A receipt that someone else can check.
 *
 * The host signs what it recorded with a key that never leaves it. That shows a record came from
 * whoever holds the key and has not been altered, and which exact text it is about. It does not
 * show that a name belongs to a person, or that the host told the truth: names are whatever
 * people and agents called themselves.
 */

export interface DocumentRecord {
  format: "quire-record/1";
  madeAt: string;
  document: { path: string; sha256: string; characters: number };
  authorship: {
    humanShare: number; agentShare: number; unattributedShare: number;
    contributors: Array<{ name: string; kind: string; characters: number }>;
    models: string[];
  };
  suggestions: { accepted: number; rejected: number };
  signoffs: Array<{ name: string; at: string; covers: "this text" | "earlier text"; note: string | null }>;
  names: string;
}

export interface SignedRecord {
  record: DocumentRecord;
  signature: { algorithm: "ed25519"; publicKey: string; value: string };
}

const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** One way to write a value down, so that layout and key order do not matter to the signature. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, v]) => `${JSON.stringify(key)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Short enough to read out to someone, which is how a key gets trusted. */
export const keyFingerprint = (publicKey: string): string =>
  sha256(Buffer.from(publicKey, "base64")).slice(0, 32).replace(/(.{4})(?=.)/g, "$1-");

/**
 * The host's key, made the first time it is needed.
 *
 * A key file that cannot be read is an error. Making another would quietly change who earlier
 * records appear to be from.
 */
export function signingKey(file: string): KeyObject {
  let pem: string | null = null;
  try {
    pem = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (pem === null) {
    const { privateKey } = generateKeyPairSync("ed25519");
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    // Before the key exists, so there is no moment at which git would pick it up.
    writeFileSync(join(dirname(file), ".gitignore"), "*\n");
    writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), { flag: "wx", mode: 0o600 });
    return privateKey;
  }
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType === "ed25519") return key;
  } catch {
    // Reported below, without repeating anything from the file.
  }
  throw new Error(`The signing key in ${file} cannot be read. Restore it from a backup, or move it away to start a new one.`);
}

export function makeRecord(handle: DocHandle): DocumentRecord {
  const receipt = collectReceipt(handle);
  const text = committedText(handle.text);
  return {
    format: "quire-record/1",
    madeAt: receipt.generatedAt,
    document: { path: handle.path, sha256: sha256(text), characters: text.length },
    authorship: {
      humanShare: receipt.humanShare, agentShare: receipt.agentShare, unattributedShare: receipt.unattributedShare,
      contributors: receipt.contributors.map(({ name, kind, chars }) => ({ name, kind, characters: chars })),
      models: receipt.models,
    },
    suggestions: { accepted: receipt.accepted, rejected: receipt.rejected },
    signoffs: new SignoffStore(handle.doc).list(handle.text)
      .map(({ name, at, current, note }) => ({ name, at: new Date(at).toISOString(), covers: current ? "this text" : "earlier text", note })),
    names: "Names are what people and agents called themselves. They are not verified.",
  };
}

export function signRecord(record: DocumentRecord, key: KeyObject): SignedRecord {
  return {
    record,
    signature: {
      algorithm: "ed25519",
      publicKey: createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64"),
      value: sign(null, Buffer.from(canonical(record)), key).toString("base64"),
    },
  };
}

export interface RecordCheck {
  signature: "valid" | "invalid";
  document: "same" | "different" | "not given";
  fingerprint: string | null;
}

export function checkRecord(signed: SignedRecord, text?: string): RecordCheck {
  const failed: RecordCheck = { signature: "invalid", document: "not given", fingerprint: null };
  try {
    const { record, signature } = signed;
    if (record.format !== "quire-record/1" || signature.algorithm !== "ed25519") return failed;
    const key = createPublicKey({ key: Buffer.from(signature.publicKey, "base64"), type: "spki", format: "der" });
    if (key.asymmetricKeyType !== "ed25519" || !verify(null, Buffer.from(canonical(record)), key, Buffer.from(signature.value, "base64"))) return failed;
    return {
      signature: "valid",
      document: text === undefined ? "not given" : sha256(text) === record.document.sha256 ? "same" : "different",
      fingerprint: keyFingerprint(signature.publicKey),
    };
  } catch {
    return failed;
  }
}
