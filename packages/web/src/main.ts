import { defaultKeymap } from "@codemirror/commands";
import { getLocale, initLocale, setLocale, t, t as translate, type Locale } from "./i18n.js";
import { wireAgentSetup } from "./agent-setup.js";
import { ConversationPanel, conversationRequest } from "./conversation.js";
import { markdown } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { yCollab, yUndoManagerKeymap } from "y-codemirror.next";
import { quireEditorTheme, quireHighlight } from "./theme.js";
import { IndexeddbPersistence } from "y-indexeddb";
import * as Y from "yjs";
import {
  attributionExtension,
  attributionTheme,
  authorRegistry,
  isAttributionVisible,
  setAttributionVisible,
} from "./decorations.js";
import { type DisplaySettings, applySettings, loadSettings, saveSettings } from "./display.js";
import { THEMES, applyTheme, resolveTheme } from "./themes.js";
import { type Registry, type RegistryEntry, renderGallery } from "./discover.js";
import {
  copyRichText,
  copyToClipboard,
  downloadHtml, downloadJson,
  downloadVault,
  downloadMarkdown,
  downloadText,
  printDocument,
} from "./export.js";
import { applyLayout, getLayout, loadLayout, togglePanel, wireResizer } from "./layout.js";
import { fileTree, matchingFiles, type FileNode } from "./files.js";
import type { AgentPolicy } from "@quire/bridge/policy";
import { agentLimits, heldSections, type HeldSection, type AgentUsage } from "./agent-limits.js";
import { closeMenu, heading, hint, menuItem, openMenu, row, segmented, slider } from "./menus.js";
import { answerPeer, offerPeer, type PeerHandle } from "./peer.js";
import { configureSuggesting, isSuggesting, setSuggesting, suggestingExtension } from "./suggesting.js";
import { onColorSchemeChange, renderPreview } from "./preview.js";
import { SyncProvider } from "./provider.js";
import { type VersionInfo, openVersions } from "./versions.js";
import { type InviteContext, type ShareInfo, openInvite, welcome } from "./invite.js";
import { type PendingSuggestion, type ReviewResult, openReview } from "./review.js";
import { type DeletedDocument, openDeleted } from "./deleted.js";
import { describeCounts, openChanges, summarize } from "./changes.js";
import { lastSeen, markSeen } from "./since.js";
import { type Heading, headings, sectionAt } from "./outline.js";
import { BUILT_IN, documentPath, fill, isTemplatePath, type Template, templateName, titleOf } from "./templates.js";
import { button as sheetButton, el, field, openDialog } from "./dialog.js";
import { loadIdentity, saveIdentity, validName } from "./identity.js";
import {
  type ActivityEvent, CONNECTION_MESSAGES, type VaultTask, diagnoseConnection, relativeTime, renderActivity, renderTasks, safeColor,
} from "./team.js";
import { applyExternalChange } from "@quire/bridge/diff";
import fastDiff from "fast-diff";
import {
  ANY_AGENT,
  CommentStore,
  SignoffStore,
  spans,
  acceptSuggestion,
  authorsPresent,
  committedTextOf,
  readAuthors,
  registerLocalAuthor,
  listSuggestions,
  rejectSuggestion,
  scrollTo,
} from "./rail.js";

const activeShareToken = new URLSearchParams(location.search).get("share");

/** Carry a capability on every API request without teaching each feature about sharing. */
function withShare(path: string): string {
  if (!activeShareToken) return path;
  const url = new URL(path, location.href);
  url.searchParams.set("share", activeShareToken);
  return `${url.pathname}${url.search}${url.hash}`;
}

// Identity lives in the browser and is self-reported. No account, no signup.
const me = loadIdentity();

const $ = <T extends HTMLElement>(sel: string): T => document.querySelector<T>(sel)!;
const filesEl = $("#files");
const statusEl = $("#status");
const statusTextEl = $(".status-text");
const pathEl = $("#docpath");
const presenceEl = $("#presence");
const editorEl = $("#editor");
const previewEl = $("#preview");
const suggestionsEl = $("#suggestions");
const commentsEl = $("#comments");
const conversationPanel = new ConversationPanel(commentsEl.parentElement!, () => void refreshConversation());
let conversationRequestId = 0;
async function refreshConversation(): Promise<void> {
  const path = current;
  const requestId = ++conversationRequestId;
  if (!path || new URLSearchParams(location.search).has("share")) { conversationPanel.render(null, null); return; }
  try {
    const status = await conversationRequest(`?path=${encodeURIComponent(path)}`);
    if (requestId === conversationRequestId && path === current) conversationPanel.render(path, status);
  } catch { }
}
const agentsEl = $("#agents");
const agentsSection = $("#agents-section");
interface RevertNotice {
  text: string;
  /** Offered when the host says the change was applied and only saving it failed. */
  retry?: () => void;
}

interface RevertSummary {
  id: string;
  agentName: string;
  revertedBy: string;
  revertedAt: number;
  restoredBy: string | null;
  restoredAt: number | null;
  chars: number;
}
const CARRY_KEY = "quire:carry";
let resyncing = false;
let recentResyncs: number[] = [];
/** Documents the host refused an edit to, whose copy has not been replaced yet. */
const refused = new WeakSet<SyncProvider>();

/**
 * The host restarted without this document's history, so this copy cannot simply continue.
 *
 * Merging it would double the document. What the host never confirmed is carried across as
 * a three-way text merge instead. Only applied text can travel this way: a suggestion carried
 * as text would arrive as an edit nobody accepted.
 */
function carryAcrossRestart(path: string, from: SyncProvider): void {
  const local = ytext ? committedTextOf(ytext) : null;
  const base = committedTextOf(from.confirmed.getText("content"));
  if (local !== null && local !== base) {
    try {
      sessionStorage.setItem(CARRY_KEY, JSON.stringify({ path, base, local, at: Date.now() }));
    } catch { /* Without storage the reload still happens; only the carried text is lost. */ }
  }
  const url = new URL(location.href);
  url.searchParams.set("doc", path);
  history.replaceState(history.state, "", url);
  location.reload();
}

async function applyCarriedText(path: string, from: SyncProvider): Promise<void> {
  let carry: { path: string; base: string; local: string; at: number } | null = null;
  try {
    carry = JSON.parse(sessionStorage.getItem(CARRY_KEY) ?? "null");
  } catch { return; }
  if (!carry || carry.path !== path) return;
  try { sessionStorage.removeItem(CARRY_KEY); } catch { /* Removal is best effort. */ }
  if (Date.now() - carry.at > 30 * 60_000) return;
  await from.synced;
  if (provider !== from || !view || !ytext) return;

  const scratch = new Y.Doc();
  const text = scratch.getText("content");
  text.insert(0, ytext.toString());
  applyExternalChange(text, carry.base, carry.local);
  const merged = text.toString();
  scratch.destroy();

  const before = view.state.doc.toString();
  if (merged === before) return;
  // Through the editor, as typing, so the carried words stay attributed to this person.
  const changes: Array<{ from: number; to?: number; insert?: string }> = [];
  let position = 0;
  for (const [op, chunk] of fastDiff(before, merged)) {
    if (op === fastDiff.EQUAL) position += chunk.length;
    else if (op === fastDiff.INSERT) changes.push({ from: position, insert: chunk });
    else { changes.push({ from: position, to: position + chunk.length }); position += chunk.length; }
  }
  view.dispatch({ changes });
  toast("The host restarted. What you typed while it was away has been kept.");
}

/**
 * The host refused one of this person's edits.
 *
 * Their copy now holds a change the host will never accept, and every later edit depends
 * on it, so nothing more they type would reach anyone. Start again from the host's copy,
 * including the offline store that would otherwise bring the refused change straight back.
 */
async function resyncAfterRefusal(path: string, from: SyncProvider, message: string): Promise<void> {
  toast(message, true);
  refused.add(from);
  if (resyncing) return;
  resyncing = true;
  try {
    // A refusal can land while the replacement is still loading, so check again after each.
    while (current === path && provider && refused.has(provider)) {
      const now = Date.now();
      recentResyncs = recentResyncs.filter((at) => now - at < 10_000);
      // Slow down if it keeps happening, but never stop: giving up here would leave this
      // person typing into a copy nobody else can see.
      if (recentResyncs.length >= 3) await new Promise((resolve) => setTimeout(resolve, 2500));
      if (current !== path) return;
      recentResyncs.push(Date.now());
      const stale = persistence;
      persistence = null;
      await stale?.clearData();
      if (current === path) await open(path);
    }
  } finally {
    resyncing = false;
  }
}

// ---------------------------------------------------------------- team

document.addEventListener("keydown", (event) => { if (event.key === "Escape" && following) stopFollowing(); });

/** Who is in which document, from the host. Drives file-tree dots and following. */
let vaultPresence: Record<string, Array<{ clientId: number; id: string | null; name: string; color: string; kind: string }>> = {};
let following: { id: string; name: string } | null = null;
let followNavigating = false;
/** Pending give-up while the followed person is between documents. */
let followLost: number | null = null;
let tasks: VaultTask[] = [];
let taskFilter: "mine" | "all" | "review" = "all";
/** Suggestions waiting anywhere this person can see, not only in the open document. */
let waiting = 0;
let activity: ActivityEvent[] = [];
let activityScope: "doc" | "vault" = "doc";
let connectionTimer: number | null = null;

/** The handle others use to assign work to this person: the first word of their name. */
const myHandle = (): string => me.name.split(" ")[0]!.replace(/^@/, "");

function cursorIndex(head: unknown): number | null {
  if (!head || !doc || !ytext) return null;
  try {
    const value = head as Record<string, unknown>;
    // Browsers share cursors as JSON; agents share the encoded bytes.
    const relative = "type" in value || "tname" in value || "item" in value
      ? Y.createRelativePositionFromJSON(value)
      : Y.decodeRelativePosition(head instanceof Uint8Array ? head : new Uint8Array(Object.values(value) as number[]));
    const absolute = Y.createAbsolutePositionFromRelativePosition(relative, doc);
    return absolute && absolute.type === ytext ? absolute.index : null;
  } catch {
    return null;
  }
}

function startFollowing(id: string, name: string): void {
  following = { id, name };
  $("#follow-text").textContent = `Following ${name}`;
  $("#follow-bar").hidden = false;
  renderPresence();
  followTick();
}

function stopFollowing(message?: string): void {
  if (!following) return;
  following = null;
  if (followLost !== null) { window.clearTimeout(followLost); followLost = null; }
  $("#follow-bar").hidden = true;
  renderPresence();
  if (message) toast(message);
}

/** Keep the followed person in view, and go with them when they switch documents. */
function followTick(): void {
  if (!following || followNavigating || !provider || !view || !doc) return;
  for (const [clientId, state] of provider.awareness.getStates()) {
    const peer = state as { user?: { id?: string }; cursor?: { head?: unknown } | null };
    if (clientId === doc.clientID || peer.user?.id !== following.id) continue;
    if (followLost !== null) { window.clearTimeout(followLost); followLost = null; }
    const index = cursorIndex(peer.cursor?.head);
    if (index !== null) {
      view.dispatch({ effects: EditorView.scrollIntoView(Math.min(index, view.state.doc.length), { y: "center" }) });
    }
    return;
  }
  const elsewhere = Object.entries(vaultPresence).find(([path, people]) => path !== current && people.some((p) => p.id === following!.id));
  if (elsewhere) {
    if (followLost !== null) { window.clearTimeout(followLost); followLost = null; }
    followNavigating = true;
    void open(elsewhere[0]).finally(() => { followNavigating = false; });
  } else if (followLost === null) {
    // Switching documents means leaving one before arriving in the next, so vanishing
    // from here is not yet leaving. Give the host a moment to report where they went.
    const who = following;
    followLost = window.setTimeout(() => {
      followLost = null;
      if (following !== who) return;
      const found = Object.values(vaultPresence).some((people) => people.some((p) => p.id === who.id));
      if (found) followTick();
      else stopFollowing(`${who.name} has left.`);
    }, 4000);
  }
}

async function refreshPresence(): Promise<void> {
  try {
    vaultPresence = (await api<{ presence: typeof vaultPresence }>("/api/presence")).presence;
    paintFilePresence();
  } catch { /* Presence is a convenience; the file list still works without it. */ }
}

/** Small dots beside each document that someone else has open. */
function paintFilePresence(): void {
  for (const button of filesEl.querySelectorAll<HTMLButtonElement>("button[data-path]")) {
    button.querySelector(".file-presence")?.remove();
    const people = (vaultPresence[button.dataset.path!] ?? []).filter((p) => p.id !== me.id);
    if (people.length === 0) continue;
    const dots = document.createElement("span");
    dots.className = "file-presence";
    dots.title = people.map((p) => (p.kind === "agent" ? `${p.name} (agent)` : p.name)).join(", ");
    for (const person of people.slice(0, 3)) {
      const dot = document.createElement("i");
      dot.className = person.kind === "agent" ? "agent" : "";
      dot.style.background = safeColor(person.color);
      dots.append(dot);
    }
    if (people.length > 3) dots.append(`+${people.length - 3}`);
    button.querySelector(".name")?.append(dots);
  }
}

/** Say why the connection is down once it has been down long enough to matter. */
function explainConnection(connected: boolean): void {
  const banner = $("#connection-banner");
  if (connected) {
    if (connectionTimer !== null) window.clearTimeout(connectionTimer);
    connectionTimer = null;
    banner.hidden = true;
    return;
  }
  if (connectionTimer !== null) return;
  connectionTimer = window.setTimeout(async () => {
    connectionTimer = null;
    if (!offline) return;
    const problem = await diagnoseConnection(activeShareToken, withShare);
    if (!offline) return;
    banner.textContent = problem ? CONNECTION_MESSAGES[problem] : "Reconnecting to the Quire host...";
    banner.dataset.problem = problem ?? "reconnecting";
    banner.hidden = false;
  }, 1500);
}

