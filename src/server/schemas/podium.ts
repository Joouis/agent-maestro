import { z } from "@hono/zod-openapi";

import { MAX_TASK_OUTPUT_BYTES } from "../../agents/drivers/pathSafety";
import {
  AGENT_IDS,
  type AgentCapabilities,
  type AgentInfo,
  type ClaudeHookStatus,
  type CreateSessionInput,
  type CreateSessionResult,
  type DiscoveredDevTunnel,
  type EndpointPublicView,
  type EndpointTestResult,
  type EndpointsListResponse,
  type EnqueueSessionMessageInput,
  type EnqueueSessionMessageResult,
  type ForkSessionInput,
  type ForkSessionResult,
  type InteractionReply,
  type InteractionResolution,
  MAX_SESSION_TITLE_LENGTH,
  MAX_TASK_IDENTIFIER_LENGTH,
  type NotificationPreferences,
  type NotificationsConfigResponse,
  type PendingInteraction,
  type PendingInteractionOrigin,
  type PodiumNodeInfo,
  type PodiumSettings,
  type PushSubscriptionPublicView,
  type PushTestResult,
  type QueuedMessageItem,
  type ReadTaskOutputOptions,
  type ReplyLookup,
  type ReplyStatus,
  type ResumeSessionQueueInput,
  SAFE_TASK_ID_PATTERN,
  type SendMessageInput,
  type SendMessageResult,
  type SessionActivitySummary,
  type SessionConfig,
  type SessionConfigOption,
  type SessionConfigOptions,
  type SessionDelta,
  type SessionLineage,
  type SessionQueueSnapshot,
  type SessionTask,
  type SessionTaskCapabilities,
  type SessionTaskSnapshot,
  type SessionTaskUsage,
  type StopTaskInput,
  type StopTaskResult,
  type TaskOutputResult,
  type ToolTaskRef,
  type TurnOutcome,
  type UnifiedEvent,
  type UnifiedSession,
  type UpdateSessionConfigInput,
  type UpdateSessionQueueItemResult,
  normalizeSessionTitle,
} from "../../agents/types";

export const AgentIdSchema = z.enum(AGENT_IDS);

export const MAX_MESSAGE_TEXT_LENGTH = 65_536;
export const MAX_CWD_PATH_LENGTH = 4_096;

const PATH_CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const CLIENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;

export const MAX_PREVIEW_TEXT_BYTES = 512 * 1024;
export const MAX_PREVIEW_HTML_BYTES = 4 * 1024 * 1024;
export const MAX_PREVIEW_IMAGE_BYTES = 4 * 1024 * 1024;
const previewPath = z
  .string()
  .min(1)
  .max(MAX_CWD_PATH_LENGTH)
  .refine((p) => !PATH_CONTROL_CHAR_PATTERN.test(p));
export const WorkspaceAccessSchema = z
  .object({
    ownerNodeId: z.string().min(1).max(128),
    allowOutsideWorkspaceAccess: z.boolean(),
  })
  .strict();
export const UpdateWorkspaceAccessSchema = WorkspaceAccessSchema.extend({
  endpointId: z.string().min(1).max(32).optional(),
}).strict();
export type WorkspaceAccess = z.infer<typeof WorkspaceAccessSchema>;

const previewRequest = z.strictObject({
  ownerNodeId: z.string().min(1).max(128),
  path: previewPath,
});
export const SessionPreviewRequestSchema = z.union([
  previewRequest.extend({ relativeTo: previewPath.optional() }),
  previewRequest.extend({
    kind: z.literal("visualization"),
    messageId: z.string().min(1).max(512),
  }),
]);
export type SessionPreviewRequest = z.infer<typeof SessionPreviewRequestSchema>;
const previewText = (maxBytes: number) =>
  z
    .string()
    .max(maxBytes)
    .refine((value) => Buffer.byteLength(value, "utf8") <= maxBytes);

export const SessionPreviewSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.enum(["markdown", "text"]),
    path: previewPath,
    content: previewText(MAX_PREVIEW_TEXT_BYTES),
  }),
  z.object({
    kind: z.enum(["html", "visualization"]),
    path: previewPath,
    content: previewText(MAX_PREVIEW_HTML_BYTES),
  }),
  z.object({
    kind: z.literal("image"),
    path: previewPath,
    mime: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
    content: z.string().max(Math.ceil(MAX_PREVIEW_IMAGE_BYTES / 3) * 4),
  }),
]);
export type SessionPreview = z.infer<typeof SessionPreviewSchema>;

export const ReadTaskOutputRequestSchema = z
  .strictObject({
    ownerNodeId: z.string().min(1).max(128),
    tailBytes: z.number().int().min(1).max(MAX_TASK_OUTPUT_BYTES).optional(),
  })
  .openapi("ReadTaskOutputRequest");
export type ReadTaskOutputRequest = z.infer<typeof ReadTaskOutputRequestSchema>;

export const ReadTaskOutputResponseSchema = z
  .object({
    content: previewText(MAX_TASK_OUTPUT_BYTES),
    truncated: z.boolean(),
    totalBytes: z.number().int().nonnegative(),
  })
  .openapi("ReadTaskOutputResponse");
export type ReadTaskOutputResponse = z.infer<
  typeof ReadTaskOutputResponseSchema
>;

export const StopTaskRequestSchema = z
  .strictObject({
    ownerNodeId: z.string().min(1).max(128),
    generation: z.string().min(1).max(128),
    revision: z.number().int().nonnegative(),
    expectedTurnId: z.string().min(1).max(256).optional(),
  })
  .openapi("StopTaskRequest");
export type StopTaskRequest = z.infer<typeof StopTaskRequestSchema>;

export const StopTaskResponseSchema = z
  .object({
    stopped: z.boolean(),
    action: z.enum(["stopped", "interrupted"]),
  })
  .openapi("StopTaskResponse");
export type StopTaskResponse = z.infer<typeof StopTaskResponseSchema>;

