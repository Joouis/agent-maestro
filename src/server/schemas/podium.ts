import { z } from "@hono/zod-openapi";

import {
  AGENT_IDS,
  MAX_SESSION_TITLE_LENGTH,
  normalizeSessionTitle,
} from "../../agents/types";

export const AgentIdSchema = z.enum(AGENT_IDS);

export const MAX_MESSAGE_TEXT_LENGTH = 65_536;
export const MAX_CWD_PATH_LENGTH = 4_096;

const PATH_CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const CLIENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;

export const AgentCapabilitiesSchema = z.object({
  discoverSessions: z.boolean(),
  liveTail: z.boolean(),
  sendMessage: z.boolean(),
  steerTurn: z.boolean(),
  approveInteraction: z.boolean(),
  interruptTurn: z.boolean(),
  forkSession: z.boolean(),
  renameSession: z.boolean(),
  configureSession: z.boolean(),
  createSession: z.boolean(),
});

export const SessionConfigOptionSchema = z
  .object({
    value: z.string(),
    label: z.string(),
    description: z.string().optional(),
    dangerous: z.boolean().optional(),
    supportedEfforts: z.array(z.string()).optional(),
    defaultEffort: z.string().optional(),
  })
  .openapi("SessionConfigOption");

export const SessionConfigSchema = z
  .object({
    model: z.string().optional(),
    effort: z.string().optional(),
    permissionMode: z.string().optional(),
  })
  .openapi("SessionConfig");

export const SessionConfigOptionsSchema = z
  .object({
    models: z.array(SessionConfigOptionSchema),
    efforts: z.array(SessionConfigOptionSchema),
    permissionModes: z.array(SessionConfigOptionSchema),
    current: SessionConfigSchema.optional(),
    editable: z.object({
      model: z.boolean(),
      effort: z.boolean(),
      permissionMode: z.boolean(),
    }),
  })
  .openapi("SessionConfigOptions");

const CONFIG_VALUE_PATTERN = /^[^\s\x00-\x1f\x7f-][^\s\x00-\x1f\x7f]*$/;

export const SessionConfigOverrideFieldsSchema = z.object({
  model: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(
      CONFIG_VALUE_PATTERN,
      "Model value cannot start with '-' or contain whitespace/control characters",
    )
    .optional(),
  effort: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(
      CONFIG_VALUE_PATTERN,
      "Effort value cannot start with '-' or contain whitespace/control characters",
    )
    .optional(),
  permissionMode: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(
      CONFIG_VALUE_PATTERN,
      "Permission mode cannot start with '-' or contain whitespace/control characters",
    )
    .optional(),
});

export const UpdateSessionConfigRequestSchema =
  SessionConfigOverrideFieldsSchema.refine(
    (data) =>
      data.model !== undefined ||
      data.effort !== undefined ||
      data.permissionMode !== undefined,
    {
      message:
        "At least one configuration field (model, effort, or permissionMode) must be provided",
    },
  ).openapi("UpdateSessionConfigRequest");

export const AgentInfoSchema = z
  .object({
    id: AgentIdSchema,
    displayName: z.string(),
    installed: z.boolean(),
    cliAvailable: z.boolean().optional(),
    cliVersion: z.string().optional(),
    storagePath: z.string().optional(),
    storageReadable: z.boolean(),
    sessionCount: z.number().int().nonnegative(),
    sessionCountCapped: z.boolean().optional(),
    capabilities: AgentCapabilitiesSchema,
    warnings: z.array(z.string()),
  })
  .openapi("AgentInfo");

export const SessionControlModeSchema = z.enum([
  "discovered",
  "attached",
  "managed",
]);

export const SessionStatusSchema = z.enum([
  "idle",
  "running",
  "waiting_approval",
  "waiting_question",
  "error",
]);

export const SessionLockStateSchema = z.enum(["available", "busy"]);

export const InteractionKindSchema = z.enum([
  "command_approval",
  "file_change_approval",
  "user_input",
]);

export const ApprovalActionSchema = z.enum([
  "accept",
  "accept_session",
  "decline",
  "cancel",
]);

export const InteractionOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
});

export const InteractionQuestionSchema = z.object({
  id: z.string(),
  header: z.string(),
  question: z.string(),
  options: z.array(InteractionOptionSchema),
  multiSelect: z.boolean().optional(),
  allowCustomAnswer: z.boolean().optional(),
  isSecret: z.boolean().optional(),
});

export const PendingInteractionSchema = z
  .object({
    requestId: z.string(),
    sessionId: z.string(),
    turnId: z.string().optional(),
    ts: z.string(),
    kind: InteractionKindSchema,
    title: z.string(),
    detail: z.string().optional(),
    command: z.string().optional(),
    cwd: z.string().optional(),
    reason: z.string().optional(),
    sessionScopeSummary: z.string().optional(),
    sessionScopeRules: z.array(z.string()).optional(),
    actions: z.array(ApprovalActionSchema).optional(),
    questions: z.array(InteractionQuestionSchema).optional(),
  })
  .openapi("PendingInteraction");