async function refreshTasks(): Promise<void> {
  try {
    const query = taskFilter === "mine" ? `?owner=${encodeURIComponent(myHandle())}` : taskFilter === "review" ? "?state=review" : "";
    tasks = (await api<{ tasks: VaultTask[] }>(`/api/tasks${query}`)).tasks;
  } catch { tasks = []; }
  renderTeam();
}

async function refreshActivity(): Promise<void> {
  try {
    const scope = activityScope === "doc" && current ? `&doc=${encodeURIComponent(current)}` : "";
    activity = (await api<{ events: ActivityEvent[] }>(`/api/activity?limit=30${scope}`)).events;
  } catch { activity = []; }
  renderTeam();
}

async function changeTask(task: VaultTask, change: { state?: VaultTask["state"]; due?: string | null }): Promise<void> {
  if (!me.chosen && !(await chooseName("Choose the name your teammates will see next to this change."))) {
    await refreshTasks();
    return;
  }
  const res = await fetch(withShare("/api/tasks"), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: task.path, line: task.line, source: task.source, ...change, actor: { id: me.id, name: me.name, color: me.color } }),
  }).catch(() => null);
  const result = (await res?.json().catch(() => null)) as { error?: string; state?: string } | null;
  if (!res?.ok) toast(result?.error ?? "Could not update the task.", true);
  else if (change.state === "done" && result?.state === "review") {
    toast(`Sent to ${task.reviewers.map((name) => `@${name}`).join(", ")} to check. It is done once they tick it.`);
  }
  await refreshTasks();
}

function taskMenu(task: VaultTask, anchor: HTMLElement): void {
  openMenu(anchor, (panel) => {
    const date = document.createElement("input");
    date.type = "date";
    date.value = task.due ?? "";
    date.setAttribute("aria-label", "Due date");
    // A date being typed passes through valid ones on the way, so it waits to be set.
    const set = document.createElement("button");
    set.className = "ghost-sm";
    set.textContent = "Set";
    set.onclick = () => { if (date.value) { closeMenu(); void changeTask(task, { due: date.value }); } };
    const pick = document.createElement("span");
    pick.className = "task-date";
    pick.append(date, set);
    panel.append(heading("Due date"), row("Date", pick));
    if (task.due) panel.append(menuItem("Remove the date", "", () => void changeTask(task, { due: null })));
    panel.append(document.createElement("hr"), heading("Review"));
    if (task.state === "review") {
      panel.append(
        menuItem("Approve and complete", "", () => void changeTask(task, { state: "done" })),
        menuItem("Send back", "needs more work", () => void changeTask(task, { state: "open" })),
      );
    } else panel.append(menuItem("Ready for review", "", () => void changeTask(task, { state: "review" })));
    if (task.reviewers.length === 0) panel.append(hint("Add review:@name to the task to say who checks it."));
  });
}

const openTask = (task: VaultTask): Promise<void> => openLine(task.path, task.line);

async function openLine(path: string, at: number): Promise<void> {
  if (current !== path) await open(path);
  if (!view) return;
  const line = Math.min(at, view.state.doc.lines);
  const { from, to } = view.state.doc.line(line);
  view.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: true });
  view.focus();
}

function renderTeam(): void {
  const canEdit = shareRole !== "view" && shareRole !== "comment";
  const open_ = tasks.filter((task) => !task.done);
  $("#task-count").textContent = String(open_.length);
  $("#task-filter").replaceChildren(segmented(
    [{ value: "all", label: "All" }, { value: "mine", label: `@${myHandle()}` }, { value: "review", label: "To review" }], taskFilter,
    (value) => { taskFilter = value; void refreshTasks(); },
  ));
  $("#tasks").replaceChildren(...renderTasks(open_, {
    canEdit,
    onOpen: (task) => void openTask(task),
    onToggle: (task, done) => void changeTask(task, { state: done ? "done" : "open" }),
    onMore: taskMenu,
    empty: taskFilter === "review"
      ? "Nothing is waiting for review. Add review:@name to a task, and it comes here when the work is ready."
      : taskFilter === "mine"
      ? `Nothing assigned to @${myHandle()}. Tasks are Markdown checkboxes; add @${myHandle()} to one to claim it.`
      : "No open tasks. Write - [ ] in any document to add one, and @name to assign it.",
  }));
  $("#activity-filter").replaceChildren(segmented(
    [{ value: "doc", label: "This document" }, { value: "vault", label: "Everything" }], activityScope,
    (value) => { activityScope = value; void refreshActivity(); },
  ));
  $("#activity").replaceChildren(...renderActivity(activity, (path) => void open(path), "Nothing recorded yet."));
}

/** Ask for a display name. Returns false if the person cancelled. */
function chooseName(reason = "This is the name others see beside your edits and comments. Quire does not verify it."): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.id = "name-dialog";
    const title = document.createElement("h2");
    title.textContent = "Your name";
    const detail = document.createElement("p");
    detail.textContent = reason;
    const input = document.createElement("input");
    input.type = "text";
    input.maxLength = 40;
    input.value = me.chosen ? me.name : "";
    input.setAttribute("aria-label", "Your name");
    const form = document.createElement("form");
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    cancel.onclick = () => dialog.close();
    const save = document.createElement("button");
    save.type = "submit";
    save.textContent = "Save";
    let saved = false;
    form.onsubmit = (event) => {
      event.preventDefault();
      const name = validName(input.value);
      if (!name) {
        input.setCustomValidity("Use 1 to 40 characters, without line breaks, |, ` or angle brackets.");
        input.reportValidity();
        return;
      }
      me.name = name;
      me.chosen = true;
      saveIdentity(me);
      applyIdentity();
      saved = true;
      dialog.close();
    };
    input.oninput = () => input.setCustomValidity("");
    form.append(cancel, save);
    dialog.onclose = () => { dialog.remove(); resolve(saved); };
    dialog.append(title, detail, input, form);
    document.body.append(dialog);
    dialog.showModal();
    input.focus();
  });
}

function applyIdentity(): void {
  $("#me-btn").textContent = me.chosen ? `You: ${me.name}` : "Set your name";
  $("#me-btn").classList.toggle("unset", !me.chosen);
  if (doc && ytext && provider) {
    if (shareRole !== "view") registerLocalAuthor(doc, me.id, me.name, me.color);
    configureSuggesting(ytext, { id: me.id, name: me.name, color: me.color, kind: "human" });
    provider.awareness.setLocalStateField("user", { id: me.id, name: me.name, color: me.color, kind: me.kind });
  }
  renderPresence();
  if (taskFilter === "mine") void refreshTasks();
  else renderTeam();
}

let revertHistory: RevertSummary[] = [];
/** Stays on screen until dismissed: an unknown outcome outlives any toast. */
let revertNotice: RevertNotice | null = null;
let revertRefresh = 0;
const UNCONFIRMED_REVERT =
  "The outcome could not be confirmed. Check the document and the history below before retrying.";

async function refreshReverts(path: string): Promise<void> {
  const attempt = ++revertRefresh;
  try {
    const result = await api<{ reverts: RevertSummary[] }>(`/api/reverts?doc=${encodeURIComponent(path)}`);
    if (current !== path || attempt !== revertRefresh) return;
    revertHistory = result.reverts;
    renderRail();
  } catch {
    // Keep what is showing. A failed refresh says nothing about the history itself, and
    // blanking it would hide Restore at the moment the connection is already in doubt.
  }
}

function confirmRevert(action: "revert" | "restore", agentName: string): Promise<string | null> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.id = "revert-dialog";
    const title = document.createElement("h2");
    title.textContent = action === "revert" ? `Revert ${agentName}'s applied edits?` : `Restore ${agentName}'s edits?`;
    const detail = document.createElement("p");
    detail.textContent = action === "revert"
      ? "This removes surviving text inserted by this agent. Other edits and pending suggestions stay in place. You can restore this action later."
      : "This puts the removed text back near its original position. Later edits stay in place.";
    const label = document.createElement("label");
    label.textContent = "Your name (self-reported for the activity record)";
    const input = document.createElement("input");
    input.type = "text";
    input.required = true;
    input.minLength = 2;
    input.maxLength = 80;
    input.value = me.chosen ? me.name : "";
    label.append(input);
    const form = document.createElement("form");
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    cancel.onclick = () => dialog.close();
    const submit = document.createElement("button");
    submit.type = "submit";
    submit.textContent = action === "revert" ? "Revert edits" : "Restore edits";
    form.append(cancel, submit);
    form.onsubmit = (event) => {
      event.preventDefault();
      const actor = input.value.trim();
      if (actor.length < 2 || /[\r\n|`\x00-\x1f]/.test(actor)) {
        input.setCustomValidity("Enter a name without control characters or | and `");
        input.reportValidity();
        return;
      }
      resolve(actor);
      dialog.close();
    };
    input.oninput = () => input.setCustomValidity("");
    dialog.onclose = () => { resolve(null); dialog.remove(); };
    dialog.append(title, detail, label, form);
    document.body.append(dialog);
    dialog.showModal();
    input.focus();
  });
}