export const AgentCapabilitiesSchema = z.object({
  discoverSessions: z.boolean(),
  liveTail: z.boolean(),
  sendMessage: z.boolean(),
  queueMessage: z.boolean().optional(),
  replyToExternalSession: z.boolean().optional(),
  steerTurn: z.boolean(),
  approveInteraction: z.boolean(),
  interruptTurn: z.boolean(),
  forkSession: z.boolean(),
  renameSession: z.boolean(),
  configureSession: z.boolean(),
  createSession: z.boolean(),
  deleteSession: z.boolean().optional(),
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

export const CopilotConnectorStatusSchema = z
  .object({
    status: z.enum(["absent", "installed", "repair"]),
    connected: z.number().int().nonnegative(),
  })
  .openapi("CopilotConnectorStatus");

export const AgentInfoSchema = z
  .object({
    id: AgentIdSchema,
    displayName: z.string(),
    installed: z.boolean(),
    cliAvailable: z.boolean().optional(),
    connector: CopilotConnectorStatusSchema.optional(),
    cliVersion: z.string().optional(),
    storagePath: z.string().optional(),
    storageReadable: z.boolean(),
    storageMissing: z.boolean().optional(),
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
  optional: z.boolean().optional(),
});

export const PendingInteractionOriginSchema = z
  .object({
    taskId: z.preprocess(
      (value) =>
        typeof value === "string" && value.length >= 1 && value.length <= 128
          ? value
          : undefined,
      z.string().min(1).max(128).optional(),
    ),
    childSessionId: z.preprocess(
      (value) =>
        typeof value === "string" && value.length >= 1 && value.length <= 256
          ? value
          : undefined,
      z.string().min(1).max(256).optional(),
    ),
    label: z.preprocess(
      (value) =>
        typeof value === "string"
          ? value.length > 160
            ? value.slice(0, 160)
            : value
          : undefined,
      z.string().max(160).optional(),
    ),
  })
  .transform((value) => {
    const out: { taskId?: string; childSessionId?: string; label?: string } =
      {};
    if (value.taskId !== undefined) {
      out.taskId = value.taskId;
    }
    if (value.childSessionId !== undefined) {
      out.childSessionId = value.childSessionId;
    }
    if (value.label !== undefined) {
      out.label = value.label;
    }
    return out;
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
    // Always preserve an object `origin` (even if all sub-fields are dropped)
    // so a child-origin interaction can never downgrade into a foreground request.
    origin: z.preprocess(
      (value) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? value
          : undefined,
      PendingInteractionOriginSchema.optional(),
    ),
  })
  .openapi("PendingInteraction");

export const SessionActivitySummarySchema = z
  .object({
    backgroundRunning: z.number().int().nonnegative(),
    subagentsRunning: z.number().int().nonnegative(),
    unknown: z.number().int().nonnegative(),
    evidence: z.enum(["runtime", "transcript"]),
  })
  .openapi("SessionActivitySummary");

export const SessionTaskKindSchema = z.enum(["shell", "subagent", "timer"]);

export const SessionTaskStateSchema = z.enum([
  "running",
  "idle",
  "completed",
  "failed",
  "cancelled",
  "unknown",
]);

export const SessionTaskStateEvidenceSchema = z.enum([
  "runtime",
  "transcript",
  "inferred",
]);

export const ToolTaskRefSchema = z.object({
  taskId: z.string().regex(SAFE_TASK_ID_PATTERN),
  kind: SessionTaskKindSchema,
  openTranscript: z.boolean().optional(),
  childSessionId: z.string().min(1).max(256).optional(),
});

export const SessionTaskUsageSchema = z.object({
  toolCalls: z.number().int().nonnegative().optional(),
  tokens: z.number().int().nonnegative().optional(),
});

export const SessionTaskCapabilitiesSchema = z.object({
  stop: z.boolean(),
  readOutput: z.boolean(),
  openTranscript: z.boolean(),
});

export const SessionTaskSchema = z
  .object({
    id: z.string().regex(SAFE_TASK_ID_PATTERN),
    kind: SessionTaskKindSchema,
    nativeTaskId: z.string().min(1).max(MAX_TASK_IDENTIFIER_LENGTH),
    label: z.string().min(1).max(200),
    detail: z.string().max(320).optional(),
    resultSummary: z.string().max(4000).optional(),
    originCallId: z.string().min(1).max(MAX_TASK_IDENTIFIER_LENGTH).optional(),
    childSessionId: z
      .string()
      .min(1)
      .max(MAX_TASK_IDENTIFIER_LENGTH)
      .optional(),
    activeChildTurnId: z
      .string()
      .min(1)
      .max(MAX_TASK_IDENTIFIER_LENGTH)
      .optional(),
    state: SessionTaskStateSchema,
    stateEvidence: SessionTaskStateEvidenceSchema,
    startedAt: z.string().optional(),
    endedAt: z.string().optional(),
    durationMs: z.number().int().nonnegative().optional(),
    exitCode: z.number().int().optional(),
    usage: SessionTaskUsageSchema.optional(),
    pendingInteractionIds: z
      .array(z.string().min(1).max(MAX_TASK_IDENTIFIER_LENGTH))
      .optional(),
    capabilities: SessionTaskCapabilitiesSchema,
  })
  .openapi("SessionTask");

export const SessionTaskSnapshotSchema = z
  .object({
    sessionId: z.string().min(1).max(256),
    generation: z.string().min(1).max(128),
    revision: z.number().int().nonnegative(),
    counts: SessionActivitySummarySchema,
    // Parse task items leniently so a single future `kind` or malformed entry
    // from a newer peer drops only that entry without discarding the snapshot
    // or its authoritative `counts`.
    tasks: z.preprocess(
      (value) =>
        Array.isArray(value)
          ? value
              .map((entry) => SessionTaskSchema.safeParse(entry))
              .filter((res) => res.success)
              .map((res) => res.data)
          : value,
      z.array(SessionTaskSchema),
    ),
    truncatedActive: z.number().int().nonnegative().optional(),
    truncatedUnknown: z.number().int().nonnegative().optional(),
    truncatedFinished: z.number().int().nonnegative().optional(),
  })
  .openapi("SessionTaskSnapshot");

export const AgentNoticeOriginSchema = z.enum([
  "background_task",
  "subagent",
  "system",
]);

export const SessionLineageSchema = z
  .object({
    parentSessionId: z.preprocess(
      (value) =>
        typeof value === "string" && value.length >= 1 && value.length <= 256
          ? value
          : undefined,
      z.string().min(1).max(256).optional(),
    ),
    relation: z.literal("subagent"),
    taskId: z.preprocess(
      (value) =>
        typeof value === "string" && SAFE_TASK_ID_PATTERN.test(value)
          ? value
          : undefined,
      z.string().regex(SAFE_TASK_ID_PATTERN).optional(),
    ),
    spawnCallId: z.preprocess(
      (value) =>
        typeof value === "string" && value.length >= 1 && value.length <= 256
          ? value
          : undefined,
      z.string().min(1).max(256).optional(),
    ),
    label: z.preprocess(
      (value) =>
        typeof value === "string"
          ? value.length > 160
            ? value.slice(0, 160)
            : value
          : undefined,
      z.string().max(160).optional(),
    ),
    agentPath: z.preprocess(
      (value) =>
        typeof value === "string"
          ? value.length > 256
            ? value.slice(0, 256)
            : value
          : undefined,
      z.string().max(256).optional(),
    ),
    depth: z.preprocess(
      (value) =>
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= 1 &&
        value <= 64
          ? value
          : undefined,
      z.number().int().min(1).max(64).optional(),
    ),
  })
  .openapi("SessionLineage");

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
    activeTurnId: z.string().optional(),
    externalReplyContext: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    externalReplyToken: z.string().uuid().optional(),
    externalReplyBlockedReason: z.string().max(512).optional(),
    externalReplyUpdateAge: z.string().max(32).optional(),
    lockState: SessionLockStateSchema.optional(),
    lockReason: z.string().optional(),
    lastError: z.string().optional(),
    forkedFrom: z.string().optional(),
    lineage: z.preprocess(
      (value) => SessionLineageSchema.safeParse(value).data,
      SessionLineageSchema.optional(),
    ),
    activity: z.preprocess(
      (value) => SessionActivitySummarySchema.safeParse(value).data,
      SessionActivitySummarySchema.optional(),
    ),
    pendingInteractions: z.array(PendingInteractionSchema).optional(),
    observedRequestId: z.string().min(1).max(512).optional(),
    additionalApprovalIds: z
      .array(z.string().min(1).max(512))
      .max(127)
      .optional(),
    endpointId: z.string().optional(),
    endpointName: z.string().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi("UnifiedSession");

export const ReplyLookupSchema = z
  .object({
    clientRequestId: z.string().regex(CLIENT_REQUEST_ID_PATTERN),
    text: z.string().trim().min(1).max(MAX_MESSAGE_TEXT_LENGTH),
  })
  .strict();

export const ReplyStatusSchema = z.object({
  status: z.enum([
    "pending",
    "submitted",
    "queued",
    "delivered",
    "edited",
    "rejected",
    "unknown",
  ]),
});

export const SendMessageRequestSchema = z
  .object({
    text: z.string().trim().min(1).max(MAX_MESSAGE_TEXT_LENGTH),
    mode: z.enum(["auto", "start", "steer", "externalReply"]).optional(),
    expectedTurnId: z.string().min(1).max(512).optional(),
    clientRequestId: z.string().regex(CLIENT_REQUEST_ID_PATTERN).optional(),
    externalReplyToken: z.string().uuid().optional(),
  })
  .refine(
    (v) =>
      v.mode === "externalReply"
        ? !!v.clientRequestId && !!v.externalReplyToken
        : !v.externalReplyToken,
    { message: "External replies require an idle token and request ID" },
  )
  .refine((v) => !v.expectedTurnId || v.mode === "steer", {
    message: "Only Steer can target a specific turn",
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
    endpointId: z.string().trim().min(1).max(32).optional(),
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

export const SessionProjectsSchema = z
  .array(
    z.object({
      id: z.string().min(1).max(260),
      cwd: z.string().min(1).max(32768),
      root: z.string().min(1).max(32768),
    }),
  )
  .max(50);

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
  endpointId: z.string().trim().min(1).max(32).optional(),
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
    action: z.enum(["started", "steered", "submitted"]),
    receiptId: z.string().min(1).optional(),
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

const TurnCompletionSchema = z.object({
  outcome: z.enum(["completed", "failed", "interrupted"]),
  durationMs: z.preprocess(
    (value) =>
      typeof value === "number" && Number.isSafeInteger(value) && value > 0
        ? value
        : undefined,
    z.number().int().positive().optional(),
  ),
});
const TurnAnchorSchema = z.object({
  id: z.string().min(1),
  seq: z.number().int().positive(),
});
export const TurnOutcomeSchema = z
  .object({
    generation: z.string().min(1).max(128),
    opener: TurnAnchorSchema,
    content: TurnAnchorSchema.optional(),
    phase: z.enum(["reconciling", "confirmed"]),
    completion: TurnCompletionSchema,
    reason: z.string().optional(),
  })
  .refine(
    (o) =>
      o.completion.outcome !== "completed" ||
      (o.phase === "confirmed" && !!o.content && !o.reason),
  );

export const UnifiedEventSchema = z
  .discriminatedUnion("type", [
    z.object({
      seq: z.number().int().positive(),
      ts: z.string(),
      turnId: z.string().optional(),
      type: z.literal("user_message"),
      clientId: z.string().optional(),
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
      task: z.preprocess(
        (value) => ToolTaskRefSchema.safeParse(value).data,
        ToolTaskRefSchema.optional(),
      ),
      status: z.enum(["running", "done", "error"]),
    }),
    z.object({
      seq: z.number().int().positive(),
      ts: z.string(),
      turnId: z.string().optional(),
      type: z.literal("tool_result"),
      backgrounded: z.preprocess(
        (value) => (typeof value === "boolean" ? value : undefined),
        z.boolean().optional(),
      ),
      task: z.preprocess(
        (value) => ToolTaskRefSchema.safeParse(value).data,
        ToolTaskRefSchema.optional(),
      ),
      callId: z.string(),
      output: z.string(),
      questionAnswers: z.record(z.string(), z.string()).optional(),
      approval: z
        .object({
          decision: z.enum(["accepted", "declined", "cancelled"]),
          byPolicy: z.boolean().optional(),
        })
        .optional(),
      isError: z.boolean().optional(),
      exitCode: z.number().int().optional(),
    }),
    z.object({
      seq: z.number().int().positive(),
      ts: z.string(),
      turnId: z.string().optional(),
      type: z.literal("turn_status"),
      sessionEnded: z.boolean().optional(),
      completion: z.preprocess(
        (value) => TurnCompletionSchema.safeParse(value).data,
        TurnCompletionSchema.optional(),
      ),
      status: SessionStatusSchema,
      aborted: z.boolean().optional(),
      error: z.string().optional(),
    }),
    z.object({
      seq: z.number().int().positive(),
      ts: z.string(),
      turnId: z.string().optional(),
      type: z.literal("agent_notice"),
      id: z.string(),
      origin: z.preprocess(
        (value) =>
          AgentNoticeOriginSchema.safeParse(value).success ? value : "system",
        AgentNoticeOriginSchema,
      ),
      taskId: z.string().optional(),
      status: z.preprocess(
        (value) => SessionTaskStateSchema.safeParse(value).data,
        SessionTaskStateSchema.optional(),
      ),
      label: z.string().optional(),
      text: z.string(),
      opensTurn: z.boolean().optional(),
    }),
  ])
  .openapi("UnifiedEvent");

export const TranscriptPageSchema = z.object({
  generation: z.string().min(1).max(128),
  events: z.array(UnifiedEventSchema),
  outcomes: z.array(TurnOutcomeSchema),
});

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
    pushResponderActive: z.boolean().optional(),
    peerResponderActive: z.boolean().optional(),
    claudeHook: ClaudeHookStatusSchema,
  })
  .openapi("PodiumSettings");

export const PodiumSettingsQuerySchema = z.object({
  endpointId: z.string().min(1).max(64).optional(),
});

export const UpdatePodiumSettingsRequestSchema = z
  .object({
    awayMode: z.boolean(),
    endpointId: z.string().min(1).max(64).optional(),
    ownerNodeId: z.string().min(1).max(128).optional(),
  })
  .openapi("UpdatePodiumSettingsRequest");

export const InstallClaudeHookRequestSchema = z
  .object({
    endpointId: z.string().min(1).max(64).optional(),
    ownerNodeId: z.string().min(1).max(128).optional(),
    allowPortRepair: z.boolean().optional(),
  })
  .openapi("InstallClaudeHookRequest");

export const UninstallClaudeHookQuerySchema = z.object({
  endpointId: z.string().min(1).max(64).optional(),
  ownerNodeId: z.string().min(1).max(128).optional(),
});

export const UpdatePeerResponderRequestSchema = z
  .object({
    connectionId: z.string().trim().min(1).max(128),
    active: z.boolean(),
  })
  .strict()
  .openapi("UpdatePeerResponderRequest");

export const UpdatePeerResponderResponseSchema = z
  .object({
    ok: z.literal(true),
    active: z.boolean(),
  })
  .openapi("UpdatePeerResponderResponse");

export const FleetAwayHookTargetSchema = z
  .object({
    endpointId: z.string().min(1).max(64),
    ownerNodeId: z.string().min(1).max(128),
    allowPortRepair: z.boolean().optional(),
  })
  .strict();

export const FleetAwayModeRequestSchema = z
  .object({
    awayMode: z.boolean(),
    hookInstallTargets: z.array(FleetAwayHookTargetSchema).max(32).optional(),
  })
  .strict()
  .openapi("FleetAwayModeRequest");

export const FleetAwayModeHostResultSchema = z
  .object({
    endpointId: z.string(),
    name: z.string(),
    nodeId: z.string().optional(),
    ok: z.boolean(),
    skipped: z.boolean().optional(),
    settings: PodiumSettingsSchema.optional(),
    hookInstalled: z.boolean().optional(),
    hookNeedsInstall: z.boolean().optional(),
    upgradeRequired: z.boolean().optional(),
    pendingResponder: z.boolean().optional(),
    outcomeUnknown: z.boolean().optional(),
    code: z.string().optional(),
    message: z.string().optional(),
  })
  .openapi("FleetAwayModeHostResult");

export const FleetAwayModeResponseSchema = z
  .object({
    awayMode: z.boolean(),
    results: z.array(FleetAwayModeHostResultSchema),
  })
  .openapi("FleetAwayModeResponse");

export const ConfigureCopilotConnectorRequestSchema = z
  .object({
    endpointId: z.string().min(1).max(64).optional(),
    ownerNodeId: z.string().min(1).max(128).optional(),
  })
  .strict()
  .openapi("ConfigureCopilotConnectorRequest");

export const CopilotConnectorActionParamsSchema = z.object({
  action: z.enum(["install", "repair", "uninstall"]),
});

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

// ============================================================================
// MULTI-ENDPOINT FEDERATION SCHEMAS
// ============================================================================

export const EndpointStatusSchema = z.enum([
  "connecting",
  "connected",
  "unreachable",
  "auth_error",
  "secret_locked",
  "node_mismatch",
  "auth_required_unconfirmed",
  "disabled",
  "federation_unavailable",
]);

export const PodiumNodeInfoSchema = z
  .object({
    nodeId: z.string().min(1).max(128),
    hostname: z.string().max(256),
    version: z.string().max(64),
    platform: z.string().max(32),
    pathSeparator: z.enum(["/", "\\"]),
    protocolVersion: z.number().int().positive(),
    authRequired: z.boolean(),
    features: z.array(z.string().min(1).max(64)).max(64).optional(),
  })
  .openapi("PodiumNodeInfo");

export const EndpointPublicViewSchema = z
  .object({
    privateTunnel: z.boolean().optional(),
    id: z.string(),
    name: z.string(),
    baseUrl: z.string(),
    enabled: z.boolean(),
    hasApiKey: z.boolean(),
    status: EndpointStatusSchema,
    lastError: z.string().optional(),
    lastErrorCode: z.string().optional(),
    latencyMs: z.number().nonnegative().optional(),
    nodeId: z.string().optional(),
    hostname: z.string().optional(),
    version: z.string().optional(),
    platform: z.string().optional(),
    pathSeparator: z.enum(["/", "\\"]).optional(),
    features: z.array(z.string().min(1).max(64)).max(64).optional(),
    pendingVerification: z.boolean().optional(),
    replacedEndpointId: z.string().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi("EndpointPublicView");

export const EndpointsListResponseSchema = z
  .object({
    local: PodiumNodeInfoSchema,
    endpoints: z.array(EndpointPublicViewSchema),
    federationAllowed: z.boolean(),
    federationReason: z.enum(["admin_key_required"]).optional(),
  })
  .openapi("EndpointsListResponse");

export const TestEndpointRequestSchema = z
  .object({
    baseUrl: z.string().trim().min(1).max(2048),
    apiKey: z.string().max(4096).optional(),
  })
  .openapi("TestEndpointRequest");

export const TestSavedEndpointRequestSchema = z
  .object({
    baseUrl: z.string().trim().min(1).max(2048).optional(),
    apiKey: z.string().max(4096).optional(),
    clearApiKey: z.boolean().optional(),
    reconnectPrivateTunnel: z.boolean().optional(),
    dryRun: z.boolean().optional(),
  })
  .strict()
  .openapi("TestSavedEndpointRequest");

export const DiscoveredDevTunnelSchema = z
  .object({
    origin: z.string(),
    port: z.number().int().min(1).max(65535),
    cluster: z.string().min(1).max(64),
    tunnelId: z.string().min(1).max(128),
    provider: z.enum(["github"]),
    alreadyPairedName: z.string().optional(),
    matchesDefaultPort: z.boolean(),
  })
  .openapi("DiscoveredDevTunnel");

export const DiscoverDevTunnelsResponseSchema = z
  .object({
    tunnels: z.array(DiscoveredDevTunnelSchema),
  })
  .openapi("DiscoverDevTunnelsResponse");

export const WakeEndpointsResponseSchema = z
  .object({
    wokenIds: z.array(z.string()),
  })
  .openapi("WakeEndpointsResponse");

export const FleetManifestEndpointSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    baseUrl: z.string().trim().min(1).max(2048),
    nodeId: z.string().trim().min(1).max(128).optional(),
    enabled: z.boolean().optional(),
    privateTunnelId: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,62}\.[a-z0-9]{1,32}$/)
      .optional(),
    privateTunnelProvider: z.enum(["github"]).optional(),
  })
  .strict();

