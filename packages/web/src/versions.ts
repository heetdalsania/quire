import fastDiff from "fast-diff";

/** Earlier versions of a document: what is kept, what changed since, and putting one back. */

export interface VersionInfo { id: string; at: number; reason: string }

const REASONS: Record<string, string> = {
  agent: "Before an agent's edit",
  disk: "Before a change on disk",
  revert: "Before a revert",
  restore: "Before a restore",
  auto: "While writing",
  saved: "Saved by someone",
  deleted: "When the file was deleted",
  review: "Before accepting suggestions",
};

export interface DiffLine { kind: "same" | "added" | "removed" | "gap"; text: string }

/** A line diff with a little context. `removed` is what restoring would take away. */
export function diffLines(current: string, version: string, context = 2): DiffLine[] {
  // Each distinct line becomes one character, so the text differ works on whole lines.
  const ids = new Map<string, number>();
  const texts: string[] = [];
  const encode = (text: string): string => text.split("\n").map((line) => {
    let id = ids.get(line);
    if (id === undefined) { id = texts.length; ids.set(line, id); texts.push(line); }
    // Step over surrogates, which are not characters on their own.
    return String.fromCharCode(id < 0xd800 ? id : id + 0x800);
  }).join("");
  const a = encode(current);
  const b = encode(version);
  if (texts.length > 0xf000) return [{ kind: "gap", text: "This document is too long to compare here." }];
  const decode = (ch: string): string => { const c = ch.charCodeAt(0); return texts[c < 0xd800 ? c : c - 0x800]!; };

  const lines: DiffLine[] = [];
  for (const [op, chunk] of fastDiff(a, b)) {
    for (const ch of chunk.split("")) lines.push({ kind: op === 0 ? "same" : op === 1 ? "added" : "removed", text: decode(ch) });
  }
  const near = lines.map((_, i) => lines.slice(Math.max(0, i - context), i + context + 1).some((l) => l.kind !== "same"));
  const out: DiffLine[] = [];
  lines.forEach((line, i) => {
    if (near[i]) out.push(line);
    else if (out.at(-1)?.kind !== "gap") out.push({ kind: "gap", text: "" });
  });
  return out;
}

export interface VersionsApi {
  list: () => Promise<VersionInfo[]>;
  read: (id: string) => Promise<{ content: string; current: string }>;
  save: () => Promise<void>;
  restore: (id: string) => Promise<void>;
}

export function openVersions(path: string, api: VersionsApi): void {
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = ""): HTMLElementTagNameMap[K] => {
    const node = document.createElement(tag);
    node.textContent = text;
    node.className = className;
    return node;
  };
  const dialog = el("dialog");
  dialog.id = "versions-dialog";
  dialog.setAttribute("aria-labelledby", "versions-title");
  const title = el("h2", "Version history");
  title.id = "versions-title";
  const intro = el("p", `Copies of ${path}, kept on the host's computer before agents and other programs change it, and while you write.`);
  const body = el("div", "", "versions-body");
  const list = el("div", "", "versions-list");
  const detail = el("div", "Loading...", "versions-detail");
  const problem = el("p", "", "versions-problem");
  problem.setAttribute("role", "alert");
  const actions = el("div", "", "versions-actions");
  const save = el("button", "Save a version now");
  const restore = el("button", "Restore this version");
  const close = el("button", "Close");
  restore.disabled = true;
  let selected: string | null = null;

  const attempt = async (work: () => Promise<void>): Promise<void> => {
    problem.textContent = "";
    for (const b of [save, restore]) b.disabled = true;
    try { await work(); } catch (error) { problem.textContent = (error as Error).message; }
    save.disabled = false;
    restore.disabled = selected === null;
  };
  const show = async (id: string): Promise<void> => {
    for (const b of list.children) b.setAttribute("aria-pressed", String((b as HTMLElement).dataset.id === id));
    selected = null;
    await attempt(async () => {
      const { content, current } = await api.read(id);
      const lines = diffLines(current, content);
      if (content === current) detail.replaceChildren(el("p", "Same as the document now."));
      else {
        selected = id;
        detail.replaceChildren(el("p", "Restoring brings back the + lines and removes the - lines."), ...lines.map((line) =>
          el("div", line.kind === "gap" ? line.text || "..." : `${line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "} ${line.text}`, `diff-${line.kind}`)));
      }
    });
  };
  const refresh = async (): Promise<void> => {
    const versions = await api.list();
    list.replaceChildren(...versions.map((version) => {
      const b = el("button");
      b.dataset.id = version.id;
      b.setAttribute("aria-pressed", "false");
      b.append(el("span", new Date(version.at).toLocaleString()), el("small", REASONS[version.reason] ?? version.reason));
      b.onclick = () => void show(version.id);
      return b;
    }));
    if (versions[0]) await show(versions[0].id);
    else detail.textContent = "Nothing kept yet. A copy is made before the next change by an agent or another program.";
  };
  save.onclick = () => void attempt(async () => { await api.save(); await refresh(); });
  restore.onclick = () => void attempt(async () => { if (selected) { await api.restore(selected); dialog.close(); } });
  close.onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  actions.append(save, restore, close);
  body.append(list, detail);
  dialog.append(title, intro, body, problem, actions);
  document.body.append(dialog);
  dialog.showModal();
  void attempt(refresh);
}
