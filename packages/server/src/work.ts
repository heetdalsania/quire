import { createHash } from "node:crypto";
import { CommentStore, type DocHandle, isAssignedTo } from "@quire/bridge";
import { isAmong, ownedBy, parseTasks } from "./tasks.js";

/** Something an agent has been given to do. The key changes when it needs looking at again. */
export interface WorkItem {
  key: string;
  path: string;
  kind: "comment" | "task";
  /** The comment thread. */
  id?: string;
  /** The task's line, and its text as it stands. */
  line?: number;
  source?: string;
}

const keyOf = (...parts: string[]): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 12);

/** Comments assigned to an agent, and open tasks with its name or waiting for its review. */
export function workFor(handles: Iterable<DocHandle>, agentId: string, name: string): WorkItem[] {
  const out: WorkItem[] = [];
  for (const handle of handles) {
    const { path } = handle;
    for (const thread of new CommentStore(handle.doc).list()) {
      if (!isAssignedTo(thread, agentId)) continue;
      // Someone else's reply is something new to answer. The agent's own is not.
      const answers = thread.replies.filter((reply) => reply.authorId !== agentId).length;
      out.push({ key: keyOf(path, thread.id, String(answers)), path, kind: "comment", id: thread.id });
    }
    for (const task of parseTasks(path, handle.getContent())) {
      if (task.done || !ownedBy(task, name) || (task.state === "review" && !isAmong(task.reviewers, name))) continue;
      const source = task.source.trim();
      out.push({ key: keyOf(path, source), path, kind: "task", line: task.line, source });
    }
  }
  return out;
}
