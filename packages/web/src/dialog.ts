/** The few pieces every dialog here is made of. */

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

export interface Dialog {
  root: HTMLDialogElement;
  /** Where things go wrong, read out to screen readers as it happens. */
  problem: HTMLElement;
  /** Buttons at the bottom, in order. */
  actions: HTMLElement;
  close: () => void;
}

/** Opens at once; append content with `root.insertBefore(..., problem)` or pass it as `body`. */
export function openDialog(id: string, title: string, body: Node[]): Dialog {
  const root = el("dialog", "", "sheet");
  root.id = id;
  const heading = el("h2", title);
  heading.id = `${id}-title`;
  root.setAttribute("aria-labelledby", heading.id);
  const problem = el("p", "", "sheet-problem");
  problem.setAttribute("role", "alert");
  const actions = el("div", "", "sheet-actions");
  root.append(heading, ...body, problem, actions);
  root.onclose = () => root.remove();
  document.body.append(root);
  root.showModal();
  return { root, problem, actions, close: () => root.close() };
}

export function button(text: string, onClick: () => void, className = ""): HTMLButtonElement {
  const node = el("button", text, className);
  node.type = "button";
  node.onclick = onClick;
  return node;
}

export function field(label: string, control: HTMLElement, note = ""): HTMLElement {
  const wrap = el("label", "", "sheet-field");
  wrap.append(el("span", label), control);
  if (note) wrap.append(el("small", note));
  return wrap;
}
