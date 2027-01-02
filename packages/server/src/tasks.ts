import fastDiff from "fast-diff";
import type * as Y from "yjs";
import { type Author, insertAttributed, proposeDelete } from "@quire/bridge";

/**
 * Tasks are ordinary Markdown checkboxes.
 *
 * `- [ ] Draft the API section @Arun due:2026-12-20 review:@Heet` is a task owned by Arun,
 * wanted by that day, that Heet checks before it counts as done. While it waits for Heet it
 * also carries `#needs-review`. There is no task database: the file stays the source of
 * truth, a person can change any of this in any editor, and an agent can find its work.
 */

export type TaskState = "open" | "review" | "done";

export interface VaultTask {
  path: string;
  /** 1-based line number at the time the list was read. */
  line: number;
  /** The full line, used to confirm nothing moved before a change is applied. */
  source: string;
  /** What the task says, without the due date and review markers. */
  text: string;
  done: boolean;
  state: TaskState;
  owners: string[];
  /** YYYY-MM-DD, or null. */
  due: string | null;
  /** Whoever has to check the work before it is done. */
  reviewers: string[];
}

const TASK = /^(\s*(?:[-*+]|\d+[.)])\s+)\[( |x|X)\]\s+(.*)$/;
const FENCE = /^\s*(```|~~~)/;
const NAME = String.raw`[\p{L}\p{N}][\p{L}\p{N}._-]{0,39}`;
const OWNER = new RegExp(String.raw`(?:^|[\s(])@(${NAME})`, "gu");
const REVIEWER = new RegExp(String.raw`(?<=^|\s)review:@(${NAME})`, "gu");
// The calendar emoji is how the Obsidian Tasks plugin writes the same thing.
const DUE = /(?<=^|\s)(?:due:|\u{1F4C5}️?\s*)(\d{4}-\d{2}-\d{2})(?![\w-])/u;
const NEEDS_REVIEW = /(?<=^|\s)#needs-review(?![\w-])/iu;

const names = (text: string, pattern: RegExp): string[] =>
  [...new Set([...text.matchAll(pattern)].map((m) => m[1]!.replace(/[._-]+$/, "")))];

/** A real calendar day, not merely digits in the right places. */
export function isDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

function readTask(path: string, line: string, number: number): VaultTask | null {
  const match = line.match(TASK);
  if (!match) return null;
  const body = match[3]!.trim();
  const day = body.match(DUE)?.[1];
  const done = match[2] !== " ";
  return {
    path, line: number, source: line, done,
    text: body.replace(DUE, "").replace(REVIEWER, "").replace(NEEDS_REVIEW, "").replace(/\s{2,}/g, " ").trim(),
    state: done ? "done" : NEEDS_REVIEW.test(body) ? "review" : "open",
    owners: names(body, OWNER),
    due: day && isDay(day) ? day : null,
    reviewers: names(body, REVIEWER),
  };
}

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
    const task = readTask(path, line, index + 1);
    if (task) tasks.push(task);
  });
  return tasks;
}

/** Soonest first, then tasks without a date in the order they were written. */
export function byDueDate(a: VaultTask, b: VaultTask): number {
  return (a.due ?? "9999").localeCompare(b.due ?? "9999");
}

/**
 * Where a task's line starts now.
 *
 * Others keep editing while a list is on screen, so a line number is only a hint. The task
 * is found by its exact text, nearest the hint, and a task that is no longer there is
 * reported rather than guessed at.
 */
export function locateTask(markdown: string, hint: number, source: string): { start: number; task: VaultTask } | null {
  const lines = markdown.split("\n");
  // A fenced block can contain text that looks like a task; only real tasks may change.
  const candidates = parseTasks("", markdown).filter((task) => task.source === source);
  if (candidates.length === 0) return null;
  const task = candidates.reduce((best, next) => Math.abs(next.line - hint) < Math.abs(best.line - hint) ? next : best);
  let start = 0;
  for (let i = 0; i < task.line - 1; i++) start += lines[i]!.length + 1;
  return { start, task };
}

/** The same line with its state or due date changed and everything else left alone. */
export function changeTask(source: string, change: { state?: TaskState | undefined; due?: string | null | undefined }): string {
  const match = source.match(TASK);
  if (!match) return source;
  let line = source;
  const without = (pattern: RegExp): string => line.replace(new RegExp(String.raw`\s*${pattern.source}`, pattern.flags), "");
  const append = (word: string): string => line.replace(/\s*$/, (space) => ` ${word}${space}`);
  if (change.due !== undefined) {
    if (change.due === null) line = without(DUE);
    else line = DUE.test(line) ? line.replace(DUE, `due:${change.due}`) : append(`due:${change.due}`);
  }
  if (change.state !== undefined) {
    const box = match[1]!.length + 1;
    const mark = change.state === "done" ? (match[2] === " " ? "x" : match[2]!) : " ";
    line = line.slice(0, box) + mark + line.slice(box + 1);
    if (change.state !== "review") line = without(NEEDS_REVIEW);
    else if (!NEEDS_REVIEW.test(line)) line = append("#needs-review");
  }
  return line;
}

/**
 * Write a changed task line into the live document, touching only the characters that differ.
 * With a suggestion id the change is proposed, and the line keeps its text until it is accepted.
 */
export function writeTask(text: Y.Text, start: number, source: string, next: string, author: Author, run?: string, suggestion?: string): void {
  text.doc?.transact(() => {
    let at = start;
    for (const [op, chunk] of fastDiff(source, next)) {
      if (op === -1 && !suggestion) text.delete(at, chunk.length);
      else {
        if (op === -1) proposeDelete(text, at, at + chunk.length, author, suggestion!);
        if (op === 1) insertAttributed(text, at, chunk, author, { run, suggestion });
        at += chunk.length;
      }
    }
  }, `author:${author.id}`);
}

/** The name others would type after @ to mean this person: the first word of their name. */
export const handleOf = (name: string): string => name.trim().split(/\s/)[0]!.replace(/^@/, "");

export const isAmong = (list: string[], name: string): boolean => {
  const wanted = handleOf(name).toLowerCase();
  return list.some((entry) => entry.toLowerCase() === wanted);
};

/** Whether a task is this person's to act on: theirs to do, or waiting for their review. */
export function ownedBy(task: VaultTask, owner: string): boolean {
  return isAmong(task.owners, owner) || (task.state === "review" && isAmong(task.reviewers, owner));
}

/**
 * What finishing a task means for whoever says it is finished.
 *
 * With a named reviewer, only they complete it; from anyone else it goes to them first.
 * Names are self-reported, so this keeps people organised rather than keeping anyone out.
 */
export function stateWhenFinished(task: VaultTask, actor: string): TaskState {
  return task.reviewers.length > 0 && !isAmong(task.reviewers, actor) ? "review" : "done";
}
