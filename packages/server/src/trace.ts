import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { ATTR_AUTHOR, ATTR_RUN, ATTR_SUGGEST_INSERT, type DocHandle, getRun, knownAuthors } from "@quire/bridge";

/**
 * Who wrote which lines, in the Agent Trace format (agent-trace.dev), for tools that read it.
 *
 * The format works by line, and Quire records every character, so a line both a person and an
 * agent worked on is "mixed". It carries no names or instructions: the format is for handing on.
 */

type Kind = "human" | "ai" | "mixed" | "unknown";
interface Contributor { type: Kind; model_id?: string }
interface Range { start_line: number; end_line: number; content_hash: string }

export interface AgentTrace {
  version: string;
  id: string;
  timestamp: string;
  vcs?: { type: "git"; revision: string };
  tool: { name: string; version: string };
  files: Array<{ path: string; conversations: Array<{ contributor: Contributor; ranges: Range[] }> }>;
}

declare const __QUIRE_VERSION__: string | undefined;
export const VERSION = typeof __QUIRE_VERSION__ === "string" ? __QUIRE_VERSION__ : "0.0.0-development";

const exec = promisify(execFile);

interface Line { text: string; kinds: Set<Kind>; models: Set<string> }

function readLines(handle: DocHandle): Line[] {
  const authors = knownAuthors(handle.doc);
  const fresh = (): Line => ({ text: "", kinds: new Set(), models: new Set() });
  const lines = [fresh()];
  for (const op of handle.text.toDelta() as Array<{ insert?: unknown; attributes?: Record<string, string> }>) {
    if (typeof op.insert !== "string" || op.attributes?.[ATTR_SUGGEST_INSERT]) continue;
    const author = op.attributes?.[ATTR_AUTHOR];
    const written = author === undefined ? undefined : authors[author]?.kind;
    const kind: Kind = written === "human" ? "human" : written === "agent" ? "ai" : "unknown";
    const run = op.attributes?.[ATTR_RUN];
    const model = kind === "ai" && run ? getRun(handle.doc, run)?.model : null;
    op.insert.split("\n").forEach((part, i) => {
      if (i > 0) lines.push(fresh());
      if (part.trim() === "") { lines.at(-1)!.text += part; return; }
      const line = lines.at(-1)!;
      line.text += part;
      line.kinds.add(kind);
      if (model) line.models.add(model.slice(0, 250));
    });
  }
  return lines;
}

export function agentTrace(handle: DocHandle, version: string, revision: string | null = null): AgentTrace {
  const lines = readLines(handle);
  const groups = new Map<string, { contributor: Contributor; ranges: Range[] }>();
  let last: { key: string; from: number; to: number } | null = null;
  const close = (): void => {
    if (!last) return;
    const text = lines.slice(last.from, last.to + 1).map((l) => l.text).join("\n");
    groups.get(last.key)!.ranges.push({
      start_line: last.from + 1, end_line: last.to + 1, content_hash: `sha256:${createHash("sha256").update(text).digest("hex")}`,
    });
    last = null;
  };
  lines.forEach((line, i) => {
    // A blank line belongs to nobody. It does not split what is on either side of it.
    if (line.kinds.size === 0) return;
    const [only] = line.kinds;
    const contributor: Contributor = { type: line.kinds.size === 1 ? only! : "mixed" };
    // One model can be named. With several, any one of them would be wrong for part of the line.
    if (line.models.size === 1) contributor.model_id = [...line.models][0]!;
    const key = JSON.stringify(contributor);
    if (!groups.has(key)) groups.set(key, { contributor, ranges: [] });
    if (last?.key === key) last.to = i;
    else { close(); last = { key, from: i, to: i }; }
  });
  close();
  return {
    version: "0.1.0",
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    ...(revision ? { vcs: { type: "git" as const, revision } } : {}),
    tool: { name: "quire", version },
    files: [{ path: handle.path, conversations: [...groups.values()] }],
  };
}

/** The commit that holds exactly this text at this path, or null. Line numbers mean nothing otherwise. */
export async function committedRevision(root: string, path: string, text: string): Promise<string | null> {
  try {
    // Commands that only read objects, so settings in a folder someone else made run nothing.
    const git = (...args: string[]) => exec("git", args, { cwd: root, maxBuffer: 64 * 1024 * 1024, timeout: 10_000 });
    const { stdout: head } = await git("rev-parse", "HEAD");
    const { stdout: kept } = await git("cat-file", "blob", `HEAD:./${path}`);
    return kept === text ? head.trim() : null;
  } catch {
    return null;
  }
}
