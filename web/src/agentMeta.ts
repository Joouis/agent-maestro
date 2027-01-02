import type {
  AgentId,
  AgentInfo,
  ClaudeHookState,
  PodiumSettings,
  UnifiedSession,
} from "./types";

export interface AgentDisplayMeta {
  label: string;
  cliCommand: string;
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
    cliCommand: "codex",
    searchAliases: ["codex", "openai"],
  },
  claude: {
    label: "Claude",
    cliCommand: "claude",
    searchAliases: ["claude", "claude code"],
  },
  copilot: {
    label: "Copilot",
    cliCommand: "copilot",
    searchAliases: ["copilot", "github copilot"],
  },
  antigravity: {
    label: "Agy",
    cliCommand: "agy",
    searchAliases: ["antigravity", "agy"],
  },
};

export function needsExternalReplyProbe(session: UnifiedSession): boolean {
  return (
    (session.status === "idle" ||
      (session.agentId === "codex" &&
        session.status === "waiting_question" &&
        !!session.observedRequestId)) &&
    session.controlMode === "discovered" &&
    (session.agentId === "codex" || session.agentId === "copilot")
  );
}

export function hasObservableExternalLock(agentId: AgentId): boolean {
  return agentId !== "codex";
}

const sourceLabels = new Map([
  ["cli", "CLI"],
  ["desktop", "Desktop"],
  ["vscode", "VS Code"],
  ["podium", "Podium"],
  ["exec", "Exec"],
  ["sdk", "SDK"],
  ["sdk-cli", "SDK"],
]);

export function isProgrammaticSource(source: string): boolean {
  const kind = source.trim().toLowerCase();
  return kind === "sdk" || kind === "sdk-cli" || kind === "exec";
}

export function formatAgentSourceBadge(
  agentId: AgentId,
  source: string,
): string {
  const name = source.trim();
  return [
    AGENT_DISPLAY[agentId].label,
    sourceLabels.get(name.toLowerCase()) ?? name,
  ]
    .filter(Boolean)
    .join(" ");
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
