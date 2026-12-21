/**
 * Checks for the files that tell coding agents how to work: AGENTS.md, CLAUDE.md and friends.
 *
 * Teams keep both AGENTS.md and CLAUDE.md, and the two drift apart. Claude Code reads CLAUDE.md;
 * rules that live only in AGENTS.md reach it only if CLAUDE.md imports that file with a line
 * `@AGENTS.md`. These checks are deterministic and conservative: they report what can be seen
 * in the files, and leave alone anything they cannot check, such as imports from a home folder.
 */

export type InstructionProblem = "not-imported" | "differs" | "repeats" | "missing-import";

export interface InstructionFinding {
  path: string;
  problem: InstructionProblem;
  message: string;
  /** 1-based line, for problems on one line. */
  line?: number;
  /** Rules that are only in one file, for "differs"; a few, not all. */
  examples?: string[];
}

const INSTRUCTION_FILES = /(^|\/)(AGENTS|CLAUDE|CLAUDE\.local|GEMINI)\.md$/;
const IMPORT_LINE = /^\s*@(\S+)\s*$/;

export const isInstructionFile = (path: string): boolean => INSTRUCTION_FILES.test(path);

const folderOf = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "");

/** A rule is a list item with some substance, compared without case, markup or spacing. */
function rules(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (!item) continue;
    const key = item[1]!.toLowerCase().replace(/[`*_~]/g, "").replace(/\s+/g, " ").replace(/[.;:]$/, "").trim();
    if (key.length >= 12) out.set(key, item[1]!.trim());
  }
  return out;
}

function imports(text: string): Array<{ target: string; line: number }> {
  const out: Array<{ target: string; line: number }> = [];
  let fenced = false;
  text.split("\n").forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const found = !fenced && IMPORT_LINE.exec(line);
    if (found) out.push({ target: found[1]!, line: i + 1 });
  });
  return out;
}

/** Resolve `@./x.md`, `@../y.md` or `@docs/z.md` against the importing file's folder. */
function resolveImport(from: string, target: string): string | null {
  if (target.startsWith("~") || target.startsWith("/") || /^[a-z]+:/i.test(target)) return null;
  const parts = (folderOf(from) + target).split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") { if (out.length === 0) return null; out.pop(); } else out.push(part);
  }
  return out.join("/");
}

const importsFile = (text: string, from: string, target: string): boolean =>
  imports(text).some((i) => resolveImport(from, i.target) === target);

export function checkInstructions(documents: Array<{ path: string; text: string }>): InstructionFinding[] {
  const byPath = new Map(documents.map((d) => [d.path, d.text]));
  const findings: InstructionFinding[] = [];

  for (const { path, text } of documents) {
    if (!isInstructionFile(path)) continue;
    // Imports of Markdown that is not in the vault. Other files cannot be seen from here.
    for (const { target, line } of imports(text)) {
      const resolved = resolveImport(path, target);
      if (resolved && /\.md$/i.test(resolved) && !byPath.has(resolved)) {
        findings.push({ path, problem: "missing-import", line, message: `Line ${line} imports ${target}, which is not in this folder. An agent reading ${path} gets nothing from it.` });
      }
    }
  }

  for (const { path: claude, text: claudeText } of documents) {
    if (!/(^|\/)CLAUDE\.md$/.test(claude)) continue;
    const agents = `${folderOf(claude)}AGENTS.md`;
    const agentsText = byPath.get(agents);
    if (agentsText === undefined) continue;
    const mine = rules(claudeText);
    const theirs = rules(agentsText);
    if (importsFile(claudeText, claude, agents)) {
      const repeated = [...mine.keys()].filter((k) => theirs.has(k));
      if (repeated.length > 0) {
        findings.push({
          path: claude, problem: "repeats", examples: repeated.slice(0, 3).map((k) => mine.get(k)!),
          message: `${claude} repeats ${repeated.length} rule${repeated.length === 1 ? "" : "s"} from AGENTS.md, which it already imports. Copies drift apart; keep each rule in one file.`,
        });
      }
      continue;
    }
    findings.push({
      path: claude, problem: "not-imported",
      message: `Claude Code reads ${claude}, which does not import AGENTS.md, so the rules in AGENTS.md may never reach it. Add a line @AGENTS.md to ${claude}.`,
    });
    const onlyAgents = [...theirs.keys()].filter((k) => !mine.has(k));
    const onlyClaude = [...mine.keys()].filter((k) => !theirs.has(k));
    if (mine.size > 0 && theirs.size > 0 && (onlyAgents.length > 0 || onlyClaude.length > 0)) {
      findings.push({
        path: claude, problem: "differs",
        examples: [
          ...onlyAgents.slice(0, 2).map((k) => `Only in AGENTS.md: ${theirs.get(k)!}`),
          ...onlyClaude.slice(0, 2).map((k) => `Only in ${claude.split("/").pop()}: ${mine.get(k)!}`),
        ],
        message: `${onlyAgents.length} rule${onlyAgents.length === 1 ? " is" : "s are"} only in AGENTS.md and ${onlyClaude.length} only in ${claude}, so agents that read different files follow different rules.`,
      });
    }
  }
  // Whether the rules reach the agent at all matters most, so that comes first.
  const order: InstructionProblem[] = ["not-imported", "differs", "repeats", "missing-import"];
  return findings.sort((a, b) => a.path.localeCompare(b.path) || order.indexOf(a.problem) - order.indexOf(b.problem));
}
