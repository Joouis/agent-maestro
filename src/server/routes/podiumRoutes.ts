import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { stream } from "hono/streaming";
import * as os from "os";
import * as path from "path";

import {
  SUBAGENT_LIST_LIMIT,
  isConfirmedSubagentSession,
  isTurnOpener,
  taskSnapshotsStructurallyEqual,
} from "../../agents/backgroundTasks";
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
import { isSafeNativeId } from "../../agents/drivers/pathSafety";
import { notificationRequests } from "../../agents/interactionSignals";
import type { SessionHub } from "../../agents/sessionHub";
import {
  AgentControlError,
  type AgentControlErrorCode,
  type PodiumSettings,
  SAFE_TASK_ID_PATTERN,
  type SessionDelta,
  type SessionQueueSnapshot,
  type SessionStreamEvent,
  type SessionTaskSnapshot,
  type UnifiedEvent,
  type UnifiedSession,
  isValidEndpointId,
  parseFederatedSessionId,
  parseSessionId,
} from "../../agents/types";
import { logger } from "../../utils/logger";
import {
  BACKGROUND_TASKS_V1_FEATURE,
  EndpointManager,
  EndpointOperationError,
  MAX_UNIFIED_SESSIONS,
  PEER_CONNECTION_ID_HEADER,
  PEER_RESPONDER_FEATURE,
  PEER_RESPONDER_HEADER,
  SUBAGENT_TRANSCRIPTS_V1_FEATURE,
} from "../endpoints/endpointManager";
import { FLEET_BUNDLE_MAX_BYTES } from "../endpoints/fleetBundle";
import type { PeerSseStreamControls } from "../endpoints/safePeerTransport";
import { isDirectLocalRequest } from "../middleware/localRequest";
import { getEffectiveBrowserOrigin } from "../middleware/originMiddleware";
import {
  type NotificationManager,
  NotificationOperationError,
} from "../notifications/notificationManager";
import { ErrorResponseSchema } from "../schemas/common";
import {
  AgentIdSchema,
  AgentInfoSchema,
  ClaudePermissionHookPayloadSchema,
  ClearPushSubscriptionsResponseSchema,
  ConfigureCopilotConnectorRequestSchema,
  CopilotConnectorActionParamsSchema,
  CopilotConnectorStatusSchema,
  CreateEndpointRequestSchema,
  CreateSessionRequestSchema,
  CreateSessionResponseSchema,
  DeleteEndpointResponseSchema,
  DeletePushSubscriptionResponseSchema,
  DeleteSessionQuerySchema,
  DeleteSessionResponseSchema,
  DiscoverDevTunnelsResponseSchema,
  EndpointPublicViewSchema,
  EndpointTestResponseSchema,
  EndpointsListResponseSchema,
  EnqueueSessionMessageRequestSchema,
  EnqueueSessionMessageResponseSchema,
  ExportFleetManifestRequestSchema,
  FleetAwayModeRequestSchema,
  FleetAwayModeResponseSchema,
  FleetManifestSchema,
  ForkSessionRequestSchema,
  ForkSessionResponseSchema,
  ImportFleetResultSchema,
  InstallClaudeHookRequestSchema,
  InteractionReplyRequestSchema,
  InteractionReplyResponseSchema,
  InterruptTurnResponseSchema,
  LookupPushSubscriptionRequestSchema,
  LookupPushSubscriptionResponseSchema,
  NotificationsConfigResponseSchema,
  PodiumDirectoriesQuerySchema,
  PodiumDirectoriesResponseSchema,
  PodiumNodeInfoSchema,
  PodiumSettingsQuerySchema,
  PodiumSettingsSchema,
  PodiumWorkspacesResponseSchema,
  PushSubscriptionPublicViewSchema,
  PushTestResponseSchema,
  ReadTaskOutputRequestSchema,
  ReadTaskOutputResponseSchema,
  RenameSessionRequestSchema,
  ReorderSessionQueueRequestSchema,
  ReplyLookupSchema,
  ReplyStatusSchema,
  ResumeSessionQueueRequestSchema,
  SendMessageRequestSchema,
  SendMessageResponseSchema,
  SessionConfigOptionsSchema,
  SessionPreviewRequestSchema,
  SessionPreviewSchema,
  SessionProjectsSchema,
  SessionQueueMutationResponseSchema,
  SessionQueueSnapshotSchema,
  StopTaskRequestSchema,
  StopTaskResponseSchema,
  TestEndpointRequestSchema,
  TestSavedEndpointRequestSchema,
  TranscriptPageSchema,
  UnifiedEventSchema,
  UnifiedSessionSchema,
  UninstallClaudeHookQuerySchema,
  UpdateEndpointRequestSchema,
  UpdatePeerResponderRequestSchema,
  UpdatePeerResponderResponseSchema,
  UpdatePodiumSettingsRequestSchema,
  UpdatePushSubscriptionRequestSchema,
  UpdateSessionConfigRequestSchema,
  UpdateSessionQueueItemRequestSchema,
  UpdateSessionQueueItemResponseSchema,
  UpdateWorkspaceAccessSchema,
  UpsertPushSubscriptionRequestSchema,
  VapidKeyResponseSchema,
  WakeEndpointsResponseSchema,
  WorkspaceAccessSchema,
} from "../schemas/podium";
import {
  PodiumPreferences,
  PreferenceError,
  modelPreferenceSchema,
  modelPreferencesSchema,
  pinSchema,
} from "../utils/podiumPreferences";
import {
  readCodexVisualization,
  readSessionPreview,
} from "../utils/sessionPreview";
import { sessionProjects } from "../utils/sessionProjects";
import { transcriptWindow } from "../utils/transcriptWindow";

const PODIUM_SSE_KEEPALIVE_MS = 15_000;
// Some relays buffer small writes. Keep idle peer feeds moving without
// adding payload to browser streams or generating synthetic session events.
const PEER_SSE_OPEN = ": connected".padEnd(4096) + "\n\n";
const PEER_SSE_HEARTBEAT = ": keep-alive".padEnd(4096) + "\n\n";
const MAX_RECENT_WORKSPACES = 20;
const MAX_SSE_QUEUED_BYTES = 4 * 1024 * 1024;
const SSE_BACKPRESSURE_HIGH_WATER_BYTES = Math.floor(MAX_SSE_QUEUED_BYTES / 2);
const SSE_BACKPRESSURE_LOW_WATER_BYTES = Math.floor(MAX_SSE_QUEUED_BYTES / 4);
const SSE_WRITE_SLICE_BYTES = 256 * 1024;
const SSE_STALL_TIMEOUT_MS = 60_000;
const MAX_LOCAL_LIVE_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_GLOBAL_SSE_QUEUED_BYTES = 32 * 1024 * 1024;

interface ActiveSseTracker {
  getQueuedBytes: () => number;
  close: () => void;
}

const FEDERATION_ERROR_RESPONSES = {
  400: {
    content: { "application/json": { schema: ErrorResponseSchema } },
    description: "Invalid request or peer hop forbidden",
  },
  403: {
    content: { "application/json": { schema: ErrorResponseSchema } },
    description: "Forbidden",
  },
  404: {
    content: { "application/json": { schema: ErrorResponseSchema } },
    description: "Not found",
  },
  409: {
    content: { "application/json": { schema: ErrorResponseSchema } },
    description: "Conflict",
  },
  429: {
    content: { "application/json": { schema: ErrorResponseSchema } },
    description: "Rate limited or too many streams",
  },
  500: {
    content: { "application/json": { schema: ErrorResponseSchema } },
    description: "Unexpected internal error",
  },
  501: {
    content: { "application/json": { schema: ErrorResponseSchema } },
    description: "Feature unsupported by remote endpoint version",
  },
  502: {
    content: { "application/json": { schema: ErrorResponseSchema } },
    description: "Remote endpoint error",
  },
  503: {
    content: { "application/json": { schema: ErrorResponseSchema } },
    description: "Service or endpoint unavailable",
  },
  504: {
    content: { "application/json": { schema: ErrorResponseSchema } },
    description: "Remote mutation outcome unknown",
  },
};

export interface PodiumSettingsController {
  getPodiumSettings(): Promise<PodiumSettings>;
  setAwayMode(awayMode: boolean): Promise<PodiumSettings>;
  installClaudeHook(options?: {
    allowPortRepair?: boolean;
  }): Promise<PodiumSettings>;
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
  endpointManager?: EndpointManager;
  notificationManager?: NotificationManager;
  /** Returns whether the incoming request is allowed to access remote peer federation. */
  checkFederationAccess?: (c: Context) => boolean;
  canUseExternalReplies?: (c: Context) => boolean;
  /** Registers an active SSE stream closer so ProxyServer can close streams on API key changes. */
  registerClientSseCloser?: (
    c: Context,
    close: () => void,
  ) => (() => void) | undefined;
  keepAliveMs?: number;
  /** Optional no-progress write stall timeout override (ms) for deterministic tests. */
  sseStallTimeoutMs?: number;
  /** Returns currently open local (`file://`) VS Code workspace folders. */
  getWorkspaceFolders?: () => PodiumWorkspaceFolder[];
  /** Mirrors `agent-maestro.allowOutsideWorkspaceAccess` (defaults to `false`). */
  getAllowOutsideWorkspaceAccess?: () => boolean;
  canSetWorkspaceAccess?: (c: Context) => boolean;
  /**
   * Strong host-config / host-account gate (Admin API Key set + authenticated +
   * exact same-origin for browser requests or non-cookie bearer auth). Gates
   * silent OBO Dev Tunnel access, active Dev Tunnel discovery, fleet Away Mode,
   * remote hook/connector mutations, and manifest export/import.
   */
  canMutateHostConfig?: (c: Context) => boolean;
  /**
   * Allows managing the local Copilot connector (either via `canMutateHostConfig`
   * or keyless direct same-origin localhost when no local Admin key is set).
   */
  canManageLocalCopilotConnector?: (c: Context) => boolean;
  /** Installs, repairs, or uninstalls the local Copilot external-replies connector. */
  configureCopilotConnector?: (
    action: "install" | "repair" | "uninstall",
  ) => Promise<z.infer<typeof CopilotConnectorStatusSchema>>;
  /** Local proxy server port used to highlight matching discovered Dev Tunnels. */
  defaultPort?: number;
  setAllowOutsideWorkspaceAccess?: (enabled: boolean) => Promise<void>;
  /** Returns resolved agent storage homes (excluded from eligible recent dirs). */
  getAgentHomes?: () => string[];
  getCodexHome?: () => string;
  /** Optional platform override for deterministic cross-platform tests. */
  platform?: NodeJS.Platform;
  /** Optional homedir override for deterministic tests. */
  getHomedir?: () => string;
}

const getPodiumNodeRoute = createRoute({
  method: "get",
  path: "/podium/node",
  tags: ["Podium"],
  summary: "Return this Agent Maestro node identity and platform metadata",
  responses: {
    200: {
      content: { "application/json": { schema: PodiumNodeInfoSchema } },
      description: "Local node metadata",
    },
    503: FEDERATION_ERROR_RESPONSES[503],
  },
});

const listEndpointsRoute = createRoute({
  method: "get",
  path: "/endpoints",
  tags: ["Podium"],
  summary: "List local node info and configured remote Agent Maestro endpoints",
  responses: {
    200: {
      content: { "application/json": { schema: EndpointsListResponseSchema } },
      description: "Local node metadata and remote endpoint views",
    },
    400: FEDERATION_ERROR_RESPONSES[400],
    503: FEDERATION_ERROR_RESPONSES[503],
  },
});

