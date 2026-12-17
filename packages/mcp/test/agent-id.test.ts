import { expect, it } from "vitest";
import { agentId } from "../src/server.js";

it("keeps plain names as they were and tells other scripts apart", () => {
  expect(agentId("Claude Code")).toBe("agent-claude-code");
  expect(agentId("Claude", "editor")).toBe("agent-claude-editor");
  expect(agentId("李's Codex")).not.toBe(agentId("王's Codex"));
});
