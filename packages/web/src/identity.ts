/**
 * Who this browser says it is.
 *
 * There are no accounts, so the name is whatever the person types and nothing verifies it.
 * Keeping it stable still matters: with a new random animal on every reload, a team could
 * not tell who wrote what or follow a teammate, and a reload made you a stranger to your
 * own earlier edits. The id stays fixed so attribution survives renames.
 */

export interface Identity {
  id: string;
  name: string;
  color: string;
  kind: "human";
  /** False until the person has chosen a name; the UI then nudges them to. */
  chosen: boolean;
}

const KEY = "quire:identity";
const PALETTE = ["#3b5bdb", "#c2255c", "#2f9e44", "#e8590c", "#7048e8", "#0c8599"];
const ANIMALS = ["Otter", "Heron", "Falcon", "Marten", "Ibex", "Lynx", "Plover", "Vole"];
const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(Math.random() * xs.length)]!;

/** Names go into Markdown audit lines and tooltips, so the characters that break them are out. */
export function validName(name: string): string | null {
  const trimmed = name.trim().replace(/\s+/g, " ");
  if (trimmed.length < 1 || trimmed.length > 40) return null;
  if (/[\r\n|`<>\x00-\x1f]/.test(trimmed)) return null;
  return trimmed;
}

export function loadIdentity(): Identity {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<Identity> | null;
    if (saved && typeof saved.id === "string" && /^u_[a-z0-9]{4,24}$/.test(saved.id) && typeof saved.name === "string" && validName(saved.name)) {
      return {
        id: saved.id,
        name: validName(saved.name)!,
        color: typeof saved.color === "string" && /^#[0-9a-f]{6}$/i.test(saved.color) ? saved.color : pick(PALETTE),
        kind: "human",
        chosen: saved.chosen === true,
      };
    }
  } catch { /* Private windows and blocked storage fall through to a fresh identity. */ }
  const fresh: Identity = { id: `u_${Math.random().toString(36).slice(2, 10)}`, name: pick(ANIMALS), color: pick(PALETTE), kind: "human", chosen: false };
  saveIdentity(fresh);
  return fresh;
}

export function saveIdentity(identity: Identity): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(identity));
  } catch { /* The name still applies for this visit. */ }
}