async function changeAgentEdits(action: "revert" | "restore", agentName: string, field: { agentId: string } | { id: string }): Promise<void> {
  const path = current;
  if (!path || shareRole === "view" || shareRole === "comment") return;
  const actor = await confirmRevert(action, agentName);
  if (!actor || current !== path) return;
  // Names this one decision, so that sending it again can only finish it. (`randomUUID` is missing
  // on plain-HTTP addresses, which teammates on a private network use.)
  const request = [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  await sendAgentEdits(path, { action, doc: path, actor, request, ...field });
}

async function sendAgentEdits(path: string, body: { action: "revert" | "restore" } & Record<string, string>): Promise<void> {
  if (current !== path) return;
  revertNotice = null;
  renderRail();
  let notice: RevertNotice | null = { text: UNCONFIRMED_REVERT };
  try {
    const response = await fetch(withShare("/api/reverts"), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    // A tunnel or proxy answers with HTML when the host is away, so the body may not be JSON.
    const result = await response.json().catch(() => null) as { applied?: boolean; saved?: boolean; error?: string } | null;
    if (response.ok && result) {
      notice = null;
      toast(body.action === "revert" ? "Agent edits reverted. Restore is available below." : "Agent edits restored.");
    } else if (response.status < 500) {
      // A plain refusal: nothing changed, so there is nothing to investigate.
      notice = null;
      toast(result?.error ?? "Could not update agent edits", true);
    } else if (result?.error) {
      notice = { text: result.error };
      if (result.applied && result.saved === false) notice.retry = () => void sendAgentEdits(path, body);
    }
  } catch {
    // The request may have reached the server before the connection dropped.
  }
  if (current !== path) return;
  revertNotice = notice;
  // Even after a failure: the edit may have landed, and Restore is how a person recovers.
  await refreshReverts(path);
  renderRail();
}
const backlinksEl = $("#backlinks");
const backlinksPanel = $("#backlinks-panel");
const searchEl = $<HTMLInputElement>("#search");
const commentBtn = $<HTMLButtonElement>("#comment-btn");
const attrBtn = $<HTMLButtonElement>("#attr-btn");
const snapshotBtn = $<HTMLButtonElement>("#snapshot-btn");
const sugCount = $("#sug-count");
const suggestBtn = $<HTMLButtonElement>("#suggest-btn");
const shareBtn = $<HTMLButtonElement>("#share-btn");
const exportBtn = $<HTMLButtonElement>("#export-btn");
const displayBtn = $<HTMLButtonElement>("#display-btn");
const insightBtn = $<HTMLButtonElement>("#insight-btn");
const replayBar = $("#replay-bar");
const replayRange = $<HTMLInputElement>("#replay-range");
const replayLabel = $("#replay-label");
const splitEl = $("#split");
const modeVaultBtn = $<HTMLButtonElement>("#mode-vault");
const modeDiscoverBtn = $<HTMLButtonElement>("#mode-discover");
const categoriesEl = $("#categories");
const galleryEl = $("#gallery");
const discoverEl = $("#discover");
const discoverNoteEl = $("#discover-note");
const cmtCount = $("#cmt-count");

let view: EditorView | null = null;
let provider: SyncProvider | null = null;
let persistence: IndexeddbPersistence | null = null;
let doc: Y.Doc | null = null;
let ytext: Y.Text | null = null;
let comments: CommentStore | null = null;
let current: string | null = null;
let allFiles: string[] = [];
let links: { backlinks: Record<string, string[]> } = { backlinks: {} };
/** Server lineage. Local offline state is scoped to it -- see openPersistence. */
let epoch = "";
let gitAvailable = false;
let registry: Registry = { available: false, categories: [], entries: [] };
let mode: "vault" | "discover" = "vault";
let activeCategory: string | null = null;
let githubSearchOn = false;
let display: DisplaySettings = loadSettings();
let execEnabled = false;
let historyEnabled = false;
/** Set when this session was opened through a share link that limits what we may do. */
let shareRole: "view" | "comment" | "edit" | null = null;
let peer: PeerHandle | null = null;
const driftByPath = new Map<string, string>();
let replayFrames: Array<{ at: number; byAuthor: Record<string, number>; totalChars: number }> = [];

/**
 * Offline state is namespaced by server epoch.
 *
 * Persisting a document and then merging it into a *restarted* server would recreate the
 * duplication bug the epoch exists to prevent: the new process re-seeds from disk with a
 * fresh clientID, and Yjs would concatenate rather than recognise the identical text. So
 * stores from other epochs are discarded at boot, and unsynced offline edits from a
 * previous server lifetime are dropped rather than doubled.
 */
async function purgeStaleOfflineStores(): Promise<void> {
  try {
    const dbs = await indexedDB.databases?.();
    for (const db of dbs ?? []) {
      if (db.name?.startsWith("quire:") && !db.name.startsWith(`quire:${epoch}:`)) {
        indexedDB.deleteDatabase(db.name);
      }
    }
  } catch {
    // Firefox lacks indexedDB.databases(); stale stores are simply never reused.
  }
}

let offline = false;
let statusKey = "connecting";
const agentSetup = wireAgentSetup($<HTMLButtonElement>("#connect-agent"), () => ({
  path: current,
  connected: statusKey === "live",
  person: me.chosen ? me.name : null,
  agents: [...(provider?.awareness.getStates().values() ?? [])]
    .filter((state) => state.user?.kind === "agent")
    .map((state) => ({ name: String(state.user.name), mcpRead: state.mcpRead === true })),
}));

/** Fetch JSON, surfacing server trouble in the status pill instead of throwing into the void. */
async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(withShare(path), init);
  if (!res.ok) throw new Error(`${path} responded ${res.status}`);
  return (await res.json()) as T;
}

function setStatus(text: string, live: boolean): void {
  statusKey = text;
  statusTextEl.textContent = t(text);
  statusEl.classList.toggle("live", live);
  agentSetup.refresh();
}

// ---------------------------------------------------------------- sidebar

const expandedFolders = new Set<string>();
let searchGeneration = 0;

function renderFiles(files: string[], hits?: Map<string, string>): void {
  const renderFile = (path: string, label: string): HTMLButtonElement => {
    const button = document.createElement("button");
    button.title = path;
    button.dataset.path = path;
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = label;
    button.append(name);
    if (hits?.has(path)) {
      const hit = document.createElement("em");
      hit.textContent = hits.get(path)!;
      button.append(hit);
    }
    const drift = driftByPath.get(path);
    if (drift && drift !== "current") {
      const pill = document.createElement("span");
      pill.className = "drift-pill";
      pill.textContent = drift === "upstream-changed" ? "update" : drift === "diverged" ? "diverged" : "edited";
      pill.title = "Installed from Discover; upstream has moved on";
      name.append(pill);
    }
    if (path === current) button.setAttribute("aria-current", "true");
    button.onclick = () => void open(path);
    return button;
  };
  const renderNode = (node: FileNode): HTMLElement => {
    if (!node.children) return renderFile(node.path, node.name);
    const folder = document.createElement("details");
    folder.className = "file-folder";
    folder.open = expandedFolders.has(node.path);
    const summary = document.createElement("summary");
    summary.textContent = node.name;
    summary.title = node.path;
    const children = document.createElement("div");
    children.className = "folder-children";
    children.append(...node.children.map(renderNode));
    folder.append(summary, children);
    folder.ontoggle = () => {
      if (!folder.isConnected) return;
      if (folder.open) expandedFolders.add(node.path);
      else expandedFolders.delete(node.path);
    };
    return folder;
  };
  filesEl.replaceChildren(...(hits
    ? files.map((path) => renderFile(path, path))
    : fileTree(files).map(renderNode)));
  if (!files.length) {
    const empty = document.createElement("p");
    empty.className = "empty-note";
    empty.textContent = t(hits ? "No matching documents." : "No Markdown files.");
    filesEl.append(empty);
  }
  paintFilePresence();
}

// ---------------------------------------------------------------- outline

let outline: Heading[] = [];
let outlineTimer: number | undefined;

/** Long documents get a list of their headings; short ones do not need one. */
function renderOutline(): void {
  outline = ytext ? headings(ytext.toString()) : [];
  const panel = $("#outline-panel");
  panel.hidden = outline.length < 3 || mode === "discover";
  const nav = $("#outline");
  nav.replaceChildren(...outline.map((heading, index) => {
    const item = document.createElement("button");
    item.className = "outline-item";
    item.style.paddingLeft = `${(heading.level - Math.min(...outline.map((h) => h.level))) * 12 + 4}px`;
    item.textContent = heading.text;
    item.onclick = () => goToHeading(index);
    return item;
  }));
  markOutline();
}

function markOutline(): void {
  if (!view) return;
  const here = sectionAt(outline, view.state.selection.main.head);
  $("#outline").querySelectorAll<HTMLElement>(".outline-item").forEach((item, i) => {
    if (i === here) item.setAttribute("aria-current", "location");
    else item.removeAttribute("aria-current");
  });
}

function goToHeading(index: number): void {
  const heading = outline[index];
  if (!heading || !view) return;
  const at = Math.min(heading.from, view.state.doc.length);
  view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: "start", yMargin: 24 }) });
  // The preview renders the same headings in the same order.
  previewEl.querySelectorAll("h1, h2, h3, h4, h5, h6")[index]?.scrollIntoView({ block: "start" });
  markOutline();
}

// ---------------------------------------------------------------- agent instruction files

interface InstructionFinding { path: string; problem: string; message: string; line?: number; examples?: string[] }
let instructionsTimer: number | undefined;

/** On AGENTS.md or CLAUDE.md, say when the files disagree or one never reaches the agent. */
async function checkInstructionFiles(): Promise<void> {
  const banner = $("#instructions-banner");
  const path = current;
  if (!path || !/(^|\/)(AGENTS|CLAUDE|CLAUDE\.local|GEMINI)\.md$/.test(path)) { banner.hidden = true; return; }
  const { findings } = await api<{ findings: InstructionFinding[] }>("/api/instructions").catch(() => ({ findings: [] as InstructionFinding[] }));
  if (current !== path) return;
  const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
  const here = findings.filter((f) => f.path === path || (f.path === `${folder}CLAUDE.md` && path === `${folder}AGENTS.md`));
  banner.hidden = here.length === 0;
  $("#instructions-text").replaceChildren(...here.map((finding) => {
    const p = document.createElement("p");
    p.textContent = finding.message;
    if (finding.examples?.length) {
      const list = document.createElement("ul");
      for (const example of finding.examples) list.append(Object.assign(document.createElement("li"), { textContent: example }));
      p.append(list);
    }
    return p;
  }));
  const fix = here.find((f) => f.problem === "not-imported");
  const button = $("#instructions-fix") as HTMLButtonElement;
  button.hidden = !fix || !mayEdit();
  button.dataset.path = fix?.path ?? "";
}

$("#instructions-fix").onclick = () => void (async () => {
  const target = ($("#instructions-fix") as HTMLButtonElement).dataset.path;
  if (!target) return;
  if (current !== target) await open(target);
  // Edit only once the document has arrived, or the insert lands in an empty copy.
  await provider?.synced;
  if (!view || !ytext || current !== target) return;
  if (/^\s*@AGENTS\.md\s*$/m.test(ytext.toString())) return;
  // Through the editor, so it is this person's edit like any other: attributed and undoable.
  view.dispatch({ changes: { from: 0, insert: "@AGENTS.md\n\n" } });
  toast(`${target} now imports AGENTS.md. Move any rules that are only here into AGENTS.md, so there is one list.`);
  window.setTimeout(() => void checkInstructionFiles(), 600);
})();

function renderBacklinks(): void {
  const incoming = current ? (links.backlinks[current] ?? []) : [];
  backlinksPanel.dataset.empty = String(incoming.length === 0);
  backlinksPanel.hidden = incoming.length === 0 || mode === "discover";
  backlinksEl.replaceChildren(
    ...incoming.map((path) => {
      const a = document.createElement("button");
      a.className = "link";
      a.textContent = path;
      a.onclick = () => void open(path);
      return a;
    }),
  );
}

let searchTimer: number | undefined;
async function refreshFileSearch(): Promise<void> {
  const generation = ++searchGeneration;
  const q = searchEl.value.trim();
  if (!q) return renderFiles(allFiles);
  // Filename results do not depend on full-text search succeeding or returning quickly.
  renderFiles(matchingFiles(allFiles, q, []), new Map());
  const { results } = await api<{ results: Array<{ path: string; line: number; text: string }> }>(
    `/api/search?q=${encodeURIComponent(q)}`,
  ).catch(() => ({ results: [] }));
  if (generation !== searchGeneration || q !== searchEl.value.trim() || mode !== "vault") return;
  const hits = new Map<string, string>();
  for (const r of results) if (!hits.has(r.path)) hits.set(r.path, r.text.trim().slice(0, 80));
  renderFiles(matchingFiles(allFiles, q, [...hits.keys()]), hits);
}

searchEl.oninput = () => {
  searchGeneration++;
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => {
    if (mode === "discover") return paintGallery();
    void refreshFileSearch();
  }, 160);
};

// ---------------------------------------------------------------- discover

function toast(message: string, bad = false): void {
  document.querySelector(".toast")?.remove();
  const el = document.createElement("div");
  el.className = bad ? "toast bad" : "toast";
  el.textContent = message;
  document.body.append(el);
  setTimeout(() => el.remove(), bad ? 6000 : 3600);
}

function renderCategories(): void {
  const all = document.createElement("button");
  all.textContent = "Everything";
  const count = document.createElement("small");
  count.textContent = `${registry.entries.length} documents`;
  all.append(count);
  if (activeCategory === null) all.setAttribute("aria-current", "true");
  all.onclick = () => { activeCategory = null; renderCategories(); paintGallery(); };

  const githubCat = document.createElement("button");
  githubCat.textContent = "Search GitHub";
  const githubBlurb = document.createElement("small");
  githubBlurb.textContent = "Everything the index does not cover";
  githubCat.append(githubBlurb);
  if (activeCategory === "github") githubCat.setAttribute("aria-current", "true");
  githubCat.onclick = () => {
    activeCategory = "github";
    renderCategories();
    searchEl.focus();
    paintGallery();
  };

  categoriesEl.replaceChildren(
    all,
    ...(githubSearchOn ? [githubCat] : []),
    ...registry.categories.map((cat) => {
      const button = document.createElement("button");
      button.textContent = cat.label;
      const blurb = document.createElement("small");
      blurb.textContent = cat.blurb;
      button.append(blurb);
      if (activeCategory === cat.id) button.setAttribute("aria-current", "true");
      button.onclick = () => { activeCategory = cat.id; renderCategories(); paintGallery(); };
      return button;
    }),
  );
}

interface GithubHit {
  id: string; title: string; byline: string; description: string;
  repo: string; branch: string; stars: number; license: string; updated: string; source: string;
}

/**
 * Live GitHub search, for everything the curated index does not cover.
 * Repository search works without a token, so this needs no account.
 */
async function searchGithubAndRender(query: string): Promise<void> {
  galleryEl.replaceChildren(Object.assign(document.createElement("p"), {
    className: "empty-note",
    textContent: `Searching GitHub for "${query}"…`,
  }));
  try {
    const res = await fetch(withShare(`/api/discover/search?q=${encodeURIComponent(query)}`));
    const body = (await res.json()) as { hits?: GithubHit[]; error?: string };
    if (body.error) throw new Error(body.error);
    const hits = body.hits ?? [];
    if (hits.length === 0) {
      galleryEl.replaceChildren(Object.assign(document.createElement("p"), {
        className: "empty-note",
        textContent: "No repositories matched. Try broader words.",
      }));
      return;
    }
    renderGallery(
      galleryEl,
      { available: true, categories: [], entries: hits.map((h) => ({ ...h, category: "github", installAs: "" })) },
      { category: null, query: "" },
      {
        installed: () => false,
        onPreview: (entry) => void browseRepo(entry as unknown as GithubHit),
        onInstall: (entry) => void browseRepo(entry as unknown as GithubHit),
      },
    );
  } catch (error) {
    galleryEl.replaceChildren(Object.assign(document.createElement("p"), {
      className: "empty-note",
      textContent: (error as Error).message,
    }));
  }
}

/** A repository is not a document, so pick which Markdown file to bring across. */
async function browseRepo(hit: GithubHit): Promise<void> {
  toast(`Listing Markdown in ${hit.repo}…`);
  try {
    const res = await fetch(
      withShare(`/api/discover/files?repo=${encodeURIComponent(hit.repo)}&branch=${encodeURIComponent(hit.branch)}`),
    );
    const body = (await res.json()) as { files?: Array<{ path: string; size: number }>; error?: string };
    if (body.error) throw new Error(body.error);
    const files = body.files ?? [];
    closeMenu();
    if (files.length === 0) return toast("No Markdown files at that repository's root.", true);

    openMenu(galleryEl, (panel) => {
      panel.append(heading(hit.repo));
      for (const file of files.slice(0, 14)) {
        panel.append(menuItem(file.path, `${Math.max(1, Math.round(file.size / 1024))} KB`, async () => {
          try {
            const params = new URLSearchParams({ repo: hit.repo, branch: hit.branch, path: file.path });
            const result = await api<{ path?: string; error?: string }>(
              `/api/discover/install?${params}`, { method: "POST" },
            );
            if (!result.path) throw new Error(result.error ?? "Install failed");
            toast(`Saved to ${result.path}`);
            setMode("vault");
            await open(result.path);
          } catch (error) {
            toast((error as Error).message, true);
          }
        }));
      }
      panel.append(hint("Files come straight from the repository. Quire records where each one came from."));
    });
  } catch (error) {
    toast((error as Error).message, true);
  }
}

