import type { AgentBudget, ClaimedSection, DocHandle } from "@quire/bridge";

export interface AgentRoom {
  handle: DocHandle;
  humanCursors(): Array<{ name: string; index: number }>;
  /** The budget this host keeps for an agent here. Without one, a conversation keeps its own. */
  budgetFor?(agentId: string): AgentBudget;
  /** Sections other agents are working on, which this one leaves alone. */
  claimsAgainst?(agentId: string): ClaimedSection[];
  setAgentPresence(name: string | null): void;
}