export const FleetManifestSchema = z
  .object({
    format: z.literal("agent-maestro-fleet-manifest"),
    version: z.literal(1),
    exportedAt: z.string().min(1).max(64),
    sourceNode: z
      .object({
        nodeId: z.string().trim().min(1).max(128),
        name: z.string().trim().min(1).max(60),
        baseUrl: z.string().trim().min(1).max(2048).optional(),
        privateTunnelId: z
          .string()
          .regex(/^[a-z0-9][a-z0-9-]{0,62}\.[a-z0-9]{1,32}$/)
          .optional(),
        privateTunnelProvider: z.enum(["github"]).optional(),
      })
      .strict()
      .optional(),
    endpoints: z.array(FleetManifestEndpointSchema).max(32),
  })
  .strict()
  .openapi("FleetManifest");

export const ExportFleetManifestRequestSchema = z
  .object({
    includeSourceNode: z.boolean().optional(),
    sourceBaseUrl: z.string().trim().min(1).max(2048).optional(),
    sourceName: z.string().trim().min(1).max(60).optional(),
  })
  .strict()
  .openapi("ExportFleetManifestRequest");

export const FleetImportItemOutcomeSchema = z.enum([
  "imported",
  "imported_needs_key",
  "skipped_self",
  "skipped_duplicate",
  "skipped_no_url",
  "failed",
]);

