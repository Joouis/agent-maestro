import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { stream } from "hono/streaming";
import * as os from "os";
import * as path from "path";

import {
  ClaudeDriver,
  type ClaudeExternalPermissionHookPayload,
  SAFE_NATIVE_ID_PATTERN,
} from "../../agents/drivers/claudeDriver";
import {
  CLAUDE_HOOK_MANAGED_HEADER,
  ClaudeHookConfigError,
} from "../../agents/drivers/claudeHookConfig";
import {
  type CwdValidationOptions,
  captureDirectoryIdentity,
  isSameDirectory,
  isUnsafeRecentRoot,
  isWithinRoot,
  listAllowedSubdirectories,
  resolveLocalRealpath,
  resolveUnsafeRecentAnchors,
} from "../../agents/drivers/cwdValidation";
import type { SessionHub } from "../../agents/sessionHub";
import {
  AgentControlError,
  type AgentControlErrorCode,
  type PodiumSettings,
  type SessionDelta,
  type SessionStreamEvent,
} from "../../agents/types";
import { logger } from "../../utils/logger";
import { ErrorResponseSchema } from "../schemas/common";
import {
  AgentIdSchema,
  AgentInfoSchema,
  ClaudePermissionHookPayloadSchema,
  CreateSessionRequestSchema,
  CreateSessionResponseSchema,
  ForkSessionRequestSchema,
  ForkSessionResponseSchema,
  InteractionReplyRequestSchema,
  InteractionReplyResponseSchema,
  InterruptTurnResponseSchema,
  PodiumDirectoriesQuerySchema,
  PodiumDirectoriesResponseSchema,
  PodiumSettingsSchema,
  PodiumWorkspacesResponseSchema,
  RenameSessionRequestSchema,
  SendMessageRequestSchema,
  SendMessageResponseSchema,
  SessionConfigOptionsSchema,
  UnifiedEventSchema,
  UnifiedSessionSchema,
  UpdatePodiumSettingsRequestSchema,
  UpdateSessionConfigRequestSchema,
} from "../schemas/podium";

const PODIUM_SSE_KEEPALIVE_MS = 15_000;
const MAX_RECENT_WORKSPACES = 20;

export interface PodiumSettingsController {
  getPodiumSettings(): Promise<PodiumSettings>;
  setAwayMode(awayMode: boolean): Promise<PodiumSettings>;
  installClaudeHook(): Promise<PodiumSettings>;
  uninstallClaudeHook(): Promise<PodiumSettings>;
}

export interface PodiumWorkspaceFolder {
  name: string;
  path: string;
}

export interface PodiumRoutesOptions {
  hub?: SessionHub;
  getHub?: () => SessionHub;
  settingsController?: PodiumSettingsController;
  keepAliveMs?: number;
  /** Returns currently open local (`file://`) VS Code workspace folders. */
  getWorkspaceFolders?: () => PodiumWorkspaceFolder[];
  /** Mirrors `agent-maestro.allowOutsideWorkspaceAccess` (defaults to `false`). */
  getAllowOutsideWorkspaceAccess?: () => boolean;
  /** Returns resolved agent storage homes (excluded from eligible recent dirs). */
  getAgentHomes?: () => string[];
  /** Optional platform override for deterministic cross-platform tests. */
  platform?: NodeJS.Platform;
  /** Optional homedir override for deterministic tests. */
  getHomedir?: () => string;
}

const listAgentsRoute = createRoute({
  method: "get",
  path: "/agents",
  tags: ["Podium"],
  summary: "Probe registered local agent drivers and capabilities",
  request: {
    query: z.object({
      refresh: z.string().optional(),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.array(AgentInfoSchema),
        },
      },
      description: "Agent probe results",
    },
  },
});

const getAgentConfigOptionsRoute = createRoute({
  method: "get",
  path: "/agents/{agentId}/config-options",
  tags: ["Podium"],
  summary:
    "List selectable models, reasoning efforts, and permission modes for an agent",
  request: {
    params: z.object({
      agentId: AgentIdSchema,
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: SessionConfigOptionsSchema,
        },
      },
      description: "Available configuration options for the agent",
    },
    400: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Unsupported operation",
    },
    404: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Agent not found",
    },
    409: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Session state conflict",
    },
    500: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Unexpected internal error",
    },
    503: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Agent runtime unavailable",
    },
  },
});

const listSessionsRoute = createRoute({
  method: "get",
  path: "/sessions",
  tags: ["Podium"],
  summary: "List discovered sessions across agents",
  request: {
    query: z.object({
      agentId: AgentIdSchema.optional(),
      limit: z.coerce.number().int().min(1).max(500).optional(),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.array(UnifiedSessionSchema),
        },
      },
      description: "Unified sessions sorted by updatedAt descending",
    },
  },
});

const createSessionRoute = createRoute({
  method: "post",
  path: "/sessions",
  tags: ["Podium"],
  summary: "Create a new native agent session and submit its initial prompt",
  request: {
    body: {
      content: {
        "application/json": {
          schema: CreateSessionRequestSchema,
        },
      },
      required: true,
    },
  },
  responses: {
    201: {
      content: {
        "application/json": {
          schema: CreateSessionResponseSchema,
        },
      },
      description: "New session created and turn 1 submitted",
    },
    400: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Invalid working directory, prompt, or configuration",
    },
    403: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Workspace directory outside boundary or untrusted",
    },
    404: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Agent driver not registered",
    },
    409: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Idempotency key conflict or uncertain prior dispatch",
    },
    500: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Unexpected internal error",
    },
    503: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Agent CLI or runtime unavailable",
    },
  },
});

const getPodiumWorkspacesRoute = createRoute({
  method: "get",
  path: "/podium/workspaces",
  tags: ["Podium"],
  summary: "List suggested VS Code and recent session workspaces for New Chat",
  responses: {
    200: {
      content: {
        "application/json": {
          schema: PodiumWorkspacesResponseSchema,
        },
      },
      description: "Suggested workspace directories and boundary policy",
    },
    403: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Forbidden",
    },
    500: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Unexpected internal error",
    },
    503: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Service unavailable",
    },
  },
});

