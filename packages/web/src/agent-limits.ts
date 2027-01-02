/** Budgets and locked sections, where a person sets them. The host is what enforces them. */

import { headings } from "@quire/bridge/headings";
import { type AgentPolicy, headingName } from "@quire/bridge/policy";
import { t } from "./i18n.js";
import { hint, row } from "./menus.js";

export interface AgentUsage { name: string | null; inserted: number; deleted: number }

export interface LimitsHost {
  markdown: string;
  policy: AgentPolicy;
  usage: AgentUsage[];
  /** Send one change, and return the policy the host now has. */
  change(params: Record<string, string>): Promise<{ policy: AgentPolicy; usage: AgentUsage[] }>;
  report(message: string, bad?: boolean): void;
}

export interface LockChoice { heading: string; level: number; locked: boolean; by: string | null; missing: boolean }

/**
 * One choice per heading name, since a lock is on the name. `by` is the locked section a
 * heading is inside, if any. Locks on headings the document no longer has are listed too, or
 * nobody could take them off.
 */
export function lockChoices(markdown: string, lockedSections: string[]): LockChoice[] {
  const locked = new Set(lockedSections.map(headingName));
  const out = new Map<string, LockChoice>();
  let inside: { text: string; level: number } | null = null;
  for (const { text, level } of headings(markdown)) {
    if (inside && level <= inside.level) inside = null;
    const name = headingName(text);
    const isLocked = locked.has(name);
    if (!out.has(name)) out.set(name, { heading: text, level, locked: isLocked, by: inside?.text ?? null, missing: false });
    // Open somewhere is open: only a heading that is always inside a lock is covered by one.
    else if (!inside) out.get(name)!.by = null;
    if (!inside && isLocked) inside = { text, level };
  }
  for (const heading of lockedSections) {
    if (!out.has(headingName(heading))) out.set(headingName(heading), { heading, level: 1, locked: true, by: null, missing: true });
  }
  return [...out.values()];
}

export function agentLimits(host: LimitsHost): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "agent-limits";
  let { policy } = host;

  const apply = async (params: Record<string, string>, done: string): Promise<boolean> => {
    try {
      const now = await host.change(params);
      policy = now.policy;
      showUsage(now.usage);
      host.report(done);
      return true;
    } catch (error) {
      host.report((error as Error).message, true);
      return false;
    }
  };

  const budget = (label: string, param: "inserts" | "deletes", value: () => number): HTMLElement => {
    const input = document.createElement("input");
    input.type = "number";
    input.min = "0";
    input.max = "1000000";
    input.step = "1";
    input.id = `agent-budget-${param}`;
    input.value = String(value());
    input.onchange = async () => {
      if (input.value === "" || !input.checkValidity()) host.report(t("Enter a whole number from 0 to 1,000,000."), true);
      else await apply({ [param]: input.value }, t("Budget saved."));
      input.value = String(value());
    };
    const line = row(t(label), input);
    line.querySelector("label")!.htmlFor = input.id;
    return line;
  };
  wrap.append(
    budget("Characters to add", "inserts", () => policy.maxInserts),
    budget("Characters to delete", "deletes", () => policy.maxDeletes),
  );

  const used = document.createElement("ul");
  used.className = "agent-usage";
  used.setAttribute("aria-label", t("Used so far"));
  const reset = document.createElement("button");
  reset.className = "ghost-sm";
  reset.textContent = t("Reset what agents have used");
  reset.onclick = () => void apply({ reset: "1" }, t("Every agent has a full budget again."));
  function showUsage(usage: AgentUsage[]): void {
    used.replaceChildren(...usage.map(({ name, inserted, deleted }) => {
      const item = document.createElement("li");
      item.textContent = `${name ?? t("Agents that gave no name")}: ${inserted.toLocaleString()} ${t("added")}, ${deleted.toLocaleString()} ${t("deleted")}`;
      return item;
    }));
    if (usage.length === 0) used.replaceChildren(Object.assign(document.createElement("li"), { textContent: t("No agent has used any of its budget.") }));
    // Not disabled, which would drop keyboard focus at the moment it did its job.
    reset.setAttribute("aria-disabled", String(usage.length === 0));
  }
  showUsage(host.usage);
  wrap.append(used, reset);

  const group = document.createElement("fieldset");
  const legend = document.createElement("legend");
  legend.textContent = t("Sections agents may not change");
  group.append(legend);
  const boxes = new Map<string, HTMLInputElement>();
  /** In place, so the box someone just pressed keeps its focus. */
  const showLocks = (): void => {
    for (const choice of lockChoices(host.markdown, policy.lockedSections)) {
      const box = boxes.get(headingName(choice.heading));
      if (!box) continue;
      box.checked = choice.locked || choice.by !== null;
      box.disabled = choice.by !== null && !choice.locked;
      box.parentElement!.title = box.disabled ? `${t("Locked with")} ${choice.by}` : "";
    }
  };
  for (const { heading, level, missing } of lockChoices(host.markdown, policy.lockedSections)) {
    const label = document.createElement("label");
    label.style.setProperty("--depth", String(level - 1));
    const box = document.createElement("input");
    box.type = "checkbox";
    box.onchange = async () => {
      const lock = box.checked;
      await apply({ [lock ? "lock" : "unlock"]: heading }, lock ? t("Section locked.") : t("Section unlocked."));
      showLocks();
    };
    boxes.set(headingName(heading), box);
    label.append(box, missing ? `${heading} (${t("not in this document")})` : heading);
    group.append(label);
  }
  if (boxes.size === 0) group.append(hint(t("This document has no headings to lock.")));
  showLocks();
  wrap.append(group);
  return wrap;
}
