import type { AgentBudget, DocHandle } from "@quire/bridge";

export interface AgentRoom {
  handle: DocHandle;
  humanCursors(): Array<{ name: string; index: number }>;
  /** The budget this host keeps for an agent here. Without one, a conversation keeps its own. */
  budgetFor?(agentId: string): AgentBudget;
  setAgentPresence(name: string | null): void;
}