export const FleetImportItemReportSchema = z
  .object({
    name: z.string(),
    baseUrl: z.string(),
    nodeId: z.string().optional(),
    endpointId: z.string().optional(),
    outcome: FleetImportItemOutcomeSchema,
    pendingVerification: z.boolean().optional(),
    message: z.string().optional(),
  })
  .openapi("FleetImportItemReport");

export const ImportFleetResultSchema = z
  .object({
    importedCount: z.number().int().nonnegative(),
    needsKeyCount: z.number().int().nonnegative(),
    skippedSelfCount: z.number().int().nonnegative(),
    skippedDuplicateCount: z.number().int().nonnegative(),
    failedCount: z.number().int().nonnegative(),
    items: z.array(FleetImportItemReportSchema),
  })
  .openapi("ImportFleetResult");

export const EndpointTestResponseSchema = z
  .union([
    z.object({
      ok: z.literal(true),
      node: PodiumNodeInfoSchema,
      latencyMs: z.number().nonnegative(),
      unauthenticatedRemoteWarning: z.boolean().optional(),
    }),
    z.object({
      ok: z.literal(false),
      code: z.string(),
      message: z.string(),
      latencyMs: z.number().nonnegative().optional(),
      awaitingSignIn: z.boolean().optional(),
    }),
  ])
  .openapi("EndpointTestResponse");

