import { vi } from "vitest";

import type {
  AgentCapabilities,
  AgentInfo,
  PodiumSettings,
  UnifiedSession,
} from "../types";
import type { ResolvedSessionOwner } from "./SessionActionMenu";

export const DEFAULT_AGENT_CAPABILITIES: AgentCapabilities = {
  discoverSessions: true,
  liveTail: true,
  sendMessage: true,
  steerTurn: false,
  approveInteraction: true,
  interruptTurn: true,
  forkSession: false,
  renameSession: true,
  configureSession: true,
  createSession: true,
};

export const READ_ONLY_AGENT_CAPABILITIES: AgentCapabilities = {
  discoverSessions: true,
  liveTail: true,
  sendMessage: false,
  steerTurn: false,
  approveInteraction: false,
  interruptTurn: false,
  forkSession: false,
  renameSession: false,
  configureSession: false,
  createSession: false,
};

export function makeCapabilities(
  overrides: Partial<AgentCapabilities> = {},
): AgentCapabilities {
  return {
    ...DEFAULT_AGENT_CAPABILITIES,
    ...overrides,
  };
}

export function makeReadOnlyCapabilities(
  overrides: Partial<AgentCapabilities> = {},
): AgentCapabilities {
  return {
    ...READ_ONLY_AGENT_CAPABILITIES,
    ...overrides,
  };
}

export function makeTestSession(
  overrides: Partial<UnifiedSession> = {},
): UnifiedSession {
  return {
    id: "codex:s1",
    agentId: "codex",
    nativeId: "s1",
    title: "Test Session",
    cwd: "/workspace/demo",
    source: "cli",
    controlMode: "discovered",
    status: "idle",
    capabilities: makeCapabilities(),
    createdAt: "2026-12-10T10:00:00.000Z",
    updatedAt: "2026-12-10T10:00:00.000Z",
    ...overrides,
  };
}

export function makeTestAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    id: "codex",
    displayName: "Codex",
    installed: true,
    storageReadable: true,
    sessionCount: 1,
    capabilities: makeCapabilities({ steerTurn: true }),
    warnings: [],
    ...overrides,
  };
}

export function makePodiumSettings(
  hookState: PodiumSettings["claudeHook"]["state"] = "not_installed",
  awayMode = false,
  overrides: {
    settingsPath?: string;
    warning?: string;
  } = {},
): PodiumSettings {
  return {
    serverInstanceId: "srv-1",
    version: 1,
    awayMode,
    awayModeEffective: awayMode,
    activeClients: 1,
    claudeHook: {
      installed: hookState === "installed",
      state: hookState,
      settingsPath:
        overrides.settingsPath ?? "/home/user/.claude/settings.json",
      expectedUrl: "http://127.0.0.1:23333/api/v1/hooks/claude/permission",
      ...(overrides.warning !== undefined
        ? { warning: overrides.warning }
        : {}),
    },
  };
}

export function makeSessionOwner(
  overrides: Partial<ResolvedSessionOwner> = {},
): ResolvedSessionOwner {
  return {
    endpointId: "local",
    isRemote: false,
    ownerNodeId: "node-1",
    ownerName: "Local",
    ready: true,
    primaryReady: true,
    hasApiKey: true,
    ...overrides,
  };
}

export function mockViewportMedia(query: string, initialMatches = true) {
  const media = window.matchMedia(query);
  let current = initialMatches;
  const matches = vi
    .spyOn(media, "matches", "get")
    .mockImplementation(() => current);
  vi.spyOn(window, "matchMedia").mockReturnValue(media);
  return {
    media,
    matches,
    setMatches(next: boolean) {
      current = next;
    },
  };
}