function paintGallery(): void {
  const query = searchEl.value.trim();
  if (query.length >= 3 && githubSearchOn && activeCategory === "github") {
    void searchGithubAndRender(query);
    return;
  }
  renderGallery(galleryEl, registry, { category: activeCategory, query: searchEl.value }, {
    installed: (entry) => allFiles.includes(entry.installAs),
    onPreview: (entry) => void previewEntry(entry),
    onInstall: (entry) => void installEntry(entry),
  });
}

/** Read a registry document before committing to it. Fetched by the server, not the page. */
async function previewEntry(entry: RegistryEntry): Promise<void> {
  toast(`Fetching ${entry.title} from ${entry.repo}…`);
  try {
    const { content, error } = await api<{ content?: string; error?: string }>(
      `/api/registry/preview?id=${encodeURIComponent(entry.id)}`,
    );
    if (!content) throw new Error(error ?? "No content returned");
    document.querySelector(".toast")?.remove();
    setMode("vault");
    pathEl.textContent = `${entry.repo} · preview (not saved)`;
    view?.destroy();
    view = null;
    await renderPreview(previewEl, content.slice(0, 200_000), {
      resolveLink: () => null,
      onNavigate: () => {},
    });
    editorEl.replaceChildren(
      Object.assign(document.createElement("pre"), {
        className: "preview-source",
        textContent: content.slice(0, 200_000),
      }),
    );
  } catch (error) {
    toast((error as Error).message, true);
  }
}

async function installEntry(entry: RegistryEntry): Promise<void> {
  toast(`Adding ${entry.title}…`);
  try {
    const result = await api<{ path?: string; error?: string }>(
      `/api/registry/install?id=${encodeURIComponent(entry.id)}`,
      { method: "POST" },
    );
    if (!result.path) throw new Error(result.error ?? "Install failed");
    toast(`Saved to ${result.path}`);
    paintGallery();
    setMode("vault");
    await open(result.path);
  } catch (error) {
    toast((error as Error).message, true);
  }
}

function setMode(next: "vault" | "discover"): void {
  searchGeneration++;
  mode = next;
  document.body.classList.toggle("discovering", next === "discover");
  discoverEl.hidden = next !== "discover";
  filesEl.hidden = next === "discover";
  categoriesEl.hidden = next !== "discover";
  backlinksPanel.hidden = next === "discover" || backlinksPanel.dataset.empty === "true";
  modeVaultBtn.setAttribute("aria-selected", String(next === "vault"));
  modeDiscoverBtn.setAttribute("aria-selected", String(next === "discover"));
  searchEl.placeholder = next === "discover" ? "Search Discover" : "Search the vault";
  if (next === "discover") {
    paintGallery();
    setCompactPanel("document");
  } else void refreshFileSearch();
}

modeVaultBtn.onclick = () => setMode("vault");
modeDiscoverBtn.onclick = () => {
  if (!registry.available) return toast("Discover is disabled (started with --no-discover).", true);
  setMode("discover");
};


// ---------------------------------------------------------------- insight panel

interface ProvenanceSummary {
  totalChars: number;
  byAuthor: Array<{ authorId: string; name: string; kind: string; chars: number; share: number }>;
  humanShare: number;
  agentShare: number;
  unattributedShare: number;
}

const pct = (n: number): string => `${(n * 100).toFixed(n >= 0.995 || n === 0 ? 0 : 1)}%`;

/**
 * Provenance, read from marks laid down at write time.
 *
 * Every other tool answering "did a person write this?" is guessing from the prose.
 * Quire watched it being written, so this is a record rather than an estimate.
 */
function renderProvenance(panel: HTMLElement, summary: ProvenanceSummary): void {
  if (summary.totalChars === 0) {
    panel.append(hint("Nothing written yet."));
    return;
  }
  const headline = document.createElement("p");
  headline.className = "prov-headline";
  headline.innerHTML =
    `<strong>${pct(summary.humanShare)}</strong> human · ` +
    `<strong>${pct(summary.agentShare)}</strong> agent` +
    (summary.unattributedShare > 0 ? ` · ${pct(summary.unattributedShare)} unattributed` : "");
  panel.append(headline);

  const bar = document.createElement("div");
  bar.className = "prov-bar";
  for (const author of summary.byAuthor) {
    const seg = document.createElement("span");
    seg.style.width = `${author.share * 100}%`;
    seg.style.background = colourFor(author);
    seg.title = `${author.name} — ${pct(author.share)}`;
    bar.append(seg);
  }
  panel.append(bar);

  for (const author of summary.byAuthor) {
    const row_ = document.createElement("div");
    row_.className = "prov-row";
    const swatch = document.createElement("span");
    swatch.className = "swatch";
    swatch.style.background = colourFor(author);
    const name = document.createElement("span");
    name.textContent = author.name;
    const share = document.createElement("span");
    share.className = "pct";
    share.textContent = pct(author.share);
    row_.append(swatch, name, share);
    panel.append(row_);
  }

  panel.append(hint(
    "Counted from marks written at the time, not inferred from the text. Text that predates " +
    "Quire is reported as unattributed rather than credited to anyone.",
  ));
}

const colourFor = (author: { authorId: string; kind: string }): string =>
  safeColor(authorRegistry.get(author.authorId)?.color,
    author.kind === "agent" ? "var(--gold)" : author.kind === "human" ? "var(--iris)" : "var(--muted)");

async function startReplay(): Promise<void> {
  if (!current) return;
  toast("Building replay…");
  try {
    const { frames } = await api<{ frames: typeof replayFrames }>(
      `/api/replay?doc=${encodeURIComponent(current)}&frames=60`,
    );
    if (frames.length < 2) return toast("Not enough history to replay this document yet.", true);
    replayFrames = frames;
    document.querySelector(".toast")?.remove();
    replayBar.hidden = false;
    document.body.classList.add("replaying");
    replayRange.max = String(frames.length - 1);
    replayRange.value = String(frames.length - 1);
    void showFrame(frames.length - 1);
  } catch (error) {
    toast((error as Error).message, true);
  }
}

let frameToken = 0;

/**
 * Show one replay position.
 *
 * Text is fetched per frame rather than shipped up front: a 160-frame replay of a large
 * document would otherwise carry the whole document 160 times over. A token guards
 * against a slow response for an earlier position landing after a later one.
 */
async function showFrame(index: number): Promise<void> {
  const frame = replayFrames[index];
  if (!frame || !current) return;
  replayLabel.textContent = `${pct(frame.at)} · ${frame.totalChars} chars`;

  const token = ++frameToken;
  try {
    const { text } = await api<{ text: string }>(
      `/api/replay/frame?doc=${encodeURIComponent(current)}&at=${frame.at}`,
    );
    if (token !== frameToken) return;
    await renderPreview(previewEl, text, { resolveLink: () => null, onNavigate: () => {} });
  } catch {
    if (token === frameToken) replayLabel.textContent = "could not load that moment";
  }
}

replayRange.oninput = () => void showFrame(Number(replayRange.value));
$<HTMLButtonElement>("#replay-close").onclick = () => {
  replayBar.hidden = true;
  document.body.classList.remove("replaying");
  replayFrames = [];
  void paintPreview();
};

/** Like api(), but says what the host said when it refuses. */
async function ask<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(withShare(path), body === undefined ? undefined : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }).catch(() => null);
  const result = (await res?.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res?.ok || !result) throw new Error(result?.error ?? "Could not reach the Quire host.");
  return result;
}

function showVersions(): void {
  const path = current;
  if (!path) return;
  const query = `/api/versions?doc=${encodeURIComponent(path)}`;
  openVersions(path, {
    list: async () => (await ask<{ versions: VersionInfo[] }>(query)).versions,
    read: (id) => ask(`${query}&id=${encodeURIComponent(id)}`),
    save: async () => { await ask("/api/versions", { doc: path, action: "save", actor: await myName() }); },
    restore: async (id) => {
      await ask("/api/versions", { doc: path, action: "restore", id, actor: await myName() });
      toast("Restored. The version you replaced is in the history too.");
    },
  });
}

/** The name to put on something others will see, asking for one if there is none yet. */
async function myName(reason = "Choose the name shown next to this in the activity list."): Promise<string> {
  if (!me.chosen && !(await chooseName(reason))) throw new Error("Set your name to continue.");
  return me.name;
}

const mayEdit = (): boolean => shareRole !== "view" && shareRole !== "comment";

// ---------------------------------------------------------------- reviewing in bulk

async function refreshWaiting(): Promise<void> {
  try {
    waiting = (await api<{ count: number }>("/api/review?count=1")).count;
  } catch { return; }
  const button = $("#review-all");
  button.hidden = waiting === 0 || !mayEdit();
  button.textContent = waiting === 1 ? "Review 1 suggestion" : `Review all ${waiting} suggestions`;
}

$("#review-all").onclick = () => openReview({
  list: () => ask<{ suggestions: PendingSuggestion[]; count: number }>("/api/review"),
  decide: async (action, items) => {
    const actor = await myName();
    const result = await ask<ReviewResult>("/api/review", { action, actor, items: items.map(({ path, id, digest }) => ({ path, id, digest })) });
    if (result.done) toast(`${action === "accept" ? "Accepted" : "Rejected"} ${result.done} suggestion${result.done === 1 ? "" : "s"}.`);
    void refreshWaiting();
    return result;
  },
  open: (path, line) => void openLine(path, line),
});

// ---------------------------------------------------------------- deleted documents

async function refreshDeleted(): Promise<void> {
  const button = $("#deleted-btn");
  if (!mayEdit()) { button.hidden = true; return; }
  const { documents } = await api<{ documents: DeletedDocument[] }>("/api/deleted").catch(() => ({ documents: [] }));
  button.hidden = documents.length === 0;
  button.textContent = `Deleted documents (${documents.length})`;
}

async function recoverDocument(path: string, id?: string): Promise<void> {
  await ask("/api/deleted", { doc: path, action: "recover", actor: await myName(), ...(id ? { id } : {}) });
  toast(`${path} is back.`);
  if (current !== path) await open(path);
}

/** Say so when the file under the open document is gone, rather than let typing go nowhere. */
function noticeDeletion(): void {
  $("#deleted-banner").hidden = current === null || allFiles.includes(current);
  $("#deleted-recover").hidden = !mayEdit();
}

$("#deleted-btn").onclick = () => openDeleted({
  list: async () => (await ask<{ documents: DeletedDocument[] }>("/api/deleted")).documents,
  read: async ({ path, id }) => (await ask<{ content: string }>(`/api/versions?doc=${encodeURIComponent(path)}&id=${encodeURIComponent(id)}`)).content,
  recover: recoverDocument,
  ...(activeShareToken ? {} : { forget: async (path: string) => { await ask("/api/deleted", { doc: path, action: "forget" }); void refreshDeleted(); } }),
});
$("#deleted-recover").onclick = () => {
  if (current) recoverDocument(current).catch((error: Error) => toast(error.message, true));
};

// ---------------------------------------------------------------- backups

interface BackupStatus { enabled: boolean; folder?: string; lastAt?: number | null; error?: string | null }
let backupProblem: string | null = null;

/** A backup that quietly stopped is worse than none, so the owner hears about it once. */
async function checkBackup(): Promise<void> {
  if (activeShareToken) return;
  const status = await api<BackupStatus>("/api/backup").catch(() => null);
  if (!status) return;
  if (status.error && status.error !== backupProblem) toast(`Backups are not working. ${status.error}`, true);
  backupProblem = status.error ?? null;
}

async function backupMenu(slot: HTMLElement): Promise<void> {
  const status = await api<BackupStatus>("/api/backup").catch(() => null);
  if (!status) return;
  slot.append(document.createElement("hr"), heading("Backups"));
  if (!status.enabled) {
    slot.append(hint("Off. To keep copies on another disk or in a synced folder, restart Quire with --backup-dir and that folder."));
    return;
  }
  slot.append(
    menuItem("Back up now", status.lastAt ? `last ${relativeTime(status.lastAt)}` : "", () => void ask<BackupStatus>("/api/backup", {})
      .then((now) => toast(now.error ? `Backup failed. ${now.error}` : "Backed up.", Boolean(now.error)), (error: Error) => toast(error.message, true))),
    hint(status.error ? `Not working: ${status.error}` : `Copies go to ${status.folder}`),
  );
}

