/**
 * Tasks are ordinary Markdown checkboxes.
 *
 * `- [ ] Draft the API section @Arun @Claude` is a task owned by Arun and Claude. There is no
 * task database and no extra syntax to learn: the file stays the source of truth, a person
 * can tick a box in any editor, and an agent can find the work assigned to it.
 */

export interface VaultTask {
  path: string;
  /** 1-based line number at the time the list was read. */
  line: number;
  /** The full line, used to confirm nothing moved before a change is applied. */
  source: string;
  text: string;
  done: boolean;
  owners: string[];
}

const TASK = /^(\s*(?:[-*+]|\d+[.)])\s+)\[( |x|X)\]\s+(.*)$/;
const FENCE = /^\s*(```|~~~)/;
const OWNER = /(?:^|[\s(])@([\p{L}\p{N}][\p{L}\p{N}._-]{0,39})/gu;

export function parseTasks(path: string, markdown: string): VaultTask[] {
  const tasks: VaultTask[] = [];
  let fence: string | null = null;
  markdown.split("\n").forEach((raw, index) => {
    const line = raw.replace(/\r$/, "");
    const marker = line.match(FENCE)?.[1];
    if (marker) {
      fence = fence === null ? marker : fence === marker ? null : fence;
      return;
    }
    if (fence !== null) return;
    const match = line.match(TASK);
    if (!match) return;
    const text = match[3]!.trim();
    const owners = [...new Set([...text.matchAll(OWNER)].map((m) => m[1]!.replace(/[._-]+$/, "")))];
    tasks.push({ path, line: index + 1, source: line, text, done: match[2] !== " ", owners });
  });
  return tasks;
}

/**
 * Where the checkbox character for a task sits now.
 *
 * Others keep editing while a list is on screen, so a line number is only a hint. The task
 * is found by its exact text, nearest the hint, and a task that is no longer there is
 * reported rather than guessed at.
 */
export function locateTask(markdown: string, hint: number, source: string): { offset: number; done: boolean } | null {
  const lines = markdown.split("\n");
  const candidates: number[] = [];
  lines.forEach((line, index) => { if (line.replace(/\r$/, "") === source) candidates.push(index); });
  if (candidates.length === 0) return null;
  const target = candidates.reduce((best, index) => Math.abs(index + 1 - hint) < Math.abs(best + 1 - hint) ? index : best);
  // A fenced block can contain text that looks like a task; only real tasks may change.
  if (!parseTasks("", markdown).some((task) => task.line === target + 1)) return null;
  const match = lines[target]!.match(TASK)!;
  let offset = 0;
  for (let i = 0; i < target; i++) offset += lines[i]!.length + 1;
  return { offset: offset + match[1]!.length + 1, done: match[2] !== " " };
}

export function ownedBy(task: VaultTask, owner: string): boolean {
  const wanted = owner.replace(/^@/, "").toLowerCase();
  return task.owners.some((name) => name.toLowerCase() === wanted);
}
