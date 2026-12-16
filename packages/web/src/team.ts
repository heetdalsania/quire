/**
 * The parts of the interface that are about other people: tasks, recent activity, and why
 * the connection is down. Rendering only; main.ts owns the state and the requests.
 */

export interface VaultTask {
  path: string;
  line: number;
  source: string;
  text: string;
  done: boolean;
  owners: string[];
}

export interface ActivityEvent {
  id: number;
  at: number;
  kind: string;
  path: string;
  actor: string;
  actorKind: "human" | "agent" | "unknown";
  via: "browser" | "mcp" | "filesystem" | "host";
  detail?: string;
  inserted?: number;
  deleted?: number;
}

export function renderTasks(
  tasks: VaultTask[],
  options: { canEdit: boolean; onOpen: (task: VaultTask) => void; onToggle: (task: VaultTask, done: boolean) => void; empty: string },
): HTMLElement[] {
  if (tasks.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty-note";
    empty.textContent = options.empty;
    return [empty];
  }
  return tasks.map((task) => {
    const row = document.createElement("div");
    row.className = "task-row";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = task.done;
    box.disabled = !options.canEdit;
    box.setAttribute("aria-label", `${task.done ? "Reopen" : "Complete"}: ${task.text}`);
    box.onchange = () => options.onToggle(task, box.checked);
    const open = document.createElement("button");
    open.className = "task-open";
    open.title = `${task.path}:${task.line}`;
    const text = document.createElement("span");
    text.textContent = task.text;
    const where = document.createElement("small");
    where.textContent = task.path;
    open.append(text, where);
    open.onclick = () => options.onOpen(task);
    row.append(box, open);
    return row;
  });
}

const VERBS: Record<string, string> = {
  edit: "edited", comment: "commented on", joined: "opened", left: "left", refused: "was refused in",
  revert: "reverted agent edits in", restore: "restored agent edits in", task: "updated a task in", external: "changed on disk:", version: "used version history in",
};

export function relativeTime(at: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(at).toLocaleDateString();
}

export function describeActivity(event: ActivityEvent): string {
  const who = event.actor || (event.via === "filesystem" ? "A file" : "Someone");
  const verb = VERBS[event.kind] ?? event.kind;
  const size = event.kind === "edit" ? ` (+${event.inserted ?? 0} / -${event.deleted ?? 0})` : "";
  const detail = event.detail && event.kind !== "external" ? ` - ${event.detail}` : "";
  return `${who} ${verb} ${event.path}${size}${detail}`;
}

export function renderActivity(events: ActivityEvent[], onOpen: (path: string) => void, empty: string): HTMLElement[] {
  if (events.length === 0) {
    const note = document.createElement("p");
    note.className = "empty-note";
    note.textContent = empty;
    return [note];
  }
  return events.map((event) => {
    const row = document.createElement("button");
    row.className = `activity-row ${event.kind}`;
    const text = document.createElement("span");
    text.textContent = describeActivity(event);
    const meta = document.createElement("small");
    const via = event.via === "mcp" ? "agent tool" : event.via;
    meta.textContent = `${relativeTime(event.at)} · ${via}`;
    row.title = `${new Date(event.at).toLocaleString()}. ${event.actor ? "Names are self-reported, not verified." : ""}`;
    row.append(text, meta);
    row.onclick = () => onOpen(event.path);
    return row;
  });
}

/**
 * A colour another person chose, made safe to put in a style.
 *
 * Presence comes from whoever holds a link. A value like `url(...)` would make this browser
 * fetch an address of their choosing and reveal the viewer's network location.
 */
export function safeColor(value: unknown, fallback = "#888888"): string {
  return typeof value === "string" && /^(#[0-9a-f]{3,8}|var\(--agent\))$/i.test(value) ? value : fallback;
}

export type ConnectionProblem = "unreachable" | "expired" | "untrusted" | null;

/**
 * Why the live connection is down, in words a person can act on.
 *
 * "Offline" covered three different situations during a team trial: the host asleep, a
 * revoked or expired link, and a tunnel address the host no longer trusts. Each needs a
 * different person to do something.
 */
export async function diagnoseConnection(shareToken: string | null, withShare: (path: string) => string): Promise<ConnectionProblem> {
  try {
    if (shareToken) {
      const info = await fetch(`/api/share/info?token=${encodeURIComponent(shareToken)}`, { cache: "no-store" });
      if (info.status === 404) return "expired";
      if (info.status === 403) return "untrusted";
      if (!info.ok) return "unreachable";
    }
    const files = await fetch(withShare("/api/files"), { cache: "no-store" });
    if (files.status === 403) return shareToken ? "expired" : "untrusted";
    return files.ok ? null : "unreachable";
  } catch {
    return "unreachable";
  }
}

export const CONNECTION_MESSAGES: Record<Exclude<ConnectionProblem, null>, string> = {
  unreachable: "Can't reach the Quire host. Keep working: your changes stay in this browser and sync when it is back.",
  expired: "This link has expired or was revoked. Ask the person who shared it for a new one.",
  untrusted: "The host no longer accepts this address. If it is shared through a tunnel, the address may have changed.",
};