export const UnifiedSessionSchema = z
  .object({
    id: z.string(),
    agentId: AgentIdSchema,
    nativeId: z.string(),
    title: z.string(),
    cwd: z.string(),
    source: z.string(),
    controlMode: SessionControlModeSchema,
    status: SessionStatusSchema,
    capabilities: AgentCapabilitiesSchema,
    config: SessionConfigSchema.optional(),
    lockState: SessionLockStateSchema.optional(),
    lockReason: z.string().optional(),
    lastError: z.string().optional(),
    forkedFrom: z.string().optional(),
    pendingInteractions: z.array(PendingInteractionSchema).optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi("UnifiedSession");

export const SendMessageRequestSchema = z
  .object({
    text: z.string().trim().min(1).max(MAX_MESSAGE_TEXT_LENGTH),
    mode: z.enum(["auto", "start", "steer"]).optional(),
  })
  .openapi("SendMessageRequest");

export const CreateSessionRequestSchema = z
  .object({
    agentId: AgentIdSchema,
    cwd: z
      .string()
      .trim()
      .min(1, "Working directory cannot be empty")
      .max(MAX_CWD_PATH_LENGTH)
      .refine((value) => !PATH_CONTROL_CHAR_PATTERN.test(value), {
        message: "Working directory cannot contain control characters",
      }),
    text: z.string().trim().min(1).max(MAX_MESSAGE_TEXT_LENGTH),
    clientRequestId: z
      .string()
      .trim()
      .regex(
        CLIENT_REQUEST_ID_PATTERN,
        "clientRequestId must be 8-128 characters using letters, numbers, '.', '_', or '-'",
      )
      .optional(),
    config: SessionConfigOverrideFieldsSchema.optional(),
  })
  .openapi("CreateSessionRequest");

export const CreateSessionResponseSchema = z
  .object({
    session: UnifiedSessionSchema,
    turnId: z.string().optional(),
  })
  .openapi("CreateSessionResponse");

export const ForkSessionRequestSchema = z
  .object({
    title: z
      .string()
      .transform(normalizeSessionTitle)
      .refine((value) => value.length >= 1, {
        message: "Session title cannot be empty",
      })
      .refine((value) => value.length <= MAX_SESSION_TITLE_LENGTH, {
        message: `Session title must be ${MAX_SESSION_TITLE_LENGTH} characters or fewer`,
      })
      .optional(),
    clientRequestId: z
      .string()
      .trim()
      .regex(
        CLIENT_REQUEST_ID_PATTERN,
        "clientRequestId must be 8-128 characters using letters, numbers, '.', '_', or '-'",
      )
      .optional(),
  })
  .openapi("ForkSessionRequest");

export const ForkSessionResponseSchema = z
  .object({
    session: UnifiedSessionSchema,
    forkedFrom: z.string(),
  })
  .openapi("ForkSessionResponse");

export const WorkspaceSuggestionSchema = z
  .object({
    path: z.string(),
    name: z.string(),
    source: z.enum(["vscode", "recent"]),
    lastUsedAt: z.string().optional(),
  })
  .openapi("WorkspaceSuggestion");

export const PodiumWorkspacesResponseSchema = z
  .object({
    vscodeWorkspaces: z.array(WorkspaceSuggestionSchema),
    recentWorkspaces: z.array(WorkspaceSuggestionSchema),
    homeDir: z.string().nullable(),
    allowOutsideWorkspaceAccess: z.boolean(),
  })
  .openapi("PodiumWorkspacesResponse");

export const PodiumDirectoriesQuerySchema = z.object({
  path: z
    .string()
    .trim()
    .min(1)
    .max(MAX_CWD_PATH_LENGTH)
    .refine((value) => !PATH_CONTROL_CHAR_PATTERN.test(value), {
      message: "Path cannot contain control characters",
    })
    .optional(),
  showHidden: z
    .enum(["0", "1", "false", "true"])
    .optional()
    .transform((value) => value === "1" || value === "true"),
});

export const PodiumDirectoryEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
});

export const PodiumDirectoriesResponseSchema = z
  .object({
    path: z.string(),
    parent: z.string().nullable(),
    directories: z.array(PodiumDirectoryEntrySchema),
    truncated: z.boolean().optional(),
  })
  .openapi("PodiumDirectoriesResponse");

export const RenameSessionRequestSchema = z
  .object({
    title: z
      .string()
      .transform(normalizeSessionTitle)
      .refine((value) => value.length >= 1, {
        message: "Session title cannot be empty",
      })
      .refine((value) => value.length <= MAX_SESSION_TITLE_LENGTH, {
        message: `Session title must be ${MAX_SESSION_TITLE_LENGTH} characters or fewer`,
      }),
  })
  .openapi("RenameSessionRequest");

export const SendMessageResponseSchema = z
  .object({
    action: z.enum(["started", "steered"]),
    turnId: z.string().optional(),
  })
  .openapi("SendMessageResponse");

