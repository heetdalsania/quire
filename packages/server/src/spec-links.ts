import { readdir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fenceReader } from "@quire/bridge";

/**
 * Which test proves each claim in a document, and whether it is still there.
 *
 * A specification goes out of date quietly: a test is renamed or deleted, and the sentence that
 * relied on it goes on being read. A claim can name its test, as `path/to/file.test.ts`: "its
 * name" or `tests/file.py::test_name`, and this looks for it. Given a results file it also says
 * whether the test passed. It reads files and runs nothing.
 */

export interface SpecLink { line: number; path: string; name: string }
export interface CheckedLink extends SpecLink { doc: string; problem: string | null }
export interface TestResult { where: string; name: string; outcome: "passed" | "failed" | "skipped" }

const QUOTED = /`([^`\s]+\.[A-Za-z]{1,5})`:\s*(?:"((?:[^"\\]|\\.)+)"|\u201c([^\u201d]+)\u201d)/g;
const NODE_ID = /`([^`\s:]+\.[A-Za-z]{1,5})::([^`\s]+)`/g;

export function findSpecLinks(markdown: string): SpecLink[] {
  const fence = fenceReader();
  return markdown.split(/\r?\n/).flatMap((text, i) => {
    if (fence(text) !== "outside") return [];
    const found = [
      ...[...text.matchAll(QUOTED)].map((m) => ({ at: m.index, path: m[1]!, name: m[2]?.replace(/\\(.)/g, "$1") ?? m[3]! })),
      ...[...text.matchAll(NODE_ID)].map((m) => ({ at: m.index, path: m[1]!, name: m[2]!.split("::").at(-1)! })),
    ];
    return found.sort((a, b) => a.at - b.at).map(({ path, name }) => ({ line: i + 1, path, name }));
  });
}

const entity: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescape = (text: string): string => text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex?: string, dec?: string, name?: string) => {
  const code = hex ? parseInt(hex, 16) : dec ? Number(dec) : null;
  return code !== null ? (code <= 0x10ffff ? String.fromCodePoint(code) : all) : entity[name!] ?? all;
});

/** The JUnit XML that most test runners can write. */
export function readResults(xml: string): TestResult[] {
  const out: TestResult[] = [];
  for (const match of xml.matchAll(/<testcase\b((?:[^>"']|"[^"]*"|'[^']*')*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const attributes = Object.fromEntries([...match[1]!.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((a) => [a[1]!, unescape(a[2] ?? a[3] ?? "")]));
    const body = match[2] ?? "";
    out.push({
      where: [attributes.classname, attributes.file].filter(Boolean).join(" "), name: attributes.name ?? "",
      outcome: /<(?:failure|error)\b/.test(body) ? "failed" : /<skipped\b/.test(body) ? "skipped" : "passed",
    });
  }
  if (out.length === 0) throw new Error("There are no test results in that file. It should be JUnit XML.");
  return out;
}

async function* markdownFiles(folder: string): AsyncGenerator<string> {
  for (const entry of (await readdir(folder, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const path = join(folder, entry.name);
    if (entry.isDirectory()) yield* markdownFiles(path);
    else if (entry.isFile() && /\.(md|markdown)$/i.test(entry.name)) yield path;
  }
}

/** The file a link names, looked for from the top and beside the document, or null. */
async function readNamed(root: string, doc: string, path: string): Promise<{ text: string; path: string } | null> {
  if (isAbsolute(path)) return null;
  for (const from of [root, dirname(doc)]) {
    try {
      const file = await realpath(resolve(from, path));
      // A document must not be able to ask about files outside the folder it is in.
      if (!file.startsWith(root + sep)) continue;
      return { text: await readFile(file, "utf8"), path: relative(root, file).split(sep).join(posix.sep) };
    } catch {
      // Not there. Try beside the document.
    }
  }
  return null;
}

/** A name as a test would declare it: a whole quoted string, or a whole word after def, func or fn. */
function declares(source: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const quoted = (["'", '"', "`"] as const).some((q) => source.includes(`${q}${name.replaceAll("\\", "\\\\").replaceAll(q, `\\${q}`)}${q}`));
  return quoted || new RegExp(`\\b(?:def|func|fn|function|void|fun)\\s+${escaped}(?![\\w])`).test(source);
}

function outcomeOf(results: TestResult[], file: string, name: string): string | null {
  const stem = file.replace(/\.[^.]+$/, "");
  const mine = results.filter((r) => {
    const last = r.name.split(" > ").at(-1)!;
    const same = r.name === name || last === name || r.name.endsWith(` ${name}`) || r.name.replace(/\[.*\]$/, "") === name;
    return same && (r.where.includes(file) || r.where.includes(stem.replaceAll("/", ".")));
  });
  if (mine.some((r) => r.outcome === "failed")) return "failed";
  if (mine.some((r) => r.outcome === "passed")) return null;
  return mine.length > 0 ? "skipped" : "did not run";
}

export async function checkSpecLinks(folder: string, results?: string): Promise<CheckedLink[]> {
  const root = await realpath(folder);
  const ran = results === undefined ? null : readResults(results);
  const out: CheckedLink[] = [];
  for await (const file of markdownFiles(root)) {
    const doc = relative(root, file).split(sep).join(posix.sep);
    for (const link of findSpecLinks(await readFile(file, "utf8"))) {
      const found = await readNamed(root, file, link.path);
      const problem = !found ? "no such file" : !declares(found.text, link.name) ? "no test of that name" : ran ? outcomeOf(ran, found.path, link.name) : null;
      out.push({ ...link, doc, problem });
    }
  }
  return out;
}
