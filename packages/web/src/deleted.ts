import { button, el, openDialog } from "./dialog.js";

/** Documents whose files are gone, and putting them back. */

export interface DeletedDocument { path: string; at: number; id: string }
export interface DeletedApi {
  list: () => Promise<DeletedDocument[]>;
  read: (item: DeletedDocument) => Promise<string>;
  recover: (path: string, id: string) => Promise<void>;
  /** Absent for anyone but the owner. */
  forget?: (path: string) => Promise<void>;
}

export function openDeleted(api: DeletedApi): void {
  const body = el("div", "", "versions-body");
  const list = el("div", "", "versions-list");
  const preview = el("div", "Loading...", "versions-detail deleted-preview");
  body.append(list, preview);
  const dialog = openDialog("deleted-dialog", "Deleted documents", [
    el("p", "The last text Quire kept of documents whose files are gone. Their comments come back too if Quire has not restarted since."), body,
  ]);
  let selected: DeletedDocument | null = null;
  const recover = button("Put it back", () => void attempt(async () => {
    if (!selected) return;
    await api.recover(selected.path, selected.id);
    dialog.close();
  }), "primary");
  const forget = button("Remove for good", () => {
    if (forget.dataset.sure !== "1") {
      forget.dataset.sure = "1";
      forget.textContent = "Really remove every copy?";
    } else void attempt(async () => { if (selected) { await api.forget!(selected.path); await refresh(); } });
  });
  dialog.actions.append(...(api.forget ? [forget] : []), recover, button("Close", dialog.close));

  const ready = (): void => {
    delete forget.dataset.sure;
    forget.textContent = "Remove for good";
    recover.disabled = forget.disabled = selected === null;
  };
  async function attempt(work: () => Promise<void>): Promise<void> {
    dialog.problem.textContent = "";
    recover.disabled = forget.disabled = true;
    try { await work(); } catch (error) { dialog.problem.textContent = (error as Error).message; }
    ready();
  }
  const show = (item: DeletedDocument): Promise<void> => attempt(async () => {
    for (const b of list.children) b.setAttribute("aria-pressed", String((b as HTMLElement).dataset.path === item.path));
    selected = null;
    preview.textContent = await api.read(item);
    selected = item;
  });
  async function refresh(): Promise<void> {
    const items = await api.list();
    selected = null;
    list.replaceChildren(...items.map((item) => {
      const b = button("", () => void show(item));
      b.dataset.path = item.path;
      b.append(el("span", item.path), el("small", new Date(item.at).toLocaleString()));
      return b;
    }));
    if (items[0]) await show(items[0]);
    else preview.textContent = "Nothing here.";
  }
  ready();
  void attempt(refresh);
}
