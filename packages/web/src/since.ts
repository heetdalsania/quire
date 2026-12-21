/**
 * What this browser last saw of each document, so it can say what changed while it was away.
 *
 * Kept in this browser only. It never leaves the machine, and clearing site data forgets it.
 */

const PREFIX = "quire:seen:v1:";
const INDEX = `${PREFIX}index`;
const KEEP = 60;
/** Larger documents are not remembered; localStorage is small and shared with everything else. */
const LARGEST = 300_000;

export interface Seen { text: string; at: number }

const key = (path: string): string => `${PREFIX}${location.host}:${path}`;

export function lastSeen(path: string): Seen | null {
  try {
    const value = JSON.parse(localStorage.getItem(key(path)) ?? "null") as Seen | null;
    return value && typeof value.text === "string" && typeof value.at === "number" ? value : null;
  } catch {
    return null;
  }
}

export function markSeen(path: string, text: string, at = Date.now()): void {
  if (text.length > LARGEST) return;
  try {
    const index = (JSON.parse(localStorage.getItem(INDEX) ?? "[]") as string[]).filter((k) => k !== key(path));
    index.unshift(key(path));
    for (const old of index.splice(KEEP)) localStorage.removeItem(old);
    localStorage.setItem(key(path), JSON.stringify({ text, at }));
    localStorage.setItem(INDEX, JSON.stringify(index));
  } catch {
    // Full or blocked storage only means the next visit cannot say what changed.
  }
}