const getPodiumDirectoriesRoute = createRoute({
  method: "get",
  path: "/podium/directories",
  tags: ["Podium"],
  summary: "List subdirectories inside an allowed local workspace directory",
  request: {
    query: PodiumDirectoriesQuerySchema,
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: PodiumDirectoriesResponseSchema,
        },
      },
      description: "Canonical path, optional parent, and subdirectories",
    },
    400: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Invalid or non-existent directory path",
    },
    403: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Directory outside allowed workspace boundary or unreadable",
    },
    500: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Unexpected internal error",
    },
    503: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Service unavailable",
    },
  },
});

const getSessionRoute = createRoute({
  method: "get",
  path: "/sessions/{id}",
  tags: ["Podium"],
  summary: "Get metadata for a single session",
  request: {
    params: z.object({
      id: z.string().min(1),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: UnifiedSessionSchema,
        },
      },
      description: "Session metadata",
    },
    404: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Session not found",
    },
  },
});

const forkSessionRoute = createRoute({
  method: "post",
  path: "/sessions/{id}/fork",
  tags: ["Podium"],
  summary:
    "Fork an existing persisted session (busy or idle) into a new independent session",
  request: {
    params: z.object({
      id: z.string().min(1),
    }),
    body: {
      content: {
        "application/json": {
          schema: ForkSessionRequestSchema,
        },
      },
      required: false,
    },
  },
  responses: {
    201: {
      content: {
        "application/json": {
          schema: ForkSessionResponseSchema,
        },
      },
      description: "Forked session created",
    },
    400: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description:
        "Invalid request body, invalid cwd, or session cannot be forked",
    },
    403: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description:
        "Session workspace is outside allowed workspace boundary or untrusted",
    },
    404: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Source session not found",
    },
    409: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Idempotency key conflict or uncertain prior fork",
    },
    500: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Unexpected internal error",
    },
    503: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Agent CLI or runtime unavailable",
    },
  },
});

const renameSessionRoute = createRoute({
  method: "patch",
  path: "/sessions/{id}",
  tags: ["Podium"],
  summary: "Rename an agent session in its native storage",
  request: {
    params: z.object({
      id: z.string().min(1),
    }),
    body: {
      content: {
        "application/json": {
          schema: RenameSessionRequestSchema,
        },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: UnifiedSessionSchema,
        },
      },
      description: "Updated session metadata",
    },
    400: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Invalid title or agent does not support renaming",
    },
    404: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Session not found",
    },
    409: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Session is busy or a turn is in progress",
    },
    500: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Unexpected internal error",
    },
    503: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Agent runtime unavailable",
    },
  },
});

const getSessionConfigOptionsRoute = createRoute({
  method: "get",
  path: "/sessions/{id}/config-options",
  tags: ["Podium"],
  summary:
    "List selectable models, reasoning efforts, and permission modes for a session",
  request: {
    params: z.object({
      id: z.string().min(1),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: SessionConfigOptionsSchema,
        },
      },
      description: "Available configuration options for this session",
    },
    400: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Unsupported operation",
    },
    404: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Session not found",
    },
    409: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Session state conflict",
    },
    500: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Unexpected internal error",
    },
    503: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Agent runtime unavailable",
    },
  },
});

const updateSessionConfigRoute = createRoute({
  method: "patch",
  path: "/sessions/{id}/config",
  tags: ["Podium"],
  summary: "Update model, reasoning effort, or permission mode for a session",
  request: {
    params: z.object({
      id: z.string().min(1),
    }),
    body: {
      content: {
        "application/json": {
          schema: UpdateSessionConfigRequestSchema,
        },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: UnifiedSessionSchema,
        },
      },
      description: "Updated session metadata",
    },
    400: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Invalid configuration value or unsupported option",
    },
    404: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Session not found",
    },
    409: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Session is busy or a turn is in progress",
    },
    500: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Unexpected internal error",
    },
    503: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Agent runtime unavailable",
    },
  },
});

const getSessionEventsRoute = createRoute({
  method: "get",
  path: "/sessions/{id}/events",
  tags: ["Podium"],
  summary: "Fetch session events as JSON or stream live updates via SSE",
  request: {
    params: z.object({
      id: z.string().min(1),
    }),
    query: z.object({
      afterSeq: z.coerce.number().int().min(0).optional(),
      stream: z.string().optional(),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.array(UnifiedEventSchema),
        },
        "text/event-stream": {
          schema: z.string(),
        },
      },
      description: "Session event list or live SSE stream",
    },
    404: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Session not found",
    },
  },
});

const globalEventsRoute = createRoute({
  method: "get",
  path: "/events",
  tags: ["Podium"],
  summary: "Global SSE stream for session list updates",
  responses: {
    200: {
      content: {
        "text/event-stream": {
          schema: z.string(),
        },
      },
      description: "Global SSE event stream",
    },
  },
});

const sendMessageRoute = createRoute({
  method: "post",
  path: "/sessions/{id}/messages",
  tags: ["Podium"],
  summary: "Send a follow-up or steering message to an agent session",
  request: {
    params: z.object({
      id: z.string().min(1),
    }),
    body: {
      content: {
        "application/json": {
          schema: SendMessageRequestSchema,
        },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: SendMessageResponseSchema,
        },
      },
      description: "Message sent or steered",
    },
    400: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Invalid request or unsupported operation",
    },
    404: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Session not found",
    },
    409: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Session writer lock held elsewhere or turn state conflict",
    },
    500: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Unexpected internal error",
    },
    503: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Agent runtime unavailable",
    },
  },
});

const interruptTurnRoute = createRoute({
  method: "post",
  path: "/sessions/{id}/interrupt",
  tags: ["Podium"],
  summary: "Interrupt the currently running turn for an agent session",
  request: {
    params: z.object({
      id: z.string().min(1),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: InterruptTurnResponseSchema,
        },
      },
      description: "Turn interrupted",
    },
    400: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Unsupported operation",
    },
    404: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Session not found",
    },
    409: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Turn is not currently running",
    },
    500: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Unexpected internal error",
    },
    503: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Agent runtime unavailable",
    },
  },
});