insightBtn.onclick = () => {
  openMenu(insightBtn, (panel) => {
    if (shareRole !== "view" && shareRole !== "comment") {
      panel.append(menuItem("Version history", "earlier text", showVersions), document.createElement("hr"));
    }
    panel.append(heading("Provenance"));
    const slot = document.createElement("div");
    panel.append(slot);
    slot.append(hint("Reading…"));

    void (async () => {
      try {
        const { summary, policy, usage, claims } = await api<{ summary: ProvenanceSummary; policy: AgentPolicy; usage: AgentUsage[]; claims: HeldSection[] }>(`/api/provenance?doc=${encodeURIComponent(current ?? "")}`);
        slot.replaceChildren();
        renderProvenance(slot, summary);

        const held = document.createElement("div");
        panel.append(held);
        heldSections(held, claims, activeShareToken ? null : async (section) =>
          (await ask<{ claims: HeldSection[] }>("/api/claims", { path: current, heading: section, action: "release" })).claims, toast);

        panel.append(document.createElement("hr"), heading("Agent leash"));
        const path = current;
        const setPolicy = (params: Record<string, string>) =>
          ask<{ policy: AgentPolicy; usage: AgentUsage[] }>(`/api/policy?${new URLSearchParams({ doc: path ?? "", ...params })}`, {});
        const failed = (error: Error) => toast(error.message, true);
        // Only the owner may change these, so a guest is told what they are instead.
        if (activeShareToken) panel.append(hint(`${t("Agents may")}: ${policy.mode}`));
        else panel.append(row("Agents may", segmented(
          [
            { value: "edit" as const, label: "Edit" },
            { value: "propose" as const, label: "Propose" },
            { value: "read-only" as const, label: "Read" },
          ],
          policy.mode,
          (mode) => {
            void setPolicy({ mode })
              .then(() => toast(`Agents may now ${mode === "read-only" ? "only read" : mode} this document.`), failed);
          },
        )));
        const limits = [3, 10, 25, 0];
        const currentLimit = limits.includes(policy.maxOpenComments) ? policy.maxOpenComments : 10;
        if (!activeShareToken) panel.append(row("Open comments", segmented(
          limits.map((n) => ({ value: String(n) as string, label: n ? String(n) : "Any" })),
          String(currentLimit),
          (value) => {
            void setPolicy({ comments: value })
              .then(() => toast(value === "0" ? "Agents may leave any number of comments here." : `Each agent may have ${value} open comments here at a time.`), failed);
          },
        )));
        if (activeShareToken) {
          panel.append(hint(`${policy.maxInserts} characters added and ${policy.maxDeletes} deleted per agent, ${policy.maxOpenComments ? `${policy.maxOpenComments} open comments per agent` : "no limit on comments"}, locked sections: ${policy.lockedSections.join(", ") || "none"}${policy.onlySections.length ? `, may only change: ${policy.onlySections.join(", ")}` : ""}${policy.keep.length ? `, must keep: ${policy.keep.join(", ")}` : ""}.`));
        } else {
          panel.append(agentLimits({ markdown: ytext?.toString() ?? "", policy, usage, change: setPolicy, report: toast }));
        }
        panel.append(hint(t("The host enforces these limits. Each agent has its own budget here, until Quire restarts or you reset it. Agents can tighten limits, never relax them.")));

        panel.append(document.createElement("hr"));
        if (historyEnabled) {
          panel.append(menuItem("Replay this document", "watch it being written", () => void startReplay()));
        } else {
          panel.append(hint(
            "Replay needs edit history, which is off by default because retaining it makes " +
            "document state grow with every edit rather than with document size. Restart " +
            "with --history to turn it on.",
          ));
        }
      } catch (error) {
        slot.replaceChildren();
        slot.append(hint((error as Error).message));
      }
      if (!activeShareToken) {
        const backups = document.createElement("div");
        panel.append(backups);
        await backupMenu(backups);
      }
    })();
  });
};

// ---------------------------------------------------------------- presence

/** Merge durable author identities from the document into the render registry. */
function syncAuthors(): void {
  if (!doc) return;
  for (const [id, meta] of Object.entries(readAuthors(doc))) authorRegistry.set(id, meta);
}

function renderPresence(): void {
  if (!provider) return;
  agentSetup.refresh();
  syncAuthors();
  const seen = new Map<number, { name: string; color: string; kind?: string }>();
  for (const [clientId, state] of provider.awareness.getStates()) {
    const user = (state as { user?: { id?: string; name: string; color: string; kind?: string } }).user;
    if (!user) continue;
    seen.set(clientId, user);
    authorRegistry.set(`u_${clientId}`, { name: user.name, color: user.color, kind: (user.kind as "human" | "agent") ?? "human" });
    if (user.kind === "agent") {
      authorRegistry.set(user.id ?? `agent-${user.name.toLowerCase().replace(/\W+/g, "-")}`, {
        name: user.name, color: user.color, kind: "agent",
      });
    }
  }
  authorRegistry.set(me.id, { name: me.name, color: me.color, kind: "human" });

  presenceEl.replaceChildren(
    ...[...seen.entries()].map(([clientId, user]) => {
      const self = clientId === doc?.clientID;
      const el = document.createElement(self ? "div" : "button");
      el.className = user.kind === "agent" ? "avatar agent" : "avatar";
      el.style.background = safeColor(user.color);
      el.textContent = user.kind === "agent" ? "AI" : user.name.slice(0, 1);
      const mcpRead = (provider?.awareness.getStates().get(clientId) as { mcpRead?: boolean } | undefined)?.mcpRead === true;
      const label = user.kind === "agent" ? `${user.name} (${t(mcpRead ? "MCP read completed" : "agent")})` : user.name;
      const id = (user as { id?: string }).id;
      if (self) {
        el.title = `${label} (you)`;
      } else if (id) {
        el.title = `${label}. Click to follow.`;
        el.setAttribute("aria-label", `Follow ${user.name}`);
        el.setAttribute("aria-pressed", String(following?.id === id));
        el.onclick = () => (following?.id === id ? stopFollowing() : startFollowing(id, user.name));
      } else {
        el.title = label;
      }
      return el;
    }),
  );
}

// ---------------------------------------------------------------- right rail

let signoffs: SignoffStore | null = null;

function replyBox(threadId: string): HTMLElement {
  const form = document.createElement("form");
  form.className = "reply-box";
  const input = document.createElement("input");
  input.placeholder = "Reply";
  input.setAttribute("aria-label", "Reply to this comment");
  const send = document.createElement("button");
  send.textContent = "Reply";
  form.append(input, send);
  form.onsubmit = (event) => {
    event.preventDefault();
    const body = input.value.trim();
    if (!body || !comments) return;
    comments.reply(threadId, body, me.id, me.name);
    renderRail();
  };
  return form;
}

/** Who approved this document, and whether it still says what they approved. */
function renderSignoffs(): void {
  const slot = $("#signoffs");
  if (!signoffs || !ytext) { slot.replaceChildren(); return; }
  const list = signoffs.list(ytext);
  const mine = list.find((s) => s.authorId === me.id);
  const rows = list.map((s) => {
    const item = document.createElement("div");
    item.className = `signoff ${s.current ? "current" : "stale"}`;
    const text = document.createElement("span");
    text.textContent = s.current
      ? `${s.name} approved this version, ${relativeTime(s.at)}`
      : `${s.name} approved an earlier version, ${relativeTime(s.at)}`;
    item.append(text);
    if (!s.current && s.text !== null) {
      const what = document.createElement("button");
      what.className = "linklike";
      what.textContent = "What changed";
      what.onclick = () => openChanges(`Changed since ${s.name} approved`, `Compared with what ${s.name} approved ${relativeTime(s.at)}:`, s.text!, committedTextOf(ytext!));
      item.append(what);
    }
    return item;
  });
  const actions = document.createElement("div");
  actions.className = "actions";
  if (shareRole !== "view") {
    const approve = document.createElement("button");
    approve.id = "approve-btn";
    approve.textContent = mine?.current ? "Approved by you" : mine ? "Approve this version" : "Approve";
    approve.disabled = Boolean(mine?.current);
    approve.onclick = () => void (async () => {
      if (!me.chosen && !(await chooseName("Choose the name shown on your approval."))) return;
      signoffs!.approve(ytext!, { id: me.id, name: me.name });
      toast("Approved. If the text changes, everyone sees that your approval was for an earlier version.");
    })();
    actions.append(approve);
    if (mine) {
      const withdraw = document.createElement("button");
      withdraw.textContent = "Withdraw";
      withdraw.onclick = () => signoffs!.withdraw(me.id);
      actions.append(withdraw);
    }
  }
  if (list.length === 0) {
    const none = document.createElement("p");
    none.className = "empty-note";
    none.textContent = "Not approved yet. Approving records that this exact text is right; any later change shows.";
    slot.replaceChildren(none, actions);
  } else slot.replaceChildren(...rows, actions);
}

/** Offsets in the committed text, and who wrote each stretch of it. */
function committedAuthors(): Array<{ from: number; to: number; author: string | null }> {
  if (!ytext) return [];
  const out: Array<{ from: number; to: number; author: string | null }> = [];
  let at = 0;
  for (const span of spans(ytext)) {
    if (span.suggestInsert) continue;
    const length = span.to - span.from;
    out.push({ from: at, to: at + length, author: span.author });
    at += length;
  }
  return out;
}

/** Unseen changes in the open document, kept until this person has looked or says so. */
let unseen: { path: string; before: string; at: number } | null = null;

function showSince(path: string): void {
  if (!ytext || current !== path) return;
  const now = committedTextOf(ytext);
  const seen = lastSeen(path);
  unseen = null;
  $("#since-banner").hidden = true;
  if (!seen) { markSeen(path, now); return; }
  if (seen.text === now) return;
  const summary = summarize(seen.text, now);
  const authors = new Set<string>();
  const runs = committedAuthors();
  for (const [from, to] of summary.insertions) {
    for (const run of runs) if (run.from < to && run.to > from && run.author) authors.add(run.author);
  }
  const names = [...authors].map((id) => (id === me.id ? "you" : authorRegistry.get(id)?.name ?? null)).filter((n): n is string => n !== null);
  const by = names.length ? `, by ${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]}` : "";
  unseen = { path, before: seen.text, at: seen.at };
  $("#since-text").textContent = `Since you were last here, ${relativeTime(seen.at)}: ${describeCounts(summary)}${by}.`;
  $("#since-banner").hidden = false;
}

function acknowledgeSince(): void {
  if (unseen && ytext && current === unseen.path) markSeen(unseen.path, committedTextOf(ytext));
  unseen = null;
  $("#since-banner").hidden = true;
}

/** Leaving with changes nobody looked at keeps them for next time. Otherwise this is what they saw. */
function leaveDocument(): void {
  if (!current || !ytext || unseen?.path === current) return;
  markSeen(current, committedTextOf(ytext));
}

$("#since-seen").onclick = acknowledgeSince;
$("#since-show").onclick = () => {
  if (!unseen || !ytext) return;
  openChanges("What changed", `Since you were last here, ${relativeTime(unseen.at)}:`, unseen.before, committedTextOf(ytext), [sheetButton("Mark as seen", acknowledgeSince, "primary")]);
};
window.addEventListener("pagehide", leaveDocument);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") leaveDocument(); });

$("#hand-comments").onclick = () => {
  if (!comments) return;
  const open = comments.list().filter((t) => !t.resolved && !t.assignedTo);
  for (const thread of open) comments.assign(thread.id, ANY_AGENT);
  const prompt = `Work through the open comments assigned to you in Quire${current ? ` on ${current}` : ""}: call list_assignments, then for each one either answer in words with reply_to_comment (set resolve when it is dealt with) or propose new wording with answer_assignment.`;
  void copyToClipboard(prompt).then(
    () => toast(`Handed ${open.length} comment${open.length === 1 ? "" : "s"} to any agent. Instructions for your agent are copied.`),
    () => toast(`Handed ${open.length} comment${open.length === 1 ? "" : "s"} to any agent. Ask your agent to call list_assignments.`),
  );
  renderRail();
};