const ENDPOINT_NAME_SCHEMA = z
  .string()
  .transform((value) => value.replace(/\s+/g, " ").trim())
  .refine((value) => value.length >= 1, {
    message: "Endpoint name cannot be empty",
  })
  .refine((value) => value.length <= 60, {
    message: "Endpoint name must be 60 characters or fewer",
  });

export const CreateEndpointRequestSchema = z
  .object({
    name: ENDPOINT_NAME_SCHEMA,
    baseUrl: z.string().trim().min(1).max(2048),
    apiKey: z.string().max(4096).optional(),
    enabled: z.boolean().optional(),
    allowUnauthenticatedRemote: z.boolean().optional(),
  })
  .openapi("CreateEndpointRequest");

export const UpdateEndpointRequestSchema = z
  .object({
    name: ENDPOINT_NAME_SCHEMA.optional(),
    baseUrl: z.string().trim().min(1).max(2048).optional(),
    apiKey: z.string().max(4096).optional(),
    clearApiKey: z.boolean().optional(),
    enabled: z.boolean().optional(),
    allowUnauthenticatedRemote: z.boolean().optional(),
    reconnectPrivateTunnel: z.boolean().optional(),
  })
  .openapi("UpdateEndpointRequest");

export const DeleteEndpointResponseSchema = z
  .object({
    deleted: z.literal(true),
    warning: z.string().optional(),
  })
  .openapi("DeleteEndpointResponse");

export const InteractionResolutionSchema = z.object({
  requestId: z.string(),
  sessionId: z.string(),
  outcome: z.enum([
    "accepted",
    "declined",
    "cancelled",
    "answered",
    "resolved_elsewhere",
    "expired",
  ]),
});

