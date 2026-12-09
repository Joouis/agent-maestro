export type AgentId = "codex" | "claude" | "copilot";

export interface AgentCapabilities {
  discoverSessions: boolean;
  liveTail: boolean;
  sendMessage: boolean;
  steerTurn: boolean;
  approveInteraction: boolean;
  interruptTurn: boolean;
  forkSession: boolean;
}

export interface AgentInfo {
  id: AgentId;
  displayName: string;
  installed: boolean;
  storagePath?: string;
  storageReadable: boolean;
  sessionCount: number;
  capabilities: AgentCapabilities;
  warnings: string[];
}

export type SessionControlMode = "discovered" | "attached" | "managed";

export type SessionStatus =
  "idle" | "running" | "waiting_approval" | "waiting_question" | "error";

export interface UnifiedSession {
  id: string;
  agentId: AgentId;
  nativeId: string;
  title: string;
  cwd: string;
  source: string;
  controlMode: SessionControlMode;
  status: SessionStatus;
  capabilities: AgentCapabilities;
  createdAt: string;
  updatedAt: string;
}

export type ToolKind =
  | "command"
  | "file_read"
  | "file_edit"
  | "search"
  | "web"
  | "mcp"
  | "subagent"
  | "other";

export type AssistantMessagePhase = "commentary" | "final";

export type UnifiedEvent =
  | {
      seq: number;
      ts: string;
      turnId?: string;
      type: "user_message";
      id: string;
      text: string;
    }
  | {
      seq: number;
      ts: string;
      turnId?: string;
      type: "assistant_text";
      id: string;
      text: string;
      phase?: AssistantMessagePhase;
      delta?: boolean;
    }
  | {
      seq: number;
      ts: string;
      turnId?: string;
      type: "assistant_thinking";
      id: string;
      text: string;
      delta?: boolean;
    }
  | {
      seq: number;
      ts: string;
      turnId?: string;
      type: "tool_call";
      callId: string;
      name: string;
      kind: ToolKind;
      summary?: string;
      input?: unknown;
      meta?: Record<string, unknown>;
      status: "running" | "done" | "error";
    }
  | {
      seq: number;
      ts: string;
      turnId?: string;
      type: "tool_result";
      callId: string;
      output: string;
      isError?: boolean;
      exitCode?: number;
    }
  | {
      seq: number;
      ts: string;
      turnId?: string;
      type: "turn_status";
      status: SessionStatus;
      error?: string;
    };

export interface SessionDelta {
  type: "session_upsert" | "session_removed";
  session?: UnifiedSession;
  sessionId: string;
}

export interface AuthStatus {
  authRequired: boolean;
  authenticated: boolean;
  adminKeyConfigured: boolean;
}

export type ConnectionState = "connected" | "reconnecting" | "offline";
