import type { AgentId } from "./types";

export interface AgentDisplayMeta {
  label: string;
  badge: string;
  searchAliases: readonly string[];
}

export const AGENT_ORDER: readonly AgentId[] = [
  "codex",
  "claude",
  "copilot",
  "antigravity",
];

export const AGENT_DISPLAY: Record<AgentId, AgentDisplayMeta> = {
  codex: {
    label: "Codex",
    badge: "codex",
    searchAliases: ["codex", "openai"],
  },
  claude: {
    label: "Claude",
    badge: "claude",
    searchAliases: ["claude", "claude code"],
  },
  copilot: {
    label: "Copilot",
    badge: "copilot",
    searchAliases: ["copilot", "github copilot"],
  },
  antigravity: {
    label: "Agy",
    badge: "agy",
    searchAliases: ["antigravity", "agy"],
  },
};

export function hasObservableExternalLock(agentId: AgentId): boolean {
  return agentId !== "codex";
}

export function formatAgentSourceBadge(
  agentId: AgentId,
  source: string,
): string {
  return `${AGENT_DISPLAY[agentId].badge} · ${source}`;
}