export const InterruptTurnResponseSchema = z
  .object({
    interrupted: z.boolean(),
  })
  .openapi("InterruptTurnResponse");

export const InteractionReplyRequestSchema = z
  .discriminatedUnion("kind", [
    z.object({
      kind: z.literal("approval"),
      decision: ApprovalActionSchema,
    }),
    z.object({
      kind: z.literal("user_input"),
      answers: z.record(z.string(), z.array(z.string())),
    }),
    z.object({
      kind: z.literal("cancel"),
    }),
  ])
  .openapi("InteractionReplyRequest");

export const InteractionReplyResponseSchema = z
  .object({
    resolved: z.boolean(),
  })
  .openapi("InteractionReplyResponse");

export const ToolKindSchema = z.enum([
  "command",
  "file_read",
  "file_edit",
  "search",
  "web",
  "mcp",
  "subagent",
  "other",
]);

export const AssistantMessagePhaseSchema = z.enum(["commentary", "final"]);

export const UnifiedEventSchema = z
  .discriminatedUnion("type", [
    z.object({
      seq: z.number().int().positive(),
      ts: z.string(),
      turnId: z.string().optional(),
      type: z.literal("user_message"),
      id: z.string(),
      text: z.string(),
    }),
    z.object({
      seq: z.number().int().positive(),
      ts: z.string(),
      turnId: z.string().optional(),
      type: z.literal("assistant_text"),
      id: z.string(),
      text: z.string(),
      phase: AssistantMessagePhaseSchema.optional(),
      delta: z.boolean().optional(),
    }),
    z.object({
      seq: z.number().int().positive(),
      ts: z.string(),
      turnId: z.string().optional(),
      type: z.literal("assistant_thinking"),
      id: z.string(),
      text: z.string(),
      delta: z.boolean().optional(),
    }),
    z.object({
      seq: z.number().int().positive(),
      ts: z.string(),
      turnId: z.string().optional(),
      type: z.literal("tool_call"),
      callId: z.string(),
      name: z.string(),
      kind: ToolKindSchema,
      summary: z.string().optional(),
      input: z.unknown().optional(),
      meta: z.record(z.string(), z.unknown()).optional(),
      status: z.enum(["running", "done", "error"]),
    }),
    z.object({
      seq: z.number().int().positive(),
      ts: z.string(),
      turnId: z.string().optional(),
      type: z.literal("tool_result"),
      callId: z.string(),
      output: z.string(),
      isError: z.boolean().optional(),
      exitCode: z.number().int().optional(),
    }),
    z.object({
      seq: z.number().int().positive(),
      ts: z.string(),
      turnId: z.string().optional(),
      type: z.literal("turn_status"),
      status: SessionStatusSchema,
      error: z.string().optional(),
    }),
  ])
  .openapi("UnifiedEvent");

export const AuthStatusResponseSchema = z
  .object({
    authRequired: z.boolean(),
    authenticated: z.boolean(),
    adminKeyConfigured: z.boolean(),
  })
  .openapi("AuthStatusResponse");

export const AuthSessionLoginRequestSchema = z
  .object({
    apiKey: z.string().min(1),
  })
  .openapi("AuthSessionLoginRequest");

export const AuthSessionResponseSchema = z
  .object({
    authenticated: z.boolean(),
  })
  .openapi("AuthSessionResponse");

export const ClaudeHookStateSchema = z.enum([
  "not_installed",
  "installed",
  "port_mismatch",
  "secret_mismatch",
  "secret_locked",
  "invalid_settings",
  "unsupported",
]);

export const ClaudeHookStatusSchema = z
  .object({
    installed: z.boolean(),
    state: ClaudeHookStateSchema,
    settingsPath: z.string(),
    configuredUrl: z.string().optional(),
    expectedUrl: z.string(),
    warning: z.string().optional(),
  })
  .openapi("ClaudeHookStatus");

export const PodiumSettingsSchema = z
  .object({
    serverInstanceId: z.string(),
    version: z.number().int().nonnegative(),
    awayMode: z.boolean(),
    awayModeEffective: z.boolean(),
    activeClients: z.number().int().nonnegative(),
    claudeHook: ClaudeHookStatusSchema,
  })
  .openapi("PodiumSettings");

export const UpdatePodiumSettingsRequestSchema = z
  .object({
    awayMode: z.boolean(),
  })
  .openapi("UpdatePodiumSettingsRequest");

export const ClaudePermissionHookPayloadSchema = z.object({
  session_id: z.string().min(1),
  transcript_path: z.string().optional(),
  cwd: z.string().optional(),
  prompt_id: z.string().optional(),
  permission_mode: z.string().optional(),
  hook_event_name: z.literal("PermissionRequest"),
  tool_name: z.string().min(1),
  tool_input: z.record(z.string(), z.unknown()).optional(),
  permission_suggestions: z.array(z.unknown()).optional(),
});