export const DeleteSessionQuerySchema = z.object({
  ownerNodeId: z.string().min(1).max(128).optional(),
  confirmBackgroundStop: z.literal("1").optional(),
});

export const DeleteSessionResponseSchema = z
  .object({
    deleted: z.literal(true),
    sessionId: z.string(),
  })
  .openapi("DeleteSessionResponse");

export const QueueBackendSchema = z.enum(["native", "host"]);

export const QueuedItemStatusSchema = z.enum(["queued", "dispatching"]);

export const QueuePauseReasonSchema = z.enum([
  "turn_failed",
  "interrupted",
  "session_busy",
  "dispatch_failed",
  "restarted",
  "delivery_uncertain",
  "read_only_owner",
  "native_resumes_on_load",
]);

export const QueuedMessageItemSchema = z
  .object({
    id: z.string().min(1).max(256),
    text: z.string(),
    status: QueuedItemStatusSchema,
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
    deliveryUncertain: z.boolean().optional(),
    editable: z.boolean(),
    attachmentSummary: z.string().optional(),
  })
  .openapi("QueuedMessageItem");

export const SessionQueueSnapshotSchema = z
  .object({
    sessionId: z.string(),
    backend: QueueBackendSchema,
    generation: z.string().min(1).max(128),
    revision: z.number().int().nonnegative(),
    items: z.array(QueuedMessageItemSchema),
    paused: z.boolean(),
    pauseReason: QueuePauseReasonSchema.optional(),
    lastError: z.string().optional(),
    canResume: z.boolean(),
    writable: z.boolean(),
    canEnqueue: z.boolean(),
    error: z.string().optional(),
  })
  .openapi("SessionQueueSnapshot");

export const EnqueueSessionMessageRequestSchema = z
  .object({
    text: z.string().trim().min(1).max(MAX_MESSAGE_TEXT_LENGTH),
    clientRequestId: z.string().regex(CLIENT_REQUEST_ID_PATTERN).optional(),
  })
  .openapi("EnqueueSessionMessageRequest");

export const EnqueueSessionMessageResponseSchema = z
  .object({
    item: QueuedMessageItemSchema,
    queue: SessionQueueSnapshotSchema,
    deduplicated: z.boolean().optional(),
  })
  .openapi("EnqueueSessionMessageResponse");

export const UpdateSessionQueueItemRequestSchema = z
  .object({
    text: z.string().trim().min(1).max(MAX_MESSAGE_TEXT_LENGTH),
  })
  .openapi("UpdateSessionQueueItemRequest");

export const UpdateSessionQueueItemResponseSchema = z
  .object({
    item: QueuedMessageItemSchema,
    queue: SessionQueueSnapshotSchema,
  })
  .openapi("UpdateSessionQueueItemResponse");

export const SessionQueueMutationResponseSchema = z
  .object({
    queue: SessionQueueSnapshotSchema,
  })
  .openapi("SessionQueueMutationResponse");

export const ReorderSessionQueueRequestSchema = z
  .object({
    itemIds: z
      .array(z.string().min(1).max(256))
      .min(1)
      .max(200)
      .refine((ids) => new Set(ids).size === ids.length, {
        message: "itemIds must not contain duplicates",
      }),
  })
  .openapi("ReorderSessionQueueRequest");

export const ResumeSessionQueueRequestSchema = z
  .object({
    confirmUncertainHead: z.boolean().optional(),
    expectedUncertainItemId: z.string().min(1).max(256).optional(),
  })
  .openapi("ResumeSessionQueueRequest");

export const SessionDeltaSchema = z.object({
  type: z.enum(["session_upsert", "session_removed"]),
  session: UnifiedSessionSchema.optional(),
  sessionId: z.string(),
  reason: z.string().optional(),
  deleted: z.literal(true).optional(),
});

// ============================================================================
// REMOTE PUSH NOTIFICATIONS SCHEMAS
// ============================================================================

export const NotificationPreferencesSchema = z
  .object({
    approval: z.boolean(),
    error: z.boolean(),
    turnComplete: z.boolean(),
    muted: z.boolean(),
  })
  .openapi("NotificationPreferences");

export const NotificationPreferencesPatchSchema = z
  .object({
    approval: z.boolean().optional(),
    error: z.boolean().optional(),
    turnComplete: z.boolean().optional(),
    muted: z.boolean().optional(),
  })
  .openapi("NotificationPreferencesPatch");

export const PushSubscriptionPublicViewSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    endpointHost: z.string(),
    registeredOrigin: z.string().optional(),
    preferences: NotificationPreferencesSchema,
    reauthRequired: z.boolean(),
    watcherEligible: z.boolean().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
    lastAcceptedAt: z.string().optional(),
    lastErrorAt: z.string().optional(),
    lastErrorCode: z.string().optional(),
    consecutiveFailures: z.number().int().nonnegative(),
  })
  .openapi("PushSubscriptionPublicView");

export const NotificationsConfigResponseSchema = z
  .object({
    notificationsAllowed: z.boolean(),
    notificationsReason: z.literal("admin_key_required").optional(),
    vapidPublicKey: z.string().nullable(),
    vapidReady: z.boolean(),
    secretLocked: z.boolean().optional(),
    secretCorrupt: z.boolean().optional(),
    authRequired: z.boolean(),
    subscriptions: z.array(PushSubscriptionPublicViewSchema),
  })
  .openapi("NotificationsConfigResponse");

export const VapidKeyResponseSchema = z
  .object({
    vapidPublicKey: z.string(),
  })
  .openapi("VapidKeyResponse");

export const UpsertPushSubscriptionRequestSchema = z
  .object({
    endpoint: z.string().trim().min(1).max(2048),
    previousEndpoint: z.string().trim().min(1).max(2048).optional(),
    replaceOnly: z.boolean().optional(),
    keys: z.object({
      p256dh: z.string().trim().min(1).max(128),
      auth: z.string().trim().min(1).max(64),
    }),
    label: z.string().trim().min(1).max(60).optional(),
    preferences: NotificationPreferencesPatchSchema.optional(),
  })
  .openapi("UpsertPushSubscriptionRequest");

