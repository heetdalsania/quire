import type { Heading } from "@quire/bridge/headings";

export { type Heading, headings } from "@quire/bridge/headings";

/** Which heading a position falls under, or -1 above the first. */
export function sectionAt(list: Heading[], position: number): number {
  let found = -1;
  for (let i = 0; i < list.length && list[i]!.from <= position; i++) found = i;
  return found;
}