const respondInteractionRoute = createRoute({
  method: "post",
  path: "/sessions/{id}/interactions/{requestId}",
  tags: ["Podium"],
  summary: "Respond to a pending approval or user-input request",
  request: {
    params: z.object({
      id: z.string().min(1),
      requestId: z.string().min(1),
    }),
    body: {
      content: {
        "application/json": {
          schema: InteractionReplyRequestSchema,
        },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: InteractionReplyResponseSchema,
        },
      },
      description: "Interaction response delivered",
    },
    400: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Invalid reply for interaction kind",
    },
    404: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Session not found",
    },
    409: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Pending interaction not found or already resolved",
    },
    500: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Unexpected internal error",
    },
    503: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Agent runtime disconnected or unavailable",
    },
  },
});

const getPodiumSettingsRoute = createRoute({
  method: "get",
  path: "/podium/settings",
  tags: ["Podium"],
  summary: "Get Podium Away Mode and Claude remote approval hook status",
  responses: {
    200: {
      content: {
        "application/json": {
          schema: PodiumSettingsSchema,
        },
      },
      description: "Current Podium settings and Claude hook status",
    },
    503: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Podium settings controller unavailable",
    },
  },
});

const updatePodiumSettingsRoute = createRoute({
  method: "put",
  path: "/podium/settings",
  tags: ["Podium"],
  summary: "Update Podium Away Mode preference",
  request: {
    body: {
      content: {
        "application/json": {
          schema: UpdatePodiumSettingsRequestSchema,
        },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: PodiumSettingsSchema,
        },
      },
      description: "Updated Podium settings",
    },
    503: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Podium settings controller unavailable",
    },
  },
});

const installClaudeHookRoute = createRoute({
  method: "post",
  path: "/podium/hooks/claude/install",
  tags: ["Podium"],
  summary: "Install or repair the Claude Code PermissionRequest HTTP hook",
  responses: {
    200: {
      content: {
        "application/json": {
          schema: PodiumSettingsSchema,
        },
      },
      description: "Hook installed and updated Podium settings returned",
    },
    400: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Unsupported environment or invalid Claude settings.json",
    },
    409: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Settings file lock conflict",
    },
    500: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Failed to install Claude hook",
    },
    503: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "SecretStorage or settings controller unavailable",
    },
  },
});

const uninstallClaudeHookRoute = createRoute({
  method: "delete",
  path: "/podium/hooks/claude",
  tags: ["Podium"],
  summary:
    "Uninstall the Claude Code PermissionRequest HTTP hook and revoke secret",
  responses: {
    200: {
      content: {
        "application/json": {
          schema: PodiumSettingsSchema,
        },
      },
      description: "Hook removed and updated Podium settings returned",
    },
    400: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Unsupported environment or invalid Claude settings.json",
    },
    409: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Settings file lock conflict",
    },
    500: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Failed to uninstall Claude hook",
    },
    503: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "SecretStorage or settings controller unavailable",
    },
  },
});

function controlErrorStatus(
  code: AgentControlErrorCode,
): 400 | 403 | 404 | 409 | 503 {
  switch (code) {
    case "session_not_found":
      return 404;
    case "unsupported":
    case "invalid_cwd":
      return 400;
    case "workspace_forbidden":
      return 403;
    case "idempotency_conflict":
    case "session_busy":
    case "interaction_not_found":
    case "turn_not_running":
    case "turn_in_progress":
      return 409;
    case "runtime_unavailable":
      return 503;
  }
}

function toControlErrorResponse(
  error: unknown,
  logContext: string,
  fallbackMessage: string,
): {
  status: 400 | 404 | 409 | 500 | 503;
  body: { message: string; code?: string };
} {
  if (error instanceof AgentControlError) {
    const rawStatus = controlErrorStatus(error.code);
    return {
      status: rawStatus === 403 ? 500 : rawStatus,
      body: { message: error.message, code: error.code },
    };
  }
  logger.error(`${logContext}:`, error);
  return {
    status: 500,
    body: { message: fallbackMessage },
  };
}

function toMutationErrorResponse(
  error: unknown,
  logContext: string,
  fallbackMessage: string,
): {
  status: 400 | 403 | 404 | 409 | 500 | 503;
  body: { message: string; code?: string; sessionId?: string };
} {
  if (error instanceof AgentControlError) {
    return {
      status: controlErrorStatus(error.code),
      body: {
        message: error.message,
        code: error.code,
        ...(error.sessionId ? { sessionId: error.sessionId } : {}),
      },
    };
  }
  logger.error(`${logContext}:`, error);
  return {
    status: 500,
    body: { message: fallbackMessage },
  };
}

function toDirectoriesErrorResponse(
  error: unknown,
  logContext: string,
  fallbackMessage: string,
): {
  status: 400 | 403 | 500 | 503;
  body: { message: string; code?: string };
} {
  if (error instanceof AgentControlError) {
    const rawStatus = controlErrorStatus(error.code);
    return {
      status: rawStatus === 404 || rawStatus === 409 ? 500 : rawStatus,
      body: { message: error.message, code: error.code },
    };
  }
  logger.error(`${logContext}:`, error);
  return {
    status: 500,
    body: { message: fallbackMessage },
  };
}

function toWorkspacesErrorResponse(
  error: unknown,
  logContext: string,
  fallbackMessage: string,
): {
  status: 403 | 500 | 503;
  body: { message: string; code?: string };
} {
  if (error instanceof AgentControlError) {
    const rawStatus = controlErrorStatus(error.code);
    return {
      status: rawStatus === 403 || rawStatus === 503 ? rawStatus : 500,
      body: { message: error.message, code: error.code },
    };
  }
  logger.error(`${logContext}:`, error);
  return {
    status: 500,
    body: { message: fallbackMessage },
  };
}

function formatSseFrame(
  eventName: string,
  data: unknown,
  id?: string | number,
): string {
  const lines: string[] = [];
  if (id !== undefined) {
    lines.push(`id: ${id}`);
  }
  lines.push(`event: ${eventName}`);
  lines.push(`data: ${JSON.stringify(data)}`);
  return `${lines.join("\n")}\n\n`;
}