function renderRail(): void {
  if (!ytext || !view) return;
  syncAuthors();

  const suggestions = listSuggestions(ytext);
  sugCount.textContent = String(suggestions.length);
  sugCount.classList.toggle("hot", suggestions.length > 0);
  if (suggestions.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty-note";
    empty.textContent = t("Nothing awaiting review.");
    suggestionsEl.replaceChildren(empty);
  } else {
    suggestionsEl.replaceChildren(
      ...suggestions.map((s) => {
        const card = document.createElement("div");
        card.className = "card";
        card.style.setProperty("--who", safeColor(s.color));
        const who = document.createElement("div");
        who.className = "who";
        who.append(document.createTextNode(`${s.authorName} ${t("proposes")}`));
        if (s.authorId && authorRegistry.get(s.authorId)?.kind === "agent") {
          const chip = document.createElement("span");
          chip.className = "chip";
          chip.textContent = t("agent");
          who.append(chip);
        }
        card.append(who);
        if (s.removed) {
          const del = document.createElement("del");
          del.textContent = s.removed;
          card.append(del);
        }
        if (s.inserted) {
          const ins = document.createElement("ins");
          ins.textContent = s.inserted;
          card.append(ins);
        }
        const actions = document.createElement("div");
        actions.className = "actions";
        const accept = document.createElement("button");
        accept.textContent = t("Accept");
        accept.className = "primary";
        accept.onclick = () => { acceptSuggestion(ytext!, s.id); renderRail(); };
        const reject = document.createElement("button");
        reject.textContent = t("Reject");
        reject.onclick = () => { rejectSuggestion(ytext!, s.id); renderRail(); };
        actions.append(accept, reject);
        card.append(actions);
        return card;
      }),
    );
  }

  renderSignoffs();
  const threads = comments?.list() ?? [];
  cmtCount.textContent = String(threads.length);
  const mayComment = shareRole !== "view";
  $("#hand-comments").hidden = !mayComment || !threads.some((t) => !t.resolved && !t.assignedTo);
  if (threads.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty-note";
    empty.textContent = t("No comments yet.");
    commentsEl.replaceChildren(empty);
  } else {
    commentsEl.replaceChildren(
      ...threads.map((t) => {
        const card = document.createElement("div");
        card.className = `card${t.resolved ? " resolved" : ""}${t.orphaned ? " orphaned" : ""}`;
        const who = document.createElement("div");
        who.className = "who";
        who.textContent = t.orphaned ? `${t.authorName} · anchor deleted` : t.authorName;
        if (t.assignedTo) {
          const chip = document.createElement("span");
          chip.className = "chip";
          chip.textContent = t.assignedTo === ANY_AGENT ? "for any agent" : `for ${authorRegistry.get(t.assignedTo)?.name ?? "an agent"}`;
          who.append(chip);
        }
        const quote = document.createElement("blockquote");
        quote.textContent = t.quote;
        const body = document.createElement("p");
        body.textContent = t.body;
        card.append(who, quote, body);

        for (const reply of t.replies ?? []) {
          const line = document.createElement("p");
          line.className = "reply";
          line.textContent = `${reply.authorName}: ${reply.body}`;
          card.append(line);
        }

        if (mayComment && !t.resolved) card.append(replyBox(t.id));

        const actions = document.createElement("div");
        actions.className = "actions";
        if (t.range) {
          const go = document.createElement("button");
          go.textContent = translate("Show");
          go.onclick = () => {
            compactPreview = false;
            showCompactDocument();
            scrollTo(view!, t.range!.from, t.range!.to);
          };
          actions.append(go);
        }
        // Assigning a thread to an agent is what closes the loop between review and work:
        // today that round trip means copying context into a chat window by hand.
        const assign = document.createElement("button");
        assign.id = `assign-${t.id}`;
        assign.textContent = translate(t.assignedTo ? "Unassign" : "Assign");
        assign.title = t.assignedTo ? "Take this back from the agent" : "Hand this thread to an agent, which can answer or propose new wording";
        assign.onclick = () => {
          if (t.assignedTo) { comments!.assign(t.id, null); renderRail(); return; }
          openMenu(assign, (panel) => {
            panel.append(heading("Give this to"));
            const pick = (id: string) => () => { comments!.assign(t.id, id); renderRail(); };
            panel.append(menuItem("Any agent", "the first to pick it up", pick(ANY_AGENT)));
            // Agents are also listed under their connection, which no agent would recognise as its own.
            for (const [id, agent] of [...authorRegistry.entries()].filter(([id, a]) => a.kind === "agent" && id.startsWith("agent-"))) {
              panel.append(menuItem(agent.name, "", pick(id)));
            }
            panel.append(hint("Agents see it through list_assignments when you ask them to work through their comments."));
          });
        };
        if (mayComment) actions.append(assign);

        const resolve = document.createElement("button");
        resolve.textContent = translate(t.resolved ? "Reopen" : "Resolve");
        resolve.onclick = () => { comments!.setResolved(t.id, !t.resolved); renderRail(); };
        const del = document.createElement("button");
        del.textContent = translate("Delete");
        del.onclick = () => { comments!.remove(t.id); renderRail(); };
        if (mayComment) actions.append(resolve, del);
        card.append(actions);
        return card;
      }),
    );
  }

  const agents = authorsPresent(ytext)
    .map((id) => ({ id, meta: authorRegistry.get(id) }))
    .filter((a) => a.meta?.kind === "agent");
  agentsSection.hidden = agents.length === 0 && revertHistory.length === 0 && !revertNotice;
  const canChange = shareRole !== "view" && shareRole !== "comment";
  const notice = revertNotice === null ? [] : [(() => {
    const row = document.createElement("div");
    row.className = "revert-notice";
    row.setAttribute("role", "alert");
    const message = document.createElement("span");
    message.textContent = revertNotice.text;
    const dismiss = document.createElement("button");
    dismiss.textContent = "Dismiss";
    dismiss.onclick = () => { revertNotice = null; renderRail(); };
    const buttons = document.createElement("div");
    if (revertNotice.retry) {
      const retry = document.createElement("button");
      retry.textContent = "Try saving again";
      retry.onclick = revertNotice.retry;
      buttons.append(retry);
    }
    buttons.append(dismiss);
    row.append(message, buttons);
    return row;
  })()];
  agentsEl.replaceChildren(
    ...notice,
    ...agents.filter(() => canChange).map(({ id, meta }) => {
      const button = document.createElement("button");
      button.className = "revert";
      button.textContent = getLocale() === "en" ? `Revert ${meta!.name}'s edits` : `${t("Revert edits")}: ${meta!.name}`;
      button.title = "Removes applied insertions only; requires confirmation and can be restored";
      button.onclick = () => void changeAgentEdits("revert", meta!.name, { agentId: id });
      return button;
    }),
    ...revertHistory.map((record) => {
      const row = document.createElement("div");
      row.className = "revert-history";
      const text = document.createElement("span");
      const when = new Date(record.revertedAt).toLocaleString();
      text.textContent = `${record.agentName}: ${record.chars} characters reverted by ${record.revertedBy} (self-reported), ${when}`;
      row.append(text);
      if (record.restoredAt === null && canChange) {
        const restore = document.createElement("button");
        restore.textContent = "Restore";
        restore.title = `Restore ${record.agentName}'s reverted edits`;
        restore.onclick = () => void changeAgentEdits("restore", record.agentName, { id: record.id });
        row.append(restore);
      } else if (record.restoredBy) {
        const restored = document.createElement("span");
        restored.textContent = `Restored by ${record.restoredBy} (self-reported)`;
        row.append(restored);
      }
      return row;
    }),
  );
}

// ---------------------------------------------------------------- document

async function refreshLinks(): Promise<void> {
  if (offline) return;
  links = await api<{ backlinks: Record<string, string[]> }>("/api/links");
  renderBacklinks();
}

/**
 * Offer to run a fenced code block.
 *
 * Only ever on an explicit click, and only when the server was started with --allow-exec.
 * Opening a document must never run anything, or a document installed from Discover could
 * execute itself.
 */
function attachRunButtons(): void {
  if (!execEnabled) return;
  for (const block of previewEl.querySelectorAll<HTMLElement>("pre > code[class*='language-']")) {
    const language = (block.className.match(/language-(\w+)/)?.[1] ?? "").toLowerCase();
    if (!["bash", "sh", "shell", "zsh", "python", "python3", "node", "javascript"].includes(language)) continue;
    const pre = block.parentElement;
    if (!pre || pre.querySelector(".run-block")) continue;

    const run = document.createElement("button");
    run.className = "run-block";
    run.textContent = `Run ${language}`;
    run.onclick = async () => {
      run.disabled = true;
      run.textContent = "Running…";
      try {
        const res = await fetch(withShare("/api/exec"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ language, source: block.textContent ?? "", path: current }),
        });
        const body = (await res.json()) as { markdown?: string; error?: string };
        if (body.error) throw new Error(body.error);
        // Record the output in the document, attributed like any other edit.
        if (ytext && body.markdown) {
          const source = block.textContent ?? "";
          const at = ytext.toString().indexOf(source);
          const insertAt = at === -1 ? ytext.length : at + source.length + 4;
          ytext.doc?.transact(() => ytext!.insert(Math.min(insertAt, ytext!.length), body.markdown!));
        }
        toast("Ran, and recorded the output in the document.");
      } catch (error) {
        toast((error as Error).message, true);
      } finally {
        run.disabled = false;
        run.textContent = `Run ${language}`;
      }
    };
    pre.append(run);
  }
}

const resolveWikiLink = (target: string): string | null => {
  const wanted = target.toLowerCase().replace(/\.md$/, "");
  return (
    allFiles.find((f) => f.toLowerCase() === `${wanted}.md` || f.toLowerCase() === wanted) ??
    allFiles.find((f) => (f.split("/").pop() ?? "").toLowerCase().replace(/\.md$/, "") === wanted) ??
    null
  );
};

async function exportVault(): Promise<void> {
  try {
    const { name, documents } = await ask<{ name: string; documents: Array<{ path: string; text: string }> }>("/api/export");
    const rendered = [];
    for (const doc of documents) {
      const scratch = document.createElement("div");
      await renderPreview(scratch, doc.text, { resolveLink: resolveWikiLink, onNavigate: () => {} });
      rendered.push({ path: doc.path, html: scratch.innerHTML });
    }
    downloadVault(name, rendered);
    toast(`Exported ${documents.length} document${documents.length === 1 ? "" : "s"} as one HTML file.`);
  } catch (error) {
    toast((error as Error).message, true);
  }
}

async function paintPreview(): Promise<void> {
  if (!view || !ytext) return;
  // Render the committed projection, so the preview always matches the file on disk
  // rather than splicing un-accepted suggestions into the prose.
  await renderPreview(previewEl, committedTextOf(ytext), {
    resolveLink: resolveWikiLink,
    onNavigate: (path) => void open(path),
  });
  attachRunButtons();
}

// ---------------------------------------------------------------- new documents

$("#new-doc").onclick = () => void newDocument();

async function newDocument(): Promise<void> {
  const name = el("input");
  name.type = "text";
  name.placeholder = "notes/launch plan";
  name.autocomplete = "off";
  name.spellcheck = false;
  const folder = current?.includes("/") ? current.slice(0, current.lastIndexOf("/") + 1) : "";
  name.value = folder;
  const choices: Template[] = [...BUILT_IN, ...allFiles.filter(isTemplatePath).map((path) => ({ name: templateName(path), body: "", path }))];
  const list = el("div", "", "template-list");
  list.setAttribute("role", "radiogroup");
  list.setAttribute("aria-label", "Start from");
  let chosen = 0;
  const paint = () => list.querySelectorAll<HTMLButtonElement>("button").forEach((b, i) => b.setAttribute("aria-checked", String(i === chosen)));
  choices.forEach((template, i) => {
    const option = sheetButton(template.name, () => { chosen = i; paint(); });
    option.setAttribute("role", "radio");
    if (template.path) option.append(el("small", template.path));
    list.append(option);
  });
  paint();
  const dialog = openDialog("new-doc-dialog", "New document", [
    field("Name", name, "A folder goes before a slash. .md is added for you."),
    el("p", "Start from", "sheet-label"),
    list,
  ]);
  const create = sheetButton("Create", () => void go(), "primary");
  dialog.actions.append(sheetButton("Cancel", dialog.close), create);
  name.focus();
  name.setSelectionRange(name.value.length, name.value.length);
  name.onkeydown = (event) => { if (event.key === "Enter") void go(); };

  async function go(): Promise<void> {
    const path = documentPath(name.value);
    if (!path) { dialog.problem.textContent = "Give it a name. Names cannot start with a dot or contain .. or characters like : * ? \" < > |."; return; }
    if (allFiles.some((f) => f.toLowerCase() === path.toLowerCase())) { dialog.problem.textContent = `${path} already exists.`; return; }
    create.disabled = true;
    try {
      const template = choices[chosen]!;
      // A vault template is read as it is now, so the newest version is the one used.
      const body = template.path ? (await ask<{ documents: Array<{ path: string; text: string }> }>("/api/export")).documents.find((d) => d.path === template.path)?.text ?? "" : template.body;
      dialog.close();
      await open(path, { create: true });
      await provider?.synced;
      if (!view || !ytext || current !== path) return;
      // Typed in by this person, so it is attributed to them and undoable like any edit.
      if (ytext.length === 0) view.dispatch({ changes: { from: 0, insert: fill(body, titleOf(path)) } });
      toast(`Created ${path}.`);
    } catch (error) {
      create.disabled = false;
      dialog.problem.textContent = (error as Error).message;
    }
  }
}

async function open(path: string, options: { create?: boolean } = {}): Promise<void> {
  leaveDocument();
  showCompactDocument();
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) expandedFolders.add(parts.slice(0, i).join("/"));
  view?.destroy();
  provider?.destroy();
  void persistence?.destroy();
  doc?.destroy();

  if (following && !followNavigating) stopFollowing();
  current = path;
  revertHistory = [];
  revertNotice = null;
  void refreshReverts(path);
  if (activityScope === "doc") void refreshActivity();
  conversationPanel.render(null, null);
  void refreshConversation();
  doc = new Y.Doc();
  ytext = doc.getText("content");
  comments = new CommentStore(doc);
  signoffs = new SignoffStore(doc);
  doc.getMap("signoffs").observe(() => renderRail());
  // Revert records live in the CRDT, so a teammate's revert arrives here as it happens. The
  // document changing with no explanation and no way back is the failure this prevents.
  doc.getMap("agentReverts").observe(() => void refreshReverts(path));

  const url = new URL(`/sync?doc=${encodeURIComponent(path)}`, location.href);
  if (activeShareToken) url.searchParams.set("share", activeShareToken);
  // Brings back nothing of a deleted document that had this name.
  if (options.create) url.searchParams.set("create", "1");
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";

  // Local-first: the document is readable and editable from IndexedDB before -- and
  // without -- a server round trip.
  persistence = new IndexeddbPersistence(`quire:${epoch}:${path}`, doc);

  const nextProvider: SyncProvider = new SyncProvider(url.toString(), doc, (connected) => {
    if (provider !== nextProvider) return;
    offline = !connected;
    setStatus(connected ? "live" : "offline", connected);
    explainConnection(connected);
  }, () => carryAcrossRestart(path, nextProvider), (message) => {
    if (provider === nextProvider) void resyncAfterRefusal(path, nextProvider, message);
  });
  // The host restarted with this document's history intact: carry on, under its new name.
  // Offline copies from before the restart must not be reused for other documents.
  nextProvider.onEpoch = (next) => {
    if (provider !== nextProvider || !doc) return;
    epoch = next;
    const previous = persistence;
    persistence = new IndexeddbPersistence(`quire:${epoch}:${path}`, doc);
    void Promise.resolve(previous?.destroy()).then(() => purgeStaleOfflineStores());
    void refreshPresence();
    void refreshTasks();
    void refreshActivity();
  };
  provider = nextProvider;
  void applyCarriedText(path, nextProvider);
  // A view link may not write to the document at all; the host would refuse it, and a
  // refusal makes the page start again from the host's copy.
  if (shareRole !== "view") registerLocalAuthor(doc, me.id, me.name, me.color);
  configureSuggesting(ytext, { id: me.id, name: me.name, color: me.color, kind: "human" });
  nextProvider.awareness.setLocalStateField("user", { id: me.id, name: me.name, color: me.color, kind: me.kind });
  nextProvider.awareness.on("change", () => {
    // A provider being torn down still reports its peers leaving. Acting on that would
    // re-enter open() from inside open(), which is how following once opened sockets
    // until the browser refused to make more.
    if (provider !== nextProvider) return;
    renderPresence(); renderRail(); followTick();
  });
  comments.yarray.observeDeep(renderRail);

  view = new EditorView({
    parent: editorEl,
    state: EditorState.create({
      extensions: [
        lineNumbers(),
        // One history owner for keyboard and native beforeinput undo/redo. The local
        // CodeMirror history would also record incoming document/peer changes.
        keymap.of([...yUndoManagerKeymap, ...defaultKeymap]),
        markdown(),
        quireEditorTheme,
        quireHighlight,
        EditorView.lineWrapping,
        yCollab(ytext, nextProvider.awareness),
        suggestingExtension(),
        // The server enforces this too; the editor reflects it so a reviewer is not
        // typing into text that will be silently discarded.
        EditorState.readOnly.of(shareRole === "view" || shareRole === "comment"),
        attributionTheme,
        attributionExtension(ytext, renderRail),
        EditorView.updateListener.of((u) => {
          // Clicking or typing means this person wants their own view back.
          if (following && u.transactions.some((tr) => tr.isUserEvent("select") || tr.isUserEvent("input") || tr.isUserEvent("delete"))) {
            stopFollowing();
          }
          if (u.docChanged) {
            void paintPreview();
            window.clearTimeout(outlineTimer);
            outlineTimer = window.setTimeout(renderOutline, 250);
            window.clearTimeout(instructionsTimer);
            instructionsTimer = window.setTimeout(() => void checkInstructionFiles(), 1200);
          }
          if (u.selectionSet) markOutline();
          if (u.selectionSet || u.docChanged) {
            const sel = u.state.selection.main;
            commentBtn.disabled = sel.empty;
          }
        }),
      ],
    }),
  });

  // Exposed for automated walkthroughs and end-to-end tests; harmless in normal use.
  (window as unknown as { __quireView?: EditorView }).__quireView = view;

  void nextProvider.synced.then(() => {
    if (provider !== nextProvider) return;
    showSince(path);
    renderOutline();
    void checkInstructionFiles();
  });
  renderOutline();
  pathEl.textContent = path;
  noticeDeletion();
  await paintPreview();
  renderPresence();
  renderRail();
  void refreshFileSearch();
  renderBacklinks();
}

