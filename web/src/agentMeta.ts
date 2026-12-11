import type {
  AgentId,
  AgentInfo,
  ClaudeHookState,
  PodiumSettings,
} from "./types";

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

export function isAgentInstalled(agent: AgentInfo): boolean {
  return Boolean(agent.installed);
}

export function isHookDegraded(state: ClaudeHookState | undefined): boolean {
  return (
    state !== undefined && state !== "installed" && state !== "not_installed"
  );
}

export function hasDoctorWarnings(
  agents: AgentInfo[],
  podiumSettings: PodiumSettings | null,
): boolean {
  const installedAgents = agents.filter(isAgentInstalled);
  if (installedAgents.some((a) => a.warnings.length > 0)) {
    return true;
  }
  const hasClaude = installedAgents.some((a) => a.id === "claude");
  return hasClaude && isHookDegraded(podiumSettings?.claudeHook.state);
}