export const LookupPushSubscriptionRequestSchema = z
  .object({
    endpoint: z.string().trim().min(1).max(2048),
  })
  .openapi("LookupPushSubscriptionRequest");

export const LookupPushSubscriptionResponseSchema = z
  .object({
    subscription: PushSubscriptionPublicViewSchema.nullable(),
  })
  .openapi("LookupPushSubscriptionResponse");

export const UpdatePushSubscriptionRequestSchema = z
  .object({
    label: z.string().trim().min(1).max(60).optional(),
    preferences: NotificationPreferencesPatchSchema.optional(),
  })
  .refine(
    (data) => data.label !== undefined || data.preferences !== undefined,
    { message: "At least one field (label or preferences) must be provided" },
  )
  .openapi("UpdatePushSubscriptionRequest");

export const DeletePushSubscriptionResponseSchema = z
  .object({
    deleted: z.literal(true),
    warning: z.string().optional(),
  })
  .openapi("DeletePushSubscriptionResponse");

export const ClearPushSubscriptionsResponseSchema = z
  .object({
    deletedCount: z.number().int().nonnegative(),
    warning: z.string().optional(),
  })
  .openapi("ClearPushSubscriptionsResponse");

export const PushTestResponseSchema = z
  .union([
    z.object({
      ok: z.literal(true),
      status: z.number().int(),
      latencyMs: z.number().nonnegative(),
    }),
    z.object({
      ok: z.literal(false),
      code: z.string(),
      message: z.string(),
      removed: z.boolean().optional(),
    }),
  ])
  .openapi("PushTestResponse");

// ============================================================================
// COMPILE-TIME CONTRACT ASSERTIONS (agents/types.ts <-> schemas/podium.ts)
// ============================================================================
// Prevents silent schema stripping when a new optional field is added to a
// shared TypeScript wire contract in `src/agents/types.ts` (or vice versa)
// while keeping permissive `.preprocess` compatibility untouched.

type AssertTrue<T extends true> = T;
type ExactKeys<A, B> = [Exclude<keyof A, keyof B>] extends [never]
  ? [Exclude<keyof B, keyof A>] extends [never]
    ? true
    : false
  : false;
type ExactObject<A, B> =
  ExactKeys<A, B> extends true
    ? {
        [K in keyof A & keyof B]: ExactShape<A[K], B[K]>;
      }[keyof A & keyof B] extends true
      ? true
      : false
    : false;
type ExactNonUndefined<A, B> = [A] extends [readonly (infer AI)[]]
  ? [B] extends [readonly (infer BI)[]]
    ? ExactShape<AI, BI>
    : false
  : [A] extends [object]
    ? [B] extends [object]
      ? ExactObject<A, B>
      : false
    : true;
type IsUnion<T, U = T> = T extends unknown
  ? [U] extends [T]
    ? false
    : true
  : false;
type ExactShape<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? IsUnion<Exclude<A, undefined>> extends true
      ? true
      : IsUnion<Exclude<B, undefined>> extends true
        ? true
        : ExactNonUndefined<Exclude<A, undefined>, Exclude<B, undefined>>
    : false
  : false;
type ExactDiscriminatedUnion<
  A extends Record<K, string | boolean>,
  B extends Record<K, string | boolean>,
  K extends keyof A & keyof B,
> = [Exclude<A[K], B[K]>] extends [never]
  ? [Exclude<B[K], A[K]>] extends [never]
    ? (
        A[K] extends infer V
          ? V extends A[K] & B[K]
            ? [Extract<A, Record<K, V>>] extends [never]
              ? false
              : [Extract<B, Record<K, V>>] extends [never]
                ? false
                : ExactShape<Extract<A, Record<K, V>>, Extract<B, Record<K, V>>>
            : false
          : never
      ) extends true
      ? true
      : false
    : false
  : false;
type WireCreateSessionInput = Omit<CreateSessionInput, "cwdIdentity"> & {
  endpointId?: string;
};
type WireReadTaskOutputRequest = ReadTaskOutputOptions & {
  ownerNodeId: string;
};
type WireStopTaskRequest = StopTaskInput & {
  ownerNodeId: string;
};
type WirePodiumNodeInfo = Omit<PodiumNodeInfo, "platform"> & {
  platform: string;
};
type WireEndpointsListResponse = Omit<EndpointsListResponse, "local"> & {
  local: WirePodiumNodeInfo;
};
type WireEndpointTestResult =
  | (Omit<Extract<EndpointTestResult, { ok: true }>, "node"> & {
      node: WirePodiumNodeInfo;
    })
  | Extract<EndpointTestResult, { ok: false }>;

// Compile-time self-check verifying the assertion helpers reject optional-field
// drift and non-discriminated objects passed to `ExactDiscriminatedUnion`.
type _ContractHelperSelfCheck = [
  // @ts-expect-error missing optional property must fail ExactShape
  AssertTrue<ExactShape<{ a: string }, { a: string; b?: number }>>,
  AssertTrue<
    // @ts-expect-error missing nested optional property must fail ExactShape
    ExactShape<{ nested?: { x: string } }, { nested?: { x: string; y?: true } }>
  >,
  AssertTrue<
    // @ts-expect-error non-discriminated union tag must fail ExactDiscriminatedUnion
    ExactDiscriminatedUnion<
      { type: "a" | "b"; x?: string },
      { type: "a" | "b"; y?: number },
      "type"
    >
  >,
];