// ---------------------------------------------------------------- toolbar

/**
 * Inline comment composer.
 *
 * A native prompt() blocks the page and cannot be styled, which is a poor fit for a tool
 * whose whole premise is that other people are editing at the same time. The composer
 * lives in the rail beside the thread it will become.
 */
function openComposer(from: number, to: number): void {
  if (!ytext) return;
  document.querySelector(".composer")?.remove();

  const card = document.createElement("form");
  card.className = "card composer";
  card.style.setProperty("--who", me.color);

  const who = document.createElement("div");
  who.className = "who";
  who.textContent = `${me.name} · new comment`;

  const quote = document.createElement("blockquote");
  quote.textContent = ytext.toString().slice(from, to).slice(0, 180);

  const field = document.createElement("textarea");
  field.rows = 3;
  field.placeholder = "What needs saying?";

  const actions = document.createElement("div");
  actions.className = "actions";
  const save = document.createElement("button");
  save.type = "submit";
  save.className = "primary";
  save.textContent = "Comment";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "Cancel";
  cancel.onclick = () => { card.remove(); view?.focus(); };
  actions.append(save, cancel);

  card.append(who, quote, field, actions);
  card.onsubmit = (event) => {
    event.preventDefault();
    const body = field.value.trim();
    if (!body) return;
    comments?.add({ text: ytext!, from, to, body, authorId: me.id, authorName: me.name });
    card.remove();
    renderRail();
    view?.focus();
  };
  // Cmd/Ctrl+Enter to submit, Escape to abandon.
  field.onkeydown = (event) => {
    if (event.key === "Escape") { event.preventDefault(); cancel.click(); }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); save.click(); }
  };

  commentsEl.prepend(card);
  if (compactMedia.matches) setCompactPanel("rail");
  else if (!getLayout().railOpen) togglePanel("rail");
  field.focus();
}

commentBtn.onclick = () => {
  if (!view) return;
  const sel = view.state.selection.main;
  if (!sel.empty) openComposer(sel.from, sel.to);
};

suggestBtn.onclick = () => {
  const next = !isSuggesting();
  setSuggesting(next);
  suggestBtn.setAttribute("aria-pressed", String(next));
  toast(next
    ? "Suggesting: your edits become proposals and stay off disk until accepted."
    : "Editing directly again.");
};

exportBtn.onclick = () => {
  openMenu(exportBtn, (panel) => {
    const path = current ?? "document.md";
    const text = () => (ytext ? committedTextOf(ytext) : "");
    panel.append(
      heading("Download"),
      menuItem("Markdown", ".md", () => downloadMarkdown(path, text())),
      menuItem("HTML", "self-contained", () => downloadHtml(path, previewEl.innerHTML)),
      menuItem("Whole vault", "one HTML file, opens offline", () => void exportVault()),
      menuItem("Plain text", ".txt", () => downloadText(path, text())),
      document.createElement("hr"),
      heading("Copy"),
      menuItem("Copy Markdown", "", () => void copyToClipboard(text()).then(() => toast("Markdown copied"))),
      menuItem("Formatted", "paste into Docs", () =>
        void copyRichText(previewEl.innerHTML, text()).then(() => toast("Copied with formatting"))),
      document.createElement("hr"),
      menuItem("Print", "or save as PDF", () => printDocument()),
      menuItem("Provenance receipt", "a page you can share", () => {
        // Opened rather than downloaded: the point is that it is a link.
        window.open(withShare(`/api/receipt?doc=${encodeURIComponent(path)}`), "_blank", "noopener");
      }),
      menuItem("Signed record", ".json others can check", () => void saveJson("/api/record", path, "record")),
      menuItem("Agent Trace", ".json for other tools", () => void saveJson("/api/trace", path, "trace")),
    );
  });
};


async function saveJson(endpoint: string, path: string, kind: string): Promise<void> {
  try {
    const res = await fetch(withShare(`${endpoint}?doc=${encodeURIComponent(path)}`));
    const body = await res.json() as { error?: string };
    if (!res.ok) throw new Error(body.error ?? `Quire responded ${res.status}`);
    downloadJson(path, kind, body);
  } catch (error) {
    toast((error as Error).message, true);
  }
}

/**
 * Direct peer editing. Signalling is a copy-paste, because a signalling server is exactly
 * the middleman this is meant to avoid.
 */
async function startPeerOffer(): Promise<void> {
  if (!doc) return;
  peer?.close();
  try {
    peer = await offerPeer(doc, (state, detail) => {
      if (state === "connected") toast("Peer connected. You are editing directly.");
      else if (state === "failed") toast(detail ?? "Direct connection failed.", true);
    });
    await copyToClipboard(peer.invite);
    const reply = window.prompt(
      "Invite copied to your clipboard. Send it to the other person, then paste their reply here.",
    );
    if (reply?.trim()) {
      await peer.accept(reply);
      toast("Reply accepted — connecting…");
    }
  } catch (error) {
    toast((error as Error).message, true);
  }
}

async function joinPeer(): Promise<void> {
  if (!doc) return;
  const invite = window.prompt("Paste the invite you were sent:");
  if (!invite?.trim()) return;
  try {
    peer?.close();
    peer = await answerPeer(doc, invite, (state, detail) => {
      if (state === "connected") toast("Connected directly to your peer.");
      else if (state === "failed") toast(detail ?? "Direct connection failed.", true);
    });
    await copyToClipboard(peer.invite);
    toast("Your reply is on the clipboard — send it back to them.");
  } catch (error) {
    toast((error as Error).message, true);
  }
}


/**
 * Ask someone to look at a document.
 *
 * This is the growth loop worth having: the invitation does the recruiting, and the
 * reviewer needs no account, no install, and no explanation of what Quire is.
 */
async function requestReview(): Promise<void> {
  if (!current) return;
  const brief = window.prompt(
    "What would you like them to look at?\n\n(They will see this, and can comment without an account.)",
    "Does this read clearly?",
  );
  if (brief === null) return;

  try {
    const params = new URLSearchParams({ role: "comment", path: current, brief, by: me.name });
    const share = await api<{ token: string }>(`/api/share?${params}`, { method: "POST" });
    const link = new URL(location.href);
    link.search = "";
    link.searchParams.set("share", share.token);
    link.searchParams.set("doc", current);
    await copyToClipboard(link.toString());
    toast("Review link copied. They can comment without signing up.");
  } catch (error) {
    toast((error as Error).message, true);
  }
}

function showInvite(): void {
  openInvite(current, location.origin, {
    context: (path) => ask<InviteContext>(`/api/invite${path ? `?path=${encodeURIComponent(path)}` : ""}`),
    create: async ({ role, path, hours, note, to }) => {
      const params = new URLSearchParams({ role, hours: String(hours), by: me.name, brief: note, for: to });
      if (path) params.set("path", path);
      return ask<ShareInfo>(`/api/share?${params}`, {});
    },
    links: async () => (await ask<{ shares: ShareInfo[] }>("/api/share")).shares,
    revoke: async (token) => {
      const res = await fetch(`/api/share?token=${encodeURIComponent(token)}`, { method: "DELETE" }).catch(() => null);
      if (!res?.ok) throw new Error("Could not revoke the link. It may still work.");
    },
    copy: copyToClipboard,
    name: () => myName("Choose the name they will see on the invitation."),
    open: (path, line) => void openLine(path, line),
  });
}

shareBtn.onclick = () => {
  openMenu(shareBtn, (panel) => {
    if (!activeShareToken) {
      panel.append(menuItem("Invite someone", "one message, one link", showInvite), document.createElement("hr"));
    }
    panel.append(heading("Share a link"));

    let role: "view" | "comment" | "edit" = "view";
    panel.append(row("Access", segmented(
      [
        { value: "view" as const, label: "View" },
        { value: "comment" as const, label: "Comment" },
        { value: "edit" as const, label: "Edit" },
      ],
      role,
      (value) => { role = value; },
    )));

    let scoped = true;
    panel.append(row("Scope", segmented(
      [{ value: "doc" as const, label: "This file" }, { value: "all" as const, label: "Whole vault" }],
      "doc",
      (value) => { scoped = value === "doc"; },
    )));

    const create = document.createElement("button");
    create.className = "menu-item";
    create.textContent = "Create link";
    const field = document.createElement("div");
    field.className = "share-field";
    field.hidden = true;
    const input = document.createElement("input");
    input.readOnly = true;
    const copy = document.createElement("button");
    copy.className = "ghost-sm";
    copy.textContent = "Copy";
    field.append(input, copy);

    create.onclick = async () => {
      try {
        const params = new URLSearchParams({ role });
        if (scoped && current) params.set("path", current);
        const share = await api<{ token: string }>(`/api/share?${params}`, { method: "POST" });
        const link = new URL(location.href);
        link.search = "";
        link.searchParams.set("share", share.token);
        if (scoped && current) link.searchParams.set("doc", current);
        input.value = link.toString();
        field.hidden = false;
        input.select();
      } catch (error) {
        toast((error as Error).message, true);
      }
    };
    copy.onclick = () => void copyToClipboard(input.value).then(() => toast("Link copied"));

    panel.append(create, field, hint(
      "Anyone with the link gets that access — there are no accounts, so the link is the key. " +
      "The host must stay online. Links expire, can be revoked, and normally stop working after a restart.",
    ));
    if (["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)) {
      panel.append(hint("This localhost link works only on this computer. For teammates, use a private network or HTTPS tunnel before creating the link."));
    }

    panel.append(document.createElement("hr"), heading("Request a review"));
    panel.append(menuItem("Ask someone to review this", "no account needed", () => void requestReview()));

    panel.append(document.createElement("hr"), heading("Direct connection"));
    panel.append(menuItem("Invite a peer", "no server at all", () => void startPeerOffer()));
    panel.append(menuItem("Join with an invite", "paste theirs", () => void joinPeer()));
  });
};


/**
 * The theme picker.
 *
 * Each option previews itself: the swatch is painted with that theme's own ground, accent
 * and agent colours, so the choice is made by eye rather than by reading names. "System"
 * leads because it is the only option that changes with the time of day.
 */
function themePicker(current: string, onPick: (id: string) => void): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "theme-grid";

  const option = (id: string, name: string, note: string, colors: string[]): HTMLElement => {
    const button = document.createElement("button");
    button.className = "theme-swatch";
    button.type = "button";
    button.title = note;
    button.setAttribute("aria-pressed", String(current === id));

    const chips = document.createElement("span");
    chips.className = "chips";
    for (const colour of colors) {
      const chip = document.createElement("i");
      chip.style.background = colour;
      chips.append(chip);
    }
    const label = document.createElement("span");
    label.className = "label";
    label.textContent = name;

    button.append(chips, label);
    button.onclick = () => {
      for (const sibling of wrap.querySelectorAll("[aria-pressed]")) {
        sibling.setAttribute("aria-pressed", "false");
      }
      button.setAttribute("aria-pressed", "true");
      onPick(id);
    };
    return button;
  };

  const auto = resolveTheme("system");
  wrap.append(
    option("system", "System", `Follows your device — currently ${auto.name}.`, [
      auto.colors.base, auto.colors.iris, auto.colors.gold, auto.colors.text,
    ]),
    ...THEMES.map((theme) =>
      option(theme.id, theme.name, theme.note, [
        theme.colors.base, theme.colors.iris, theme.colors.gold, theme.colors.text,
      ]),
    ),
  );
  return wrap;
}

