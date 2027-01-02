/** Budgets, locked sections and contracts, where a person sets them. The host is what enforces them. */

import { KEPT_KINDS, type KeptKind } from "@quire/bridge/facts";
import { headings } from "@quire/bridge/headings";
import { type AgentPolicy, headingName, minutesLeft } from "@quire/bridge/policy";
import { t } from "./i18n.js";
import { heading as title, hint, row } from "./menus.js";

export interface AgentUsage { name: string | null; inserted: number; deleted: number }

export interface LimitsHost {
  markdown: string;
  policy: AgentPolicy;
  usage: AgentUsage[];
  /** Send one change, and return the policy the host now has. */
  change(params: Record<string, string>): Promise<{ policy: AgentPolicy; usage: AgentUsage[] }>;
  report(message: string, bad?: boolean): void;
}

const KEPT_LABELS: Record<KeptKind, string> = { numbers: "Numbers, dates and amounts", links: "Links", quotes: "Quotes", code: "Code" };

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

  /** A box per heading. The two lists differ only in what a tick means. */
  const sectionBoxes = (list: {
    legend: string; names: () => string[]; on: string; off: string; ticked: string; unticked: string; within: string; none: string;
  }): HTMLFieldSetElement => {
    const group = document.createElement("fieldset");
    const legend = document.createElement("legend");
    legend.textContent = t(list.legend);
    group.append(legend);
    const boxes = new Map<string, HTMLInputElement>();
    /** In place, so the box someone just pressed keeps its focus. */
    const show = (): void => {
      for (const choice of lockChoices(host.markdown, list.names())) {
        const box = boxes.get(headingName(choice.heading));
        if (!box) continue;
        box.checked = choice.locked || choice.by !== null;
        box.disabled = choice.by !== null && !choice.locked;
        box.parentElement!.title = box.disabled ? `${t(list.within)} ${choice.by}` : "";
      }
    };
    for (const { heading, level, missing } of lockChoices(host.markdown, list.names())) {
      const label = document.createElement("label");
      label.style.setProperty("--depth", String(level - 1));
      const box = document.createElement("input");
      box.type = "checkbox";
      box.onchange = async () => {
        const tick = box.checked;
        await apply({ [tick ? list.on : list.off]: heading }, tick ? t(list.ticked) : t(list.unticked));
        show();
      };
      boxes.set(headingName(heading), box);
      label.append(box, missing ? `${heading} (${t("not in this document")})` : heading);
      group.append(label);
    }
    if (boxes.size === 0) group.append(hint(t(list.none)));
    show();
    return group;
  };
  wrap.append(sectionBoxes({
    legend: "Sections agents may not change", names: () => policy.lockedSections, on: "lock", off: "unlock",
    ticked: "Section locked.", unticked: "Section unlocked.", within: "Locked with", none: "This document has no headings to lock.",
  }));

  const keep = document.createElement("fieldset");
  const keepLegend = document.createElement("legend");
  keepLegend.textContent = t("Agents must keep");
  keep.append(keepLegend);
  for (const kind of KEPT_KINDS) {
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = policy.keep.includes(kind);
    box.onchange = async () => {
      await apply({ [box.checked ? "keep" : "unkeep"]: kind }, t(box.checked ? "Agents have to leave these as they are." : "Agents may change these again."));
      box.checked = policy.keep.includes(kind);
    };
    label.append(box, t(KEPT_LABELS[kind]));
    keep.append(label);
  }
  wrap.append(keep);

  // Folded away until it is used: most documents need one list of headings at most.
  const narrow = document.createElement("details");
  narrow.open = policy.onlySections.length > 0;
  const summary = document.createElement("summary");
  summary.textContent = t("Let agents change only some sections");
  narrow.append(summary, sectionBoxes({
    legend: "With none ticked, agents may change any section that is not locked.", names: () => policy.onlySections, on: "allow", off: "disallow",
    ticked: "Agents may now change only the ticked sections.", unticked: "Section removed from the ones agents may change.",
    within: "Allowed with", none: "This document has no headings to choose.",
  }));
  wrap.append(narrow);
  return wrap;
}

export interface HeldSection { heading: string; name: string; note: string | null; until: number }

/** Sections agents are working on. Whoever runs Quire can end one; nothing shows when there are none. */
export function heldSections(
  slot: HTMLElement,
  claims: HeldSection[],
  release: ((heading: string) => Promise<HeldSection[]>) | null,
  report: (message: string, bad?: boolean) => void,
): void {
  slot.replaceChildren();
  if (claims.length === 0) return;
  const list = document.createElement("ul");
  list.className = "held-sections";
  for (const { heading, name, note, until } of claims) {
    const item = document.createElement("li");
    const text = document.createElement("span");
    text.textContent = `${name}: ${heading}${note ? ` (${note})` : ""}, ${minutesLeft(until)} ${t("min left")}`;
    item.append(text);
    if (release) {
      const end = document.createElement("button");
      end.className = "ghost-sm";
      end.textContent = t("Release");
      end.setAttribute("aria-label", `${t("Release")} ${heading}`);
      end.onclick = async () => {
        try {
          heldSections(slot, await release(heading), release, report);
          report(t("Other agents may edit that section again."));
        } catch (error) {
          report((error as Error).message, true);
        }
      };
      item.append(end);
    }
    list.append(item);
  }
  slot.append(document.createElement("hr"), title(t("Agents are working on")), list);
}