type _ContractAssertions = [
  _ContractHelperSelfCheck,
  AssertTrue<
    ExactShape<z.infer<typeof AgentCapabilitiesSchema>, AgentCapabilities>
  >,
  AssertTrue<
    ExactShape<z.infer<typeof SessionConfigOptionSchema>, SessionConfigOption>
  >,
  AssertTrue<ExactShape<z.infer<typeof SessionConfigSchema>, SessionConfig>>,
  AssertTrue<
    ExactShape<z.infer<typeof SessionConfigOptionsSchema>, SessionConfigOptions>
  >,
  AssertTrue<
    ExactShape<
      z.infer<typeof UpdateSessionConfigRequestSchema>,
      UpdateSessionConfigInput
    >
  >,
  AssertTrue<ExactShape<z.infer<typeof AgentInfoSchema>, AgentInfo>>,
  AssertTrue<
    ExactShape<
      z.infer<typeof PendingInteractionOriginSchema>,
      PendingInteractionOrigin
    >
  >,
  AssertTrue<
    ExactShape<z.infer<typeof PendingInteractionSchema>, PendingInteraction>
  >,
  AssertTrue<
    ExactShape<
      z.infer<typeof InteractionResolutionSchema>,
      InteractionResolution
    >
  >,
  AssertTrue<
    ExactDiscriminatedUnion<
      z.infer<typeof InteractionReplyRequestSchema>,
      InteractionReply,
      "kind"
    >
  >,
  AssertTrue<
    ExactShape<
      z.infer<typeof SessionActivitySummarySchema>,
      SessionActivitySummary
    >
  >,
  AssertTrue<ExactShape<z.infer<typeof ToolTaskRefSchema>, ToolTaskRef>>,
  AssertTrue<
    ExactShape<z.infer<typeof SessionTaskUsageSchema>, SessionTaskUsage>
  >,
  AssertTrue<
    ExactShape<
      z.infer<typeof SessionTaskCapabilitiesSchema>,
      SessionTaskCapabilities
    >
  >,
  AssertTrue<ExactShape<z.infer<typeof SessionTaskSchema>, SessionTask>>,
  AssertTrue<
    ExactShape<z.infer<typeof SessionTaskSnapshotSchema>, SessionTaskSnapshot>
  >,
  AssertTrue<
    ExactShape<
      z.infer<typeof ReadTaskOutputRequestSchema>,
      WireReadTaskOutputRequest
    >
  >,
  AssertTrue<
    ExactShape<z.infer<typeof ReadTaskOutputResponseSchema>, TaskOutputResult>
  >,
  AssertTrue<
    ExactShape<z.infer<typeof StopTaskRequestSchema>, WireStopTaskRequest>
  >,
  AssertTrue<
    ExactShape<z.infer<typeof StopTaskResponseSchema>, StopTaskResult>
  >,
  AssertTrue<ExactShape<z.infer<typeof SessionLineageSchema>, SessionLineage>>,
  AssertTrue<ExactShape<z.infer<typeof UnifiedSessionSchema>, UnifiedSession>>,
  AssertTrue<ExactShape<z.infer<typeof ReplyLookupSchema>, ReplyLookup>>,
  AssertTrue<
    ExactShape<z.infer<typeof ReplyStatusSchema>, { status: ReplyStatus }>
  >,
  AssertTrue<
    ExactShape<z.infer<typeof SendMessageRequestSchema>, SendMessageInput>
  >,
  AssertTrue<
    ExactShape<z.infer<typeof SendMessageResponseSchema>, SendMessageResult>
  >,
  AssertTrue<
    ExactShape<
      z.infer<typeof CreateSessionRequestSchema>,
      WireCreateSessionInput
    >
  >,
  AssertTrue<
    ExactShape<z.infer<typeof CreateSessionResponseSchema>, CreateSessionResult>
  >,
  AssertTrue<
    ExactShape<z.infer<typeof ForkSessionRequestSchema>, ForkSessionInput>
  >,
  AssertTrue<
    ExactShape<z.infer<typeof ForkSessionResponseSchema>, ForkSessionResult>
  >,
  AssertTrue<ExactShape<z.infer<typeof TurnOutcomeSchema>, TurnOutcome>>,
  AssertTrue<
    ExactDiscriminatedUnion<
      z.infer<typeof UnifiedEventSchema>,
      UnifiedEvent,
      "type"
    >
  >,
  AssertTrue<
    ExactShape<z.infer<typeof ClaudeHookStatusSchema>, ClaudeHookStatus>
  >,
  AssertTrue<ExactShape<z.infer<typeof PodiumSettingsSchema>, PodiumSettings>>,
  AssertTrue<
    ExactShape<z.infer<typeof QueuedMessageItemSchema>, QueuedMessageItem>
  >,
  AssertTrue<
    ExactShape<z.infer<typeof SessionQueueSnapshotSchema>, SessionQueueSnapshot>
  >,
  AssertTrue<
    ExactShape<
      z.infer<typeof EnqueueSessionMessageRequestSchema>,
      EnqueueSessionMessageInput
    >
  >,
  AssertTrue<
    ExactShape<
      z.infer<typeof EnqueueSessionMessageResponseSchema>,
      EnqueueSessionMessageResult
    >
  >,
  AssertTrue<
    ExactShape<
      z.infer<typeof UpdateSessionQueueItemResponseSchema>,
      UpdateSessionQueueItemResult
    >
  >,
  AssertTrue<
    ExactShape<
      z.infer<typeof ResumeSessionQueueRequestSchema>,
      ResumeSessionQueueInput
    >
  >,
  AssertTrue<ExactShape<z.infer<typeof SessionDeltaSchema>, SessionDelta>>,
  AssertTrue<
    ExactShape<z.infer<typeof PodiumNodeInfoSchema>, WirePodiumNodeInfo>
  >,
  AssertTrue<
    ExactShape<z.infer<typeof EndpointPublicViewSchema>, EndpointPublicView>
  >,
  AssertTrue<
    ExactShape<
      z.infer<typeof EndpointsListResponseSchema>,
      WireEndpointsListResponse
    >
  >,
  AssertTrue<
    ExactDiscriminatedUnion<
      z.infer<typeof EndpointTestResponseSchema>,
      WireEndpointTestResult,
      "ok"
    >
  >,
  AssertTrue<
    ExactShape<z.infer<typeof DiscoveredDevTunnelSchema>, DiscoveredDevTunnel>
  >,
  AssertTrue<
    ExactShape<
      z.infer<typeof NotificationPreferencesSchema>,
      NotificationPreferences
    >
  >,
  AssertTrue<
    ExactShape<
      z.infer<typeof PushSubscriptionPublicViewSchema>,
      PushSubscriptionPublicView
    >
  >,
  AssertTrue<
    ExactShape<
      z.infer<typeof NotificationsConfigResponseSchema>,
      NotificationsConfigResponse
    >
  >,
  AssertTrue<
    ExactDiscriminatedUnion<
      z.infer<typeof PushTestResponseSchema>,
      PushTestResult,
      "ok"
    >
  >,
];
void (undefined as unknown as _ContractAssertions);