displayBtn.onclick = () => {
  openMenu(displayBtn, (panel) => {
    const update = (patch: Partial<DisplaySettings>): void => {
      display = { ...display, ...patch };
      applySettings(display);
      if (patch.theme !== undefined) applyTheme(resolveTheme(display.theme));
      saveSettings(display);
    };
    panel.append(
      heading("Theme"),
      themePicker(display.theme, (theme) => update({ theme })),
      document.createElement("hr"),
      heading("Reading"),
      row("Prose", segmented(
        [
          { value: "serif" as const, label: "Serif" },
          { value: "sans" as const, label: "Sans" },
          { value: "mono" as const, label: "Mono" },
        ],
        display.proseFont,
        (proseFont) => update({ proseFont }),
      )),
      row("Editor", segmented(
        [
          { value: "mono" as const, label: "Mono" },
          { value: "sans" as const, label: "Sans" },
          { value: "serif" as const, label: "Serif" },
        ],
        display.editorFont,
        (editorFont) => update({ editorFont }),
      )),
      slider("Size", display.fontSize, { min: 13, max: 24, step: 0.5, suffix: "px" },
        (fontSize) => update({ fontSize })),
      slider("Leading", display.lineHeight, { min: 1.3, max: 2.2, step: 0.02 },
        (lineHeight) => update({ lineHeight })),
      slider("Width", display.measure, { min: 45, max: 100, step: 1, suffix: "ch" },
        (measure) => update({ measure })),
      document.createElement("hr"),
      menuItem(display.focusMode ? "Leave focus mode" : "Focus mode", "just the page",
        () => update({ focusMode: !display.focusMode })),
      hint("Display only. Nothing here changes a byte of the file, so two people can read the same document at settings that suit each of them."),
    );
  });
};

attrBtn.onclick = () => {
  const next = !isAttributionVisible();
  setAttributionVisible(view, next);
  attrBtn.setAttribute("aria-pressed", String(next));
};

const snapshotLabel = $("#snapshot-label");
snapshotBtn.onclick = async () => {
  snapshotBtn.disabled = true;
  const { sha } = await api<{ sha: string | null }>("/api/snapshot", { method: "POST" });
  snapshotLabel.textContent = sha ? sha.slice(0, 7) : "No changes";
  snapshotBtn.classList.toggle("done", Boolean(sha));
  setTimeout(() => {
    snapshotLabel.textContent = "Snapshot";
    snapshotBtn.classList.remove("done");
    snapshotBtn.disabled = false;
  }, 2000);
};

// ---------------------------------------------------------------- boot

// Cmd/Ctrl+K focuses search, Cmd/Ctrl+Shift+A toggles authorship, Escape leaves search.
window.addEventListener("keydown", (event) => {
  if (document.querySelector("#agent-setup[open]")) return;
  const mod = event.metaKey || event.ctrlKey;
  if (mod && event.key.toLowerCase() === "k") {
    event.preventDefault();
    if (compactMedia.matches) setCompactPanel("sidebar");
    else if (!getLayout().sidebarOpen) togglePanel("sidebar");
    searchEl.focus();
    searchEl.select();
  } else if (mod && event.shiftKey && event.key.toLowerCase() === "s") {
    event.preventDefault();
    suggestBtn.click();
  } else if (mod && event.key === "\\") {
    event.preventDefault();
    togglePanel(event.shiftKey ? "rail" : "sidebar");
  } else if (mod && event.shiftKey && event.key.toLowerCase() === "e") {
    event.preventDefault();
    togglePanel("editor");
  } else if (mod && event.key.toLowerCase() === "p") {
    event.preventDefault();
    printDocument();
  } else if (mod && event.shiftKey && event.key.toLowerCase() === "a") {
    event.preventDefault();
    attrBtn.click();
  } else if (event.key === "Escape" && document.activeElement === searchEl) {
    searchGeneration++;
    window.clearTimeout(searchTimer);
    searchEl.value = "";
    renderFiles(allFiles);
    view?.focus();
  }
});

applySettings(display);
initLocale();
const languageSelect = $<HTMLSelectElement>("#interface-language");
languageSelect.value = getLocale();
languageSelect.onchange = () => setLocale(languageSelect.value as Locale);
window.addEventListener("quire:locale", () => {
  void refreshConversation();
  closeMenu();
  statusTextEl.textContent = t(statusKey);
  renderRail();
  if (mode === "vault") void refreshFileSearch();
});
applyTheme(resolveTheme(display.theme));
// Only relevant while the preference is "system"; harmless otherwise.
window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener("change", () => {
  if (display.theme === "system") applyTheme(resolveTheme("system"));
});
suggestBtn.setAttribute("aria-pressed", "false");

// Panels: restore the saved arrangement, then make the dividers draggable.
loadLayout();
applyLayout();
const compactMedia = window.matchMedia("(max-width: 1180px)");
let compactPanel: "sidebar" | "document" | "rail" = "document";
let compactPreview = false;

function setCompactPanel(panel: typeof compactPanel): void {
  compactPanel = panel;
  document.body.dataset.compactPanel = panel;
  document.body.classList.toggle("compact-preview", compactPreview);
  for (const button of document.querySelectorAll<HTMLButtonElement>("#compact-nav button")) {
    const selected = button.dataset.panel === panel &&
      (panel !== "document" || (button.dataset.view === "preview") === compactPreview);
    button.setAttribute("aria-pressed", String(selected));
  }
  closeMenu();
  view?.requestMeasure();
}

function showCompactDocument(): void {
  if (compactMedia.matches) setCompactPanel("document");
}

for (const button of document.querySelectorAll<HTMLButtonElement>("#compact-nav button")) {
  button.onclick = () => {
    const panel = button.dataset.panel as typeof compactPanel;
    if (panel === "document") {
      compactPreview = button.dataset.view === "preview";
      setMode("vault");
    }
    setCompactPanel(panel);
  };
}
compactMedia.addEventListener("change", () => { closeMenu(); view?.requestMeasure(); });
setCompactPanel("document");

for (const button of document.querySelectorAll<HTMLButtonElement>("#document-views button")) {
  button.onclick = () => {
    const next = button.dataset.view!;
    if (!getLayout().editorOpen && next !== "preview") togglePanel("editor");
    document.body.dataset.documentView = next;
    for (const sibling of button.parentElement!.children) sibling.setAttribute("aria-pressed", String(sibling === button));
    view?.requestMeasure();
  };
}
// Each panel closes itself; a stub at the edge brings it back.
for (const [selector, panel] of [
  ["#close-sidebar", "sidebar"],
  ["#sidebar-stub", "sidebar"],
  ["#close-rail", "rail"],
  ["#rail-stub", "rail"],
  ["#close-editor", "editor"],
  ["#editor-stub", "editor"],
] as const) {
  $<HTMLButtonElement>(selector).onclick = () => togglePanel(panel);
}
wireResizer($("#rz-sidebar"), "sidebar");
wireResizer($("#rz-rail"), "rail");
wireResizer($("#rz-editor"), "editor", splitEl);

/**
 * A review request opens the document with a brief and a limited role.
 *
 * The reviewer needs no account and installs nothing: the link is the credential, and the
 * role attached to it is enforced by the server rather than by hiding buttons.
 */
let invitation: { role: "view" | "comment" | "edit"; path: string | null; brief: string | null; requestedBy: string | null; expiresAt: number | null } | null = null;

async function greet(): Promise<void> {
  if (!invitation) return;
  await welcome({ ...invitation, documents: allFiles.length }, me, (name) => {
    me.name = name;
    me.chosen = true;
    saveIdentity(me);
    applyIdentity();
  }, () => $("#connect-agent").click());
  // The address keeps working as a bookmark, without greeting them again every time.
  const url = new URL(location.href);
  url.searchParams.delete("invite");
  history.replaceState(null, "", url);
}

async function applyShareLink(): Promise<void> {
  const token = activeShareToken;
  if (!token) return;

  try {
    const info = await api<{
      role: "view" | "comment" | "edit";
      path: string | null;
      brief: string | null;
      requestedBy: string | null;
      expiresAt: number | null;
    }>(`/api/share/info?token=${encodeURIComponent(token)}`);

    shareRole = info.role;
    document.body.classList.toggle("commenting", info.role === "comment");

    invitation = new URLSearchParams(location.search).has("invite") ? info : null;
    if (info.brief || info.role !== "edit") {
      const banner = $("#review-banner");
      $("#review-title").textContent = info.requestedBy
        ? `${info.requestedBy} ${info.role === "edit" ? "invited you to work on this" : "asked you to review this"}`
        : info.brief
          ? "You have been asked to review this"
          : "You are viewing a shared document";
      $("#review-brief").textContent =
        info.brief ??
        (info.role === "comment"
          ? "You can leave comments. The text itself is not yours to change."
          : "This link is read-only.");
      $("#review-role").textContent =
        info.role === "comment" ? "Comment access" : info.role === "view" ? "Read only" : "Edit access";
      banner.hidden = false;
    }

    // Editing controls that cannot work under this role should not be offered.
    if (info.role !== "edit") {
      for (const id of ["#suggest-btn", "#snapshot-btn", "#share-btn"]) {
        $<HTMLButtonElement>(id).hidden = true;
      }
    }
  } catch {
    toast("That share link is not valid, or has expired.", true);
  }
}

async function boot(): Promise<void> {
  try {
    const info = await api<{
      files: string[]; epoch: string; git: boolean; githubSearch: boolean;
      exec?: boolean; history?: boolean; canCreate?: boolean;
    }>("/api/files");
    ($("#new-doc") as HTMLButtonElement).hidden = !info.canCreate;
    allFiles = info.files;
    epoch = info.epoch;
    gitAvailable = info.git;
    githubSearchOn = info.githubSearch;
    execEnabled = info.exec ?? false;
    historyEnabled = info.history ?? false;
  } catch {
    const problem = await diagnoseConnection(activeShareToken, withShare);
    setStatus(problem === "expired" ? "offline" : "server unreachable", false);
    pathEl.textContent = problem === "expired" || problem === "untrusted" ? CONNECTION_MESSAGES[problem] : "Cannot reach the Quire server. Is it still running?";
    return;
  }

  await applyShareLink();
  await purgeStaleOfflineStores();
  snapshotBtn.hidden = !gitAvailable;

  registry = await api<Registry>("/api/registry").catch(() => registry);

  // Which installed documents have drifted from their source.
  void api<{ documents: Array<{ path: string; state: string }> }>("/api/drift")
    .then(({ documents }) => {
      for (const d of documents) driftByPath.set(d.path, d.state);
      if (mode === "vault" && documents.some((d) => d.state !== "current")) void refreshFileSearch();
    })
    .catch(() => {});
  modeDiscoverBtn.hidden = !registry.available;
  modeDiscoverBtn.disabled = !registry.available;
  if (registry.available) {
    discoverNoteEl.textContent = registry.note ?? "";
    renderCategories();
  }

  renderFiles(allFiles);
  await refreshLinks().catch(() => {});

  const wanted = new URLSearchParams(location.search).get("doc");
  if (wanted && allFiles.includes(wanted)) await open(wanted);
  else if (allFiles[0]) await open(allFiles[0]);
  else pathEl.textContent = "No Markdown files in this folder yet.";

  // Push, not poll: a file an agent or the registry just created should appear at once.
  const events = new EventSource(withShare("/api/events"));
  events.onmessage = (message) => {
    const data = JSON.parse(message.data) as {
      kind: string; files: string[]; path?: string; paths?: string[]; presence?: typeof vaultPresence; from?: string; to?: string;
    };
    if (data.kind === "conversation") { if (data.path === current) void refreshConversation(); return; }
    if (data.kind === "presence" && data.presence) {
      vaultPresence = data.presence;
      paintFilePresence();
      if (following) followTick();
      return;
    }
    if (data.kind === "renamed" && data.from && data.to) {
      allFiles = data.files;
      if (current === data.from) {
        // The old address would bring back a second copy under the old name.
        void open(data.to).then(() => toast(`Renamed to ${data.to}.`));
      }
      void refreshFileSearch();
      return;
    }
    if (data.kind === "activity") {
      void refreshTasks();
      void refreshWaiting();
      if (activityScope === "vault" || (current && data.paths?.includes(current))) void refreshActivity();
      return;
    }
    if (data.kind !== "files") return;
    const changed = data.files.join("\u0000") !== allFiles.join("\u0000");
    if (!changed) return;
    allFiles = data.files;
    noticeDeletion();
    void refreshDeleted();
    if (mode === "discover") paintGallery();
    else void refreshFileSearch();
    void refreshLinks().catch(() => {});
  };

  void refreshPresence();
  void refreshTasks();
  void refreshActivity();
  void refreshWaiting();
  void refreshDeleted();
  void checkBackup();
  window.setInterval(() => void checkBackup(), 5 * 60_000);
  void greet();
  // Relative times ("2 min ago") go stale on their own.
  window.setInterval(() => renderTeam(), 30_000);

  onColorSchemeChange(() => void paintPreview());
  setInterval(() => void refreshConversation(), 5000);
}

$("#me-btn").onclick = () => void chooseName();
$("#follow-stop").onclick = () => stopFollowing();
applyIdentity();

await boot();
