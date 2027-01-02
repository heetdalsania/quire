import { type ClaimedSection, headingName, headings, lockedRanges, minutesLeft } from "@quire/bridge";

/**
 * Which sections agents say they are working on.
 *
 * Merging stops two agents overwriting each other, but not from doing the same work twice or
 * pulling one paragraph two ways. A claim is a short, visible "this one is mine": other agents
 * are kept out of the section until it is released or runs out. People are never kept out.
 *
 * Kept in memory. A claim is about the next few minutes, so a restart may forget it.
 */

export interface Claim extends ClaimedSection {
  agentId: string;
  note: string | null;
}

export const DEFAULT_MINUTES = 15;
export const MAX_MINUTES = 120;
/** So one agent cannot hold a whole document by claiming it piece by piece. */
const MAX_PER_AGENT = 5;

export class ClaimError extends Error {
  constructor(message: string, readonly status: 400 | 409) { super(message); }
}

export class SectionClaims {
  private claims: Claim[] = [];

  list(): Claim[] {
    const now = Date.now();
    this.claims = this.claims.filter((c) => c.until > now);
    return [...this.claims];
  }

  /** What this agent has to stay out of. An agent that gave no ID holds nothing. */
  heldByOthers(agentId: string | null): Claim[] {
    return this.list().filter((c) => agentId === null || c.agentId !== agentId);
  }

  claim(markdown: string, want: { agentId: string; name: string; heading: string; note: string | null; minutes: number }): Claim {
    const found = headings(markdown).find((h) => headingName(h.text) === headingName(want.heading));
    if (!found) throw new ClaimError(`There is no heading "${want.heading}" in this document.`, 400);
    const ranges = (heading: string) => lockedRanges(markdown, [heading]);
    const mine = ranges(found.text);
    for (const held of this.heldByOthers(want.agentId)) {
      if (ranges(held.heading).some((h) => mine.some((m) => m.from < h.to && m.to > h.from))) {
        throw new ClaimError(`${held.name} is working on "${held.heading}" for up to ${minutesLeft(held.until)} more minutes. Take another section, or try again later.`, 409);
      }
    }
    const name = headingName(found.text);
    const others = this.list().filter((c) => c.agentId !== want.agentId || headingName(c.heading) !== name);
    if (others.filter((c) => c.agentId === want.agentId).length >= MAX_PER_AGENT) {
      throw new ClaimError(`You already hold ${MAX_PER_AGENT} sections here. Release one first.`, 409);
    }
    const claim: Claim = { heading: found.text, agentId: want.agentId, name: want.name, note: want.note, until: Date.now() + want.minutes * 60_000 };
    this.claims = [...others, claim];
    return claim;
  }

  /** With no agent named, this is the person running Quire, who may end anyone's claim. */
  release(heading: string, agentId: string | null): boolean {
    const held = this.list().filter((c) => headingName(c.heading) === headingName(heading));
    const ends = held.filter((c) => agentId === null || c.agentId === agentId);
    if (held.length > 0 && ends.length === 0) throw new ClaimError(`${held[0]!.name} holds it, so only that agent or a person can release it.`, 409);
    this.claims = this.claims.filter((c) => !ends.includes(c));
    return ends.length > 0;
  }
}