const testCandidateEndpointRoute = createRoute({
  method: "post",
  path: "/endpoints/test",
  tags: ["Podium"],
  summary: "Test connectivity and identity for a candidate remote endpoint",
  request: {
    body: {
      content: { "application/json": { schema: TestEndpointRequestSchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: EndpointTestResponseSchema } },
      description: "Endpoint connectivity test result",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const discoverDevTunnelsRoute = createRoute({
  method: "post",
  path: "/endpoints/discover-tunnels",
  tags: ["Podium"],
  summary:
    "List active Dev Tunnels visible to the VS Code account signed in on this Podium host",
  responses: {
    200: {
      content: {
        "application/json": { schema: DiscoverDevTunnelsResponseSchema },
      },
      description:
        "Active Dev Tunnels discovered from the host VS Code account",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const wakeOfflineEndpointsRoute = createRoute({
  method: "post",
  path: "/endpoints/wake",
  tags: ["Podium"],
  summary:
    "Trigger an immediate throttled reconnect check for enabled remote endpoints currently offline",
  responses: {
    200: {
      content: {
        "application/json": { schema: WakeEndpointsResponseSchema },
      },
      description: "IDs of offline endpoints whose reconnect check was woken",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const exportFleetManifestRoute = createRoute({
  method: "post",
  path: "/endpoints/export-manifest",
  tags: ["Podium"],
  summary:
    "Export a metadata-only Podium fleet manifest (no Admin API keys) for migrating to another Primary host",
  request: {
    body: {
      content: {
        "application/json": { schema: ExportFleetManifestRequestSchema },
      },
      required: false,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: FleetManifestSchema },
      },
      description: "Metadata-only fleet manifest",
    },
    413: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Export request exceeds 256 KiB size limit",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const importFleetManifestRoute = createRoute({
  method: "post",
  path: "/endpoints/import-manifest",
  tags: ["Podium"],
  summary:
    "Import a metadata-only Podium fleet manifest (skips self and duplicates; no keys stored)",
  request: {
    body: {
      content: {
        "application/json": { schema: FleetManifestSchema },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: ImportFleetResultSchema },
      },
      description: "Per-entry import report",
    },
    413: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Manifest exceeds 256 KiB size limit",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const testSavedEndpointRoute = createRoute({
  method: "post",
  path: "/endpoints/{id}/test",
  tags: ["Podium"],
  summary:
    "Re-test a saved remote endpoint using its stored API key, reconnect a private tunnel, or run a non-mutating Edit probe with optional dryRun, baseUrl, apiKey, clearApiKey, or reconnectPrivateTunnel overrides",
  request: {
    params: z.object({ id: z.string().min(1) }),
    body: {
      content: {
        "application/json": { schema: TestSavedEndpointRequestSchema },
      },
      required: false,
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: EndpointTestResponseSchema } },
      description: "Saved endpoint connectivity test result",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const createEndpointRoute = createRoute({
  method: "post",
  path: "/endpoints",
  tags: ["Podium"],
  summary: "Verify and register a remote Agent Maestro endpoint",
  request: {
    body: {
      content: { "application/json": { schema: CreateEndpointRequestSchema } },
      required: true,
    },
  },
  responses: {
    201: {
      content: { "application/json": { schema: EndpointPublicViewSchema } },
      description: "Created remote endpoint",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const updateEndpointRoute = createRoute({
  method: "patch",
  path: "/endpoints/{id}",
  tags: ["Podium"],
  summary: "Update a remote Agent Maestro endpoint",
  request: {
    params: z.object({ id: z.string().min(1) }),
    body: {
      content: { "application/json": { schema: UpdateEndpointRequestSchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: EndpointPublicViewSchema } },
      description: "Updated remote endpoint",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const deleteEndpointRoute = createRoute({
  method: "delete",
  path: "/endpoints/{id}",
  tags: ["Podium"],
  summary: "Remove a remote Agent Maestro endpoint and its stored API key",
  request: {
    params: z.object({ id: z.string().min(1) }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: DeleteEndpointResponseSchema } },
      description: "Deleted remote endpoint",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const getNotificationsConfigRoute = createRoute({
  method: "get",
  path: "/notifications/config",
  tags: ["Podium"],
  summary: "Read Web Push notification config and enrolled device views",
  responses: {
    200: {
      content: {
        "application/json": { schema: NotificationsConfigResponseSchema },
      },
      description: "Notification configuration and device list",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const ensureVapidKeyRoute = createRoute({
  method: "post",
  path: "/notifications/vapid-key",
  tags: ["Podium"],
  summary: "Ensure and return the port-scoped VAPID public key",
  responses: {
    200: {
      content: { "application/json": { schema: VapidKeyResponseSchema } },
      description: "VAPID public key",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const upsertPushSubscriptionRoute = createRoute({
  method: "post",
  path: "/notifications/subscriptions",
  tags: ["Podium"],
  summary: "Enroll, update, or conditionally replace a Web Push subscription",
  request: {
    body: {
      content: {
        "application/json": { schema: UpsertPushSubscriptionRequestSchema },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: PushSubscriptionPublicViewSchema },
      },
      description: "Updated push subscription",
    },
    201: {
      content: {
        "application/json": { schema: PushSubscriptionPublicViewSchema },
      },
      description: "Created push subscription",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const lookupPushSubscriptionRoute = createRoute({
  method: "post",
  path: "/notifications/subscriptions/lookup",
  tags: ["Podium"],
  summary: "Look up the current browser's push subscription by endpoint",
  request: {
    body: {
      content: {
        "application/json": { schema: LookupPushSubscriptionRequestSchema },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: LookupPushSubscriptionResponseSchema },
      },
      description: "Matching subscription view or null",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const updatePushSubscriptionRoute = createRoute({
  method: "patch",
  path: "/notifications/subscriptions/{id}",
  tags: ["Podium"],
  summary: "Update device label or notification preferences",
  request: {
    params: z.object({ id: z.string().min(1) }),
    body: {
      content: {
        "application/json": { schema: UpdatePushSubscriptionRequestSchema },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: PushSubscriptionPublicViewSchema },
      },
      description: "Updated push subscription",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const deletePushSubscriptionRoute = createRoute({
  method: "delete",
  path: "/notifications/subscriptions/{id}",
  tags: ["Podium"],
  summary: "Remove a push subscription and its stored encryption keys",
  request: {
    params: z.object({ id: z.string().min(1) }),
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: DeletePushSubscriptionResponseSchema },
      },
      description: "Deleted push subscription",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const clearPushSubscriptionsRoute = createRoute({
  method: "delete",
  path: "/notifications/subscriptions",
  tags: ["Podium"],
  summary: "Revoke and remove all push subscriptions for this port",
  responses: {
    200: {
      content: {
        "application/json": { schema: ClearPushSubscriptionsResponseSchema },
      },
      description: "All push subscriptions cleared",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const testPushSubscriptionRoute = createRoute({
  method: "post",
  path: "/notifications/subscriptions/{id}/test",
  tags: ["Podium"],
  summary: "Send an encrypted RFC 8291 test push notification to a device",
  request: {
    params: z.object({ id: z.string().min(1) }),
  },
  responses: {
    200: {
      content: { "application/json": { schema: PushTestResponseSchema } },
      description: "Push gateway delivery result",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const listAgentsRoute = createRoute({
  method: "get",
  path: "/agents",
  tags: ["Podium"],
  summary:
    "Probe registered agent drivers and capabilities (local or remote endpoint)",
  request: {
    query: z.object({
      refresh: z.string().optional(),
      endpointId: z.string().trim().min(1).max(32).optional(),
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
    ...FEDERATION_ERROR_RESPONSES,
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
    query: z.object({
      endpointId: z.string().trim().min(1).max(32).optional(),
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
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const listSessionsRoute = createRoute({
  method: "get",
  path: "/sessions",
  tags: ["Podium"],
  summary: "List discovered sessions across local and enabled remote endpoints",
  request: {
    query: z.object({
      agentId: AgentIdSchema.optional(),
      limit: z.coerce.number().int().min(1).max(500).optional(),
      endpointId: z.string().trim().min(1).max(32).optional(),
      scope: z.enum(["local"]).optional(),
      includeSubagentInteractions: z.literal("1").optional(),
      includeSubagents: z.literal("1").optional(),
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
    ...FEDERATION_ERROR_RESPONSES,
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
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const getModelPreferencesRoute = createRoute({
  method: "get",
  path: "/podium/model-preferences",
  tags: ["Podium"],
  summary: "Read the primary host's model and effort preferences",
  responses: {
    200: {
      description: "Saved choices by agent",
      content: { "application/json": { schema: modelPreferencesSchema } },
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});
const setModelPreferenceRoute = createRoute({
  method: "patch",
  path: "/podium/model-preferences/{agentId}",
  tags: ["Podium"],
  summary:
    "Set a model and its compatible effort, or update only the effort on the primary",
  request: {
    params: z.object({ agentId: AgentIdSchema }),
    body: {
      required: true,
      content: { "application/json": { schema: modelPreferenceSchema } },
    },
  },
  responses: {
    200: {
      description: "Saved choice",
      content: { "application/json": { schema: modelPreferenceSchema } },
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const pinsResponses = {
  200: {
    description: "Pinned sessions in display order",
    content: { "application/json": { schema: z.array(pinSchema) } },
  },
  ...FEDERATION_ERROR_RESPONSES,
};
const getPinsRoute = createRoute({
  method: "get",
  path: "/podium/pins",
  tags: ["Podium"],
  summary: "Read pins on the primary host",
  responses: pinsResponses,
});
const setPinRoute = createRoute({
  method: "post",
  path: "/podium/pins",
  tags: ["Podium"],
  summary: "Pin or unpin one primary or paired session",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              pin: pinSchema,
              pinned: z.boolean(),
              endpointId: z.string().min(1).max(32).optional(),
            })
            .strict(),
        },
      },
    },
  },
  responses: pinsResponses,
});

const projectHintsRoute = createRoute({
  method: "post",
  path: "/podium/projects",
  tags: ["Podium"],
  summary: "Resolve project roots for sessions on the owning machine",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              endpointId: z.string().min(1).max(32).optional(),
              ids: z
                .array(
                  z
                    .string()
                    .max(260)
                    .refine((id) => {
                      const parsed = parseSessionId(id);
                      return !!parsed && isSafeNativeId(parsed.nativeId);
                    }),
                )
                .min(1)
                .max(50),
            })
            .strict(),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Display hints for matching sessions",
      content: { "application/json": { schema: SessionProjectsSchema } },
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const getPodiumWorkspacesRoute = createRoute({
  method: "get",
  path: "/podium/workspaces",
  tags: ["Podium"],
  summary: "List suggested VS Code and recent session workspaces for New Chat",
  request: {
    query: z.object({
      endpointId: z.string().trim().min(1).max(32).optional(),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: PodiumWorkspacesResponseSchema,
        },
      },
      description: "Suggested workspace directories and boundary policy",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const getPodiumDirectoriesRoute = createRoute({
  method: "get",
  path: "/podium/directories",
  tags: ["Podium"],
  summary: "List subdirectories inside an allowed workspace directory",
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
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const previewSessionRoute = createRoute({
  method: "post",
  path: "/sessions/{id}/preview",
  tags: ["Podium"],
  summary: "Preview a file on the session owner",
  request: {
    params: z.object({ id: z.string().min(1) }),
    body: {
      required: true,
      content: { "application/json": { schema: SessionPreviewRequestSchema } },
    },
  },
  responses: {
    200: {
      description: "Read-only file preview",
      content: { "application/json": { schema: SessionPreviewSchema } },
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const readTaskOutputRoute = createRoute({
  method: "post",
  path: "/sessions/{id}/tasks/{taskId}/output",
  tags: ["Podium"],
  summary: "Read bounded plain-text tail output for a background task",
  request: {
    params: z.object({
      id: z.string().min(1),
      taskId: z.string().min(1).max(256),
    }),
    body: {
      required: true,
      content: {
        "application/json": { schema: ReadTaskOutputRequestSchema },
      },
    },
  },
  responses: {
    200: {
      description: "Bounded plain-text tail output",
      content: {
        "application/json": { schema: ReadTaskOutputResponseSchema },
      },
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const stopTaskRoute = createRoute({
  method: "post",
  path: "/sessions/{id}/tasks/{taskId}/stop",
  tags: ["Podium"],
  summary:
    "Stop a managed background task or interrupt a managed subagent turn",
  request: {
    params: z.object({
      id: z.string().min(1),
      taskId: z.string().min(1).max(256),
    }),
    body: {
      required: true,
      content: {
        "application/json": { schema: StopTaskRequestSchema },
      },
    },
  },
  responses: {
    200: {
      description: "Task stop result",
      content: {
        "application/json": { schema: StopTaskResponseSchema },
      },
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const getSessionRoute = createRoute({
  method: "get",
  path: "/sessions/{id}",
  tags: ["Podium"],
  summary: "Get metadata for a single session",
  request: {
    query: z.object({
      externalReply: z.enum(["0", "1"]).optional(),
      includeSubagentInteractions: z.literal("1").optional(),
    }),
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
    ...FEDERATION_ERROR_RESPONSES,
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
    ...FEDERATION_ERROR_RESPONSES,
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
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const deleteSessionRoute = createRoute({
  method: "delete",
  path: "/sessions/{id}",
  tags: ["Podium"],
  summary: "Permanently delete an agent session from its native storage",
  request: {
    params: z.object({
      id: z.string().min(1),
    }),
    query: DeleteSessionQuerySchema,
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: DeleteSessionResponseSchema,
        },
      },
      description: "Session permanently deleted",
    },
    ...FEDERATION_ERROR_RESPONSES,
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
    ...FEDERATION_ERROR_RESPONSES,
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
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const sessionEventsQuerySchema = z.object({
  afterSeq: z.coerce.number().int().min(0).optional(),
  outcomeFrom: z.coerce.number().int().positive().optional(),
  includeOutcomes: z.literal("1").optional(),
  includeNotices: z.literal("1").optional(),
  includeSubagentInteractions: z.literal("1").optional(),
  generation: z.string().min(1).max(128).optional(),
  stream: z.string().optional(),
  turnLimit: z.coerce.number().int().min(1).max(50).optional().openapi({
    description:
      "Limit initial history to recent turns. Resuming after a sequence always returns every newer event.",
  }),
  beforeSeq: z.coerce.number().int().positive().optional().openapi({
    description:
      "Exclusive upper bound for an older JSON page. Requires turnLimit.",
  }),
  anchorKey: z.string().min(1).max(512).optional().openapi({
    description:
      "Saved message or work step identifier. Requires includeSeq and takes precedence when history is renumbered.",
  }),
  includeSeq: z.coerce.number().int().positive().optional().openapi({
    description:
      "Extend the initial window back to the saved reading position. Requires turnLimit.",
  }),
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
    query: sessionEventsQuerySchema,
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.union([z.array(UnifiedEventSchema), TranscriptPageSchema]),
        },
        "text/event-stream": {
          schema: z.string(),
        },
      },
      description: "Session event list or live SSE stream",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const getTaskEventsRoute = createRoute({
  method: "get",
  path: "/sessions/{id}/tasks/{taskId}/events",
  tags: ["Podium"],
  summary:
    "Fetch read-only child subagent transcript events as JSON or stream live updates via SSE",
  request: {
    params: z.object({
      id: z.string().min(1),
      taskId: z.string().regex(SAFE_TASK_ID_PATTERN),
    }),
    query: sessionEventsQuerySchema,
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: z.union([z.array(UnifiedEventSchema), TranscriptPageSchema]),
        },
        "text/event-stream": {
          schema: z.string(),
        },
      },
      description: "Read-only child task event list or live SSE stream",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const globalEventsRoute = createRoute({
  method: "get",
  path: "/events",
  tags: ["Podium"],
  summary: "Global SSE stream for session list and endpoint status updates",
  request: {
    query: z.object({
      scope: z.enum(["local"]).optional(),
      includeSubagentInteractions: z.literal("1").optional(),
    }),
  },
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

const replyStatusRoute = createRoute({
  method: "post",
  path: "/sessions/{id}/reply-status",
  tags: ["Podium"],
  summary: "Check an external reply without sending a message",
  request: {
    params: z.object({ id: z.string().min(1) }),
    body: {
      content: { "application/json": { schema: ReplyLookupSchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { "application/json": { schema: ReplyStatusSchema } },
      description: "External reply delivery status",
    },
    ...FEDERATION_ERROR_RESPONSES,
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
    ...FEDERATION_ERROR_RESPONSES,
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
    ...FEDERATION_ERROR_RESPONSES,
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
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const getSessionQueueRoute = createRoute({
  method: "get",
  path: "/sessions/{id}/queue",
  tags: ["Podium"],
  summary: "Get the current queued messages snapshot for a session",
  request: {
    params: z.object({
      id: z.string().min(1),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: SessionQueueSnapshotSchema,
        },
      },
      description: "Current session queue snapshot",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const enqueueSessionMessageRoute = createRoute({
  method: "post",
  path: "/sessions/{id}/queue",
  tags: ["Podium"],
  summary: "Append a follow-up message to a session queue",
  request: {
    params: z.object({
      id: z.string().min(1),
    }),
    body: {
      content: {
        "application/json": {
          schema: EnqueueSessionMessageRequestSchema,
        },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: EnqueueSessionMessageResponseSchema,
        },
      },
      description:
        "Idempotent replay of an already queued message and updated queue snapshot",
    },
    201: {
      content: {
        "application/json": {
          schema: EnqueueSessionMessageResponseSchema,
        },
      },
      description: "Newly queued message item and updated queue snapshot",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const updateSessionQueueItemRoute = createRoute({
  method: "patch",
  path: "/sessions/{id}/queue/{itemId}",
  tags: ["Podium"],
  summary: "Edit the text of a queued message",
  request: {
    params: z.object({
      id: z.string().min(1),
      itemId: z.string().min(1).max(256),
    }),
    body: {
      content: {
        "application/json": {
          schema: UpdateSessionQueueItemRequestSchema,
        },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: UpdateSessionQueueItemResponseSchema,
        },
      },
      description: "Updated queued message item and queue snapshot",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const deleteSessionQueueItemRoute = createRoute({
  method: "delete",
  path: "/sessions/{id}/queue/{itemId}",
  tags: ["Podium"],
  summary: "Remove a queued message from a session queue",
  request: {
    params: z.object({
      id: z.string().min(1),
      itemId: z.string().min(1).max(256),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: SessionQueueMutationResponseSchema,
        },
      },
      description: "Updated session queue snapshot",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const reorderSessionQueueRoute = createRoute({
  method: "post",
  path: "/sessions/{id}/queue/reorder",
  tags: ["Podium"],
  summary: "Reorder queued messages for a session",
  request: {
    params: z.object({
      id: z.string().min(1),
    }),
    body: {
      content: {
        "application/json": {
          schema: ReorderSessionQueueRequestSchema,
        },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: SessionQueueMutationResponseSchema,
        },
      },
      description: "Reordered session queue snapshot",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const resumeSessionQueueRoute = createRoute({
  method: "post",
  path: "/sessions/{id}/queue/resume",
  tags: ["Podium"],
  summary: "Resume a paused host queue or start the next native queued message",
  request: {
    params: z.object({
      id: z.string().min(1),
    }),
    body: {
      content: {
        "application/json": {
          schema: ResumeSessionQueueRequestSchema,
        },
      },
      required: false,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: SessionQueueMutationResponseSchema,
        },
      },
      description: "Updated session queue snapshot after resume/start",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const clearSessionQueueRoute = createRoute({
  method: "delete",
  path: "/sessions/{id}/queue",
  tags: ["Podium"],
  summary: "Clear queued messages for a session",
  request: {
    params: z.object({
      id: z.string().min(1),
    }),
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: SessionQueueMutationResponseSchema,
        },
      },
      description: "Cleared session queue snapshot",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const getPodiumSettingsRoute = createRoute({
  method: "get",
  path: "/podium/settings",
  tags: ["Podium"],
  summary: "Get Podium Away Mode and Claude remote approval hook status",
  request: {
    query: PodiumSettingsQuerySchema,
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: PodiumSettingsSchema,
        },
      },
      description: "Current Podium settings and Claude hook status",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const updatePeerResponderRoute = createRoute({
  method: "put",
  path: "/podium/peer-responder",
  tags: ["Podium"],
  summary:
    "Update whether an active 1-hop peer Global SSE connection has a live direct responder",
  request: {
    body: {
      content: {
        "application/json": { schema: UpdatePeerResponderRequestSchema },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: UpdatePeerResponderResponseSchema },
      },
      description: "Peer responder state updated",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const fleetAwayModeRoute = createRoute({
  method: "post",
  path: "/podium/fleet/away-mode",
  tags: ["Podium"],
  summary:
    "Toggle Away Mode across Local and all enabled online peers (with explicit owner-pinned hook install targets)",
  request: {
    body: {
      content: {
        "application/json": { schema: FleetAwayModeRequestSchema },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: FleetAwayModeResponseSchema },
      },
      description: "Per-machine Fleet Away Mode results",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const configureCopilotConnectorRoute = createRoute({
  method: "post",
  path: "/podium/copilot-extension/{action}",
  tags: ["Podium"],
  summary:
    "Install, repair, or uninstall the Copilot external-replies connector on Local or an authenticated remote peer",
  request: {
    params: CopilotConnectorActionParamsSchema,
    body: {
      content: {
        "application/json": { schema: ConfigureCopilotConnectorRequestSchema },
      },
      required: false,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": { schema: CopilotConnectorStatusSchema },
      },
      description: "Updated Copilot connector status",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const updateWorkspaceAccessRoute = createRoute({
  method: "patch",
  path: "/podium/settings/workspace-access",
  tags: ["Podium"],
  summary:
    "Set persistent access outside open VS Code folders on a verified host (Admin authentication required)",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: UpdateWorkspaceAccessSchema } },
    },
  },
  responses: {
    200: {
      description: "Effective workspace access on the requested host",
      content: { "application/json": { schema: WorkspaceAccessSchema } },
    },
    401: {
      description: "Sign in with the host Admin API Key",
      content: { "application/json": { schema: ErrorResponseSchema } },
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const updatePodiumSettingsRoute = createRoute({
  method: "put",
  path: "/podium/settings",
  tags: ["Podium"],
  summary:
    "Update Podium Away Mode preference on Local or a verified remote host",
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
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const installClaudeHookRoute = createRoute({
  method: "post",
  path: "/podium/hooks/claude/install",
  tags: ["Podium"],
  summary: "Install or repair the Claude Code PermissionRequest HTTP hook",
  request: {
    body: {
      content: {
        "application/json": {
          schema: InstallClaudeHookRequestSchema,
        },
      },
      required: false,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: PodiumSettingsSchema,
        },
      },
      description: "Hook installed and updated Podium settings returned",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

const uninstallClaudeHookRoute = createRoute({
  method: "delete",
  path: "/podium/hooks/claude",
  tags: ["Podium"],
  summary:
    "Uninstall the Claude Code PermissionRequest HTTP hook and revoke secret",
  request: {
    query: UninstallClaudeHookQuerySchema,
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: PodiumSettingsSchema,
        },
      },
      description: "Hook removed and updated Podium settings returned",
    },
    ...FEDERATION_ERROR_RESPONSES,
  },
});

function filterSessionSubagentInteractions(
  session: UnifiedSession,
  includeSubagentInteractions: boolean,
): UnifiedSession {
  if (
    includeSubagentInteractions ||
    !session.pendingInteractions?.some((p) => Boolean(p.origin))
  ) {
    return session;
  }
  return {
    ...session,
    pendingInteractions: session.pendingInteractions.filter((p) => !p.origin),
  };
}

function filterSessionListSubagentInteractions(
  sessions: UnifiedSession[],
  includeSubagentInteractions: boolean,
): UnifiedSession[] {
  if (includeSubagentInteractions) {
    return sessions;
  }
  return sessions.map((session) =>
    filterSessionSubagentInteractions(session, false),
  );
}

function filterSessionDeltaSubagentInteractions(
  delta: SessionDelta,
  includeSubagentInteractions: boolean,
): SessionDelta {
  if (
    includeSubagentInteractions ||
    delta.type !== "session_upsert" ||
    !delta.session
  ) {
    return delta;
  }
  const filtered = filterSessionSubagentInteractions(delta.session, false);
  return filtered === delta.session ? delta : { ...delta, session: filtered };
}

function controlErrorStatus(
  code: AgentControlErrorCode,
): 400 | 403 | 404 | 409 | 503 | 504 {
  switch (code) {
    case "session_not_found":
    case "queue_item_not_found":
    case "task_not_found":
      return 404;
    case "unsupported":
    case "invalid_cwd":
      return 400;
    case "workspace_forbidden":
      return 403;
    case "idempotency_conflict":
    case "session_busy":
    case "background_tasks_running":
    case "interaction_not_found":
    case "turn_not_running":
    case "turn_in_progress":
    case "queue_conflict":
    case "task_conflict":
    case "port_mismatch":
      return 409;
    case "delivery_unconfirmed":
    case "runtime_unavailable":
      return 503;
    case "endpoint_outcome_unknown":
      return 504;
  }
}

type PodiumErrorStatus =
  400 | 403 | 404 | 409 | 429 | 500 | 501 | 502 | 503 | 504;

function toEndpointErrorResponse(error: EndpointOperationError): {
  status: PodiumErrorStatus;
  body: { message: string; code?: string; sessionId?: string };
} {
  return {
    status: error.status,
    body: {
      message: error.message,
      code: error.code,
      ...(error.sessionId ? { sessionId: error.sessionId } : {}),
    },
  };
}

function toControlErrorResponse(
  error: unknown,
  logContext: string,
  fallbackMessage: string,
): {
  status: PodiumErrorStatus;
  body: { message: string; code?: string; sessionId?: string };
} {
  if (error instanceof NotificationOperationError) {
    return {
      status: error.status,
      body: {
        message: error.message,
        code: error.code,
      },
    };
  }
  if (error instanceof EndpointOperationError) {
    return toEndpointErrorResponse(error);
  }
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

function toMutationErrorResponse(
  error: unknown,
  logContext: string,
  fallbackMessage: string,
): {
  status: PodiumErrorStatus;
  body: { message: string; code?: string; sessionId?: string };
} {
  return toControlErrorResponse(error, logContext, fallbackMessage);
}

function toDirectoriesErrorResponse(
  error: unknown,
  logContext: string,
  fallbackMessage: string,
): {
  status: PodiumErrorStatus;
  body: { message: string; code?: string; sessionId?: string };
} {
  return toControlErrorResponse(error, logContext, fallbackMessage);
}

function toWorkspacesErrorResponse(
  error: unknown,
  logContext: string,
  fallbackMessage: string,
): {
  status: PodiumErrorStatus;
  body: { message: string; code?: string; sessionId?: string };
} {
  return toControlErrorResponse(error, logContext, fallbackMessage);
}

function isPeerScopedRequest(c: Context): boolean {
  const hop = c.req.header("x-am-peer-hop")?.trim();
  const scope = c.req.query("scope")?.trim().toLowerCase();
  return Boolean(hop) || scope === "local";
}

function isPeerHubSubscriber(c: Context): boolean {
  const hop = c.req.header("x-am-peer-hop")?.trim();
  if (!hop) {
    return false;
  }
  return (
    c.req.header("origin") === undefined && c.req.header("cookie") === undefined
  );
}

/**
 * Strict 1-hop peer responder check: requires exact `X-AM-Peer-Hop: 1`,
 * no browser `Origin`/`Cookie`, and strong Admin auth (`canMutateHostConfig`).
 */
function isStrictOneHopPeerRequest(
  c: Context,
  canMutateHostConfig?: (c: Context) => boolean,
): boolean {
  return (
    c.req.header("x-am-peer-hop")?.trim() === "1" &&
    c.req.header("origin") === undefined &&
    c.req.header("cookie") === undefined &&
    Boolean(canMutateHostConfig?.(c))
  );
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
      destroy?: () => void;
    }
  | undefined {
  const env = c.env as
    | {
        outgoing?: {
          once?: (ev: string, cb: () => void) => void;
          off?: (ev: string, cb: () => void) => void;
          destroy?: () => void;
        };
      }
    | undefined;
  return env?.outgoing;
}

function toHookConfigErrorResponse(
  error: unknown,
  logContext: string,
  fallbackMessage: string,
): { status: PodiumErrorStatus; body: { message: string; code?: string } } {
  if (error instanceof EndpointOperationError) {
    return toEndpointErrorResponse(error);
  }
  if (error instanceof AgentControlError) {
    return {
      status: controlErrorStatus(error.code),
      body: { message: error.message, code: error.code },
    };
  }
  if (error instanceof ClaudeHookConfigError) {
    switch (error.code) {
      case "unsupported":
      case "invalid_settings":
        return {
          status: 400,
          body: { message: error.message, code: error.code },
        };
      case "lock_timeout":
        return {
          status: 409,
          body: { message: error.message, code: error.code },
        };
      default:
        return {
          status: 500,
          body: { message: error.message, code: error.code },
        };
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
  const {
    keepAliveMs = PODIUM_SSE_KEEPALIVE_MS,
    sseStallTimeoutMs = SSE_STALL_TIMEOUT_MS,
    settingsController,
    endpointManager,
    notificationManager,
    checkFederationAccess = () => true,
    canUseExternalReplies = () => false,
    registerClientSseCloser,
  } = options;
  const activeSseTrackers = new Set<ActiveSseTracker>();

  const enforceGlobalSseMemoryBudget = () => {
    let total = 0;
    for (const tracker of activeSseTrackers) {
      total += tracker.getQueuedBytes();
    }
    while (total > MAX_GLOBAL_SSE_QUEUED_BYTES && activeSseTrackers.size > 0) {
      let victim: ActiveSseTracker | undefined;
      let maxBytes = -1;
      for (const tracker of activeSseTrackers) {
        const bytes = tracker.getQueuedBytes();
        if (bytes > maxBytes) {
          maxBytes = bytes;
          victim = tracker;
        }
      }
      if (!victim || maxBytes <= 0) {
        break;
      }
      logger.warn(
        `Closing stalled SSE stream (${maxBytes} bytes queued) to enforce global SSE memory cap`,
      );
      activeSseTrackers.delete(victim);
      total -= maxBytes;
      victim.close();
    }
  };

  const resolveRemoteEndpointParam = (
    c: Context,
    rawEndpointId: string | undefined,
  ):
    | { scope: "local" }
    | { scope: "remote"; endpointId: string; manager: EndpointManager } => {
    if (!rawEndpointId || rawEndpointId === "local") {
      return { scope: "local" };
    }
    if (isPeerScopedRequest(c)) {
      throw new EndpointOperationError(
        400,
        "peer_hop_forbidden",
        "Remote federation is not permitted on peer-scoped requests",
      );
    }
    if (!checkFederationAccess(c)) {
      throw new EndpointOperationError(
        403,
        "federation_admin_key_required",
        "Set a local Admin API Key in VS Code before accessing remote endpoints over a tunnel or LAN",
      );
    }
    if (!endpointManager?.multiEndpointEnabled) {
      throw new EndpointOperationError(
        503,
        "endpoints_unavailable",
        "Multi-endpoint manager is unavailable",
      );
    }
    if (!isValidEndpointId(rawEndpointId)) {
      throw new EndpointOperationError(
        404,
        "endpoint_not_found",
        "Endpoint not found",
      );
    }
    return {
      scope: "remote",
      endpointId: rawEndpointId,
      manager: endpointManager,
    };
  };

  const resolveSessionTarget = (
    c: Context,
    rawId: string,
  ):
    | { scope: "local"; localSessionId: string }
    | {
        scope: "remote";
        endpointId: string;
        remoteSessionId: string;
        manager: EndpointManager;
      } => {
    const parsed = parseFederatedSessionId(rawId);
    if (!parsed) {
      throw new EndpointOperationError(
        404,
        "session_not_found",
        "Session not found",
      );
    }
    if (parsed.scope === "local") {
      return parsed;
    }
    if (isPeerScopedRequest(c)) {
      throw new EndpointOperationError(
        400,
        "peer_hop_forbidden",
        "Remote federated session IDs are not permitted on peer-scoped requests",
      );
    }
    if (!checkFederationAccess(c)) {
      throw new EndpointOperationError(
        403,
        "federation_admin_key_required",
        "Set a local Admin API Key in VS Code before accessing remote sessions over a tunnel or LAN",
      );
    }
    if (!endpointManager?.multiEndpointEnabled) {
      throw new EndpointOperationError(
        503,
        "endpoints_unavailable",
        "Multi-endpoint manager is unavailable",
      );
    }
    return {
      scope: "remote",
      endpointId: parsed.endpointId,
      remoteSessionId: parsed.remoteSessionId,
      manager: endpointManager,
    };
  };

  const requireEndpointManagementAccess = (c: Context): EndpointManager => {
    if (isPeerScopedRequest(c)) {
      throw new EndpointOperationError(
        400,
        "peer_hop_forbidden",
        "Endpoint management is not permitted on peer-scoped requests",
      );
    }
    if (!checkFederationAccess(c)) {
      throw new EndpointOperationError(
        403,
        "federation_admin_key_required",
        "Set a local Admin API Key in VS Code before managing remote endpoints over a tunnel or LAN",
      );
    }
    if (!endpointManager?.multiEndpointEnabled) {
      throw new EndpointOperationError(
        503,
        "endpoints_unavailable",
        "Multi-endpoint manager is unavailable",
      );
    }
    return endpointManager;
  };
  const platform = options.platform ?? process.platform;
  const getHomedir = options.getHomedir ?? os.homedir;
  const preferences = new PodiumPreferences(getHomedir());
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

  app.openapi(getPodiumNodeRoute, (c) => {
    if (!endpointManager) {
      return c.json({ message: "Podium node info unavailable" }, 503);
    }
    return c.json(endpointManager.getLocalNodeInfo(), 200);
  });

  app.openapi(listEndpointsRoute, (c) => {
    if (isPeerScopedRequest(c)) {
      return c.json(
        {
          message: "Endpoint listing is not permitted on peer-scoped requests",
          code: "peer_hop_forbidden",
        },
        400,
      );
    }
    // A draining or non-owning server has no authoritative peer list. An empty list would retire browser drafts.
    if (!endpointManager || endpointManager.stopped) {
      return c.json({ message: "Multi-endpoint manager is unavailable" }, 503);
    }
    const local = endpointManager.getLocalNodeInfo();
    if (!checkFederationAccess(c)) {
      return c.json(
        {
          local,
          endpoints: [],
          federationAllowed: false,
          federationReason: "admin_key_required" as const,
        },
        200,
      );
    }
    return c.json(
      {
        local,
        endpoints: endpointManager.listPublicEndpoints(),
        federationAllowed: true,
      },
      200,
    );
  });

  // Normalize empty/whitespace POST bodies on optional-body routes (`/endpoints/:id/test`,
  // `/sessions/:id/fork`, and `/sessions/:id/queue/resume`) before `@hono/zod-openapi`
  // runs JSON validation so callers can send empty bodies with or without
  // `Content-Type: application/json`. Uses a single-pass peek (up to 1024 bytes)
  // and forwards any unread chunks cleanly without `.clone()` tee cancellation
  // deadlocks on chunked requests.
  const OPTIONAL_JSON_BODY_PEEK_BYTES = 1024;
  const normalizeOptionalJsonBody: Parameters<typeof app.use>[1] = async (
    c,
    next,
  ) => {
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
        (declaredLen > 0 && declaredLen <= OPTIONAL_JSON_BODY_PEEK_BYTES)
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
            if (readBytes > OPTIONAL_JSON_BODY_PEEK_BYTES) {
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
  };
  const fleetManifestBodyLimit = bodyLimit({
    maxSize: FLEET_BUNDLE_MAX_BYTES,
    onError: (c) =>
      c.json(
        {
          message: `Fleet manifest request exceeds ${FLEET_BUNDLE_MAX_BYTES} bytes.`,
          code: "manifest_too_large",
        },
        413,
      ),
  });
  app.use("/endpoints/:id/test", normalizeOptionalJsonBody);
  app.use("/endpoints/export-manifest", fleetManifestBodyLimit);
  app.use("/endpoints/export-manifest", normalizeOptionalJsonBody);
  app.use("/endpoints/import-manifest", fleetManifestBodyLimit);
  app.use("/podium/hooks/claude/install", normalizeOptionalJsonBody);
  app.use("/podium/copilot-extension/:action", normalizeOptionalJsonBody);
  app.use("/sessions/:id/fork", normalizeOptionalJsonBody);
  app.use("/sessions/:id/queue/resume", normalizeOptionalJsonBody);

  const canUseSilentTunnelObo = (c: Context): boolean =>
    Boolean(options.canMutateHostConfig?.(c));

  app.openapi(discoverDevTunnelsRoute, async (c) => {
    try {
      const manager = requireEndpointManagementAccess(c);
      if (!canUseSilentTunnelObo(c)) {
        return c.json(
          {
            message:
              "Set a local Admin API Key in VS Code and sign in on this Podium host to discover Dev Tunnels.",
            code: "admin_key_required",
          },
          403,
        );
      }
      const tunnels = await manager.discoverDevTunnels(
        options.defaultPort,
        c.req.raw.signal,
      );
      return c.json({ tunnels }, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        "Failed to discover active Dev Tunnels",
        "Failed to discover Dev Tunnels",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(wakeOfflineEndpointsRoute, (c) => {
    try {
      const manager = requireEndpointManagementAccess(c);
      const wokenIds = manager.wakeOfflineEndpoints();
      return c.json({ wokenIds }, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        "Failed to wake offline endpoints",
        "Failed to wake offline endpoints",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(exportFleetManifestRoute, async (c) => {
    c.header("Cache-Control", "no-store");
    try {
      const manager = requireEndpointManagementAccess(c);
      if (!canUseSilentTunnelObo(c)) {
        return c.json(
          {
            message:
              "Set a local Admin API Key in VS Code and sign in on this Podium host to export the fleet manifest.",
            code: "admin_key_required",
          },
          403,
        );
      }
      const body = c.req.valid("json") ?? {};
      const manifest = await manager.exportFleetManifest({
        includeSourceNode: body.includeSourceNode,
        sourceBaseUrl: body.sourceBaseUrl,
        sourceName: body.sourceName,
        signal: c.req.raw.signal,
      });
      return c.json(manifest, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        "Failed to export fleet manifest",
        "Failed to export fleet manifest",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(importFleetManifestRoute, async (c) => {
    c.header("Cache-Control", "no-store");
    try {
      const manager = requireEndpointManagementAccess(c);
      if (!canUseSilentTunnelObo(c)) {
        return c.json(
          {
            message:
              "Set a local Admin API Key in VS Code and sign in on this Podium host to import a fleet manifest.",
            code: "admin_key_required",
          },
          403,
        );
      }
      const manifest = c.req.valid("json");
      const localNodeId = manager.getLocalNodeInfo().nodeId;
      const skippedSourceNoUrl =
        manifest.sourceNode &&
        !manifest.sourceNode.baseUrl &&
        manifest.sourceNode.nodeId !== localNodeId
          ? {
              name: manifest.sourceNode.name,
              baseUrl: "",
              nodeId: manifest.sourceNode.nodeId,
              outcome: "skipped_no_url" as const,
              message:
                "Previous Primary was exported without a reachable URL; add it manually in Endpoints if needed.",
            }
          : undefined;
      const entries = [
        ...(manifest.sourceNode?.baseUrl
          ? [
              {
                name: manifest.sourceNode.name,
                baseUrl: manifest.sourceNode.baseUrl,
                nodeId: manifest.sourceNode.nodeId,
                privateTunnelId: manifest.sourceNode.privateTunnelId,
                privateTunnelProvider:
                  manifest.sourceNode.privateTunnelProvider,
              },
            ]
          : []),
        ...manifest.endpoints,
      ];
      const report = await manager.importFleetEntries(entries, {
        allowSecrets: false,
        signal: c.req.raw.signal,
      });
      if (skippedSourceNoUrl) {
        return c.json(
          {
            ...report,
            items: [skippedSourceNoUrl, ...report.items],
          },
          200,
        );
      }
      return c.json(report, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        "Failed to import fleet manifest",
        "Failed to import fleet manifest",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(testCandidateEndpointRoute, async (c) => {
    const body = c.req.valid("json");
    try {
      const manager = requireEndpointManagementAccess(c);
      const result = await manager.testCandidateEndpoint(body, {
        allowSilentTunnelObo: canUseSilentTunnelObo(c),
      });
      return c.json(result, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        "Failed to test candidate endpoint",
        "Failed to test endpoint",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(testSavedEndpointRoute, async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json") ?? {};
    try {
      const manager = requireEndpointManagementAccess(c);
      const allowSilentTunnelObo = canUseSilentTunnelObo(c);
      if (body.reconnectPrivateTunnel && !allowSilentTunnelObo) {
        return c.json(
          {
            message:
              "Set a local Admin API Key in VS Code and sign in to reconnect Private Dev Tunnel access from Podium.",
            code: "admin_key_required",
          },
          403,
        );
      }
      const result = await manager.testSavedEndpoint(id, {
        ...(body.baseUrl !== undefined ? { baseUrl: body.baseUrl } : {}),
        ...(body.apiKey !== undefined ? { apiKey: body.apiKey } : {}),
        ...(body.clearApiKey !== undefined
          ? { clearApiKey: body.clearApiKey }
          : {}),
        ...(body.reconnectPrivateTunnel !== undefined
          ? { reconnectPrivateTunnel: body.reconnectPrivateTunnel }
          : {}),
        ...(body.dryRun !== undefined ? { dryRun: body.dryRun } : {}),
        allowSilentTunnelObo,
      });
      return c.json(result, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to test saved endpoint ${id}`,
        "Failed to test endpoint",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(createEndpointRoute, async (c) => {
    const body = c.req.valid("json");
    try {
      const manager = requireEndpointManagementAccess(c);
      const created = await manager.createEndpoint(body, {
        allowSilentTunnelObo: canUseSilentTunnelObo(c),
      });
      return c.json(created, 201);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        "Failed to create remote endpoint",
        "Failed to create endpoint",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(updateEndpointRoute, async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    try {
      const manager = requireEndpointManagementAccess(c);
      const allowSilentTunnelObo = canUseSilentTunnelObo(c);
      if (body.reconnectPrivateTunnel && !allowSilentTunnelObo) {
        return c.json(
          {
            message:
              "Set a local Admin API Key in VS Code and sign in to reconnect Private Dev Tunnel access from Podium.",
            code: "admin_key_required",
          },
          403,
        );
      }
      const updated = await manager.updateEndpoint(id, body, {
        allowSilentTunnelObo,
      });
      return c.json(updated, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to update remote endpoint ${id}`,
        "Failed to update endpoint",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(deleteEndpointRoute, async (c) => {
    const { id } = c.req.valid("param");
    try {
      const manager = requireEndpointManagementAccess(c);
      const deleted = await manager.deleteEndpoint(id);
      return c.json(deleted, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to delete remote endpoint ${id}`,
        "Failed to delete endpoint",
      );
      return c.json(err.body, err.status);
    }
  });

  const requireNotificationManagementAccess = (
    c: Context,
  ): NotificationManager => {
    if (isPeerScopedRequest(c)) {
      throw new NotificationOperationError(
        400,
        "peer_hop_forbidden",
        "Notification management is not permitted on peer-scoped requests",
      );
    }
    if (!checkFederationAccess(c)) {
      throw new NotificationOperationError(
        403,
        "notifications_admin_key_required",
        "Set a local Admin API Key in VS Code before enabling push notifications over a tunnel or LAN",
      );
    }
    if (!notificationManager) {
      throw new NotificationOperationError(
        503,
        "notifications_unavailable",
        "Push notification manager is unavailable",
      );
    }
    return notificationManager;
  };

  const getStampedNotificationAuthGen = (
    c: Context,
    manager: NotificationManager,
  ): number => {
    const stampedGen = c.get("notificationAuthGeneration" as never) as
      number | undefined;
    return typeof stampedGen === "number" ? stampedGen : manager.authGeneration;
  };

  // Enforce peer-hop guard, federation access (for non-config routes), and stamp
  // `authGeneration` synchronously right after auth middleware and strictly BEFORE
  // `@hono/zod-openapi` asynchronously reads any request body.
  app.use("/notifications/*", async (c, next) => {
    if (isPeerScopedRequest(c)) {
      return c.json(
        {
          message:
            "Notification management is not permitted on peer-scoped requests",
          code: "peer_hop_forbidden",
        },
        400,
      );
    }
    if (!notificationManager) {
      return c.json(
        {
          message: "Push notification manager is unavailable",
          code: "notifications_unavailable",
        },
        503,
      );
    }
    // `GET /notifications/config` returns a graceful 200 degraded payload over keyless
    // non-loopback tunnels; every other notification endpoint enforces access pre-parse.
    const isConfigGet =
      c.req.method === "GET" && c.req.path.endsWith("/notifications/config");
    if (!isConfigGet && !checkFederationAccess(c)) {
      return c.json(
        {
          message:
            "Set a local Admin API Key in VS Code before enabling push notifications over a tunnel or LAN",
          code: "notifications_admin_key_required",
        },
        403,
      );
    }
    c.set(
      "notificationAuthGeneration" as never,
      notificationManager.authGeneration as never,
    );
    return next();
  });

  app.openapi(getNotificationsConfigRoute, async (c) => {
    if (isPeerScopedRequest(c)) {
      return c.json(
        {
          message:
            "Notification config is not permitted on peer-scoped requests",
          code: "peer_hop_forbidden",
        },
        400,
      );
    }
    if (!notificationManager) {
      return c.json(
        {
          message: "Push notification manager is unavailable",
          code: "notifications_unavailable",
        },
        503,
      );
    }
    if (!checkFederationAccess(c)) {
      return c.json(
        {
          notificationsAllowed: false,
          notificationsReason: "admin_key_required" as const,
          vapidPublicKey: null,
          vapidReady: false,
          authRequired: false,
          subscriptions: [],
        },
        200,
      );
    }
    try {
      const admittedAuthGen = getStampedNotificationAuthGen(
        c,
        notificationManager,
      );
      const config = await notificationManager.getConfig(admittedAuthGen);
      return c.json(config, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        "Failed to load notification configuration",
        "Failed to load notification configuration",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(ensureVapidKeyRoute, async (c) => {
    try {
      const manager = requireNotificationManagementAccess(c);
      const admittedAuthGen = getStampedNotificationAuthGen(c, manager);
      const result = await manager.ensurePublicVapidKey(admittedAuthGen);
      return c.json(result, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        "Failed to initialize VAPID key",
        "Failed to initialize push notification key",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(upsertPushSubscriptionRoute, async (c) => {
    const body = c.req.valid("json");
    try {
      const manager = requireNotificationManagementAccess(c);
      const admittedAuthGen = getStampedNotificationAuthGen(c, manager);
      const result = await manager.upsertSubscription(
        {
          endpoint: body.endpoint,
          previousEndpoint: body.previousEndpoint,
          replaceOnly: body.replaceOnly,
          keys: body.keys,
          label: body.label,
          preferences: body.preferences,
          originHeader: getEffectiveBrowserOrigin(c),
        },
        admittedAuthGen,
      );
      return c.json(result.subscription, result.created ? 201 : 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        "Failed to enroll push subscription",
        "Failed to save push subscription",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(lookupPushSubscriptionRoute, async (c) => {
    const body = c.req.valid("json");
    try {
      const manager = requireNotificationManagementAccess(c);
      const admittedAuthGen = getStampedNotificationAuthGen(c, manager);
      const result = await manager.lookupSubscription(
        body.endpoint,
        admittedAuthGen,
      );
      return c.json(result, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        "Failed to look up push subscription",
        "Failed to look up push subscription",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(updatePushSubscriptionRoute, async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    try {
      const manager = requireNotificationManagementAccess(c);
      const admittedAuthGen = getStampedNotificationAuthGen(c, manager);
      const updated = await manager.updateSubscription(
        id,
        body,
        admittedAuthGen,
      );
      return c.json(updated, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to update push subscription ${id}`,
        "Failed to update push subscription",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(deletePushSubscriptionRoute, async (c) => {
    const { id } = c.req.valid("param");
    try {
      const manager = requireNotificationManagementAccess(c);
      const admittedAuthGen = getStampedNotificationAuthGen(c, manager);
      const deleted = await manager.deleteSubscription(id, admittedAuthGen);
      return c.json(deleted, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to delete push subscription ${id}`,
        "Failed to delete push subscription",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(clearPushSubscriptionsRoute, async (c) => {
    try {
      const manager = requireNotificationManagementAccess(c);
      const admittedAuthGen = getStampedNotificationAuthGen(c, manager);
      const result = await manager.clearAllSubscriptions({ admittedAuthGen });
      return c.json(result, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        "Failed to clear push subscriptions",
        "Failed to clear push subscriptions",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(testPushSubscriptionRoute, async (c) => {
    const { id } = c.req.valid("param");
    try {
      const manager = requireNotificationManagementAccess(c);
      const admittedAuthGen = getStampedNotificationAuthGen(c, manager);
      const result = await manager.sendTestNotification(id, admittedAuthGen);
      return c.json(result, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to test push subscription ${id}`,
        "Failed to send test push notification",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(listAgentsRoute, async (c) => {
    const { refresh, endpointId } = c.req.valid("query");
    const forceRefresh = refresh === "1" || refresh === "true";
    try {
      const target = resolveRemoteEndpointParam(c, endpointId);
      if (target.scope === "remote") {
        const remoteAgents = await target.manager.proxyListAgents(
          target.endpointId,
          forceRefresh,
        );
        return c.json(remoteAgents, 200);
      }
      const agents = await resolveHub().probeAgents(
        forceRefresh ? { refresh: true } : undefined,
      );
      return c.json(agents, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to list agents${endpointId ? ` for endpoint ${endpointId}` : ""}`,
        "Failed to list agents",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(getAgentConfigOptionsRoute, async (c) => {
    const { agentId } = c.req.valid("param");
    const { endpointId } = c.req.valid("query");
    try {
      const target = resolveRemoteEndpointParam(c, endpointId);
      if (target.scope === "remote") {
        const remoteOptions = await target.manager.proxyGetAgentConfigOptions(
          target.endpointId,
          agentId,
        );
        return c.json(remoteOptions, 200);
      }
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
    const {
      agentId,
      limit,
      endpointId,
      includeSubagentInteractions,
      includeSubagents,
    } = c.req.valid("query");
    const allowSubagentInteractions = includeSubagentInteractions === "1";
    const wantsSubagents = includeSubagents === "1";
    try {
      if (endpointId !== undefined) {
        const target = resolveRemoteEndpointParam(c, endpointId);
        if (target.scope === "remote") {
          const remoteSessions =
            await target.manager.listRemoteEndpointSessions(target.endpointId, {
              agentId,
              limit,
              includeSubagents: wantsSubagents,
            });
          return c.json(
            filterSessionListSubagentInteractions(
              remoteSessions,
              allowSubagentInteractions,
            ),
            200,
          );
        }
        const localOnly = await resolveHub().listSessions({
          agentId,
          limit,
          includeSubagents: wantsSubagents,
        });
        return c.json(
          filterSessionListSubagentInteractions(
            localOnly,
            allowSubagentInteractions,
          ),
          200,
        );
      }

      const effectiveLimit = limit ?? 50;
      const localSessions = await resolveHub().listSessions({
        agentId,
        limit: effectiveLimit,
        includeSubagents: wantsSubagents,
      });
      // Unified default degrades gracefully to local-only for peer-scoped
      // requests or when keyless primary is accessed over a non-loopback tunnel.
      if (
        !endpointManager?.multiEndpointEnabled ||
        isPeerScopedRequest(c) ||
        !checkFederationAccess(c)
      ) {
        return c.json(
          filterSessionListSubagentInteractions(
            localSessions,
            allowSubagentInteractions,
          ),
          200,
        );
      }

      const remoteSessions =
        await endpointManager.listAllRemoteSessionsNonBlocking({
          agentId,
          limit: effectiveLimit,
          includeSubagents: wantsSubagents,
        });
      if (remoteSessions.length === 0) {
        return c.json(
          filterSessionListSubagentInteractions(
            localSessions,
            allowSubagentInteractions,
          ),
          200,
        );
      }
      const mergedLimit =
        limit !== undefined
          ? Math.min(limit, MAX_UNIFIED_SESSIONS)
          : MAX_UNIFIED_SESSIONS;
      const combined = [...localSessions, ...remoteSessions];
      const parents = combined
        .filter((s) => !isConfirmedSubagentSession(s))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, mergedLimit);
      let merged = parents;
      if (wantsSubagents) {
        const parentIds = new Set(parents.map((p) => p.id));
        const seenIds = new Set(parentIds);
        const children: UnifiedSession[] = [];
        for (const row of combined
          .filter(isConfirmedSubagentSession)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
          if (children.length >= SUBAGENT_LIST_LIMIT) {
            break;
          }
          if (
            !row.lineage?.parentSessionId ||
            !parentIds.has(row.lineage.parentSessionId) ||
            seenIds.has(row.id)
          ) {
            continue;
          }
          seenIds.add(row.id);
          children.push(row);
        }
        merged = [...parents, ...children];
      }
      return c.json(
        filterSessionListSubagentInteractions(
          merged,
          allowSubagentInteractions,
        ),
        200,
      );
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to list sessions${endpointId ? ` for endpoint ${endpointId}` : ""}`,
        "Failed to list sessions",
      );
      return c.json(err.body, err.status);
    }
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
      const target = resolveRemoteEndpointParam(c, body.endpointId);
      if (target.scope === "remote") {
        // Remote endpoint validates cwd against its own OS & workspace boundary.
        const remoteResult = await target.manager.proxyCreateSession(
          target.endpointId,
          {
            agentId: body.agentId,
            cwd: body.cwd,
            text: body.text,
            ...(body.clientRequestId
              ? { clientRequestId: body.clientRequestId }
              : {}),
            ...(body.config ? { config: body.config } : {}),
          },
        );
        return c.json(remoteResult, 201);
      }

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

  const preferenceError = (error: unknown) => ({
    message:
      error instanceof PreferenceError
        ? error.message
        : "Could not access Podium preferences. Check the host and try again.",
  });
  app.openapi(getModelPreferencesRoute, async (c) => {
    if (isPeerScopedRequest(c)) {
      return c.json(
        { message: "Preferences belong to the primary host." },
        400,
      );
    }
    c.header("Cache-Control", "no-store");
    try {
      return c.json(await preferences.getModelPreferences(), 200);
    } catch (err) {
      return c.json(preferenceError(err), 500);
    }
  });
  app.openapi(setModelPreferenceRoute, async (c) => {
    if (isPeerScopedRequest(c)) {
      return c.json(
        { message: "Preferences belong to the primary host." },
        400,
      );
    }
    const choice = c.req.valid("json");
    try {
      const saved = await preferences.setModelPreference(
        c.req.valid("param").agentId,
        choice,
      );
      return c.json(saved, 200);
    } catch (err) {
      return c.json(preferenceError(err), 500);
    }
  });
  app.openapi(getPinsRoute, async (c) => {
    if (isPeerScopedRequest(c)) {
      return c.json({ message: "Pins belong to the primary host." }, 400);
    }
    c.header("Cache-Control", "no-store");
    try {
      return c.json(await preferences.listPins(), 200);
    } catch (err) {
      return c.json(preferenceError(err), 500);
    }
  });
  app.openapi(setPinRoute, async (c) => {
    if (isPeerScopedRequest(c)) {
      return c.json({ message: "Pins belong to the primary host." }, 400);
    }
    const { pin, pinned, endpointId } = c.req.valid("json");
    try {
      if (pinned) {
        const owner = resolveRemoteEndpointParam(c, endpointId);
        if ((owner.scope === "remote") !== !!pin.nodeId) {
          return c.json(
            { message: "Select the original machine before pinning." },
            400,
          );
        }
        if (owner.scope === "remote") {
          if (
            !owner.manager.matchesVerifiedOwner(owner.endpointId, pin.nodeId)
          ) {
            return c.json(
              { message: "Reconnect the original machine before pinning." },
              409,
            );
          }
          const session = await owner.manager.proxyGetSession(
            owner.endpointId,
            pin.sessionId,
          );
          if (
            !session ||
            session.id !== `ep:${owner.endpointId}:${pin.sessionId}` ||
            isConfirmedSubagentSession(session) ||
            !owner.manager.matchesVerifiedOwner(owner.endpointId, pin.nodeId)
          ) {
            return c.json(
              { message: "The remote session is no longer available." },
              409,
            );
          }
        } else {
          const session = await resolveHub().getSession(pin.sessionId);
          if (!session || session.id !== pin.sessionId) {
            return c.json(
              { message: "This session is no longer available." },
              404,
            );
          }
          if (isConfirmedSubagentSession(session)) {
            return c.json(
              { message: "Subagent sessions cannot be pinned." },
              400,
            );
          }
        }
      }
      return c.json(await preferences.setPin(pin, pinned), 200);
    } catch (err) {
      if (err instanceof PreferenceError) {
        return c.json(preferenceError(err), 400);
      }
      const result = toControlErrorResponse(
        err,
        "Could not save session pin",
        "Failed to save pinned session",
      );
      return c.json(result.body, result.status);
    }
  });

  app.openapi(projectHintsRoute, async (c) => {
    const { endpointId, ids } = c.req.valid("json");
    try {
      const owner = resolveRemoteEndpointParam(c, endpointId);
      const hints =
        owner.scope === "remote"
          ? await owner.manager.proxySessionProjects(owner.endpointId, ids)
          : await sessionProjects(
              resolveHub(),
              ids,
              await resolveCanonicalVscodeWorkspaces(),
              getAgentHomes(),
              validationOptions,
            );
      return c.json(hints, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        "Failed to resolve session projects",
        "Failed to resolve projects",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(getPodiumWorkspacesRoute, async (c) => {
    const { endpointId } = c.req.valid("query");
    try {
      const target = resolveRemoteEndpointParam(c, endpointId);
      if (target.scope === "remote") {
        const remoteWorkspaces = await target.manager.proxyGetWorkspaces(
          target.endpointId,
        );
        return c.json(remoteWorkspaces, 200);
      }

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
    const { path: rawPath, showHidden, endpointId } = c.req.valid("query");
    try {
      const target = resolveRemoteEndpointParam(c, endpointId);
      if (target.scope === "remote") {
        // Skip local cwdValidation so Windows/macOS/Linux remote paths are
        // validated by the owning remote host's own platform.
        const remoteListing = await target.manager.proxyGetDirectories(
          target.endpointId,
          { path: rawPath, showHidden },
        );
        return c.json(remoteListing, 200);
      }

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

  app.openapi(previewSessionRoute, async (c) => {
    c.header("Cache-Control", "private, no-store");
    const { id } = c.req.valid("param");
    const input = c.req.valid("json");
    try {
      const target = resolveSessionTarget(c, id);
      if (target.scope === "remote") {
        const preview = await target.manager.proxySessionPreview(
          target.endpointId,
          target.remoteSessionId,
          input,
          c.req.raw.signal,
        );
        return c.json(preview, 200);
      }
      const owner = endpointManager?.getLocalNodeInfo();
      if (owner?.nodeId !== input.ownerNodeId) {
        return c.json(
          {
            message: "The session owner changed. Refresh the session list.",
            code: "endpoint_modified",
          },
          409,
        );
      }
      const row = await resolveHub().getSession(target.localSessionId);
      if (!row) {
        return c.json(
          { message: "Session not found", code: "session_not_found" },
          404,
        );
      }
      if ("kind" in input) {
        const preview = await readCodexVisualization(
          options.getCodexHome?.(),
          row,
          input,
          () => resolveHub().getEvents(target.localSessionId),
        );
        return c.json(preview, 200);
      }
      const preview = await readSessionPreview(
        row.cwd,
        input,
        getWorkspaceFolders(),
        {
          allowOutside: getAllowOutsideWorkspaceAccess(),
          directLocal: isDirectLocalRequest(c),
          host: owner.hostname,
        },
      );
      return c.json(preview, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        "Session file preview failed",
        "Could not load this preview.",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(readTaskOutputRoute, async (c) => {
    c.header("Cache-Control", "private, no-store");
    const { id, taskId } = c.req.valid("param");
    const input = c.req.valid("json");
    if (!SAFE_TASK_ID_PATTERN.test(taskId)) {
      return c.json({ message: "Task not found", code: "task_not_found" }, 404);
    }
    try {
      const target = resolveSessionTarget(c, id);
      if (target.scope === "remote") {
        const result = await target.manager.proxyReadTaskOutput(
          target.endpointId,
          target.remoteSessionId,
          taskId,
          input,
          c.req.raw.signal,
        );
        return c.json(result, 200);
      }
      const owner = endpointManager?.getLocalNodeInfo();
      if (owner?.nodeId !== input.ownerNodeId) {
        return c.json(
          {
            message: "The session owner changed. Refresh the session list.",
            code: "endpoint_modified",
          },
          409,
        );
      }
      const result = await resolveHub().readTaskOutput(
        target.localSessionId,
        taskId,
        input.tailBytes !== undefined
          ? { tailBytes: input.tailBytes }
          : undefined,
      );
      return c.json(result, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        "Task output preview failed",
        "Could not load task output.",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(stopTaskRoute, async (c) => {
    c.header("Cache-Control", "private, no-store");
    const { id, taskId } = c.req.valid("param");
    const input = c.req.valid("json");
    if (!SAFE_TASK_ID_PATTERN.test(taskId)) {
      return c.json({ message: "Task not found", code: "task_not_found" }, 404);
    }
    try {
      const target = resolveSessionTarget(c, id);
      if (target.scope === "remote") {
        const result = await target.manager.proxyStopTask(
          target.endpointId,
          target.remoteSessionId,
          taskId,
          input,
        );
        return c.json(result, 200);
      }
      const owner = endpointManager?.getLocalNodeInfo();
      if (owner?.nodeId !== input.ownerNodeId) {
        return c.json(
          {
            message: "The session owner changed. Refresh the session list.",
            code: "endpoint_modified",
          },
          409,
        );
      }
      const result = await resolveHub().stopTask(
        target.localSessionId,
        taskId,
        {
          generation: input.generation,
          revision: input.revision,
          ...(input.expectedTurnId !== undefined
            ? { expectedTurnId: input.expectedTurnId }
            : {}),
        },
      );
      return c.json(result, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        "Stop background task failed",
        "Could not stop this task.",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(getSessionRoute, async (c) => {
    const { id } = c.req.valid("param");
    const { includeSubagentInteractions } = c.req.valid("query");
    const allowSubagentInteractions = includeSubagentInteractions === "1";
    try {
      const target = resolveSessionTarget(c, id);
      if (target.scope === "remote") {
        const remoteSession = await target.manager.proxyGetSession(
          target.endpointId,
          target.remoteSessionId,
          c.req.query("externalReply") === "1" && canUseExternalReplies(c),
          { includeSubagentInteractions: allowSubagentInteractions },
        );
        return c.json(
          filterSessionSubagentInteractions(
            remoteSession,
            allowSubagentInteractions,
          ),
          200,
        );
      }
      const session =
        c.req.query("externalReply") === "1" && canUseExternalReplies(c)
          ? await resolveHub().getSessionDetail(target.localSessionId)
          : await resolveHub().getSession(target.localSessionId);
      if (!session) {
        return c.json({ message: "Session not found" }, 404);
      }
      return c.json(
        filterSessionSubagentInteractions(session, allowSubagentInteractions),
        200,
      );
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to get session ${id}`,
        "Failed to load session",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(forkSessionRoute, async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json") ?? {};
    const hub = resolveHub();
    try {
      const target = resolveSessionTarget(c, id);
      if (target.scope === "remote") {
        const remoteFork = await target.manager.proxyForkSession(
          target.endpointId,
          target.remoteSessionId,
          {
            ...(body.title !== undefined ? { title: body.title } : {}),
            ...(body.clientRequestId !== undefined
              ? { clientRequestId: body.clientRequestId }
              : {}),
          },
        );
        return c.json(remoteFork, 201);
      }

      // Check idempotency BEFORE looking up or authorizing the source session
      // so retries still replay (or surface 409 uncertain/conflict) even if the
      // source session was deleted or rotated after the original fork.
      if (body.clientRequestId !== undefined) {
        const replayed = await hub.tryReplayForkIdempotency(
          target.localSessionId,
          {
            ...(body.title !== undefined ? { title: body.title } : {}),
            clientRequestId: body.clientRequestId,
          },
        );
        if (replayed) {
          return c.json(replayed, 201);
        }
      }

      const sourceSession = await hub.getSession(target.localSessionId);
      if (!sourceSession) {
        throw new AgentControlError("session_not_found", "Session not found");
      }
      let rawCwd = sourceSession.cwd?.trim() || "";
      if (!rawCwd) {
        rawCwd =
          (await hub.hydrateSessionCwd(target.localSessionId))?.trim() || "";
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

      const result = await hub.forkSession(target.localSessionId, {
        canonicalCwd,
        cwdIdentity,
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.clientRequestId !== undefined
          ? { clientRequestId: body.clientRequestId }
          : {}),
      });

      logger.info(
        `Forked Podium session: source=${target.localSessionId} child=${result.session.id} cwd=${canonicalCwd}`,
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
      const target = resolveSessionTarget(c, id);
      if (target.scope === "remote") {
        const updated = await target.manager.proxyRenameSession(
          target.endpointId,
          target.remoteSessionId,
          title,
        );
        return c.json(filterSessionSubagentInteractions(updated, false), 200);
      }
      const updated = await resolveHub().renameSession(
        target.localSessionId,
        title,
      );
      return c.json(filterSessionSubagentInteractions(updated, false), 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to rename session ${id}`,
        "Failed to rename session",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(deleteSessionRoute, async (c) => {
    const { id } = c.req.valid("param");
    const { ownerNodeId, confirmBackgroundStop } = c.req.valid("query");
    const deleteOptions =
      confirmBackgroundStop === "1"
        ? { confirmBackgroundStop: true }
        : undefined;
    const peerScoped = isPeerScopedRequest(c);
    try {
      const target = resolveSessionTarget(c, id);
      if ((target.scope === "remote" || peerScoped) && !ownerNodeId) {
        return c.json(
          {
            message: "ownerNodeId query parameter is required",
            code: "invalid_request",
          },
          400,
        );
      }

      if (target.scope === "remote") {
        const result = await target.manager.proxyDeleteSession(
          target.endpointId,
          target.remoteSessionId,
          ownerNodeId!,
          deleteOptions,
        );
        try {
          await preferences.setPin(
            { sessionId: target.remoteSessionId, nodeId: result.ownerNodeId },
            false,
          );
        } catch (err) {
          logger.warn(
            `Failed to clear pin after remote session delete (${result.sessionId}):`,
            err,
          );
        }
        return c.json(
          { deleted: true as const, sessionId: result.sessionId },
          200,
        );
      }

      if (ownerNodeId !== undefined) {
        const localNodeId = endpointManager?.getLocalNodeInfo()?.nodeId;
        if (!localNodeId || localNodeId !== ownerNodeId) {
          return c.json(
            {
              message: "The session owner changed. Refresh the session list.",
              code: "endpoint_modified",
            },
            409,
          );
        }
      }

      await resolveHub().deleteSession(target.localSessionId, deleteOptions);
      try {
        await preferences.setPin({ sessionId: target.localSessionId }, false);
      } catch (err) {
        logger.warn(
          `Failed to clear pin after local session delete (${target.localSessionId}):`,
          err,
        );
      }
      return c.json(
        { deleted: true as const, sessionId: target.localSessionId },
        200,
      );
    } catch (error) {
      const err = toMutationErrorResponse(
        error,
        `Failed to delete session ${id}`,
        "Failed to delete session",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(getSessionConfigOptionsRoute, async (c) => {
    const { id } = c.req.valid("param");
    try {
      const target = resolveSessionTarget(c, id);
      if (target.scope === "remote") {
        const remoteOptions = await target.manager.proxyGetSessionConfigOptions(
          target.endpointId,
          target.remoteSessionId,
        );
        return c.json(remoteOptions, 200);
      }
      const options = await resolveHub().getSessionConfigOptions(
        target.localSessionId,
      );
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
      const target = resolveSessionTarget(c, id);
      if (target.scope === "remote") {
        const updated = await target.manager.proxyUpdateSessionConfig(
          target.endpointId,
          target.remoteSessionId,
          patch,
        );
        return c.json(filterSessionSubagentInteractions(updated, false), 200);
      }
      const updated = await resolveHub().updateSessionConfig(
        target.localSessionId,
        patch,
      );
      return c.json(filterSessionSubagentInteractions(updated, false), 200);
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
    const { includeSubagentInteractions } = c.req.valid("query");
    const allowSubagentInteractions = includeSubagentInteractions === "1";
    const isPeer = isPeerHubSubscriber(c);
    const peerScoped = isPeerScopedRequest(c);
    const canFederate =
      endpointManager?.multiEndpointEnabled &&
      !peerScoped &&
      checkFederationAccess(c);

    c.header("Content-Type", "text/event-stream; charset=utf-8");
    c.header("Cache-Control", "no-cache, no-transform");
    c.header("Connection", "keep-alive");
    c.header("X-Accel-Buffering", "no");

    return stream(c, async (sseStream) => {
      let closed = false;
      let queuedBytes = 0;
      let writeChain: Promise<void> = Promise.resolve();
      let unsubscribePodiumState: (() => void) | undefined;
      let unsubscribeGlobal: (() => void) | undefined;
      let unregisterPeerResponder: (() => void) | undefined;
      let unsubscribePins: (() => void) | undefined;
      let unsubscribeEndpoints: (() => void) | undefined;
      let unregisterClientCloser: (() => void) | undefined;
      let keepAliveTimer: NodeJS.Timeout | undefined;
      let stallTimer: NodeJS.Timeout | undefined;
      let offDispose: (() => void) | undefined;
      let resolveFinish: (() => void) | undefined;

      const openedAt = Date.now();
      const outgoing = getNodeOutgoingResponse(c);
      let evicted = false;
      const tracker: ActiveSseTracker = {
        getQueuedBytes: () => queuedBytes,
        close: () => {
          evicted = true;
          done("evicted");
          outgoing?.destroy?.();
          void sseStream.close().catch(() => undefined);
        },
      };

      const clearStallTimer = () => {
        if (stallTimer) {
          clearTimeout(stallTimer);
          stallTimer = undefined;
        }
      };

      const armStallTimer = () => {
        clearStallTimer();
        if (closed || queuedBytes <= 0 || sseStallTimeoutMs <= 0) {
          return;
        }
        stallTimer = setTimeout(() => {
          if (closed || queuedBytes <= 0) {
            return;
          }
          logger.warn(
            "Closing stalled global SSE client after write drain timeout",
          );
          evicted = true;
          done("write_stall");
          outgoing?.destroy?.();
          void sseStream.close().catch(() => undefined);
        }, sseStallTimeoutMs);
        stallTimer.unref?.();
      };

      const done = (reason = "unknown") => {
        if (closed) {
          return;
        }
        closed = true;
        queuedBytes = 0;
        clearStallTimer();
        activeSseTrackers.delete(tracker);
        logger.debug(
          `Global SSE stream closed (${isPeer ? "peer" : "browser"}, reason=${reason}, age=${Date.now() - openedAt}ms, evicted=${evicted})`,
        );
        if (keepAliveTimer) {
          clearInterval(keepAliveTimer);
          keepAliveTimer = undefined;
        }
        unregisterClientCloser?.();
        unregisterClientCloser = undefined;
        offDispose?.();
        offDispose = undefined;
        outgoing?.off?.("close", onOutgoingClose);
        c.req.raw.signal.removeEventListener("abort", onSignalAbort);
        unsubscribePodiumState?.();
        unsubscribePodiumState = undefined;
        unsubscribeGlobal?.();
        unsubscribeGlobal = undefined;
        unregisterPeerResponder?.();
        unregisterPeerResponder = undefined;
        unsubscribePins?.();
        unsubscribePins = undefined;
        unsubscribeEndpoints?.();
        unsubscribeEndpoints = undefined;
        resolveFinish?.();
      };
      const onOutgoingClose = () => done("response_close");
      const onSignalAbort = () => done("signal_abort");
      const onStreamAbort = () => done("stream_abort");
      const onHubDispose = () => done("hub_dispose");
      const onClientCloser = () => done("client_closer");

      const finishPromise = new Promise<void>((resolve) => {
        resolveFinish = resolve;
      });

      const enqueue = (chunk: string) => {
        if (closed || sseStream.aborted) {
          done("stream_aborted");
          return;
        }
        const chunkBytes = Buffer.byteLength(chunk, "utf8");
        if (queuedBytes + chunkBytes > MAX_SSE_QUEUED_BYTES) {
          logger.warn(
            "Closing stalled global SSE client after exceeding queued byte limit",
          );
          evicted = true;
          done("queue_overflow");
          outgoing?.destroy?.();
          void sseStream.close().catch(() => undefined);
          return;
        }
        const wasIdle = queuedBytes === 0;
        queuedBytes += chunkBytes;
        enforceGlobalSseMemoryBudget();
        if (closed) {
          return;
        }
        if (wasIdle) {
          armStallTimer();
        }
        writeChain = writeChain
          .then(async () => {
            if (closed || sseStream.aborted) {
              done("stream_aborted");
              return;
            }
            await sseStream.write(chunk);
            if (closed) {
              return;
            }
            queuedBytes = Math.max(0, queuedBytes - chunkBytes);
            if (queuedBytes === 0) {
              clearStallTimer();
            } else {
              armStallTimer();
            }
            if (sseStream.aborted) {
              done("stream_aborted");
            }
          })
          .catch((error) => {
            logger.debug("Global SSE stream write failed:", error);
            done("write_error");
          });
      };

      if (c.req.raw.signal.aborted || sseStream.aborted) {
        done("already_aborted");
        return;
      }

      try {
        activeSseTrackers.add(tracker);
        unregisterClientCloser = registerClientSseCloser?.(c, onClientCloser);
        if (registerClientSseCloser && !unregisterClientCloser) {
          done("auth_rejected");
          return;
        }
        offDispose = hub.onDispose(onHubDispose);
        sseStream.onAbort(onStreamAbort);
        // Bind Node ServerResponse `close` (never `incoming.close`, which fires
        // immediately on zero-body GET requests in Node 22+).
        outgoing?.once?.("close", onOutgoingClose);
        c.req.raw.signal.addEventListener("abort", onSignalAbort, {
          once: true,
        });

        keepAliveTimer = setInterval(() => {
          enqueue(isPeer ? PEER_SSE_HEARTBEAT : ": keep-alive\n\n");
        }, keepAliveMs);
        keepAliveTimer.unref();

        if (!peerScoped) {
          unsubscribePins = preferences.onPinsChanged(() =>
            enqueue(formatSseFrame("pins_changed", {})),
          );
        }
        // Peer hub subscribers do NOT subscribe to `podium_state` (saving hook
        // disk checks on peer hosts and preventing local settings leakage).
        if (!isPeer) {
          unsubscribePodiumState = hub.subscribePodiumState(
            (settings: PodiumSettings) => {
              enqueue(formatSseFrame("podium_state", settings));
            },
          );
        }

        unsubscribeGlobal = hub.subscribeGlobal(
          (delta: SessionDelta) => {
            const outbound = filterSessionDeltaSubagentInteractions(
              delta,
              allowSubagentInteractions,
            );
            enqueue(formatSseFrame(outbound.type, outbound));
          },
          { isPeer },
        );

        // Register a responder slot strictly for authenticated 1-hop peer Global
        // SSE connections carrying a valid connection ID header.
        const peerConnectionId = c.req
          .header(PEER_CONNECTION_ID_HEADER.toLowerCase())
          ?.trim();
        if (
          isPeer &&
          peerConnectionId &&
          peerConnectionId.length <= 128 &&
          isStrictOneHopPeerRequest(c, options.canMutateHostConfig)
        ) {
          const initialPeerResponder =
            c.req.header(PEER_RESPONDER_HEADER.toLowerCase())?.trim() === "1";
          unregisterPeerResponder = hub.registerPeerResponder(
            peerConnectionId,
            initialPeerResponder,
          );
        }

        // Send initial comment so proxies flush response headers immediately.
        enqueue(isPeer ? PEER_SSE_OPEN : ": connected\n\n");

        // Subscribe authorized federated browser tabs to remote peer fan-out
        // (emits mandatory initial `endpoint_status` + cached `endpoint_sessions_sync`
        // BEFORE live deltas). Keyless tunnel tabs and `?scope=local` tabs never
        // start upstream connections or receive remote snapshots.
        if (canFederate && endpointManager && !closed) {
          unsubscribeEndpoints = endpointManager.subscribeFederatedEvents(
            (frame) => {
              if (frame.event === "endpoint_sessions_sync") {
                // Strip internal NotificationManager metadata before emitting browser SSE.
                const {
                  isCachedReplay,
                  upstreamActive,
                  bufferedRemovedErrors: _remErrors,
                  ...publicSync
                } = frame.data;
                const filteredSync = allowSubagentInteractions
                  ? publicSync
                  : (() => {
                      const sessions = filterSessionListSubagentInteractions(
                        publicSync.sessions,
                        false,
                      );
                      if (!publicSync.liveRequestKeys?.length) {
                        return { ...publicSync, sessions };
                      }
                      const visibleKeys = new Set<string>();
                      for (const row of sessions) {
                        for (const req of notificationRequests(row)) {
                          visibleKeys.add(`${row.id}:${req.requestId}`);
                        }
                      }
                      const liveRequestKeys = publicSync.liveRequestKeys.filter(
                        (k) => visibleKeys.has(k),
                      );
                      return {
                        ...publicSync,
                        sessions,
                        ...(liveRequestKeys.length > 0
                          ? { liveRequestKeys }
                          : { liveRequestKeys: undefined }),
                      };
                    })();
                enqueue(
                  formatSseFrame(
                    frame.event,
                    isCachedReplay && !upstreamActive
                      ? { ...filteredSync, stale: true }
                      : filteredSync,
                  ),
                );
              } else if (frame.event === "session_upsert") {
                const outbound = filterSessionDeltaSubagentInteractions(
                  frame.data,
                  allowSubagentInteractions,
                );
                enqueue(formatSseFrame(frame.event, outbound));
              } else {
                enqueue(formatSseFrame(frame.event, frame.data));
              }
            },
          );
          // `subscribeFederatedEvents` delivers bootstrap snapshots synchronously
          // BEFORE adding the listener and returning the unsubscribe handle. If
          // those snapshots overflow `MAX_SSE_QUEUED_BYTES` or trigger global SSE
          // budget eviction, `done()` has already run while `unsubscribeEndpoints`
          // was still undefined; clean up immediately so the listener cannot leak.
          if (closed) {
            unsubscribeEndpoints();
            unsubscribeEndpoints = undefined;
          }
        } else if (
          !peerScoped &&
          !isPeer &&
          endpointManager?.multiEndpointEnabled &&
          !checkFederationAccess(c) &&
          !closed
        ) {
          // Signal graceful local-only degradation over keyless non-loopback tunnels.
          enqueue(
            formatSseFrame("endpoint_status", {
              endpointId: "*",
              status: "federation_unavailable",
              lastErrorCode: "federation_admin_key_required",
              lastError:
                "Set a local Admin API Key to enable multi-endpoint federation over a tunnel or LAN",
            }),
          );
        }

        if (c.req.raw.signal.aborted || sseStream.aborted) {
          done("already_aborted");
        } else if (!isPeer && settingsController && !closed) {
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
        if (!evicted) {
          await writeChain;
        }
      } finally {
        done("finally");
      }
    }) as never;
  });

  const handleTranscriptEventsRequest = async (
    c: Context,
    id: string,
    query: z.infer<typeof sessionEventsQuerySchema>,
    taskId?: string,
  ) => {
    const hub = resolveHub();
    const {
      afterSeq: queryAfterSeq,
      includeOutcomes,
      includeNotices,
      includeSubagentInteractions,
      generation,
      outcomeFrom,
      stream: streamParam,
      turnLimit,
      beforeSeq,
      includeSeq,
      anchorKey,
    } = query;
    const isTaskStream = taskId !== undefined;
    const allowNotices = includeNotices === "1";
    const allowSubagentInteractions =
      !isTaskStream && includeSubagentInteractions === "1";
    const accept = c.req.header("accept") ?? "";
    const wantsSse =
      streamParam === "1" ||
      streamParam === "true" ||
      accept.includes("text/event-stream");

    const lastEventIdSeq = parseNonNegativeInt(c.req.header("last-event-id"));
    const afterSeq = Math.max(queryAfterSeq ?? 0, lastEventIdSeq);
    if (
      (includeOutcomes &&
        (wantsSse || !generation || !turnLimit || afterSeq > 0)) ||
      (anchorKey !== undefined && includeSeq === undefined) ||
      (beforeSeq !== undefined &&
        (wantsSse || afterSeq > 0 || includeSeq !== undefined)) ||
      (turnLimit === undefined &&
        (beforeSeq !== undefined || includeSeq !== undefined))
    ) {
      return c.json(
        { message: "Invalid transcript window", code: "invalid_request" },
        400,
      );
    }
    const page =
      turnLimit !== undefined && afterSeq === 0
        ? {
            turnLimit,
            beforeSeq,
            includeSeq,
            anchorKey,
            ...(includeOutcomes ? { generation } : {}),
          }
        : undefined;
    const resetPage = turnLimit ? { turnLimit } : undefined;

    let target: ReturnType<typeof resolveSessionTarget>;
    try {
      target = resolveSessionTarget(c, id);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to resolve session ${id}`,
        "Failed to resolve session",
      );
      return c.json(err.body, err.status);
    }

    const logTarget = isTaskStream ? `${id}/tasks/${taskId}` : id;

    if (target.scope === "remote") {
      if (!wantsSse) {
        try {
          const remoteEvents = isTaskStream
            ? await target.manager.proxyGetTaskEventsSnapshot(
                target.endpointId,
                target.remoteSessionId,
                taskId,
                afterSeq,
                page,
                { includeNotices: allowNotices },
              )
            : await target.manager.proxyGetSessionEventsSnapshot(
                target.endpointId,
                target.remoteSessionId,
                afterSeq,
                page,
                { includeNotices: allowNotices },
              );
          return c.json(remoteEvents, 200);
        } catch (error) {
          const err = toControlErrorResponse(
            error,
            `Failed to load remote events for ${logTarget}`,
            isTaskStream
              ? "Failed to load subagent task events"
              : "Failed to load session events",
          );
          return c.json(err.body, err.status);
        }
      }

      let prepared: Awaited<
        ReturnType<EndpointManager["prepareRemoteSessionStream"]>
      >;
      try {
        prepared = await target.manager.prepareRemoteSessionStream(
          target.endpointId,
          target.remoteSessionId,
          isTaskStream
            ? {
                requiredFeature: {
                  feature: SUBAGENT_TRANSCRIPTS_V1_FEATURE,
                },
              }
            : undefined,
        );
      } catch (error) {
        if (
          error instanceof EndpointOperationError &&
          error.code === "too_many_streams" &&
          accept.includes("text/event-stream")
        ) {
          // Browser `EventSource` hides non-200 HTTP statuses; emit the
          // normative `peer_error` frame on an immediate-close SSE response
          // while preserving `429` JSON for non-EventSource API clients.
          c.header("Content-Type", "text/event-stream; charset=utf-8");
          c.header("Cache-Control", "no-cache, no-transform");
          c.header("Connection", "close");
          c.header("X-Accel-Buffering", "no");
          return stream(c, async (sseStream) => {
            await sseStream.write(
              formatSseFrame("peer_error", {
                sessionId: id,
                endpointId: target.endpointId,
                code: "too_many_streams",
                message: error.message,
              }),
            );
          }) as never;
        }
        const err = toControlErrorResponse(
          error,
          `Failed to open remote SSE stream for ${logTarget}`,
          isTaskStream
            ? "Failed to open subagent task stream"
            : "Failed to open session stream",
        );
        return c.json(err.body, err.status);
      }

      c.header("Content-Type", "text/event-stream; charset=utf-8");
      c.header("Cache-Control", "no-cache, no-transform");
      c.header("Connection", "keep-alive");
      c.header("X-Accel-Buffering", "no");

      return stream(c, async (sseStream) => {
        let closed = false;
        let queuedBytes = 0;
        let writeChain: Promise<void> = Promise.resolve();
        let keepAliveTimer: NodeJS.Timeout | undefined;
        let offDispose: (() => void) | undefined;
        let unregisterClientCloser: (() => void) | undefined;
        let upstreamControls: PeerSseStreamControls | undefined;
        let upstreamPaused = false;
        let stallTimer: NodeJS.Timeout | undefined;
        const streamAbort = new AbortController();

        const outgoing = getNodeOutgoingResponse(c);
        let evicted = false;
        const tracker: ActiveSseTracker = {
          getQueuedBytes: () => queuedBytes,
          close: () => {
            evicted = true;
            done();
            outgoing?.destroy?.();
            void sseStream.close().catch(() => undefined);
          },
        };

        const clearStallTimer = () => {
          if (stallTimer) {
            clearTimeout(stallTimer);
            stallTimer = undefined;
          }
        };

        const armStallTimer = () => {
          clearStallTimer();
          if (closed || queuedBytes <= 0 || sseStallTimeoutMs <= 0) {
            return;
          }
          stallTimer = setTimeout(() => {
            if (closed || queuedBytes <= 0) {
              return;
            }
            logger.warn(
              `Closing stalled remote session SSE client for ${logTarget} after write drain timeout`,
            );
            evicted = true;
            done();
            outgoing?.destroy?.();
            void sseStream.close().catch(() => undefined);
          }, sseStallTimeoutMs);
          stallTimer.unref?.();
        };

        const pauseUpstream = () => {
          if (closed || upstreamPaused || !upstreamControls) {
            return;
          }
          upstreamPaused = true;
          upstreamControls.pause();
        };

        const resumeUpstream = () => {
          if (!upstreamPaused) {
            return;
          }
          upstreamPaused = false;
          if (!closed) {
            upstreamControls?.resume();
          }
        };

        const done = () => {
          if (closed) {
            return;
          }
          closed = true;
          queuedBytes = 0;
          upstreamPaused = false;
          upstreamControls = undefined;
          clearStallTimer();
          activeSseTrackers.delete(tracker);
          if (keepAliveTimer) {
            clearInterval(keepAliveTimer);
            keepAliveTimer = undefined;
          }
          unregisterClientCloser?.();
          unregisterClientCloser = undefined;
          offDispose?.();
          offDispose = undefined;
          outgoing?.off?.("close", done);
          c.req.raw.signal.removeEventListener("abort", done);
          streamAbort.abort();
        };

        const enqueue = (chunk: string) => {
          if (closed || sseStream.aborted) {
            done();
            return;
          }
          const chunkBytes = Buffer.byteLength(chunk, "utf8");
          if (queuedBytes + chunkBytes > MAX_SSE_QUEUED_BYTES) {
            logger.warn(
              `Closing stalled remote session SSE client for ${logTarget} after exceeding queued byte limit`,
            );
            evicted = true;
            done();
            outgoing?.destroy?.();
            void sseStream.close().catch(() => undefined);
            return;
          }
          const wasIdle = queuedBytes === 0;
          queuedBytes += chunkBytes;
          enforceGlobalSseMemoryBudget();
          if (closed) {
            return;
          }
          if (wasIdle) {
            armStallTimer();
          }
          if (queuedBytes >= SSE_BACKPRESSURE_HIGH_WATER_BYTES) {
            pauseUpstream();
          }
          writeChain = writeChain
            .then(async () => {
              if (closed || sseStream.aborted) {
                done();
                return;
              }
              await sseStream.write(chunk);
              if (closed) {
                return;
              }
              queuedBytes = Math.max(0, queuedBytes - chunkBytes);
              if (queuedBytes === 0) {
                clearStallTimer();
              } else {
                armStallTimer();
              }
              if (
                upstreamPaused &&
                queuedBytes <= SSE_BACKPRESSURE_LOW_WATER_BYTES
              ) {
                resumeUpstream();
              }
              if (sseStream.aborted) {
                done();
              }
            })
            .catch((error) => {
              logger.debug(
                `Remote session SSE write failed for ${logTarget}:`,
                error,
              );
              done();
            });
        };

        if (c.req.raw.signal.aborted || sseStream.aborted) {
          done();
          prepared.release();
          return;
        }

        try {
          activeSseTrackers.add(tracker);
          unregisterClientCloser = registerClientSseCloser?.(c, done);
          if (registerClientSseCloser && !unregisterClientCloser) {
            return;
          }
          offDispose = hub.onDispose(done);
          sseStream.onAbort(done);
          outgoing?.once?.("close", done);
          c.req.raw.signal.addEventListener("abort", done, { once: true });

          keepAliveTimer = setInterval(() => {
            if (queuedBytes === 0) {
              enqueue(": keep-alive\n\n");
            }
          }, keepAliveMs);
          keepAliveTimer.unref();

          enqueue(": connected\n\n");

          await target.manager.runRemoteSessionStream({
            prepared,
            remoteSessionId: target.remoteSessionId,
            ...(isTaskStream ? { taskId } : {}),
            afterSeq,
            outcomeFrom,
            page: page ?? resetPage,
            includeNotices: allowNotices,
            includeSubagentInteractions: allowSubagentInteractions,
            signal: streamAbort.signal,
            onOpen: (controls) => {
              upstreamControls = controls;
              upstreamPaused = false;
              if (queuedBytes >= SSE_BACKPRESSURE_HIGH_WATER_BYTES) {
                pauseUpstream();
              }
            },
            emitFrame: (eventName, data, frameId) => {
              enqueue(formatSseFrame(eventName, data, frameId));
            },
          });

          if (!evicted && !closed) {
            await writeChain;
          }
        } finally {
          done();
          prepared.release();
        }
      }) as never;
    }

    const localId = target.localSessionId;
    const readEvents = (cursor: number) =>
      isTaskStream
        ? hub.getTaskEvents(localId, taskId, cursor)
        : hub.getEvents(localId, cursor);
    const readTurnJournal = () =>
      isTaskStream
        ? hub.getTaskTurnJournal?.(localId, taskId)
        : hub.getTurnJournal?.(localId);

    if (!wantsSse) {
      const before = readTurnJournal();
      const events = await readEvents(afterSeq);
      if (events === undefined) {
        return c.json(
          {
            message: isTaskStream
              ? "Task transcript not found"
              : "Session not found",
          },
          404,
        );
      }
      // Compute turn window boundaries BEFORE stripping `agent_notice` so
      // repeated autonomous wake-ups still bound `turnLimit` for legacy callers,
      // while skipping trailing suppressed notices before `beforeSeq` so paging
      // never terminates early with an empty page.
      const windowed = transcriptWindow(
        events,
        page,
        allowNotices ? undefined : { excludeNotices: true },
      );
      const rows = allowNotices
        ? windowed
        : windowed.filter((e) => e.type !== "agent_notice");
      if (includeOutcomes) {
        const journal = readTurnJournal();
        if (
          journal &&
          journal === before &&
          generation === journal.generation
        ) {
          const openers = new Map(
            rows.filter(isTurnOpener).map((e) => [e.seq, e.id]),
          );
          return c.json(
            {
              generation: journal.generation,
              events: rows,
              outcomes: journal
                .snapshot(rows[0]?.seq, rows.at(-1)?.seq)
                .filter((o) => openers.get(o.opener.seq) === o.opener.id),
            },
            200,
          );
        }
        return c.json(
          { message: "Transcript changed", code: "transcript_reset" },
          409,
        );
      }
      return c.json(rows, 200);
    }

    const session = isTaskStream ? undefined : await hub.getSession(localId);
    const localParsed = parseSessionId(localId);
    if (!isTaskStream && !session) {
      return c.json({ message: "Session not found" }, 404);
    }
    let preflightTaskEvents: UnifiedEvent[] | undefined;
    if (isTaskStream) {
      preflightTaskEvents = await readEvents(Math.max(0, afterSeq - 1));
      if (preflightTaskEvents === undefined) {
        return c.json({ message: "Task transcript not found" }, 404);
      }
    }
    const skipQueueHydration =
      isTaskStream ||
      (session !== undefined && isConfirmedSubagentSession(session));
    const localAgentId = session?.agentId ?? localParsed?.agentId;

    c.header("Content-Type", "text/event-stream; charset=utf-8");
    c.header("Cache-Control", "no-cache, no-transform");
    c.header("Connection", "keep-alive");
    c.header("X-Accel-Buffering", "no");

    return stream(c, async (sseStream) => {
      let closed = false;
      let queuedBytes = 0;
      let liveBufferBytes = 0;
      let retainedFrameBytes = 0;
      let snapshotPhase = true;
      let snapshotOverflowed = false;
      let snapshotHeadSeq = afterSeq;
      let sawReset = false;
      let highestSentSeq = afterSeq;
      let buffering = true;
      // During replacement, retain the highest published sequence instead of
      // buffering the entire history. Zero starts a new sequence space.
      let pendingResetHead: number | undefined;
      const needsRevisionReplay = () =>
        isTaskStream
          ? hub.requiresTaskReplayOnResume(localId, taskId)
          : session
            ? Boolean(
                hub
                  .getDriver(session.agentId)
                  ?.requiresReplayOnResume?.(session.nativeId),
              )
            : false;
      const readCachedTasks = (): SessionTaskSnapshot | undefined =>
        isTaskStream
          ? hub.getCachedTaskChildSnapshot(localId, taskId)
          : hub.getCachedTaskSnapshot(localId);
      const refreshTasks = (): Promise<SessionTaskSnapshot | undefined> =>
        isTaskStream
          ? hub.refreshTaskChildSnapshot(localId, taskId)
          : hub.refreshTaskSnapshot(localId);
      const liveBuffer: Array<{ item: SessionStreamEvent; bytes: number }> = [];
      const hasQueuedReset = () =>
        liveBuffer.some((entry) => entry.item.kind === "reset");
      let writeChain: Promise<void> = Promise.resolve();
      let unsubscribeSession: (() => void) | undefined;
      let unregisterClientCloser: (() => void) | undefined;
      let keepAliveTimer: NodeJS.Timeout | undefined;
      let stallTimer: NodeJS.Timeout | undefined;
      let offDispose: (() => void) | undefined;
      let resolveFinish: (() => void) | undefined;

      const outgoing = getNodeOutgoingResponse(c);
      let evicted = false;
      const evictClient = (reason: string) => {
        if (closed) {
          return;
        }
        logger.warn(
          `Closing stalled session SSE client for ${logTarget} ${reason}`,
        );
        evicted = true;
        done();
        outgoing?.destroy?.();
        void sseStream.close().catch(() => undefined);
      };
      const tracker: ActiveSseTracker = {
        getQueuedBytes: () =>
          queuedBytes + liveBufferBytes + retainedFrameBytes,
        close: () => {
          evicted = true;
          done();
          outgoing?.destroy?.();
          void sseStream.close().catch(() => undefined);
        },
      };

      const clearStallTimer = () => {
        if (stallTimer) {
          clearTimeout(stallTimer);
          stallTimer = undefined;
        }
      };

      const armStallTimer = () => {
        clearStallTimer();
        if (closed || queuedBytes <= 0 || sseStallTimeoutMs <= 0) {
          return;
        }
        stallTimer = setTimeout(() => {
          if (closed || queuedBytes <= 0) {
            return;
          }
          evictClient("after write drain timeout");
        }, sseStallTimeoutMs);
        stallTimer.unref?.();
      };

      const done = () => {
        if (closed) {
          return;
        }
        closed = true;
        queuedBytes = 0;
        liveBufferBytes = 0;
        retainedFrameBytes = 0;
        liveBuffer.length = 0;
        clearStallTimer();
        activeSseTrackers.delete(tracker);
        if (keepAliveTimer) {
          clearInterval(keepAliveTimer);
          keepAliveTimer = undefined;
        }
        unregisterClientCloser?.();
        unregisterClientCloser = undefined;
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
        const chunkBytes = Buffer.byteLength(chunk, "utf8");
        if (queuedBytes + chunkBytes > MAX_SSE_QUEUED_BYTES) {
          evictClient("after exceeding queued byte limit");
          return;
        }
        const wasIdle = queuedBytes === 0;
        queuedBytes += chunkBytes;
        enforceGlobalSseMemoryBudget();
        if (closed) {
          return;
        }
        if (wasIdle) {
          armStallTimer();
        }
        writeChain = writeChain
          .then(async () => {
            if (closed || sseStream.aborted) {
              done();
              return;
            }
            await sseStream.write(chunk);
            if (closed) {
              return;
            }
            queuedBytes = Math.max(0, queuedBytes - chunkBytes);
            if (queuedBytes === 0) {
              clearStallTimer();
            } else {
              armStallTimer();
            }
            if (sseStream.aborted) {
              done();
            }
          })
          .catch((error) => {
            logger.debug(
              `Session SSE stream write failed for ${logTarget}:`,
              error,
            );
            done();
          });
      };

      // Write replay chunks with cooperative backpressure so large sessions (>4 MiB)
      // and oversized single frames (>4 MiB) flush to the socket in bounded slices
      // instead of overflowing `MAX_SSE_QUEUED_BYTES` synchronously.
      const writeChunkWithBackpressure = async (
        chunk: string,
      ): Promise<boolean> => {
        if (closed || sseStream.aborted) {
          done();
          return false;
        }
        const totalBytes = Buffer.byteLength(chunk, "utf8");
        const flushPendingWrites = async (): Promise<boolean> => {
          if (queuedBytes <= 0) {
            return !closed;
          }
          await Promise.race([writeChain, finishPromise]);
          if (closed || sseStream.aborted) {
            done();
            return false;
          }
          return true;
        };

        if (totalBytes <= SSE_BACKPRESSURE_HIGH_WATER_BYTES) {
          if (
            queuedBytes > 0 &&
            queuedBytes + totalBytes > SSE_BACKPRESSURE_HIGH_WATER_BYTES
          ) {
            if (!(await flushPendingWrites())) {
              return false;
            }
          }
          enqueue(chunk);
          return !closed;
        }

        // Oversized single SSE frame: slice the UTF-16 string incrementally so
        // only one ~256 KiB slice is UTF-8 encoded in flight at a time (avoiding
        // full-frame Buffer copies per reader) while never splitting surrogate pairs.
        // Because each UTF-16 code unit encodes to at most 3 UTF-8 bytes (and a
        // surrogate pair to 4 bytes), stepping by `floor(SSE_WRITE_SLICE_BYTES / 3)`
        // guarantees every slice stays <= `SSE_WRITE_SLICE_BYTES`.
        const maxCodeUnitsPerSlice = Math.max(
          2,
          Math.floor(SSE_WRITE_SLICE_BYTES / 3),
        );
        // Account for the un-enqueued remainder of this oversized frame string
        // inside the global SSE memory tracker while awaiting slice writes.
        retainedFrameBytes = totalBytes;
        enforceGlobalSseMemoryBudget();
        if (closed) {
          retainedFrameBytes = 0;
          return false;
        }
        let offset = 0;
        try {
          while (offset < chunk.length) {
            let end = Math.min(chunk.length, offset + maxCodeUnitsPerSlice);
            if (end < chunk.length) {
              const lastCode = chunk.charCodeAt(end - 1);
              // Keep UTF-16 high/low surrogate pair together.
              if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
                end =
                  end > offset + 1 ? end - 1 : Math.min(chunk.length, end + 1);
              }
            }
            const slice = chunk.slice(offset, end);
            offset = end;
            const sliceBytes = Buffer.byteLength(slice, "utf8");
            if (
              queuedBytes > 0 &&
              queuedBytes + sliceBytes > SSE_BACKPRESSURE_HIGH_WATER_BYTES
            ) {
              if (!(await flushPendingWrites())) {
                return false;
              }
            }
            retainedFrameBytes = Math.max(0, retainedFrameBytes - sliceBytes);
            enqueue(slice);
            if (closed) {
              return false;
            }
          }
        } finally {
          retainedFrameBytes = 0;
        }
        return !closed;
      };

      const estimateStreamItemBytes = (item: SessionStreamEvent): number => {
        try {
          return Buffer.byteLength(JSON.stringify(item), "utf8") + 64;
        } catch {
          return 256;
        }
      };

      const suppressedNoticeOpeners = new Map<number, string>();
      // Per-stream task_state deduplication keyed by `generation:revision` (cleared
      // on `reset`) so async `refreshTaskSnapshot` + driver callback never emit the
      // same revision twice on the same SSE stream.
      let lastSentTaskKey: string | undefined;
      let lastSentTaskSnapshot: SessionTaskSnapshot | undefined;
      const shouldSendTaskState = (snapshot: SessionTaskSnapshot): boolean => {
        const key = `${snapshot.generation}:${snapshot.revision}`;
        if (lastSentTaskKey === key) {
          return false;
        }
        if (
          lastSentTaskSnapshot &&
          lastSentTaskSnapshot.generation === snapshot.generation &&
          lastSentTaskSnapshot.revision > snapshot.revision
        ) {
          return false;
        }
        return true;
      };
      const markSentTaskState = (snapshot: SessionTaskSnapshot): void => {
        lastSentTaskKey = `${snapshot.generation}:${snapshot.revision}`;
        lastSentTaskSnapshot = snapshot;
      };
      const resetSentTaskState = (): void => {
        lastSentTaskKey = undefined;
        lastSentTaskSnapshot = undefined;
      };
      const trackNoticeOpener = (ev: UnifiedEvent) => {
        if (!allowNotices && ev.type === "agent_notice" && ev.opensTurn) {
          suppressedNoticeOpeners.set(ev.seq, ev.id);
        }
      };
      const isSuppressedOutcome = (outcome: {
        opener: { seq: number; id: string };
      }): boolean =>
        !allowNotices &&
        suppressedNoticeOpeners.get(outcome.opener.seq) === outcome.opener.id;

      const emitStreamEvent = (item: SessionStreamEvent) => {
        if (item.kind === "reset") {
          highestSentSeq = 0;
          suppressedNoticeOpeners.clear();
          resetSentTaskState();
          enqueue(formatSseFrame("reset", { sessionId: localId }));
          return;
        }
        if (item.kind === "interaction_request") {
          if (
            isTaskStream ||
            (!allowSubagentInteractions && item.interaction.origin)
          ) {
            return;
          }
          // Intentionally omit SSE `id:` so ephemeral interactions never advance
          // the JSONL `highestSentSeq` / `Last-Event-ID` cursor.
          enqueue(formatSseFrame("interaction_request", item.interaction));
          return;
        }
        if (item.kind === "interaction_resolved") {
          if (isTaskStream) {
            return;
          }
          enqueue(formatSseFrame("interaction_resolved", item.resolution));
          return;
        }
        if (item.kind === "turn_outcome") {
          if (isSuppressedOutcome(item.outcome)) {
            return;
          }
          enqueue(formatSseFrame("turn_outcome", item.outcome));
          return;
        }
        if (item.kind === "queue_state") {
          if (skipQueueHydration) {
            return;
          }
          enqueue(formatSseFrame("queue_state", item.queue));
          return;
        }
        if (item.kind === "task_state") {
          if (!shouldSendTaskState(item.snapshot)) {
            return;
          }
          markSentTaskState(item.snapshot);
          enqueue(formatSseFrame("task_state", item.snapshot));
          return;
        }
        if (item.event.seq <= highestSentSeq) {
          return;
        }
        highestSentSeq = item.event.seq;
        trackNoticeOpener(item.event);
        if (!allowNotices && item.event.type === "agent_notice") {
          return;
        }
        enqueue(formatSseFrame("event", item.event, item.event.seq));
      };

      if (c.req.raw.signal.aborted || sseStream.aborted) {
        done();
        return;
      }

      try {
        activeSseTrackers.add(tracker);
        unregisterClientCloser = registerClientSseCloser?.(c, done);
        if (registerClientSseCloser && !unregisterClientCloser) {
          return;
        }
        // Drop buffered `kind: "event"` items up to `seqCutoff` that sit BEFORE
        // the first buffered `reset` (post-reset events use a new sequence space
        // starting at 1 and must not be pruned against pre-reset cursors).
        const pruneBufferedEventsUpTo = (seqCutoff: number): void => {
          let writeIdx = 0;
          let hitReset = false;
          for (let readIdx = 0; readIdx < liveBuffer.length; readIdx++) {
            const entry = liveBuffer[readIdx];
            if (!hitReset && entry.item.kind === "reset") {
              hitReset = true;
            }
            if (
              !hitReset &&
              entry.item.kind === "event" &&
              entry.item.event.seq <= seqCutoff
            ) {
              liveBufferBytes = Math.max(0, liveBufferBytes - entry.bytes);
              continue;
            }
            liveBuffer[writeIdx++] = entry;
          }
          liveBuffer.length = writeIdx;
        };

        const onStreamItem = (item: SessionStreamEvent) => {
          if (closed) {
            return;
          }
          // Route every live `reset` through `drainBuffer` so post-reset
          // `task_state` re-emission runs consistently across all drivers
          // (and Codex reverts continue using the snapshot writer).
          if (!snapshotPhase && item.kind === "reset") {
            if (localAgentId === "codex") {
              pendingResetHead = 0;
            }
            if (!buffering) {
              sawReset = true;
              buffering = true;
              liveBuffer.push({ item, bytes: 0 });
              void drainBuffer().catch(done);
              return;
            }
          }
          if (pendingResetHead !== undefined && item.kind === "event") {
            pendingResetHead = Math.max(pendingResetHead, item.event.seq);
            return;
          }
          if (buffering) {
            if (item.kind === "reset") {
              sawReset = true;
              if (snapshotPhase) {
                // Nothing has been replayed yet. Retire the old buffer and let
                // the snapshot reader emit reset before history or controls.
                liveBuffer.length = 0;
                liveBufferBytes = 0;
                snapshotOverflowed = false;
                return;
              }
            } else if (
              !snapshotPhase &&
              !sawReset &&
              item.kind === "event" &&
              item.event.seq <= snapshotHeadSeq
            ) {
              // Ignore trailing cold-driver history duplicates already covered
              // by `initialEvents` so they never consume `liveBufferBytes`.
              return;
            }
            const bytes = estimateStreamItemBytes(item);
            if (snapshotPhase) {
              if (
                item.kind === "event" &&
                bytes > MAX_LOCAL_LIVE_BUFFER_BYTES
              ) {
                snapshotOverflowed = true;
                return;
              }
              while (liveBufferBytes + bytes > MAX_LOCAL_LIVE_BUFFER_BYTES) {
                const dropIdx = liveBuffer.findIndex(
                  (entry) => entry.item.kind === "event",
                );
                if (dropIdx === -1) {
                  if (item.kind === "event") {
                    snapshotOverflowed = true;
                    return;
                  }
                  break;
                }
                const [dropped] = liveBuffer.splice(dropIdx, 1);
                liveBufferBytes = Math.max(0, liveBufferBytes - dropped.bytes);
                snapshotOverflowed = true;
              }
            }
            if (liveBufferBytes + bytes > MAX_LOCAL_LIVE_BUFFER_BYTES) {
              evictClient("after exceeding live replay buffer limit");
              return;
            }
            liveBuffer.push({ item, bytes });
            liveBufferBytes += bytes;
            enforceGlobalSseMemoryBudget();
          } else {
            emitStreamEvent(item);
          }
        };

        // Subscribe before reading the snapshot so live appends during the async
        // snapshot read are buffered and replayed in order without gaps.
        unsubscribeSession = isTaskStream
          ? await hub.subscribeTaskEvents(localId, taskId, onStreamItem)
          : hub.subscribeSession(localId, onStreamItem);

        if (!unsubscribeSession) {
          done();
          return;
        }
        // `done()` may have already fired (e.g. client logout / tracker eviction /
        // disconnect) while awaiting `subscribeTaskEvents` before `unsubscribeSession`
        // was assigned. Clean up immediately so the child tail/watcher cannot leak.
        if (closed || c.req.raw.signal.aborted || sseStream.aborted) {
          unsubscribeSession();
          unsubscribeSession = undefined;
          done();
          return;
        }

        offDispose = hub.onDispose(done);
        sseStream.onAbort(done);
        outgoing?.once?.("close", done);
        c.req.raw.signal.addEventListener("abort", done, { once: true });

        keepAliveTimer = setInterval(() => {
          if (queuedBytes === 0) {
            enqueue(": keep-alive\n\n");
          }
        }, keepAliveMs);
        keepAliveTimer.unref();

        if (c.req.raw.signal.aborted || sseStream.aborted) {
          done();
          await finishPromise;
          await writeChain;
          return;
        }

        enqueue(": connected\n\n");

        // Include the cursor event in the read (replayEvents skips it). A cold
        // driver cannot announce a truncation that happened while disconnected.
        // For legacy clients (`!allowNotices`) resuming with `afterSeq > 0`, read
        // full history in a single pass before computing `replaceSnapshot` so we
        // both preserve exact `sawReset` detection and seed
        // `suppressedNoticeOpeners` for any earlier autonomous openers.
        const fullResumeHistory =
          !allowNotices && afterSeq > 0
            ? ((await readEvents(0)) ?? [])
            : undefined;
        let initialEvents = fullResumeHistory
          ? fullResumeHistory.filter((ev) => ev.seq >= afterSeq)
          : ((await readEvents(Math.max(0, afterSeq - 1))) ??
            preflightTaskEvents ??
            []);
        const replaceSnapshot =
          sawReset ||
          (afterSeq > 0 && (!initialEvents.length || needsRevisionReplay()));
        if (replaceSnapshot) {
          highestSentSeq = 0;
          snapshotHeadSeq = 0;
          if (
            !(await writeChunkWithBackpressure(
              formatSseFrame("reset", { sessionId: localId }),
            ))
          ) {
            return;
          }
          // A reset during the read makes even overlapping sequence IDs ambiguous.
          do {
            sawReset = false;
            initialEvents = (await readEvents(0)) ?? [];
          } while (sawReset && !closed);
        }
        if (fullResumeHistory && !replaceSnapshot) {
          for (const ev of fullResumeHistory) {
            trackNoticeOpener(ev);
          }
        }
        for (const ev of initialEvents) {
          if (ev.seq > snapshotHeadSeq) {
            snapshotHeadSeq = ev.seq;
          }
          trackNoticeOpener(ev);
        }
        // Release buffered history duplicates already covered by `initialEvents`
        // before leaving `snapshotPhase` so genuine live events arriving during
        // async replay have the full `MAX_LOCAL_LIVE_BUFFER_BYTES` headroom.
        pruneBufferedEventsUpTo(snapshotHeadSeq);
        snapshotPhase = false;

        const replayEvents = async (
          events: typeof initialEvents,
        ): Promise<void> => {
          for (const ev of events) {
            if (closed) {
              break;
            }
            if (ev.seq > highestSentSeq) {
              highestSentSeq = ev.seq;
              trackNoticeOpener(ev);
              if (!allowNotices && ev.type === "agent_notice") {
                continue;
              }
              if (
                !(await writeChunkWithBackpressure(
                  formatSseFrame("event", ev, ev.seq),
                ))
              ) {
                break;
              }
            }
          }
        };
        // Only a reset starts a new window on resume. Normal catch-up is unbounded.
        // Compute window boundaries BEFORE stripping `agent_notice` so repeated
        // autonomous wake-ups still bound `turnLimit` for legacy callers.
        const rawWindowEvents = transcriptWindow(
          initialEvents,
          replaceSnapshot ? resetPage : page,
          allowNotices ? undefined : { excludeNotices: true },
        );
        const journal = readTurnJournal();
        const replayedOutcomes = new Set<string>();
        await replayEvents(rawWindowEvents);
        if (journal && !sawReset) {
          const first =
            replaceSnapshot || !afterSeq
              ? rawWindowEvents[0]?.seq
              : outcomeFrom;
          for (const outcome of journal.snapshot(first, snapshotHeadSeq)) {
            if (isSuppressedOutcome(outcome)) {
              continue;
            }
            replayedOutcomes.add(JSON.stringify(outcome));
            if (
              closed ||
              sawReset ||
              !(await writeChunkWithBackpressure(
                formatSseFrame("turn_outcome", outcome),
              ))
            ) {
              break;
            }
          }
        }

        // Replay any currently pending interactions without advancing `highestSentSeq`.
        // Child sub-resource streams never replay interactions (approvals remain parent-owned).
        const replayedPendingIds = new Set<string>();
        if (!isTaskStream) {
          const initialPending = hub.getPendingInteractions(localId);
          for (const interaction of initialPending) {
            if (closed) {
              break;
            }
            if (!allowSubagentInteractions && interaction.origin) {
              continue;
            }
            replayedPendingIds.add(interaction.requestId);
            if (
              !(await writeChunkWithBackpressure(
                formatSseFrame("interaction_request", interaction),
              ))
            ) {
              break;
            }
          }
        }

        // Replay cached Host-side queue state synchronously (never blocking on RPC)
        // before `replay_complete`. Skipped on child task streams and confirmed
        // read-only subagent sessions.
        const nativeQueueDriver =
          !skipQueueHydration &&
          session !== undefined &&
          Boolean(hub.getDriver(session.agentId)?.getSessionQueue);
        const replayedCachedHostQueue =
          !closed && !skipQueueHydration && !nativeQueueDriver && session
            ? hub.getCachedHostQueueSnapshot(localId, session)
            : undefined;
        if (!closed && replayedCachedHostQueue) {
          await writeChunkWithBackpressure(
            formatSseFrame("queue_state", replayedCachedHostQueue),
          );
        }

        // Replay cached task projection synchronously (never blocking on RPC)
        // before `replay_complete`. Live RPC / metadata refreshes run
        // asynchronously after `replay_complete`.
        const replayedCachedTaskSnapshot = !closed
          ? readCachedTasks()
          : undefined;
        if (
          !closed &&
          replayedCachedTaskSnapshot &&
          shouldSendTaskState(replayedCachedTaskSnapshot)
        ) {
          markSentTaskState(replayedCachedTaskSnapshot);
          await writeChunkWithBackpressure(
            formatSseFrame("task_state", replayedCachedTaskSnapshot),
          );
        }

        if (!closed) {
          await writeChunkWithBackpressure(
            formatSseFrame("replay_complete", {
              sessionId: localId,
              headSeq: highestSentSeq,
              ...(journal
                ? { generation: journal.generation, outcomePages: true }
                : {}),
            }),
          );
        }

        const emitOrBufferTaskState = (
          taskSnapshot: SessionTaskSnapshot,
        ): void => {
          if (closed) {
            return;
          }
          const item: SessionStreamEvent = {
            kind: "task_state",
            snapshot: taskSnapshot,
          };
          if (buffering) {
            const bytes = estimateStreamItemBytes(item);
            if (liveBufferBytes + bytes > MAX_LOCAL_LIVE_BUFFER_BYTES) {
              evictClient("after exceeding live replay buffer limit");
              return;
            }
            liveBuffer.push({ item, bytes });
            liveBufferBytes += bytes;
            enforceGlobalSseMemoryBudget();
          } else {
            emitStreamEvent(item);
          }
        };

        if (!closed) {
          void refreshTasks()
            .then((freshTasks) => {
              if (closed || !freshTasks || !shouldSendTaskState(freshTasks)) {
                return;
              }
              if (
                replayedCachedTaskSnapshot &&
                replayedCachedTaskSnapshot.generation ===
                  freshTasks.generation &&
                replayedCachedTaskSnapshot.revision === freshTasks.revision &&
                taskSnapshotsStructurallyEqual(
                  replayedCachedTaskSnapshot,
                  freshTasks,
                )
              ) {
                return;
              }
              emitOrBufferTaskState(freshTasks);
            })
            .catch((err) => {
              logger.debug(
                `Async task snapshot refresh failed for ${logTarget}:`,
                err,
              );
            });
        }

        if (!closed && !skipQueueHydration) {
          const emitOrBufferQueueState = (
            queueSnapshot: SessionQueueSnapshot,
          ): void => {
            if (closed) {
              return;
            }
            const item: SessionStreamEvent = {
              kind: "queue_state",
              queue: queueSnapshot,
            };
            if (buffering) {
              const bytes = estimateStreamItemBytes(item);
              if (liveBufferBytes + bytes > MAX_LOCAL_LIVE_BUFFER_BYTES) {
                evictClient("after exceeding live replay buffer limit");
                return;
              }
              liveBuffer.push({ item, bytes });
              liveBufferBytes += bytes;
              enforceGlobalSseMemoryBudget();
            } else {
              emitStreamEvent(item);
            }
          };

          if (nativeQueueDriver) {
            void hub
              .getSessionQueue(localId)
              .then((queueSnapshot) => {
                emitOrBufferQueueState(queueSnapshot);
              })
              .catch((err) => {
                logger.debug(
                  `Async native queue snapshot failed for ${localId}:`,
                  err,
                );
              });
          } else {
            // Asynchronously refresh Host-backed queue state from the shared
            // disk store so a secondary Host viewing a peer-owned queue stays
            // consistent on SSE reconnect even when its in-memory cache lagged.
            void hub
              .getSessionQueue(localId)
              .then((freshQueue) => {
                if (closed) {
                  return;
                }
                const sameAsCached =
                  replayedCachedHostQueue &&
                  replayedCachedHostQueue.paused === freshQueue.paused &&
                  replayedCachedHostQueue.pauseReason ===
                    freshQueue.pauseReason &&
                  replayedCachedHostQueue.writable === freshQueue.writable &&
                  replayedCachedHostQueue.canResume === freshQueue.canResume &&
                  replayedCachedHostQueue.canEnqueue ===
                    freshQueue.canEnqueue &&
                  replayedCachedHostQueue.error === freshQueue.error &&
                  replayedCachedHostQueue.lastError === freshQueue.lastError &&
                  JSON.stringify(replayedCachedHostQueue.items) ===
                    JSON.stringify(freshQueue.items);
                if (!sameAsCached) {
                  emitOrBufferQueueState(freshQueue);
                }
              })
              .catch((err) => {
                logger.debug(
                  `Async host queue refresh failed for ${localId}:`,
                  err,
                );
              });
          }
        }

        // If `snapshotPhase` overflowed and no `reset` is pending in `liveBuffer`,
        // catch up any live events newer than the snapshot head AFTER emitting
        // `replay_complete` so live `turn_status` transitions preserve the client's
        // post-replay boundary. If a `reset` is queued, catch-up runs from seq 0
        // right after the `reset` frame is emitted in the drain loop below.
        if (snapshotOverflowed && !closed && !hasQueuedReset()) {
          const catchupEvents = (await readEvents(highestSentSeq)) ?? [];
          await replayEvents(catchupEvents);
          pruneBufferedEventsUpTo(highestSentSeq);
        }

        async function drainBuffer(): Promise<void> {
          // Keep `buffering = true` across every async drain step so newly arriving
          // live events stay strictly ordered behind buffered events; flip to false
          // synchronously only once `liveBuffer` is completely empty.
          while (!closed && liveBuffer.length > 0) {
            const entry = liveBuffer.shift()!;
            liveBufferBytes = Math.max(0, liveBufferBytes - entry.bytes);
            const buffered = entry.item;
            if (
              buffered.kind === "interaction_request" &&
              (isTaskStream ||
                replayedPendingIds.has(buffered.interaction.requestId))
            ) {
              continue;
            }
            if (buffered.kind === "reset") {
              highestSentSeq = 0;
              suppressedNoticeOpeners.clear();
              resetSentTaskState();
              if (
                !(await writeChunkWithBackpressure(
                  formatSseFrame("reset", { sessionId: localId }),
                ))
              ) {
                break;
              }
              if (
                (pendingResetHead !== undefined ||
                  snapshotOverflowed ||
                  resetPage) &&
                !closed &&
                (pendingResetHead === undefined || !hasQueuedReset())
              ) {
                const postResetEvents = (await readEvents(0)) ?? [];
                if (pendingResetHead !== undefined && hasQueuedReset()) {
                  continue;
                }
                const suppressedThrough = pendingResetHead ?? 0;
                pendingResetHead = undefined;
                for (const ev of postResetEvents) {
                  trackNoticeOpener(ev);
                }
                const rawPostResetWindow = transcriptWindow(
                  postResetEvents,
                  resetPage,
                  allowNotices ? undefined : { excludeNotices: true },
                );
                await replayEvents(rawPostResetWindow);
                // getEvents can capture a snapshot before the driver finishes
                // publishing it. Recover any append that raced that read.
                if (
                  !closed &&
                  suppressedThrough > highestSentSeq &&
                  !hasQueuedReset()
                ) {
                  const appends = (await readEvents(highestSentSeq)) ?? [];
                  if (!hasQueuedReset()) {
                    await replayEvents(appends);
                  }
                }
                pruneBufferedEventsUpTo(highestSentSeq);
              }
              if (!closed && !hasQueuedReset()) {
                const postResetTasks = readCachedTasks();
                if (postResetTasks && shouldSendTaskState(postResetTasks)) {
                  markSentTaskState(postResetTasks);
                  if (
                    !(await writeChunkWithBackpressure(
                      formatSseFrame("task_state", postResetTasks),
                    ))
                  ) {
                    break;
                  }
                }
                void refreshTasks()
                  .then((freshTasks) => {
                    if (
                      closed ||
                      !freshTasks ||
                      !shouldSendTaskState(freshTasks)
                    ) {
                      return;
                    }
                    if (
                      postResetTasks &&
                      postResetTasks.generation === freshTasks.generation &&
                      postResetTasks.revision === freshTasks.revision &&
                      taskSnapshotsStructurallyEqual(postResetTasks, freshTasks)
                    ) {
                      return;
                    }
                    emitOrBufferTaskState(freshTasks);
                  })
                  .catch((err) => {
                    logger.debug(
                      `Post-reset task snapshot refresh failed for ${logTarget}:`,
                      err,
                    );
                  });
              }
            } else if (buffered.kind === "interaction_request") {
              if (!allowSubagentInteractions && buffered.interaction.origin) {
                continue;
              }
              if (
                !(await writeChunkWithBackpressure(
                  formatSseFrame("interaction_request", buffered.interaction),
                ))
              ) {
                break;
              }
            } else if (buffered.kind === "turn_outcome") {
              if (
                isSuppressedOutcome(buffered.outcome) ||
                replayedOutcomes.has(JSON.stringify(buffered.outcome))
              ) {
                continue;
              }
              if (
                !(await writeChunkWithBackpressure(
                  formatSseFrame("turn_outcome", buffered.outcome),
                ))
              ) {
                break;
              }
            } else if (buffered.kind === "interaction_resolved") {
              if (isTaskStream) {
                continue;
              }
              if (
                !(await writeChunkWithBackpressure(
                  formatSseFrame("interaction_resolved", buffered.resolution),
                ))
              ) {
                break;
              }
            } else if (buffered.kind === "queue_state") {
              if (skipQueueHydration) {
                continue;
              }
              if (
                !(await writeChunkWithBackpressure(
                  formatSseFrame("queue_state", buffered.queue),
                ))
              ) {
                break;
              }
            } else if (buffered.kind === "task_state") {
              if (!shouldSendTaskState(buffered.snapshot)) {
                continue;
              }
              markSentTaskState(buffered.snapshot);
              if (
                !(await writeChunkWithBackpressure(
                  formatSseFrame("task_state", buffered.snapshot),
                ))
              ) {
                break;
              }
            } else {
              if (buffered.event.seq <= highestSentSeq) {
                continue;
              }
              highestSentSeq = buffered.event.seq;
              trackNoticeOpener(buffered.event);
              if (!allowNotices && buffered.event.type === "agent_notice") {
                continue;
              }
              if (
                !(await writeChunkWithBackpressure(
                  formatSseFrame("event", buffered.event, buffered.event.seq),
                ))
              ) {
                break;
              }
            }
          }
          buffering = false;
        }
        await drainBuffer();

        await finishPromise;
        if (!evicted && !closed) {
          await writeChain;
        }
      } finally {
        done();
      }
    }) as never;
  };

  app.openapi(getSessionEventsRoute, (c) =>
    handleTranscriptEventsRequest(
      c,
      c.req.valid("param").id,
      c.req.valid("query"),
    ),
  );

  app.openapi(getTaskEventsRoute, (c) => {
    const { id, taskId } = c.req.valid("param");
    return handleTranscriptEventsRequest(c, id, c.req.valid("query"), taskId);
  });

  app.openapi(replyStatusRoute, async (c) => {
    if (!canUseExternalReplies(c)) {
      return c.json(
        {
          message: "Remote replies require Admin authentication",
          code: "federation_admin_key_required",
        },
        403,
      );
    }
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    try {
      const target = resolveSessionTarget(c, id);
      if (target.scope === "remote") {
        const result = await target.manager.proxyGetExternalReplyStatus(
          target.endpointId,
          target.remoteSessionId,
          body,
        );
        return c.json(result, 200);
      }
      const status = await resolveHub().getExternalReplyStatus(
        target.localSessionId,
        body,
      );
      return c.json({ status }, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        "Failed to check external reply",
        "Failed to check external reply",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(sendMessageRoute, async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    if (body.mode === "externalReply" && !canUseExternalReplies(c)) {
      return c.json(
        {
          message: "Remote replies require Admin authentication",
          code: "federation_admin_key_required",
        },
        403,
      );
    }
    try {
      const target = resolveSessionTarget(c, id);
      if (target.scope === "remote") {
        const result = await target.manager.proxySendMessage(
          target.endpointId,
          target.remoteSessionId,
          body,
        );
        return c.json(result, 200);
      }
      const result = await resolveHub().sendMessage(
        target.localSessionId,
        body,
      );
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
      const target = resolveSessionTarget(c, id);
      if (target.scope === "remote") {
        const result = await target.manager.proxyInterruptTurn(
          target.endpointId,
          target.remoteSessionId,
        );
        return c.json(result, 200);
      }
      await resolveHub().interruptTurn(target.localSessionId);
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
      const target = resolveSessionTarget(c, id);
      if (target.scope === "remote") {
        const result = await target.manager.proxyReplyInteraction(
          target.endpointId,
          target.remoteSessionId,
          requestId,
          body,
        );
        return c.json(result, 200);
      }
      await resolveHub().respondInteraction(
        target.localSessionId,
        requestId,
        body,
      );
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

  app.openapi(getSessionQueueRoute, async (c) => {
    const { id } = c.req.valid("param");
    try {
      const target = resolveSessionTarget(c, id);
      if (target.scope === "remote") {
        const snapshot = await target.manager.proxyGetSessionQueue(
          target.endpointId,
          target.remoteSessionId,
        );
        return c.json(snapshot, 200);
      }
      const snapshot = await resolveHub().getSessionQueue(
        target.localSessionId,
      );
      return c.json(snapshot, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to read queue for session ${id}`,
        "Failed to read session queue",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(enqueueSessionMessageRoute, async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    try {
      const target = resolveSessionTarget(c, id);
      if (target.scope === "remote") {
        const result = await target.manager.proxyEnqueueSessionMessage(
          target.endpointId,
          target.remoteSessionId,
          body,
        );
        return c.json(result, result.deduplicated ? 200 : 201);
      }
      const result = await resolveHub().enqueueSessionMessage(
        target.localSessionId,
        body,
      );
      return c.json(result, result.deduplicated ? 200 : 201);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to enqueue message for session ${id}`,
        "Failed to queue message",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(updateSessionQueueItemRoute, async (c) => {
    const { id, itemId } = c.req.valid("param");
    const body = c.req.valid("json");
    try {
      const target = resolveSessionTarget(c, id);
      if (target.scope === "remote") {
        const result = await target.manager.proxyUpdateSessionQueueItem(
          target.endpointId,
          target.remoteSessionId,
          itemId,
          body.text,
        );
        return c.json(result, 200);
      }
      const result = await resolveHub().updateSessionQueueItem(
        target.localSessionId,
        itemId,
        body.text,
      );
      return c.json(result, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to update queued item ${itemId} for session ${id}`,
        "Failed to update queued message",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(deleteSessionQueueItemRoute, async (c) => {
    const { id, itemId } = c.req.valid("param");
    try {
      const target = resolveSessionTarget(c, id);
      if (target.scope === "remote") {
        const snapshot = await target.manager.proxyDeleteSessionQueueItem(
          target.endpointId,
          target.remoteSessionId,
          itemId,
        );
        return c.json({ queue: snapshot }, 200);
      }
      const snapshot = await resolveHub().deleteSessionQueueItem(
        target.localSessionId,
        itemId,
      );
      return c.json({ queue: snapshot }, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to delete queued item ${itemId} for session ${id}`,
        "Failed to delete queued message",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(reorderSessionQueueRoute, async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    try {
      const target = resolveSessionTarget(c, id);
      if (target.scope === "remote") {
        const snapshot = await target.manager.proxyReorderSessionQueue(
          target.endpointId,
          target.remoteSessionId,
          body.itemIds,
        );
        return c.json({ queue: snapshot }, 200);
      }
      const snapshot = await resolveHub().reorderSessionQueue(
        target.localSessionId,
        body.itemIds,
      );
      return c.json({ queue: snapshot }, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to reorder queue for session ${id}`,
        "Failed to reorder queued messages",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(resumeSessionQueueRoute, async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json") ?? {};
    try {
      const target = resolveSessionTarget(c, id);
      if (target.scope === "remote") {
        const snapshot = await target.manager.proxyResumeSessionQueue(
          target.endpointId,
          target.remoteSessionId,
          body,
        );
        return c.json({ queue: snapshot }, 200);
      }
      const snapshot = await resolveHub().resumeSessionQueue(
        target.localSessionId,
        body,
      );
      return c.json({ queue: snapshot }, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to resume queue for session ${id}`,
        "Failed to resume session queue",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(clearSessionQueueRoute, async (c) => {
    const { id } = c.req.valid("param");
    try {
      const target = resolveSessionTarget(c, id);
      if (target.scope === "remote") {
        const snapshot = await target.manager.proxyClearSessionQueue(
          target.endpointId,
          target.remoteSessionId,
        );
        return c.json({ queue: snapshot }, 200);
      }
      const snapshot = await resolveHub().clearSessionQueue(
        target.localSessionId,
      );
      return c.json({ queue: snapshot }, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to clear queue for session ${id}`,
        "Failed to clear session queue",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(getPodiumSettingsRoute, async (c) => {
    const { endpointId } = c.req.valid("query");
    try {
      const target = resolveRemoteEndpointParam(c, endpointId);
      if (target.scope === "remote") {
        const settings = await target.manager.proxyGetPodiumSettings(
          target.endpointId,
        );
        return c.json(settings, 200);
      }
      if (!settingsController) {
        return c.json(
          { message: "Podium settings controller unavailable" },
          503,
        );
      }
      const settings = await settingsController.getPodiumSettings();
      return c.json(settings, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        "Failed to load Podium settings",
        "Failed to load Podium settings",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(updatePeerResponderRoute, (c) => {
    if (!isStrictOneHopPeerRequest(c, options.canMutateHostConfig)) {
      return c.json(
        {
          code: "peer_responder_forbidden",
          message:
            "Peer responder updates require an authenticated 1-hop peer request.",
        },
        403,
      );
    }
    const { connectionId, active } = c.req.valid("json");
    const hub = resolveHub();
    if (!hub.updatePeerResponder(connectionId, active)) {
      return c.json(
        {
          code: "connection_not_found",
          message: "Peer SSE connection is not active.",
        },
        404,
      );
    }
    return c.json({ ok: true as const, active }, 200);
  });

  let fleetAwayModeQueue: Promise<void> = Promise.resolve();
  app.openapi(fleetAwayModeRoute, async (c) => {
    c.header("Cache-Control", "no-store");
    if (isPeerScopedRequest(c)) {
      return c.json(
        {
          code: "peer_hop_forbidden",
          message: "Fleet Away Mode cannot be invoked on peer-scoped requests.",
        },
        400,
      );
    }
    if (!options.canMutateHostConfig?.(c)) {
      return c.json(
        {
          code: "admin_key_required",
          message:
            "Set a local Admin API Key in VS Code and sign in on this Podium host to run Fleet Away Mode.",
        },
        403,
      );
    }
    if (!settingsController) {
      return c.json({ message: "Podium settings controller unavailable" }, 503);
    }

    const { awayMode, hookInstallTargets = [] } = c.req.valid("json");
    const hookTargetByEndpoint = new Map(
      hookInstallTargets.map((t) => [t.endpointId, t]),
    );

    const runFleet = async () => {
      const localNode = endpointManager?.getLocalNodeInfo();
      const localHostName = localNode?.hostname || "Local";
      const localNodeId = localNode?.nodeId;

      type FleetResult = z.infer<
        typeof FleetAwayModeResponseSchema
      >["results"][number];

      const runLocal = async (): Promise<FleetResult> => {
        let hookInstalled = false;
        let hookNeedsInstall = false;
        const localHookTarget = hookTargetByEndpoint.get("local");
        try {
          if (awayMode && localHookTarget) {
            if (localNodeId && localHookTarget.ownerNodeId !== localNodeId) {
              return {
                endpointId: "local",
                name: localHostName,
                ...(localNodeId ? { nodeId: localNodeId } : {}),
                ok: false,
                code: "endpoint_modified",
                message: "Local host identity changed. Refresh and try again.",
              };
            }
            await settingsController.installClaudeHook({
              allowPortRepair: localHookTarget.allowPortRepair,
            });
            hookInstalled = true;
          }
          const settings = await settingsController.setAwayMode(awayMode);
          if (awayMode && settings.claudeHook.state !== "installed") {
            hookNeedsInstall = true;
          }
          const pendingResponder = awayMode && !settings.awayModeEffective;
          const message = pendingResponder
            ? hookNeedsInstall
              ? "Away Mode saved ON — Claude hook still needs installation, and approvals activate when a Podium tab or verified push device is active."
              : "Away Mode saved ON; activates when a Podium tab or verified push device is active."
            : hookNeedsInstall
              ? `Away Mode is ON on "${localHostName}", but its Claude hook still needs installation.`
              : undefined;
          return {
            endpointId: "local",
            name: localHostName,
            ...(localNodeId ? { nodeId: localNodeId } : {}),
            ok: true,
            settings,
            ...(hookInstalled ? { hookInstalled: true } : {}),
            ...(hookNeedsInstall ? { hookNeedsInstall: true } : {}),
            ...(pendingResponder ? { pendingResponder: true } : {}),
            ...(message ? { message } : {}),
          };
        } catch (error) {
          const err = toHookConfigErrorResponse(
            error,
            "Failed to update local Fleet Away Mode",
            "Failed to update local Away Mode",
          );
          return {
            endpointId: "local",
            name: localHostName,
            ...(localNodeId ? { nodeId: localNodeId } : {}),
            ok: false,
            code: err.body.code,
            message: err.body.message,
          };
        }
      };

      const allEndpoints = endpointManager?.multiEndpointEnabled
        ? endpointManager.listPublicEndpoints()
        : [];
      const endpointsById = new Map(allEndpoints.map((ep) => [ep.id, ep]));
      const peers = allEndpoints.filter(
        (ep) => ep.enabled && ep.status === "connected",
      );
      const onlinePeerIds = new Set(peers.map((ep) => ep.id));

      const runPeer = async (
        peer: ReturnType<EndpointManager["listPublicEndpoints"]>[number],
      ): Promise<FleetResult> => {
        const manager = endpointManager!;
        const peerNodeId = peer.nodeId;
        const supportsPeerResponder = Boolean(
          peer.features?.includes(PEER_RESPONDER_FEATURE),
        );
        if (!peerNodeId) {
          return {
            endpointId: peer.id,
            name: peer.name,
            ok: false,
            skipped: true,
            code: "endpoint_unverified",
            message: `Skipped "${peer.name}" because its machine identity is not yet verified.`,
          };
        }

        let hookInstalled = false;
        let hookNeedsInstall = false;
        let hookWarningMessage: string | undefined;
        const hookTarget = hookTargetByEndpoint.get(peer.id);

        if (awayMode && hookTarget) {
          if (hookTarget.ownerNodeId !== peerNodeId) {
            return {
              endpointId: peer.id,
              name: peer.name,
              nodeId: peerNodeId,
              ok: false,
              skipped: true,
              code: "endpoint_modified",
              message: `Skipped hook install on "${peer.name}" because its identity changed.`,
            };
          }
          if (!supportsPeerResponder) {
            hookNeedsInstall = true;
            hookWarningMessage = `Update Agent Maestro on "${peer.name}" before installing its Claude hook remotely.`;
          } else {
            try {
              await manager.proxyInstallClaudeHook(peer.id, {
                ownerNodeId: hookTarget.ownerNodeId,
                allowPortRepair: hookTarget.allowPortRepair,
              });
              hookInstalled = true;
            } catch (error) {
              if (
                error instanceof EndpointOperationError &&
                error.code === "endpoint_outcome_unknown"
              ) {
                const refreshed = await manager
                  .proxyGetPodiumSettings(peer.id)
                  .catch(() => undefined);
                return {
                  endpointId: peer.id,
                  name: peer.name,
                  nodeId: peerNodeId,
                  ok: false,
                  outcomeUnknown: true,
                  ...(refreshed ? { settings: refreshed } : {}),
                  code: error.code,
                  message: error.message,
                };
              }
              const err = toControlErrorResponse(
                error,
                `Failed to install Claude hook on peer ${peer.id}`,
                `Failed to install Claude hook on "${peer.name}"`,
              );
              return {
                endpointId: peer.id,
                name: peer.name,
                nodeId: peerNodeId,
                ok: false,
                code: err.body.code,
                message: err.body.message,
              };
            }
          }
        }

        try {
          const settings = await manager.proxySetAwayMode(peer.id, {
            awayMode,
            ownerNodeId: peerNodeId,
          });
          // Re-read capabilities after proxySetAwayMode's forced handshake so a
          // peer downgraded since the initial listPublicEndpoints() snapshot is
          // accurately flagged as upgradeRequired.
          const refreshedPeer = manager
            .listPublicEndpoints()
            .find((ep) => ep.id === peer.id);
          const freshSupportsPeerResponder = Boolean(
            (refreshedPeer ?? peer).features?.includes(PEER_RESPONDER_FEATURE),
          );
          if (awayMode && settings.claudeHook.state !== "installed") {
            hookNeedsInstall = true;
          }
          const upgradeRequired = awayMode && !freshSupportsPeerResponder;
          const pendingResponder =
            awayMode &&
            freshSupportsPeerResponder &&
            !settings.awayModeEffective;
          const message = upgradeRequired
            ? `Update Agent Maestro on "${peer.name}" so remote approvals route through Primary.`
            : pendingResponder
              ? hookNeedsInstall
                ? `Away Mode is ON on "${peer.name}" — Claude hook still needs installation, and approvals are waiting for Primary responder link.`
                : `Away Mode is ON on "${peer.name}", waiting for Primary responder link.`
              : (hookWarningMessage ??
                (hookNeedsInstall
                  ? `Away Mode is ON on "${peer.name}", but its Claude hook still needs installation.`
                  : undefined));
          return {
            endpointId: peer.id,
            name: peer.name,
            nodeId: peerNodeId,
            ok: true,
            settings,
            ...(hookInstalled ? { hookInstalled: true } : {}),
            ...(hookNeedsInstall ? { hookNeedsInstall: true } : {}),
            ...(upgradeRequired ? { upgradeRequired: true } : {}),
            ...(pendingResponder ? { pendingResponder: true } : {}),
            ...(message ? { message } : {}),
          };
        } catch (error) {
          if (
            error instanceof EndpointOperationError &&
            error.code === "endpoint_outcome_unknown"
          ) {
            const refreshed = await manager
              .proxyGetPodiumSettings(peer.id)
              .catch(() => undefined);
            return {
              endpointId: peer.id,
              name: peer.name,
              nodeId: peerNodeId,
              ok: false,
              outcomeUnknown: true,
              ...(refreshed ? { settings: refreshed } : {}),
              code: error.code,
              message: error.message,
            };
          }
          const err = toControlErrorResponse(
            error,
            `Failed to update Fleet Away Mode on peer ${peer.id}`,
            `Failed to update Away Mode on "${peer.name}"`,
          );
          return {
            endpointId: peer.id,
            name: peer.name,
            nodeId: peerNodeId,
            ok: false,
            code: err.body.code,
            message: err.body.message,
          };
        }
      };

      const offlineTargetResults: FleetResult[] = [];
      if (awayMode) {
        for (const target of hookTargetByEndpoint.values()) {
          if (target.endpointId === "local") {
            continue;
          }
          if (onlinePeerIds.has(target.endpointId)) {
            continue;
          }
          const known = endpointsById.get(target.endpointId);
          offlineTargetResults.push({
            endpointId: target.endpointId,
            name: known?.name ?? target.endpointId,
            ...(known?.nodeId ? { nodeId: known.nodeId } : {}),
            ok: false,
            skipped: true,
            code: known ? "endpoint_offline" : "endpoint_not_found",
            message: known
              ? `Skipped "${known.name}" because it went offline before hook installation ran.`
              : `Skipped unknown endpoint "${target.endpointId}".`,
          });
        }
      }

      const results = [
        ...(await Promise.all([
          runLocal(),
          ...peers.map((peer) => runPeer(peer)),
        ])),
        ...offlineTargetResults,
      ];
      return { awayMode, results };
    };

    const queued = fleetAwayModeQueue.then(runFleet, runFleet);
    fleetAwayModeQueue = queued.then(
      () => undefined,
      () => undefined,
    );
    const payload = await queued;
    return c.json(payload, 200);
  });

  app.openapi(configureCopilotConnectorRoute, async (c) => {
    c.header("Cache-Control", "no-store");
    const { action } = c.req.valid("param");
    const body = c.req.valid("json") ?? {};
    try {
      const target = resolveRemoteEndpointParam(c, body.endpointId);
      if (target.scope === "remote") {
        if (!options.canMutateHostConfig?.(c)) {
          return c.json(
            {
              code: "workspace_forbidden",
              message:
                "Sign in to Podium on this host with an Admin key to manage a remote Copilot connector.",
            },
            403,
          );
        }
        if (!body.ownerNodeId) {
          return c.json(
            {
              code: "invalid_request",
              message:
                "ownerNodeId is required when managing a remote Copilot connector.",
            },
            400,
          );
        }
        const result = await target.manager.proxyConfigureCopilotConnector(
          target.endpointId,
          action,
          { ownerNodeId: body.ownerNodeId },
        );
        return c.json(result, 200);
      }

      const allowedLocal =
        options.canManageLocalCopilotConnector?.(c) ??
        options.canMutateHostConfig?.(c) ??
        false;
      if (!allowedLocal) {
        return c.json(
          {
            code: "workspace_forbidden",
            message:
              "Sign in with an Admin key or manage the extension from a local Podium window.",
          },
          403,
        );
      }
      if (
        body.ownerNodeId &&
        endpointManager &&
        endpointManager.getLocalNodeInfo().nodeId !== body.ownerNodeId
      ) {
        return c.json(
          {
            code: "endpoint_modified",
            message: "The target computer changed. Refresh and try again.",
          },
          409,
        );
      }
      if (!options.configureCopilotConnector) {
        return c.json(
          { message: "Copilot connector management is unavailable." },
          503,
        );
      }
      try {
        const result = await options.configureCopilotConnector(action);
        return c.json(result, 200);
      } catch {
        return c.json(
          {
            message:
              "Cannot update the Copilot extension. Check the Copilot home, permissions and any existing files.",
          },
          409,
        );
      }
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        `Failed to ${action} Copilot connector`,
        "Failed to update the Copilot extension",
      );
      return c.json(err.body, err.status);
    }
  });

  let updatingWorkspaceAccess = false;
  app.openapi(updateWorkspaceAccessRoute, async (c) => {
    c.header("Cache-Control", "no-store");
    if (!options.canSetWorkspaceAccess?.(c)) {
      return c.json(
        {
          code: "workspace_forbidden",
          message:
            "Sign in to Podium on this host with an Admin key or change the setting in VS Code.",
        },
        403,
      );
    }
    const { endpointId, ...input } = c.req.valid("json");
    try {
      const target = resolveRemoteEndpointParam(c, endpointId);
      if (target.scope === "remote") {
        const result = await target.manager.proxyUpdateWorkspaceAccess(
          target.endpointId,
          input,
        );
        return c.json(result, 200);
      }
      if (endpointManager?.getLocalNodeInfo().nodeId !== input.ownerNodeId) {
        return c.json(
          {
            code: "endpoint_modified",
            message: "The target computer changed. Refresh the preview.",
          },
          409,
        );
      }
      if (!options.setAllowOutsideWorkspaceAccess) {
        return c.json(
          {
            code: "workspace_update_unavailable",
            message:
              "Change workspace access in VS Code on the session computer.",
          },
          503,
        );
      }
      if (updatingWorkspaceAccess) {
        return c.json(
          {
            code: "workspace_update_busy",
            message: "Workspace access is being updated. Refresh the preview.",
          },
          409,
        );
      }
      updatingWorkspaceAccess = true;
      try {
        if (
          getAllowOutsideWorkspaceAccess() !== input.allowOutsideWorkspaceAccess
        ) {
          await options.setAllowOutsideWorkspaceAccess(
            input.allowOutsideWorkspaceAccess,
          );
        }
        if (
          getAllowOutsideWorkspaceAccess() !== input.allowOutsideWorkspaceAccess
        ) {
          return c.json(
            {
              code: "workspace_update_failed",
              message:
                "VS Code did not apply the setting. Check the user settings on the session computer.",
            },
            409,
          );
        }
        return c.json(input, 200);
      } catch {
        return c.json(
          {
            code: "workspace_update_failed",
            message:
              "Could not save workspace access. Check the VS Code settings on the session computer.",
          },
          409,
        );
      } finally {
        updatingWorkspaceAccess = false;
      }
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        "Workspace access update failed",
        "Could not update workspace access.",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(updatePodiumSettingsRoute, async (c) => {
    const { awayMode, endpointId, ownerNodeId } = c.req.valid("json");
    try {
      const target = resolveRemoteEndpointParam(c, endpointId);
      if (target.scope === "remote") {
        if (!options.canMutateHostConfig?.(c)) {
          return c.json(
            {
              code: "admin_key_required",
              message:
                "Set a local Admin API Key in VS Code and sign in on this Podium host to change remote Away Mode.",
            },
            403,
          );
        }
        if (!ownerNodeId) {
          return c.json(
            {
              code: "invalid_request",
              message:
                "ownerNodeId is required when updating remote Away Mode.",
            },
            400,
          );
        }
        const settings = await target.manager.proxySetAwayMode(
          target.endpointId,
          { awayMode, ownerNodeId },
        );
        return c.json(settings, 200);
      }
      if (!settingsController) {
        return c.json(
          { message: "Podium settings controller unavailable" },
          503,
        );
      }
      if (
        ownerNodeId &&
        endpointManager &&
        endpointManager.getLocalNodeInfo().nodeId !== ownerNodeId
      ) {
        return c.json(
          {
            code: "endpoint_modified",
            message: "The target computer changed. Refresh and try again.",
          },
          409,
        );
      }
      const settings = await settingsController.setAwayMode(awayMode);
      return c.json(settings, 200);
    } catch (error) {
      const err = toControlErrorResponse(
        error,
        "Failed to update Podium settings",
        "Failed to update Podium settings",
      );
      return c.json(err.body, err.status);
    }
  });

  app.openapi(installClaudeHookRoute, async (c) => {
    const body = c.req.valid("json") ?? {};
    try {
      const target = resolveRemoteEndpointParam(c, body.endpointId);
      if (target.scope === "remote") {
        if (!options.canMutateHostConfig?.(c)) {
          return c.json(
            {
              code: "admin_key_required",
              message:
                "Set a local Admin API Key in VS Code and sign in on this Podium host to install a remote Claude hook.",
            },
            403,
          );
        }
        if (!body.ownerNodeId) {
          return c.json(
            {
              code: "invalid_request",
              message:
                "ownerNodeId is required when installing a remote Claude hook.",
            },
            400,
          );
        }
        const settings = await target.manager.proxyInstallClaudeHook(
          target.endpointId,
          {
            ownerNodeId: body.ownerNodeId,
            allowPortRepair: body.allowPortRepair,
          },
        );
        return c.json(settings, 200);
      }
      if (!settingsController) {
        return c.json(
          { message: "Podium settings controller unavailable" },
          503,
        );
      }
      if (
        body.ownerNodeId &&
        endpointManager &&
        endpointManager.getLocalNodeInfo().nodeId !== body.ownerNodeId
      ) {
        return c.json(
          {
            code: "endpoint_modified",
            message: "The target computer changed. Refresh and try again.",
          },
          409,
        );
      }
      const settings = await settingsController.installClaudeHook({
        allowPortRepair: body.allowPortRepair,
      });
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
    const { endpointId, ownerNodeId } = c.req.valid("query");
    try {
      const target = resolveRemoteEndpointParam(c, endpointId);
      if (target.scope === "remote") {
        if (!options.canMutateHostConfig?.(c)) {
          return c.json(
            {
              code: "admin_key_required",
              message:
                "Set a local Admin API Key in VS Code and sign in on this Podium host to remove a remote Claude hook.",
            },
            403,
          );
        }
        if (!ownerNodeId) {
          return c.json(
            {
              code: "invalid_request",
              message:
                "ownerNodeId is required when removing a remote Claude hook.",
            },
            400,
          );
        }
        const settings = await target.manager.proxyUninstallClaudeHook(
          target.endpointId,
          { ownerNodeId },
        );
        return c.json(settings, 200);
      }
      if (!settingsController) {
        return c.json(
          { message: "Podium settings controller unavailable" },
          503,
        );
      }
      if (
        ownerNodeId &&
        endpointManager &&
        endpointManager.getLocalNodeInfo().nodeId !== ownerNodeId
      ) {
        return c.json(
          {
            code: "endpoint_modified",
            message: "The target computer changed. Refresh and try again.",
          },
          409,
        );
      }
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