function parseNonNegativeInt(raw: string | undefined): number {
  if (!raw) {
    return 0;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function getNodeOutgoingResponse(c: Context):
  | {
      once?: (ev: string, cb: () => void) => void;
      off?: (ev: string, cb: () => void) => void;
    }
  | undefined {
  const env = c.env as
    | {
        outgoing?: {
          once?: (ev: string, cb: () => void) => void;
          off?: (ev: string, cb: () => void) => void;
        };
      }
    | undefined;
  return env?.outgoing;
}

function toHookConfigErrorResponse(
  error: unknown,
  logContext: string,
  fallbackMessage: string,
): { status: 400 | 409 | 500 | 503; body: { message: string; code?: string } } {
  if (error instanceof AgentControlError) {
    const status = controlErrorStatus(error.code);
    return {
      status: status === 403 || status === 404 ? 500 : status,
      body: { message: error.message, code: error.code },
    };
  }
  if (error instanceof ClaudeHookConfigError) {
    switch (error.code) {
      case "unsupported":
      case "invalid_settings":
        return { status: 400, body: { message: error.message } };
      case "lock_timeout":
        return { status: 409, body: { message: error.message } };
      default:
        return { status: 500, body: { message: error.message } };
    }
  }
  logger.error(`${logContext}:`, error);
  return {
    status: 500,
    body: { message: fallbackMessage },
  };
}

export function registerPodiumRoutes(
  app: OpenAPIHono,
  options: PodiumRoutesOptions,
): void {
  const { keepAliveMs = PODIUM_SSE_KEEPALIVE_MS, settingsController } = options;
  const platform = options.platform ?? process.platform;
  const getHomedir = options.getHomedir ?? os.homedir;
  const getWorkspaceFolders = options.getWorkspaceFolders ?? (() => []);
  const getAllowOutsideWorkspaceAccess =
    options.getAllowOutsideWorkspaceAccess ?? (() => false);
  const getAgentHomes = options.getAgentHomes ?? (() => []);
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const validationOptions: CwdValidationOptions = {
    platform,
    homedir: getHomedir,
  };

  const resolveCanonicalVscodeWorkspaces = async (): Promise<
    Array<{ path: string; name: string; source: "vscode" }>
  > => {
    const rawFolders = getWorkspaceFolders();
    const resolved: Array<{ path: string; name: string; source: "vscode" }> =
      [];
    for (const folder of rawFolders) {
      try {
        const canonical = await resolveLocalRealpath(
          folder.path,
          validationOptions,
        );
        let duplicate = false;
        for (const existing of resolved) {
          if (
            await isSameDirectory(existing.path, canonical, validationOptions)
          ) {
            duplicate = true;
            break;
          }
        }
        if (!duplicate) {
          resolved.push({
            path: canonical,
            name: folder.name || pathApi.basename(canonical) || canonical,
            source: "vscode",
          });
        }
      } catch {
        // Ignore unavailable/non-local/deleted workspace entries.
      }
    }
    return resolved;
  };

  const resolveEligibleRecentWorkspaces = async (
    hub: SessionHub,
    vscodeWorkspaces: ReadonlyArray<{ path: string }>,
    optionsArg?: { matchCanonicalCwd?: string },
  ): Promise<
    Array<{
      path: string;
      name: string;
      source: "recent";
      lastUsedAt?: string;
    }>
  > => {
    const sessions = await hub.listSessions({ limit: 50 });
    const agentHomes = getAgentHomes();
    const unsafeRecentAnchors = await resolveUnsafeRecentAnchors(
      agentHomes,
      validationOptions,
    );
    const recentValidationOptions: CwdValidationOptions = {
      ...validationOptions,
      unsafeRecentAnchors,
    };
    const seenRawCwds = new Set<string>();
    const recent: Array<{
      path: string;
      name: string;
      source: "recent";
      lastUsedAt?: string;
    }> = [];

    for (const session of sessions) {
      if (
        !optionsArg?.matchCanonicalCwd &&
        recent.length >= MAX_RECENT_WORKSPACES
      ) {
        break;
      }
      const rawCwd = session.cwd?.trim();
      if (!rawCwd || seenRawCwds.has(rawCwd)) {
        continue;
      }
      seenRawCwds.add(rawCwd);
      let canonical: string;
      try {
        canonical = await resolveLocalRealpath(rawCwd, recentValidationOptions);
      } catch {
        continue;
      }
      if (
        await isUnsafeRecentRoot(canonical, agentHomes, recentValidationOptions)
      ) {
        continue;
      }
      if (optionsArg?.matchCanonicalCwd) {
        if (
          await isSameDirectory(
            canonical,
            optionsArg.matchCanonicalCwd,
            recentValidationOptions,
          )
        ) {
          return [
            {
              path: canonical,
              name: pathApi.basename(canonical) || canonical,
              source: "recent",
              ...(session.updatedAt ? { lastUsedAt: session.updatedAt } : {}),
            },
          ];
        }
        continue;
      }
      let matchesVscode = false;
      for (const ws of vscodeWorkspaces) {
        if (
          await isSameDirectory(ws.path, canonical, recentValidationOptions)
        ) {
          matchesVscode = true;
          break;
        }
      }
      if (matchesVscode) {
        continue;
      }
      let duplicate = false;
      for (const existing of recent) {
        if (
          await isSameDirectory(
            existing.path,
            canonical,
            recentValidationOptions,
          )
        ) {
          duplicate = true;
          break;
        }
      }
      if (!duplicate) {
        recent.push({
          path: canonical,
          name: pathApi.basename(canonical) || canonical,
          source: "recent",
          ...(session.updatedAt ? { lastUsedAt: session.updatedAt } : {}),
        });
      }
    }
    return recent;
  };

  const resolveHub = (): SessionHub => {
    const resolved = options.getHub ? options.getHub() : options.hub;
    if (!resolved) {
      throw new Error("SessionHub is not configured");
    }
    return resolved;
  };

  app.openapi(listAgentsRoute, async (c) => {
    const { refresh } = c.req.valid("query");
    const forceRefresh = refresh === "1" || refresh === "true";
    const agents = await resolveHub().probeAgents(
      forceRefresh ? { refresh: true } : undefined,
    );
    return c.json(agents, 200);
  });

  app.openapi(getAgentConfigOptionsRoute, async (c) => {
    const { agentId } = c.req.valid("param");
    try {
      const options = await resolveHub().getAgentConfigOptions(agentId);
      return c.json(options, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to load config options for agent ${agentId}`,
        "Failed to load agent configuration options",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(listSessionsRoute, async (c) => {
    const { agentId, limit } = c.req.valid("query");
    const sessions = await resolveHub().listSessions({ agentId, limit });
    return c.json(sessions, 200);
  });

  const authorizeWorkspaceCwd = async (
    hub: SessionHub,
    rawCwd: string,
  ): Promise<{
    canonicalCwd: string;
    cwdIdentity: Awaited<ReturnType<typeof captureDirectoryIdentity>>;
  }> => {
    const canonicalCwd = await resolveLocalRealpath(rawCwd, validationOptions);
    const cwdIdentity = await captureDirectoryIdentity(
      canonicalCwd,
      validationOptions,
    );
    const allowOutside = getAllowOutsideWorkspaceAccess();
    if (!allowOutside) {
      const vscodeWorkspaces = await resolveCanonicalVscodeWorkspaces();
      let allowed = false;
      for (const ws of vscodeWorkspaces) {
        if (await isWithinRoot(ws.path, canonicalCwd, validationOptions)) {
          allowed = true;
          break;
        }
      }
      if (!allowed) {
        const matchedRecent = await resolveEligibleRecentWorkspaces(
          hub,
          vscodeWorkspaces,
          { matchCanonicalCwd: canonicalCwd },
        );
        if (matchedRecent.length > 0) {
          allowed = true;
        }
      }
      if (!allowed) {
        throw new AgentControlError(
          "workspace_forbidden",
          "Directory is outside open VS Code workspaces. Open a folder in VS Code, pick an eligible recent project, or enable 'agent-maestro.allowOutsideWorkspaceAccess' in VS Code settings.",
        );
      }
    }
    return { canonicalCwd, cwdIdentity };
  };

  app.openapi(createSessionRoute, async (c) => {
    const body = c.req.valid("json");
    const hub = resolveHub();
    try {
      const { canonicalCwd, cwdIdentity: authorizedCwdIdentity } =
        await authorizeWorkspaceCwd(hub, body.cwd);

      const result = await hub.createSession({
        agentId: body.agentId,
        cwd: canonicalCwd,
        cwdIdentity: authorizedCwdIdentity,
        text: body.text,
        ...(body.clientRequestId
          ? { clientRequestId: body.clientRequestId }
          : {}),
        ...(body.config ? { config: body.config } : {}),
      });

      // Log only safe metadata — never log user prompt text.
      logger.info(
        `Created Podium session: agentId=${body.agentId} nativeId=${result.session.nativeId} cwd=${canonicalCwd}${body.config ? ` config=${JSON.stringify(body.config)}` : ""}`,
      );
      return c.json(result, 201);
    } catch (error) {
      const err = toMutationErrorResponse(
        error,
        `Failed to create session for agent ${body.agentId}`,
        "Failed to create session",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(getPodiumWorkspacesRoute, async (c) => {
    try {
      const hub = resolveHub();
      const allowOutsideWorkspaceAccess = getAllowOutsideWorkspaceAccess();
      const vscodeWorkspaces = await resolveCanonicalVscodeWorkspaces();
      const recentWorkspaces = await resolveEligibleRecentWorkspaces(
        hub,
        vscodeWorkspaces,
      );

      let homeDir: string | null = null;
      if (allowOutsideWorkspaceAccess) {
        try {
          homeDir = await resolveLocalRealpath(getHomedir(), validationOptions);
        } catch {
          homeDir = null;
        }
      }

      return c.json(
        {
          vscodeWorkspaces,
          recentWorkspaces,
          homeDir,
          allowOutsideWorkspaceAccess,
        },
        200,
      );
    } catch (error) {
      const err = toWorkspacesErrorResponse(
        error,
        "Failed to discover Podium workspaces",
        "Failed to load workspace suggestions",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(getPodiumDirectoriesRoute, async (c) => {
    const { path: rawPath, showHidden } = c.req.valid("query");
    try {
      const allowOutside = getAllowOutsideWorkspaceAccess();
      const vscodeWorkspaces = await resolveCanonicalVscodeWorkspaces();
      const allowedRoots = vscodeWorkspaces.map((w) => w.path);

      let targetDir: string;
      if (rawPath) {
        targetDir = await resolveLocalRealpath(rawPath, validationOptions);
      } else if (allowedRoots.length > 0) {
        targetDir = allowedRoots[0];
      } else if (allowOutside) {
        targetDir = await resolveLocalRealpath(getHomedir(), validationOptions);
      } else {
        throw new AgentControlError(
          "workspace_forbidden",
          "Directory is outside open VS Code workspaces. Open a folder in VS Code, pick an eligible recent project, or enable 'agent-maestro.allowOutsideWorkspaceAccess' in VS Code settings.",
        );
      }

      const listing = await listAllowedSubdirectories(
        targetDir,
        {
          allowOutsideWorkspaceAccess: allowOutside,
          allowedRoots,
          showHidden,
        },
        validationOptions,
      );
      return c.json(listing, 200);
    } catch (error) {
      const err = toDirectoriesErrorResponse(
        error,
        "Failed to list Podium directories",
        "Failed to list directories",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(getSessionRoute, async (c) => {
    const { id } = c.req.valid("param");
    const session = await resolveHub().getSession(id);
    if (!session) {
      return c.json({ message: "Session not found" }, 404);
    }
    return c.json(session, 200);
  });

  // Normalize empty/whitespace POST bodies on `/sessions/:id/fork` before
  // `@hono/zod-openapi` runs JSON validation so callers can send empty bodies
  // with or without `Content-Type: application/json`. Uses a single-pass peek
  // (up to 1024 bytes) and forwards any unread chunks cleanly without `.clone()`
  // tee cancellation deadlocks on chunked requests.
  const FORK_EMPTY_BODY_PEEK_BYTES = 1024;
  app.use("/sessions/:id/fork", async (c, next) => {
    if (c.req.method === "POST") {
      const contentLengthHeader = c.req.raw.headers
        .get("content-length")
        ?.trim();
      const declaredLen =
        contentLengthHeader !== undefined && /^\d+$/.test(contentLengthHeader)
          ? Number(contentLengthHeader)
          : NaN;
      const replaceRawRequest = (rewritten: Request) => {
        Object.defineProperty(c.req, "raw", {
          value: rewritten,
          configurable: true,
          writable: true,
        });
      };
      const buildEmptyJsonRequest = () => {
        const headers = new Headers(c.req.raw.headers);
        headers.set("content-type", "application/json");
        headers.set("content-length", "2");
        headers.delete("transfer-encoding");
        return new Request(c.req.raw.url, {
          method: "POST",
          headers,
          body: "{}",
        });
      };

      if (c.req.raw.body === null || declaredLen === 0) {
        replaceRawRequest(buildEmptyJsonRequest());
      } else if (
        Number.isNaN(declaredLen) ||
        (declaredLen > 0 && declaredLen <= FORK_EMPTY_BODY_PEEK_BYTES)
      ) {
        const reader = c.req.raw.body.getReader();
        let readBytes = 0;
        let exceeded = false;
        let streamDone = false;
        const chunks: Uint8Array[] = [];
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              streamDone = true;
              break;
            }
            if (!value || value.byteLength === 0) {
              continue;
            }
            chunks.push(value);
            readBytes += value.byteLength;
            if (readBytes > FORK_EMPTY_BODY_PEEK_BYTES) {
              exceeded = true;
              break;
            }
          }
        } catch (err) {
          await reader.cancel().catch(() => undefined);
          throw err;
        }

        if (!exceeded && streamDone) {
          const buf = Buffer.concat(chunks);
          if (buf.toString("utf8").trim().length === 0) {
            replaceRawRequest(buildEmptyJsonRequest());
          } else {
            const headers = new Headers(c.req.raw.headers);
            headers.set("content-length", String(buf.byteLength));
            headers.delete("transfer-encoding");
            replaceRawRequest(
              new Request(c.req.raw.url, {
                method: "POST",
                headers,
                body: buf,
              }),
            );
          }
        } else {
          // Reconstruct a single-pass ReadableStream that replays peeked chunks
          // followed by the remaining chunks from `reader`.
          let chunkIdx = 0;
          const replayStream = new ReadableStream<Uint8Array>({
            async pull(controller) {
              if (chunkIdx < chunks.length) {
                controller.enqueue(chunks[chunkIdx++]);
                return;
              }
              while (true) {
                const { done, value } = await reader.read();
                if (done) {
                  controller.close();
                  return;
                }
                if (value && value.byteLength > 0) {
                  controller.enqueue(value);
                  return;
                }
              }
            },
            async cancel(reason) {
              await reader.cancel(reason).catch(() => undefined);
            },
          });
          const headers = new Headers(c.req.raw.headers);
          const init = {
            method: "POST",
            headers,
            body: replayStream,
            duplex: "half",
          } as RequestInit;
          replaceRawRequest(new Request(c.req.raw.url, init));
        }
      }
    }
    await next();
  });

  app.openapi(forkSessionRoute, async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json") ?? {};
    const hub = resolveHub();
    try {
      // Check idempotency BEFORE looking up or authorizing the source session
      // so retries still replay (or surface 409 uncertain/conflict) even if the
      // source session was deleted or rotated after the original fork.
      if (body.clientRequestId !== undefined) {
        const replayed = await hub.tryReplayForkIdempotency(id, {
          ...(body.title !== undefined ? { title: body.title } : {}),
          clientRequestId: body.clientRequestId,
        });
        if (replayed) {
          return c.json(replayed, 201);
        }
      }

      const sourceSession = await hub.getSession(id);
      if (!sourceSession) {
        throw new AgentControlError("session_not_found", "Session not found");
      }
      let rawCwd = sourceSession.cwd?.trim() || "";
      if (!rawCwd) {
        rawCwd = (await hub.hydrateSessionCwd(id))?.trim() || "";
      }
      if (!rawCwd) {
        throw new AgentControlError(
          "invalid_cwd",
          "Source session has no valid local working directory to fork",
        );
      }

      const { canonicalCwd, cwdIdentity } = await authorizeWorkspaceCwd(
        hub,
        rawCwd,
      );

      const result = await hub.forkSession(id, {
        canonicalCwd,
        cwdIdentity,
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.clientRequestId !== undefined
          ? { clientRequestId: body.clientRequestId }
          : {}),
      });

      logger.info(
        `Forked Podium session: source=${id} child=${result.session.id} cwd=${canonicalCwd}`,
      );
      return c.json(result, 201);
    } catch (error) {
      const err = toMutationErrorResponse(
        error,
        `Failed to fork session ${id}`,
        "Failed to fork session",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(renameSessionRoute, async (c) => {
    const { id } = c.req.valid("param");
    const { title } = c.req.valid("json");
    try {
      const updated = await resolveHub().renameSession(id, title);
      return c.json(updated, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to rename session ${id}`,
        "Failed to rename session",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(getSessionConfigOptionsRoute, async (c) => {
    const { id } = c.req.valid("param");
    try {
      const options = await resolveHub().getSessionConfigOptions(id);
      return c.json(options, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to load config options for session ${id}`,
        "Failed to load session configuration options",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(updateSessionConfigRoute, async (c) => {
    const { id } = c.req.valid("param");
    const patch = c.req.valid("json");
    try {
      const updated = await resolveHub().updateSessionConfig(id, patch);
      return c.json(updated, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to update configuration for session ${id}`,
        "Failed to update session configuration",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(globalEventsRoute, (c) => {
    const hub = resolveHub();
    c.header("Content-Type", "text/event-stream; charset=utf-8");
    c.header("Cache-Control", "no-cache, no-transform");
    c.header("Connection", "keep-alive");
    c.header("X-Accel-Buffering", "no");

    return stream(c, async (sseStream) => {
      let closed = false;
      let writeChain: Promise<void> = Promise.resolve();
      let unsubscribePodiumState: (() => void) | undefined;
      let unsubscribeGlobal: (() => void) | undefined;
      let keepAliveTimer: NodeJS.Timeout | undefined;
      let offDispose: (() => void) | undefined;
      let resolveFinish: (() => void) | undefined;

      const outgoing = getNodeOutgoingResponse(c);
      const done = () => {
        if (closed) {
          return;
        }
        closed = true;
        if (keepAliveTimer) {
          clearInterval(keepAliveTimer);
          keepAliveTimer = undefined;
        }
        offDispose?.();
        offDispose = undefined;
        outgoing?.off?.("close", done);
        c.req.raw.signal.removeEventListener("abort", done);
        unsubscribePodiumState?.();
        unsubscribePodiumState = undefined;
        unsubscribeGlobal?.();
        unsubscribeGlobal = undefined;
        resolveFinish?.();
      };

      const finishPromise = new Promise<void>((resolve) => {
        resolveFinish = resolve;
      });

      const enqueue = (chunk: string) => {
        if (closed || sseStream.aborted) {
          done();
          return;
        }
        writeChain = writeChain
          .then(async () => {
            if (closed || sseStream.aborted) {
              done();
              return;
            }
            await sseStream.write(chunk);
            if (sseStream.aborted) {
              done();
            }
          })
          .catch((error) => {
            logger.debug("Global SSE stream write failed:", error);
            done();
          });
      };

      if (c.req.raw.signal.aborted || sseStream.aborted) {
        done();
        return;
      }

      try {
        offDispose = hub.onDispose(done);
        sseStream.onAbort(done);
        // Bind Node ServerResponse `close` (never `incoming.close`, which fires
        // immediately on zero-body GET requests in Node 22+).
        outgoing?.once?.("close", done);
        c.req.raw.signal.addEventListener("abort", done, { once: true });

        keepAliveTimer = setInterval(() => {
          enqueue(": keep-alive\n\n");
        }, keepAliveMs);
        keepAliveTimer.unref();

        // Register listeners BEFORE calling `enqueue` so an immediate abort
        // during `enqueue` cannot leak subscriptions registered afterwards.
        unsubscribePodiumState = hub.subscribePodiumState(
          (settings: PodiumSettings) => {
            enqueue(formatSseFrame("podium_state", settings));
          },
        );

        unsubscribeGlobal = hub.subscribeGlobal((delta: SessionDelta) => {
          enqueue(formatSseFrame(delta.type, delta));
        });

        // Send initial comment so proxies flush response headers immediately.
        enqueue(": connected\n\n");

        if (c.req.raw.signal.aborted || sseStream.aborted) {
          done();
        } else if (settingsController && !closed) {
          // Push an initial `podium_state` snapshot reflecting post-subscribe
          // `activeClients` so slow startup GET responses cannot race ahead.
          void settingsController
            .getPodiumSettings()
            .then((settings) => {
              if (!closed) {
                enqueue(formatSseFrame("podium_state", settings));
              }
            })
            .catch((error) => {
              logger.debug(
                "Failed to send initial podium_state SSE frame:",
                error,
              );
            });
        }

        await finishPromise;
        await writeChain;
      } finally {
        done();
      }
    }) as never;
  });

  app.openapi(getSessionEventsRoute, async (c) => {
    const hub = resolveHub();
    const { id } = c.req.valid("param");
    const { afterSeq: queryAfterSeq, stream: streamParam } =
      c.req.valid("query");
    const accept = c.req.header("accept") ?? "";
    const wantsSse =
      streamParam === "1" ||
      streamParam === "true" ||
      accept.includes("text/event-stream");

    const lastEventIdSeq = parseNonNegativeInt(c.req.header("last-event-id"));
    const afterSeq = Math.max(queryAfterSeq ?? 0, lastEventIdSeq);

    if (!wantsSse) {
      const events = await hub.getEvents(id, afterSeq);
      if (events === undefined) {
        return c.json({ message: "Session not found" }, 404);
      }
      return c.json(events, 200);
    }

    const session = await hub.getSession(id);
    if (!session) {
      return c.json({ message: "Session not found" }, 404);
    }

    c.header("Content-Type", "text/event-stream; charset=utf-8");
    c.header("Cache-Control", "no-cache, no-transform");
    c.header("Connection", "keep-alive");
    c.header("X-Accel-Buffering", "no");

    return stream(c, async (sseStream) => {
      let closed = false;
      let highestSentSeq = afterSeq;
      let buffering = true;
      const liveBuffer: SessionStreamEvent[] = [];
      let writeChain: Promise<void> = Promise.resolve();
      let unsubscribeSession: (() => void) | undefined;
      let keepAliveTimer: NodeJS.Timeout | undefined;
      let offDispose: (() => void) | undefined;
      let resolveFinish: (() => void) | undefined;

      const outgoing = getNodeOutgoingResponse(c);
      const done = () => {
        if (closed) {
          return;
        }
        closed = true;
        if (keepAliveTimer) {
          clearInterval(keepAliveTimer);
          keepAliveTimer = undefined;
        }
        offDispose?.();
        offDispose = undefined;
        outgoing?.off?.("close", done);
        c.req.raw.signal.removeEventListener("abort", done);
        unsubscribeSession?.();
        unsubscribeSession = undefined;
        resolveFinish?.();
      };

      const finishPromise = new Promise<void>((resolve) => {
        resolveFinish = resolve;
      });

      const enqueue = (chunk: string) => {
        if (closed || sseStream.aborted) {
          done();
          return;
        }
        writeChain = writeChain
          .then(async () => {
            if (closed || sseStream.aborted) {
              done();
              return;
            }
            await sseStream.write(chunk);
            if (sseStream.aborted) {
              done();
            }
          })
          .catch((error) => {
            logger.debug(`Session SSE stream write failed for ${id}:`, error);
            done();
          });
      };

      const emitStreamEvent = (item: SessionStreamEvent) => {
        if (item.kind === "reset") {
          highestSentSeq = 0;
          enqueue(formatSseFrame("reset", { sessionId: id }));
          return;
        }
        if (item.kind === "interaction_request") {
          // Intentionally omit SSE `id:` so ephemeral interactions never advance
          // the JSONL `highestSentSeq` / `Last-Event-ID` cursor.
          enqueue(formatSseFrame("interaction_request", item.interaction));
          return;
        }
        if (item.kind === "interaction_resolved") {
          enqueue(formatSseFrame("interaction_resolved", item.resolution));
          return;
        }
        if (item.event.seq <= highestSentSeq) {
          return;
        }
        highestSentSeq = item.event.seq;
        enqueue(formatSseFrame("event", item.event, item.event.seq));
      };

      if (c.req.raw.signal.aborted || sseStream.aborted) {
        done();
        return;
      }

      try {
        // Subscribe before reading the snapshot so live appends during the async
        // snapshot read are buffered and replayed in order without gaps.
        unsubscribeSession = hub.subscribeSession(id, (item) => {
          if (buffering) {
            liveBuffer.push(item);
          } else {
            emitStreamEvent(item);
          }
        });

        if (!unsubscribeSession) {
          done();
          return;
        }

        offDispose = hub.onDispose(done);
        sseStream.onAbort(done);
        outgoing?.once?.("close", done);
        c.req.raw.signal.addEventListener("abort", done, { once: true });

        keepAliveTimer = setInterval(() => {
          enqueue(": keep-alive\n\n");
        }, keepAliveMs);
        keepAliveTimer.unref();

        if (c.req.raw.signal.aborted || sseStream.aborted) {
          done();
          await finishPromise;
          await writeChain;
          return;
        }

        enqueue(": connected\n\n");

        const initialEvents = (await hub.getEvents(id, afterSeq)) ?? [];
        for (const ev of initialEvents) {
          if (closed) {
            break;
          }
          if (ev.seq > highestSentSeq) {
            highestSentSeq = ev.seq;
            enqueue(formatSseFrame("event", ev, ev.seq));
          }
        }

        // Replay any currently pending interactions without advancing `highestSentSeq`.
        const initialPending = hub.getPendingInteractions(id);
        const replayedPendingIds = new Set<string>();
        for (const interaction of initialPending) {
          if (closed) {
            break;
          }
          replayedPendingIds.add(interaction.requestId);
          enqueue(formatSseFrame("interaction_request", interaction));
        }

        if (!closed) {
          enqueue(
            formatSseFrame("replay_complete", {
              sessionId: id,
              headSeq: highestSentSeq,
            }),
          );
        }

        buffering = false;
        for (const buffered of liveBuffer) {
          if (closed) {
            break;
          }
          if (
            buffered.kind === "interaction_request" &&
            replayedPendingIds.has(buffered.interaction.requestId)
          ) {
            continue;
          }
          emitStreamEvent(buffered);
        }
        liveBuffer.length = 0;

        await finishPromise;
        await writeChain;
      } finally {
        done();
      }
    }) as never;
  });

  app.openapi(sendMessageRoute, async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    try {
      const result = await resolveHub().sendMessage(id, body);
      return c.json(result, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to send message to session ${id}`,
        "Failed to send message",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(interruptTurnRoute, async (c) => {
    const { id } = c.req.valid("param");
    try {
      await resolveHub().interruptTurn(id);
      return c.json({ interrupted: true }, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to interrupt turn for session ${id}`,
        "Failed to interrupt turn",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(respondInteractionRoute, async (c) => {
    const { id, requestId } = c.req.valid("param");
    const body = c.req.valid("json");
    try {
      await resolveHub().respondInteraction(id, requestId, body);
      return c.json({ resolved: true }, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to respond to interaction ${requestId} for session ${id}`,
        "Failed to respond to interaction",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(getPodiumSettingsRoute, async (c) => {
    if (!settingsController) {
      return c.json({ message: "Podium settings controller unavailable" }, 503);
    }
    const settings = await settingsController.getPodiumSettings();
    return c.json(settings, 200);
  });

  app.openapi(updatePodiumSettingsRoute, async (c) => {
    if (!settingsController) {
      return c.json({ message: "Podium settings controller unavailable" }, 503);
    }
    const { awayMode } = c.req.valid("json");
    const settings = await settingsController.setAwayMode(awayMode);
    return c.json(settings, 200);
  });

  app.openapi(installClaudeHookRoute, async (c) => {
    if (!settingsController) {
      return c.json({ message: "Podium settings controller unavailable" }, 503);
    }
    try {
      const settings = await settingsController.installClaudeHook();
      return c.json(settings, 200);
    } catch (error) {
      const err = toHookConfigErrorResponse(
        error,
        "Failed to install Claude PermissionRequest hook",
        "Failed to install Claude remote approval hook",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(uninstallClaudeHookRoute, async (c) => {
    if (!settingsController) {
      return c.json({ message: "Podium settings controller unavailable" }, 503);
    }
    try {
      const settings = await settingsController.uninstallClaudeHook();
      return c.json(settings, 200);
    } catch (error) {
      const err = toHookConfigErrorResponse(
        error,
        "Failed to uninstall Claude PermissionRequest hook",
        "Failed to uninstall Claude remote approval hook",
      );
      return c.json(err.body, err.status);
    }
  });

  // Internal Claude Code HTTP `PermissionRequest` hook endpoint. Intentionally
  // registered with plain `app.post` (omitted from `/openapi.json`) and
  // protected by the app-level pre-parse hook guard + bodyLimit middleware.
  app.post("/hooks/claude/permission-request", async (c) => {
    const authSecretGeneration = c.get(
      "claudeHookSecretGeneration" as never,
    ) as number | undefined;
    if (typeof authSecretGeneration !== "number") {
      // Fail closed if the pre-parse hook guard did not authenticate this request.
      return c.json({ message: "Unauthorized hook request" }, 401);
    }

    let rawJson: unknown;
    try {
      rawJson = await c.req.json();
    } catch {
      return c.json({ message: "Invalid JSON payload" }, 400);
    }

    const parsed = ClaudePermissionHookPayloadSchema.safeParse(rawJson);
    if (!parsed.success) {
      return c.json({ message: "Invalid PermissionRequest hook payload" }, 400);
    }
    if (!SAFE_NATIVE_ID_PATTERN.test(parsed.data.session_id)) {
      return c.json({ message: "Invalid session_id in hook payload" }, 400);
    }

    const driver = resolveHub().getDriver("claude");
    if (!(driver instanceof ClaudeDriver)) {
      return c.json({}, 200);
    }

    const payload: ClaudeExternalPermissionHookPayload = {
      ...parsed.data,
      isManagedByAgentMaestro:
        c.req.header(CLAUDE_HOOK_MANAGED_HEADER)?.trim() === "1",
    };

    const decision = await driver.handleExternalPermissionHook(
      payload,
      authSecretGeneration,
      c.req.raw.signal,
    );
    return c.json(decision ?? {}, 200);
  });
}
