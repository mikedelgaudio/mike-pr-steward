import type { Agent, AgentConfig } from "../agent.js";
import { ClaudeAgent } from "./claude.js";
import { CopilotAgent } from "./copilot.js";

export function createAgent(cfg: AgentConfig): Agent {
  switch (cfg.kind) {
    case "copilot":
      return new CopilotAgent(cfg);
    case "claude":
      return new ClaudeAgent(cfg);
  }
}
