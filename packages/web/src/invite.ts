import { type Identity, validName } from "./identity.js";
import { button, el, field, openDialog } from "./dialog.js";
import { segmented } from "./menus.js";

/**
 * Inviting someone, and being invited.
 *
 * In a real team trial, joining took a share link, a separate setup file, an agent
 * configuration and a message explaining all three. Here the owner sends one message with
 * one link, and the person who opens it types a name and is in.
 */

export type Role = "edit" | "comment" | "view";

export interface InviteContext { hosts: string[]; port: number; documents: number; secrets: Array<{ path: string; line: number; kind: string }> }
export interface ShareInfo { token: string; role: Role; path: string | null; label: string; expiresAt: number | null }

const LOCAL = ["localhost", "127.0.0.1", "[::1]"];
const CAN: Record<Role, string> = { edit: "read and edit", comment: "read and comment on", view: "read" };

/** The address teammates most likely use for a host the owner chose to trust. */
export function guessAddress(hosts: string[], port: number, here: string): string {
  const host = hosts[0];
  if (!host) return here;
  // Tunnels and real domains bring their own encryption; a bare address on a local network
  // reaches Quire directly.
  const direct = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[") || /\.(local|lan|internal)$/i.test(host) || !host.includes(".");
  return direct ? `http://${host}:${port}` : `https://${host}`;
}

export type AddressProblem = "invalid" | "local" | "untrusted" | "unencrypted" | null;

export function checkAddress(value: string, hosts: string[]): AddressProblem {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "invalid";
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return "invalid";
  if (LOCAL.includes(url.hostname)) return "local";
  if (!hosts.some((host) => host.toLowerCase() === url.hostname.toLowerCase())) return "untrusted";
  return url.protocol === "http:" ? "unencrypted" : null;
}

const ADDRESS_NOTES: Record<Exclude<AddressProblem, null>, string> = {
  invalid: "Enter a full address, like https://quire.example.net",
  local: "This link will only work on this computer. To invite someone elsewhere, put Quire behind a private network or an HTTPS tunnel and restart it with --allow-host and that address.",
  untrusted: "Quire does not accept this address yet. Restart it with --allow-host and this address, or the link will be refused.",
  unencrypted: "This address is not encrypted. Use it only on a network you trust.",
};

export function inviteLink(address: string, token: string, path: string | null): string {
  const link = new URL("/", address);
  link.searchParams.set("share", token);
  link.searchParams.set("invite", "1");
  if (path) link.searchParams.set("doc", path);
  return link.toString();
}

export function inviteMessage(input: { from: string; to: string; role: Role; path: string | null; expiresAt: number | null; note: string; link: string }): string {
  const until = input.expiresAt ? ` It works until ${new Date(input.expiresAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}.` : "";
  return [
    `${input.to ? `Hi ${input.to}, ` : ""}${input.from} invited you to ${CAN[input.role]} ${input.path ?? "our documents"} in Quire.`,
    ...(input.note ? [input.note] : []),
    "",
    input.link,
    "",
    `Open it and type your name. There is nothing to install and no account.${until} Anyone with this link can get in, so please keep it private.`,
  ].join("\n");
}

export interface InviteApi {
  context: (path: string | null) => Promise<InviteContext>;
  create: (input: { role: Role; path: string | null; hours: number; note: string; to: string }) => Promise<ShareInfo>;
  links: () => Promise<ShareInfo[]>;
  revoke: (token: string) => Promise<void>;
  copy: (text: string) => Promise<void>;
  name: () => Promise<string>;
  open: (path: string, line: number) => void;
}

export function openInvite(current: string | null, here: string, api: InviteApi): void {
  let role: Role = "edit";
  let path: string | null = null;
  let context: InviteContext = { hosts: [], port: 0, documents: 0, secrets: [] };
  let edited = false;

  const to = el("input");
  to.maxLength = 40;
  to.placeholder = "Arun (optional)";
  const note = el("textarea");
  note.rows = 2;
  note.maxLength = 400;
  note.placeholder = "What you would like them to do (optional)";
  const hours = el("select");
  for (const [value, label] of [["24", "1 day"], ["168", "7 days"], ["720", "30 days"], ["0", "Until I revoke it"]]) hours.add(new Option(label, value));
  hours.value = "168";
  const address = el("input");
  address.type = "url";
  address.spellcheck = false;
  const addressNote = el("p", "", "sheet-note");
  const secrets = el("div", "", "sheet-warning");
  secrets.hidden = true;
  const result = el("div", "", "invite-result");
  const links = el("div", "", "invite-links");
  const scope = el("div");
  if (current) {
    scope.append(segmented([{ value: "all" as const, label: "All" }, { value: "doc" as const, label: "Only this one" }], "all", (value) => {
      path = value === "doc" ? current : null;
      void attempt(load);
    }));
  }
  const access = segmented<Role>([{ value: "edit", label: "Edit" }, { value: "comment", label: "Comment" }, { value: "view", label: "View" }], role, (value) => { role = value; });

  const form = el("div");
  const pairs = el("div", "", "sheet-grid");
  pairs.append(
    field("Who is it for?", to), field("The link works for", hours),
    group("They can", access), ...(current ? [group("Documents", scope)] : []),
  );
  form.append(pairs, field("Message", note), field("Address they will use", address), addressNote, secrets);
  const dialog = openDialog("invite-dialog", "Invite someone", [form, result, links]);
  const create = button("Create and copy invite", () => void attempt(make), "primary");
  const another = button("Invite someone else", () => { to.value = ""; step(false); to.focus(); });
  dialog.actions.append(another, create, button("Close", dialog.close));
  // Filling in and sending are two small steps rather than one long page.
  const step = (made: boolean): void => {
    form.hidden = create.hidden = made;
    result.hidden = another.hidden = !made;
  };
  step(false);

  async function attempt(work: () => Promise<void>): Promise<void> {
    dialog.problem.textContent = "";
    create.disabled = true;
    try { await work(); } catch (error) { dialog.problem.textContent = (error as Error).message; }
    create.disabled = false;
  }
  const checkNow = (): AddressProblem => {
    const problem = checkAddress(address.value.trim(), context.hosts);
    addressNote.textContent = problem ? ADDRESS_NOTES[problem] : "";
    return problem;
  };
  address.oninput = () => { edited = true; checkNow(); };

  async function load(): Promise<void> {
    context = await api.context(path);
    if (!edited) address.value = guessAddress(context.hosts, context.port, here);
    checkNow();
    const found = context.secrets;
    secrets.hidden = found.length === 0;
    create.textContent = found.length ? "Create invite anyway" : "Create and copy invite";
    if (found.length) {
      const list = el("ul");
      for (const item of found.slice(0, 8)) {
        const row = el("li");
        row.append(button(`${item.path}:${item.line}`, () => { dialog.close(); api.open(item.path, item.line); }, "linklike"), ` ${item.kind}`);
        list.append(row);
      }
      if (found.length > 8) list.append(el("li", `and ${found.length - 8} more`));
      secrets.replaceChildren(
        el("strong", found.length === 1 ? "One line looks like a password or key" : `${found.length} lines look like passwords or keys`),
        el("p", "Everyone you invite can read them, and so can their agents. People who can edit can also read earlier versions."), list,
      );
    }
    await refreshLinks();
  }

  async function make(): Promise<void> {
    if (checkNow() === "invalid") { address.focus(); return; }
    const from = await api.name();
    const share = await api.create({ role, path, hours: Number(hours.value), note: note.value.trim(), to: to.value.trim() });
    const link = inviteLink(address.value.trim(), share.token, path);
    const message = inviteMessage({ from, to: to.value.trim(), role, path, expiresAt: share.expiresAt, note: note.value.trim(), link });
    const text = el("textarea");
    text.readOnly = true;
    text.rows = 8;
    text.value = message;
    text.setAttribute("aria-label", "Invitation to send");
    const state = el("p", "", "sheet-note");
    state.setAttribute("role", "status");
    const copy = async (value: string, what: string): Promise<void> => {
      try {
        await api.copy(value);
        state.textContent = `${what} copied. Send it to them privately.`;
      } catch {
        // Some browsers only copy straight after a click, and making the link took a moment.
        state.textContent = "Copy this message and send it to them privately.";
        text.select();
      }
    };
    const row = el("div", "", "invite-copy");
    row.append(button("Copy message", () => void copy(message, "Invitation")), button("Copy link only", () => void copy(link, "Link")));
    result.replaceChildren(text, state, row);
    step(true);
    await copy(message, "Invitation");
    await refreshLinks();
  }

  async function refreshLinks(): Promise<void> {
    const open = (await api.links()).filter((share) => !share.expiresAt || share.expiresAt > Date.now());
    links.replaceChildren(...(open.length === 0 ? [] : [el("h3", "Links that work now"), ...open.map((share) => {
      const row = el("div", "", "invite-link");
      const what = el("span", share.label);
      what.append(el("small", `${share.role === "edit" ? "Can edit" : share.role === "comment" ? "Can comment" : "Can view"} ${share.path ?? "everything"}, ${share.expiresAt ? `until ${new Date(share.expiresAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}` : "until revoked"}`));
      const revoke = button("Revoke", () => void attempt(async () => { await api.revoke(share.token); await refreshLinks(); }));
      revoke.title = "Stops the link and disconnects anyone using it";
      revoke.setAttribute("aria-label", `Revoke the link for ${share.label}`);
      row.append(what, revoke);
      return row;
    })]));
  }
  void attempt(load);
}

function group(label: string, control: HTMLElement): HTMLElement {
  const wrap = el("div", "", "sheet-field");
  wrap.setAttribute("role", "group");
  wrap.setAttribute("aria-label", label);
  wrap.append(el("span", label), control);
  return wrap;
}

/** What someone sees on opening an invitation. Resolves once they have joined or closed it. */
export function welcome(
  info: { role: Role; path: string | null; requestedBy: string | null; brief: string | null; expiresAt: number | null; documents: number },
  me: Identity,
  join: (name: string) => void,
  connectAgent: () => void,
): Promise<void> {
  return new Promise((resolve) => {
    const name = el("input");
    name.maxLength = 40;
    name.value = me.chosen ? me.name : "";
    name.autocomplete = "name";
    name.oninput = () => name.setCustomValidity("");
    const what = info.path ?? (info.documents === 1 ? "one document" : `${info.documents} documents`);
    const until = info.expiresAt ? ` until ${new Date(info.expiresAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}` : "";
    const dialog = openDialog("welcome-dialog", info.requestedBy ? `${info.requestedBy} invited you` : "You are invited", [
      ...(info.brief ? [el("blockquote", info.brief)] : []),
      el("p", `You can ${CAN[info.role]} ${what}${until}. There is no account. Others see your name beside what you do, and nobody checks it.`),
      field("Your name", name),
    ]);
    const submit = (agent: boolean): void => {
      const chosen = validName(name.value);
      if (!chosen) {
        name.setCustomValidity("Use 1 to 40 characters, without line breaks, |, ` or angle brackets.");
        name.reportValidity();
        return;
      }
      join(chosen);
      dialog.close();
      if (agent) connectAgent();
    };
    dialog.actions.append(
      ...(info.role === "edit" ? [button("Join and connect my AI agent", () => submit(true))] : []),
      button("Join", () => submit(false), "primary"),
    );
    name.onkeydown = (event) => { if (event.key === "Enter") { event.preventDefault(); submit(false); } };
    dialog.root.addEventListener("close", () => resolve());
    name.focus();
  });
}
