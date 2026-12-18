import { button, el, openDialog } from "./dialog.js";
import { segmented } from "./menus.js";
import { relativeTime } from "./team.js";

/** Reviewing everything that waits for a decision, across documents, in one place. */

export interface PendingSuggestion {
  path: string;
  id: string;
  digest: string;
  authorId: string | null;
  authorName: string;
  kind: "human" | "agent";
  line: number;
  removed: string;
  inserted: string;
  shortened: boolean;
  reason: string | null;
  at: number | null;
}
export interface ReviewResult { done: number; skipped: Array<{ path: string; id: string; why: string }> }
export interface ReviewApi {
  list: () => Promise<{ suggestions: PendingSuggestion[]; count: number }>;
  decide: (action: "accept" | "reject", items: PendingSuggestion[]) => Promise<ReviewResult>;
  open: (path: string, line: number) => void;
}

const plural = (n: number, what: string): string => `${n} ${what}${n === 1 ? "" : "s"}`;

export function openReview(api: ReviewApi): void {
  let all: PendingSuggestion[] = [];
  let total = 0;
  let who = "";
  const left = new Set<string>();
  const key = (item: PendingSuggestion): string => `${item.path}\n${item.id}`;
  const shown = (): PendingSuggestion[] => all.filter((item) => !who || (item.authorId ?? "?") === who);
  const chosen = (): PendingSuggestion[] => shown().filter((item) => !left.has(key(item)));

  const intro = el("p");
  const filter = el("div", "", "review-filter");
  const list = el("div", "Loading...", "review-list");
  const dialog = openDialog("review-dialog", "Review suggestions", [intro, filter, list]);
  const accept = button("Accept", () => void decide("accept"), "primary");
  const reject = button("Reject", () => {
    // Rejected suggestions are gone, so a whole batch takes a second, deliberate press.
    if (chosen().length > 1 && reject.dataset.sure !== "1") {
      reject.dataset.sure = "1";
      reject.textContent = `Really reject ${chosen().length}?`;
    } else void decide("reject");
  });
  dialog.actions.append(reject, accept, button("Close", dialog.close));

  const count = (): void => {
    const n = chosen().length;
    delete reject.dataset.sure;
    accept.disabled = reject.disabled = n === 0;
    accept.textContent = `Accept ${n}`;
    reject.textContent = `Reject ${n}`;
  };

  function paint(): void {
    const people = new Map<string, { name: string; n: number }>();
    for (const item of all) {
      const id = item.authorId ?? "?";
      people.set(id, { name: item.authorName, n: (people.get(id)?.n ?? 0) + 1 });
    }
    if (!people.has(who)) who = "";
    filter.replaceChildren(...(people.size < 2 ? [] : [segmented(
      [{ value: "", label: `Everyone (${all.length})` }, ...[...people].map(([value, { name, n }]) => ({ value, label: `${name} (${n})` }))],
      who, (value) => { who = value; paint(); },
    )]));
    const items = shown();
    const documents = new Set(items.map((item) => item.path));
    intro.textContent = items.length === 0 ? "" :
      `${plural(items.length, "suggestion")} in ${plural(documents.size, "document")}. Untick any you want to leave for later.${total > all.length ? ` ${total - all.length} more will appear after these.` : ""}`;
    list.replaceChildren(...(items.length === 0 ? [el("p", "Nothing is waiting for review.", "empty-note")] : [...documents].map((path) => {
      const section = el("section");
      section.append(el("h3", path), ...items.filter((item) => item.path === path).map(card));
      return section;
    })));
    count();
  }

  function card(item: PendingSuggestion): HTMLElement {
    const row = el("div", "", "review-card");
    const box = el("input");
    box.type = "checkbox";
    box.checked = !left.has(key(item));
    box.setAttribute("aria-label", `Include the suggestion by ${item.authorName} on line ${item.line} of ${item.path}`);
    box.onchange = () => { if (box.checked) left.delete(key(item)); else left.add(key(item)); count(); };
    const body = el("div");
    const meta = el("div", "", "review-meta");
    meta.append(
      el("span", `${item.authorName}${item.kind === "agent" ? " (agent)" : ""}${item.at ? `, ${relativeTime(item.at)}` : ""}`),
      button(`Line ${item.line}`, () => { dialog.close(); api.open(item.path, item.line); }, "linklike"),
    );
    body.append(meta);
    if (item.reason) body.append(el("p", item.reason, "review-reason"));
    if (item.removed) body.append(el("del", item.removed));
    if (item.inserted) body.append(el("ins", item.inserted));
    if (item.shortened) body.append(el("small", "Shortened here. Open the line to read all of it."));
    row.append(box, body);
    return row;
  }

  async function refresh(): Promise<void> {
    const result = await api.list();
    all = result.suggestions;
    total = result.count;
    paint();
  }
  async function attempt(work: () => Promise<void>): Promise<void> {
    dialog.problem.textContent = "";
    accept.disabled = reject.disabled = true;
    try { await work(); } catch (error) { dialog.problem.textContent = (error as Error).message; }
    if (dialog.root.isConnected) count();
  }
  const decide = (action: "accept" | "reject"): Promise<void> => attempt(async () => {
    const result = await api.decide(action, chosen());
    await refresh();
    if (result.skipped.length) {
      const why = [...new Set(result.skipped.map((item) => item.why))].join("; ");
      dialog.problem.textContent = `${plural(result.skipped.length, "suggestion")} left as ${result.skipped.length === 1 ? "it was" : "they were"}: ${why}.`;
    } else if (all.length === 0) dialog.close();
  });
  count();
  void attempt(refresh);
}
