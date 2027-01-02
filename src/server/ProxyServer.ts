import { ServerType, serve } from "@hono/node-server";
import { OpenAPIHono } from "@hono/zod-openapi";
import { randomBytes, randomUUID } from "crypto";
import type { Context, Next } from "hono";
import { bodyLimit } from "hono/body-limit";
import { compress } from "hono/compress";
import type { Server as HttpServer } from "http";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

import { CopilotConnector, connectorInput } from "../agents/copilotConnector";
import { AgyDriver } from "../agents/drivers/agyDriver";
import { ClaudeDriver } from "../agents/drivers/claudeDriver";
import {
  CLAUDE_HOOK_SECRET_HEADER,
  CLAUDE_PERMISSION_HOOK_PATH,
  getClaudeSettingsPath,
  inspectClaudePermissionHookStatus,
  installClaudePermissionHook,
  uninstallClaudePermissionHook,
  withClaudeSettingsLock,
} from "../agents/drivers/claudeHookConfig";
import { CodexDriver } from "../agents/drivers/codexDriver";
import { CopilotDriver } from "../agents/drivers/copilotDriver";
import {
  isWithinRoot,
  resolveLocalRealpath,
} from "../agents/drivers/cwdValidation";
import { SessionHub } from "../agents/sessionHub";
import { QUEUE_OWNER_HEADER } from "../agents/sessionQueue";
import { AgentControlError, type PodiumSettings } from "../agents/types";
import {
  CONFIG_KEYS,
  DEFAULT_CONFIG,
  readConfiguration,
} from "../utils/config";
import {
  ADMIN_API_KEY_SECRET_KEY,
  ANOTHER_INSTANCE_RUNNING_MESSAGE,
  CLAUDE_HOOK_SECRET_KEY,
  ENDPOINT_API_KEY_SECRET_PREFIX,
  EXA_API_KEY_SECRET_KEY,
  LLM_API_KEY_SECRET_KEY,
  PODIUM_AWAY_MODE_STATE_KEY,
  PODIUM_PUSH_AUTH_STATE_SECRET_PREFIX,
  PODIUM_PUSH_SUB_SECRET_PREFIX,
  PODIUM_VAPID_SECRET_PREFIX,
  PORT_MONITOR_INTERVAL_MS,
} from "../utils/constant";
import { constantTimeEqual } from "../utils/crypto";
import { logger } from "../utils/logger";
import { analyzePortUsage } from "../utils/portUtils";
import {
  EndpointManager,
  type EndpointManagerOptions,
} from "./endpoints/endpointManager";
import {
  type ApiKeyState,
  type ApiKeys,
  SessionTokenStore,
  checkAdminRequest,
  createAdminAuthMiddleware,
  createAnthropicAuthMiddleware,
  createGeminiAuthMiddleware,
  createOpenAIAuthMiddleware,
  readSessionCookie,
} from "./middleware/authMiddleware";
import {
  getIncomingRemoteAddress,
  hasProxyForwardingHeader,
  isDirectLocalRequest,
  isLoopbackRemoteAddress,
  isStrictLoopbackHostHeader,
} from "./middleware/localRequest";
import {
  createCorsMiddleware,
  createOriginGuardMiddleware,
  isSameOrigin,
} from "./middleware/originMiddleware";
import {
  NotificationManager,
  type NotificationManagerOptions,
} from "./notifications/notificationManager";
import { registerAnthropicRoutes } from "./routes/anthropicRoutes";
import { registerAuthRoutes } from "./routes/authRoutes";
import { registerFsRoutes } from "./routes/fsRoutes";
import { registerGeminiRoutes } from "./routes/geminiRoutes";
import { registerInfoRoutes } from "./routes/infoRoutes";
import { registerLmRoutes } from "./routes/lmRoutes";
import { registerOpenaiRoutes } from "./routes/openai/openaiRoutes";
import { registerPodiumRoutes } from "./routes/podiumRoutes";
import { registerStaticRoutes } from "./routes/staticRoutes";
import { registerWorkspaceRoutes } from "./routes/workspaceRoutes";
import { PodiumSessionConfigStore } from "./utils/podiumSessionConfigStore";
import { CodexStandaloneWebSearch } from "./webSearch/codexStandaloneWebSearch";
import { EXA_CODEX_TOOLS, ExaMcpClient } from "./webSearch/exaMcpClient";
import { ExaMcpWebSearchProvider } from "./webSearch/exaMcpWebSearchProvider";

export const HEALTH_PATH = "/health";

const AUTH_EXEMPT_V1_PATHS = [
  "/api/v1/auth/status",
  "/api/v1/auth/session",
  CLAUDE_PERMISSION_HOOK_PATH,
];

const HOOK_MAX_BODY_BYTES = 512 * 1024;
const DEFAULT_AWAY_DISCONNECT_GRACE_MS = 15_000;

export interface ProxyServerOptions {
  /** Override the SessionHub instance (useful in tests). */
  sessionHub?: SessionHub;
  /** Override the built Podium web assets directory (useful in tests). */
  webDistDir?: string;
  /** Override the listen bind address (default `undefined` / all interfaces; use `"127.0.0.1"` in harnesses). */
  hostname?: string;
  /** Override `<codexHome>` resolution (useful in tests and harnesses). */
  getCodexHome?: () => string;
  /** Override `<claudeHome>` resolution (useful in tests). */
  getClaudeHome?: () => string;
  /** Override `<copilotHome>` resolution (useful in tests). */
  getCopilotHome?: () => string;
  /** Override `<agyHome>` resolution (useful in tests). */
  getAgyHome?: () => string;
  /** Override directory containing Podium metadata stores (`podium-queues.json`, `podium-session-configs.json`) in tests. */
  queueHome?: string;
  /** Override open local workspace folders (useful in tests). */
  getWorkspaceFolders?: () => Array<{ name: string; path: string }>;
  /** Override `agent-maestro.allowOutsideWorkspaceAccess` (useful in tests). */
  getAllowOutsideWorkspaceAccess?: () => boolean;
  /** Pair with the test configuration reader to avoid changing VS Code settings. */
  setAllowOutsideWorkspaceAccess?: (enabled: boolean) => Promise<void>;
  /** Override disconnect grace period before releasing external hook prompts (default 15_000ms). */
  awayDisconnectGraceMs?: number;
  /** Override platform for cross-OS hook checks (useful in tests). */
  platform?: NodeJS.Platform;
  /** Override EndpointManager options (timeouts, DNS resolver, idle grace in tests). */
  endpointManagerOptions?: Partial<
    Omit<EndpointManagerOptions, "context" | "getAuthRequired" | "platform">
  >;
  /** Override NotificationManager options (storageDir, loopback push transport, mock sender in tests). */
  notificationManagerOptions?: Partial<
    Omit<
      NotificationManagerOptions,
      "context" | "port" | "endpointManager" | "getApiKeys"
    >
  >;
  /** Override keep-alive interval for Podium SSE streams (useful in tests). */
  podiumSseKeepAliveMs?: number;
  /** Override write-drain stall timeout for Podium SSE streams (useful in tests). */
  podiumSseStallTimeoutMs?: number;
}

function shouldBypassCompression(c: Context): boolean {
  if (c.req.path === "/api/v1/events") {
    return true;
  }
  const streamParam = c.req.query("stream");
  if (streamParam === "1" || streamParam === "true") {
    return true;
  }
  const accept = c.req.header("accept") ?? "";
  return accept.includes("text/event-stream");
}

function createConditionalCompressMiddleware(): (
  c: Context,
  next: Next,
) => Promise<Response | void> {
  const compressMiddleware = compress();
  return async (c: Context, next: Next) => {
    if (shouldBypassCompression(c)) {
      return next();
    }
    return compressMiddleware(c, next);
  };
}

const SECRET_KEYS: Record<keyof ApiKeys, string> = {
  llm: LLM_API_KEY_SECRET_KEY,
  admin: ADMIN_API_KEY_SECRET_KEY,
};

const KEY_LABELS: Record<keyof ApiKeys, string> = {
  llm: "LLM",
  admin: "Admin",
};

function sameKeyState(a: ApiKeyState, b: ApiKeyState): boolean {
  if (a.status === "set" && b.status === "set") {
    return a.value === b.value;
  }
  return a.status === b.status;
}

export class ProxyServer {
  private app: OpenAPIHono;
  private context: vscode.ExtensionContext;
  private isRunning = false;
  private readonly podiumStatusChanged = new vscode.EventEmitter<void>();
  readonly onDidChangePodiumStatus = this.podiumStatusChanged.event;
  private port: number;
  private server?: ServerType;
  private portMonitorInterval?: NodeJS.Timeout;
  private apiKeys: ApiKeys = {
    llm: { status: "unset" },
    admin: { status: "unset" },
  };
  // Bumped per key by every refresh and local set of that key. A refresh
  // publishes only if nothing newer touched the same key while it was
  // reading; the other key is never affected.
  private keyGeneration: Record<keyof ApiKeys, number> = { llm: 0, admin: 0 };
  private pendingRefreshes: Promise<void> = Promise.resolve();
  private readonly codexSearch: CodexStandaloneWebSearch;
  private readonly webSearchProvider: ExaMcpWebSearchProvider;
  private readonly sessionStore = new SessionTokenStore();
  private readonly customSessionHub: boolean;
  private readonly listenHostname?: string;
  private readonly customGetCodexHome?: () => string;
  private readonly customGetClaudeHome?: () => string;
  private readonly customGetCopilotHome?: () => string;
  private readonly customGetAgyHome?: () => string;
  private readonly customQueueHome?: string;
  private readonly customGetWorkspaceFolders?: () => Array<{
    name: string;
    path: string;
  }>;
  private readonly customGetAllowOutsideWorkspaceAccess?: () => boolean;
  private readonly setAllowOutsideWorkspaceAccess?: (
    enabled: boolean,
  ) => Promise<void>;
  private readonly awayDisconnectGraceMs: number;
  private readonly platformOverride?: NodeJS.Platform;
  private readonly podiumSseKeepAliveMs?: number;
  private readonly podiumSseStallTimeoutMs?: number;
  private readonly serverInstanceId = randomUUID();
  private readonly endpointManager: EndpointManager;
  private readonly notificationManager: NotificationManager;
  private readonly clientSseClosers = new Map<() => void, string | undefined>();
  private sessionHub: SessionHub;
  private readonly connector: CopilotConnector;
  private offClientCountChange?: () => void;
  private offPeerResponderCountChange?: () => void;
  private offApprovalResponderChange?: () => void;
  private hubDisposed = false;
  private stopping = false;

  private awayModePreference: boolean;
  private settingsVersion = 0;
  private disconnectEpoch = 0;
  private disconnectGraceTimer?: NodeJS.Timeout;

  private claudeHookSecret: ApiKeyState = { status: "unset" };
  /** Monotonic auth-state generation; incremented ONLY when `claudeHookSecret` actually changes or is rotated/revoked. */
  private claudeHookSecretGeneration = 0;
  /** Sequencing token for async `refreshClaudeHookSecret` reads so stale reads never overwrite newer writes/refreshes. */
  private hookSecretRefreshSeq = 0;
  private pendingHookSecretRefresh: Promise<void> = Promise.resolve();
  private podiumBroadcastPromise: Promise<void> = Promise.resolve();

  constructor(
    port = DEFAULT_CONFIG.proxyServerPort,
    context: vscode.ExtensionContext,
    options: ProxyServerOptions = {},
  ) {
    this.context = context;
    this.port = port;
    this.customSessionHub = options.sessionHub !== undefined;
    this.listenHostname = options.hostname;
    this.customGetCodexHome = options.getCodexHome;
    this.customGetClaudeHome = options.getClaudeHome;
    this.customGetCopilotHome = options.getCopilotHome;
    this.customGetAgyHome = options.getAgyHome;
    this.customQueueHome = options.queueHome;
    this.customGetWorkspaceFolders = options.getWorkspaceFolders;
    this.customGetAllowOutsideWorkspaceAccess =
      options.getAllowOutsideWorkspaceAccess;
    this.setAllowOutsideWorkspaceAccess =
      options.setAllowOutsideWorkspaceAccess ??
      (options.getAllowOutsideWorkspaceAccess
        ? undefined
        : async (enabled) => {
            await vscode.workspace
              .getConfiguration()
              .update(
                CONFIG_KEYS.ALLOW_OUTSIDE_WORKSPACE_ACCESS,
                enabled,
                vscode.ConfigurationTarget.Global,
              );
          });
    this.awayDisconnectGraceMs =
      options.awayDisconnectGraceMs ?? DEFAULT_AWAY_DISCONNECT_GRACE_MS;
    this.platformOverride = options.platform;
    this.podiumSseKeepAliveMs = options.podiumSseKeepAliveMs;
    this.podiumSseStallTimeoutMs = options.podiumSseStallTimeoutMs;
    this.awayModePreference =
      this.context.globalState?.get<boolean>(
        PODIUM_AWAY_MODE_STATE_KEY,
        false,
      ) ?? false;
    this.endpointManager = new EndpointManager({
      context: this.context,
      getAuthRequired: () => this.apiKeys.admin.status === "set",
      getDirectResponderActive: () => this.hasDirectRemoteResponder(),
      platform: this.platformOverride,
      ...(options.endpointManagerOptions ?? {}),
    });
    this.notificationManager = new NotificationManager({
      context: this.context,
      port: this.port,
      endpointManager: this.endpointManager,
      getApiKeys: () => this.apiKeys,
      ...(options.notificationManagerOptions ?? {}),
    });
    this.offApprovalResponderChange =
      this.notificationManager.onApprovalResponderChange(() => {
        this.handleRemoteResponderAvailabilityChanged();
      });
    this.connector = new CopilotConnector(
      () => this.resolveCopilotHome(),
      this.port,
      this.context.secrets,
      path.join(
        this.context.extensionPath ?? "",
        "assets",
        "copilot",
        "extension.mjs",
      ),
    );
    this.sessionHub = options.sessionHub ?? this.createDefaultSessionHub();
    this.bindSessionHubListeners(this.sessionHub);
    const exaMcpClient = new ExaMcpClient({
      getApiKey: () =>
        Promise.resolve(this.context.secrets.get(EXA_API_KEY_SECRET_KEY)),
      tools: EXA_CODEX_TOOLS,
    });
    this.webSearchProvider = new ExaMcpWebSearchProvider({
      client: exaMcpClient,
    });
    this.codexSearch = new CodexStandaloneWebSearch({
      client: exaMcpClient,
    });

    // Initialize OpenAPIHono app with basic middleware
    this.app = new OpenAPIHono();
    this.app.use("*", async (c, next) => {
      logger.debug(`Incoming request: ${c.req.method} ${c.req.url}`);
      await next();
    });

    // Pre-parse guard + streaming body size cap for the internal Claude
    // `PermissionRequest` HTTP hook endpoint. Mounted BEFORE CORS, origin
    // guard, and `/api/v1` routes so preflight `OPTIONS`, browser `Origin`,
    // relayed tunnel headers, and oversized traffic are rejected directly by
    // the hook guard without CORS returning 204 or parsing JSON.
    this.app.use(
      CLAUDE_PERMISSION_HOOK_PATH,
      this.createClaudeHookGuardMiddleware(),
      bodyLimit({
        maxSize: HOOK_MAX_BODY_BYTES,
        onError: (c) =>
          c.json(
            {
              message: `Hook request body exceeds ${HOOK_MAX_BODY_BYTES} bytes`,
            },
            413,
          ),
      }),
    );

    // An extension initiates its own long poll. Browser and peer requests never enter this channel.
    this.app.use(
      "/api/v1/hooks/copilot",
      async (c, next) => {
        if (
          this.stopping ||
          !isDirectLocalRequest(c) ||
          c.req.header("origin") !== undefined
        ) {
          return c.json({ message: "Local connector only" }, 403);
        }
        if (c.req.method !== "POST") {
          return c.json({ message: "Method not allowed" }, 405);
        }
        const epoch = this.connector.epoch;
        if (
          !(await this.connector
            .authenticate(c.req.header("X-Agent-Maestro-Copilot"))
            .catch(() => false))
        ) {
          return c.json({ message: "Unauthorized connector" }, 401);
        }
        c.set("connectorEpoch" as never, epoch as never);
        return next();
      },
      bodyLimit({
        maxSize: 4096,
        onError: (c) => c.json({ message: "Message too large" }, 413),
      }),
      async (c) => {
        const input = connectorInput.safeParse(
          await c.req.json().catch(() => null),
        );
        if (!input.success) {
          return c.json({ message: "Invalid connector event" }, 400);
        }
        try {
          return c.json(
            await this.connector.exchange(
              input.data,
              c.req.raw.signal,
              c.get("connectorEpoch" as never) as CopilotConnector["epoch"],
            ),
          );
        } catch {
          return c.json({ message: "Copilot connection unavailable" }, 409);
        }
      },
    );

    // Origin checks run before compression, auth, and handlers so a rejected
    // browser request never reaches route code.
    const getCorsOrigins = () => readConfiguration().proxyServerCorsOrigins;
    const getApiKeys = () => this.apiKeys;
    this.app.use(
      createOriginGuardMiddleware(getCorsOrigins, [HEALTH_PATH], {
        getApiKeys,
      }),
    );
    this.app.use(createCorsMiddleware(getCorsOrigins));
    this.app.use(createConditionalCompressMiddleware());

    // Port-conflict detection probes this route, so it needs no key.
    // Direct non-forwarded loopback callers also receive the queue-owner header
    // so sibling local processes can distinguish a live owner from a dead PID.
    // Non-browser peer handshakes (`X-AM-Peer-Hop: 1` without `Origin`) also
    // receive a short non-reversible node fingerprint so Private Dev Tunnel URL
    // rotation can verify machine identity before sending a saved Admin API Key.
    this.app.get(HEALTH_PATH, (c) => {
      if (
        isDirectLocalRequest(c) &&
        !hasProxyForwardingHeader(c.req.raw.headers)
      ) {
        c.header(QUEUE_OWNER_HEADER, this.sessionHub.queueOwnerId);
      }
      const isPeerProbe =
        c.req.header("x-am-peer-hop")?.trim() === "1" &&
        c.req.header("origin") === undefined;
      if (isPeerProbe) {
        return c.json({
          name: "Agent Maestro",
          nodeIdHash: this.endpointManager.getLocalNodeIdHash(),
        });
      }
      return c.json({ name: "Agent Maestro" });
    });

    this.app.use("/api/anthropic/*", createAnthropicAuthMiddleware(getApiKeys));
    this.app.use("/api/openai/*", createOpenAIAuthMiddleware(getApiKeys));
    this.app.use("/api/gemini/*", createGeminiAuthMiddleware(getApiKeys));
    this.app.use(
      "/api/v1/*",
      createAdminAuthMiddleware(
        getApiKeys,
        this.sessionStore,
        AUTH_EXEMPT_V1_PATHS,
      ),
    );
    this.app.use(
      "/openapi.json",
      createAdminAuthMiddleware(getApiKeys, this.sessionStore),
    );

    // Register routes under the /api/v1 namespace
    this.app.route("/api/v1", this.getApiV1Routes());

    // Anthropic-compatible messages endpoint
    this.app.route("/api/anthropic", this.getApiAnthropicRoutes());

    // OpenAI-compatible messages endpoint
    this.app.route("/api/openai", this.getApiOpenAiRoutes());

    // Gemini-compatible API endpoint
    this.app.route("/api/gemini", this.getApiGeminiRoutes());

    // GET /openapi.json - OpenAPI specification
    this.app.doc("/openapi.json", this.getOpenApiDocTpl());

    // Built-in Podium web UI (/ -> /podium, /podium/* static SPA)
    const webDistDir =
      options.webDistDir ??
      path.join(this.context.extensionPath ?? process.cwd(), "dist", "web");
    registerStaticRoutes(this.app, { webDistDir });
  }

  private normalizeConfiguredHome(rawPath: string): string {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      return trimmed;
    }
    const platform = this.platformOverride ?? process.platform;
    const pathApi = platform === "win32" ? path.win32 : path.posix;
    return pathApi.resolve(trimmed);
  }

  private resolveClaudeHome(): string {
    if (this.customGetClaudeHome) {
      return this.normalizeConfiguredHome(this.customGetClaudeHome());
    }
    const configured = readConfiguration().claudeHome.trim();
    if (configured) {
      return this.normalizeConfiguredHome(configured);
    }
    return this.normalizeConfiguredHome(
      process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
    );
  }

  private resolveCopilotHome(): string {
    if (this.customGetCopilotHome) {
      return this.normalizeConfiguredHome(this.customGetCopilotHome());
    }
    const configured = readConfiguration().copilotHome.trim();
    if (configured) {
      return this.normalizeConfiguredHome(configured);
    }
    return this.normalizeConfiguredHome(
      process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot"),
    );
  }

  private resolveAgyHome(): string {
    if (this.customGetAgyHome) {
      return this.normalizeConfiguredHome(this.customGetAgyHome());
    }
    const configured = readConfiguration().agyHome.trim();
    if (configured) {
      return this.normalizeConfiguredHome(configured);
    }
    return this.normalizeConfiguredHome(
      path.join(os.homedir(), ".gemini", "antigravity-cli"),
    );
  }

  private createClaudeHookGuardMiddleware(): (
    c: Context,
    next: Next,
  ) => Promise<Response | void> {
    return async (c: Context, next: Next) => {
      if (!isLoopbackRemoteAddress(getIncomingRemoteAddress(c))) {
        logger.warn(
          `Rejected Claude hook request from non-loopback peer: ${getIncomingRemoteAddress(c) ?? "unknown"}`,
        );
        return c.json({ message: "Hook endpoint is loopback-only" }, 403);
      }
      if (hasProxyForwardingHeader(c.req.raw.headers)) {
        logger.warn(
          "Rejected Claude hook request with proxy forwarding headers",
        );
        return c.json(
          { message: "Proxy-forwarded hook requests are forbidden" },
          403,
        );
      }
      if (!isStrictLoopbackHostHeader(c.req.header("host"))) {
        logger.warn(
          `Rejected Claude hook request with non-loopback Host: ${c.req.header("host") ?? "missing"}`,
        );
        return c.json({ message: "Hook Host must be loopback" }, 403);
      }
      if (c.req.header("origin") !== undefined) {
        logger.warn(
          "Rejected Claude hook request carrying browser Origin header",
        );
        return c.json(
          { message: "Browser requests to hook endpoint are forbidden" },
          403,
        );
      }
      if (c.req.method !== "POST") {
        c.header("Allow", "POST");
        return c.json({ message: "Method Not Allowed" }, 405);
      }

      if (this.claudeHookSecret.status === "locked") {
        return c.json(
          { message: "Claude hook secret is locked in SecretStorage" },
          503,
        );
      }
      const providedSecret = c.req.header(CLAUDE_HOOK_SECRET_HEADER);
      if (
        this.claudeHookSecret.status !== "set" ||
        !providedSecret ||
        !constantTimeEqual(providedSecret, this.claudeHookSecret.value)
      ) {
        return c.json(
          { message: "Invalid or missing Claude hook secret" },
          401,
        );
      }

      c.set(
        "claudeHookSecretGeneration" as never,
        this.claudeHookSecretGeneration as never,
      );
      return next();
    };
  }

  /**
   * Direct responders attached to THIS host (interactive browser tabs or
   * verified approval push subscriptions). Strictly excludes peer hubs so
   * reciprocal A <-> B pairings can never form a responder keep-alive loop.
   */
  private hasDirectRemoteResponder(): boolean {
    return (
      this.sessionHub.interactiveGlobalClientCount > 0 ||
      this.notificationManager.hasActiveApprovalPushSubscriber()
    );
  }

  /**
   * Effective responders capable of approving external Claude prompts on THIS
   * host: direct responders OR a connected 1-hop peer Primary signalling a
   * live direct responder.
   */
  private hasEffectiveRemoteResponder(): boolean {
    return (
      this.hasDirectRemoteResponder() ||
      this.sessionHub.peerResponderClientCount > 0
    );
  }

  private isAwayModeEffective(): boolean {
    return (
      !this.stopping &&
      this.awayModePreference &&
      this.hasEffectiveRemoteResponder()
    );
  }

  private handleRemoteResponderAvailabilityChanged(): void {
    if (this.stopping) {
      return;
    }
    this.endpointManager.setDirectResponderActive(
      this.hasDirectRemoteResponder(),
    );
    if (this.hasEffectiveRemoteResponder()) {
      this.disconnectEpoch++;
      this.clearDisconnectGraceTimer();
    } else {
      this.scheduleDisconnectGraceRelease();
    }
    this.settingsVersion++;
    void this.broadcastCurrentPodiumState();
  }

  private getClaudeDriver(): ClaudeDriver | undefined {
    const driver = this.sessionHub.getDriver("claude");
    return driver instanceof ClaudeDriver ? driver : undefined;
  }

  private bindSessionHubListeners(hub: SessionHub): void {
    this.offClientCountChange?.();
    this.offClientCountChange = hub.onInteractiveGlobalClientCountChange(() => {
      if (this.stopping || hub !== this.sessionHub) {
        return;
      }
      this.handleRemoteResponderAvailabilityChanged();
    });
    this.offPeerResponderCountChange?.();
    this.offPeerResponderCountChange = hub.onPeerResponderCountChange(() => {
      if (this.stopping || hub !== this.sessionHub) {
        return;
      }
      this.handleRemoteResponderAvailabilityChanged();
    });
  }

  private checkFederationAccess(c: Context): boolean {
    if (this.apiKeys.admin.status === "set") {
      // Request has already passed createAdminAuthMiddleware.
      return true;
    }
    if (
      this.apiKeys.admin.status !== "unset" ||
      this.apiKeys.llm.status === "locked"
    ) {
      return false;
    }
    return isDirectLocalRequest(c);
  }

  private registerClientSseCloser(
    c: Context,
    close: () => void,
  ): (() => void) | undefined {
    // Session lookup and peer setup may have awaited a key rotation or logout.
    if (!checkAdminRequest(c, this.apiKeys, this.sessionStore).ok) {
      return;
    }
    // Logout closes streams carrying this browser cookie. Header-only clients
    // have no browser session and are disconnected when Admin keys change.
    const token =
      this.apiKeys.admin.status === "set"
        ? readSessionCookie((name) => c.req.header(name))
        : undefined;
    this.clientSseClosers.set(close, token);
    return () => {
      this.clientSseClosers.delete(close);
    };
  }

  private closeClientSseStreams(token?: string): void {
    for (const [close, owner] of this.clientSseClosers) {
      if (token !== undefined && owner !== token) {
        continue;
      }
      this.clientSseClosers.delete(close);
      try {
        close();
      } catch {
        // Ignore SSE teardown errors.
      }
    }
  }

  getEndpointManager(): EndpointManager {
    return this.endpointManager;
  }

  getNotificationManager(): NotificationManager {
    return this.notificationManager;
  }

  async clearPushSubscriptions(options?: {
    resetCorruptVapid?: boolean;
  }): Promise<{ deletedCount: number; warning?: string }> {
    if (!this.isRunning) {
      throw new Error(
        `This VS Code window is no longer serving Agent Maestro on port ${this.port}`,
      );
    }
    return this.notificationManager.clearAllSubscriptions({
      ...options,
      requireStartedOwnership: true,
    });
  }

  async regeneratePodiumNodeId(): Promise<string> {
    return this.endpointManager.regenerateNodeId();
  }

  private clearDisconnectGraceTimer(): void {
    if (this.disconnectGraceTimer) {
      clearTimeout(this.disconnectGraceTimer);
      this.disconnectGraceTimer = undefined;
    }
  }

  private scheduleDisconnectGraceRelease(): void {
    this.clearDisconnectGraceTimer();
    if (this.stopping) {
      return;
    }
    const claudeDriver = this.getClaudeDriver();
    if (!claudeDriver?.hasPendingInteractions()) {
      return;
    }
    const epoch = ++this.disconnectEpoch;
    const release = () => {
      this.disconnectGraceTimer = undefined;
      if (
        this.stopping ||
        epoch !== this.disconnectEpoch ||
        this.hasEffectiveRemoteResponder()
      ) {
        return;
      }
      this.getClaudeDriver()?.releasePendingHookInteractions({
        outcome: "expired",
      });
    };

    if (this.awayDisconnectGraceMs <= 0) {
      release();
      return;
    }

    this.disconnectGraceTimer = setTimeout(release, this.awayDisconnectGraceMs);
    this.disconnectGraceTimer.unref();
  }

  private broadcastCurrentPodiumState(): Promise<void> {
    if (this.stopping) {
      return Promise.resolve();
    }
    const targetVersion = this.settingsVersion;
    const run = async () => {
      if (this.stopping || targetVersion !== this.settingsVersion) {
        return;
      }
      try {
        const settings = await this.getPodiumSettings();
        // Discard stale disk inspection if a newer mutation bumped settingsVersion
        // while `inspectClaudePermissionHookStatus` was in flight.
        if (!this.stopping && settings.version === this.settingsVersion) {
          this.sessionHub.broadcastPodiumState(settings);
        }
      } catch (error) {
        logger.debug("Failed to broadcast podium_state:", error);
      }
    };
    this.podiumBroadcastPromise = this.podiumBroadcastPromise
      .then(run, run)
      .catch(() => undefined);
    return this.podiumBroadcastPromise;
  }

  private publishPodiumSettingsSnapshot(settings: PodiumSettings): void {
    const run = () => {
      if (!this.stopping && settings.version === this.settingsVersion) {
        this.sessionHub.broadcastPodiumState(settings);
      }
    };
    this.podiumBroadcastPromise = this.podiumBroadcastPromise
      .then(run, run)
      .catch(() => undefined);
  }

  async getPodiumSettings(): Promise<PodiumSettings> {
    // Capture in-memory state (`version`, `awayMode`, `activeClients`)
    // consistently BEFORE disk I/O so a slow inspection of an older
    // `settings.json` can never be stamped with a newer `settingsVersion` or
    // emit a torn snapshot.
    const version = this.settingsVersion;
    const awayMode = this.awayModePreference;
    const activeClients = this.sessionHub.interactiveGlobalClientCount;
    const pushResponderActive =
      this.notificationManager.hasActiveApprovalPushSubscriber();
    const peerResponderActive = this.sessionHub.peerResponderClientCount > 0;
    const hasRemoteResponder =
      activeClients > 0 || pushResponderActive || peerResponderActive;
    const stoppingAtStart = this.stopping;
    const claudeHook = await inspectClaudePermissionHookStatus({
      claudeHome: this.resolveClaudeHome(),
      port: this.port,
      secretState: this.claudeHookSecret,
      platform: this.platformOverride,
    });
    return {
      serverInstanceId: this.serverInstanceId,
      version,
      awayMode,
      awayModeEffective: !stoppingAtStart && awayMode && hasRemoteResponder,
      activeClients,
      ...(pushResponderActive ? { pushResponderActive: true } : {}),
      ...(peerResponderActive ? { peerResponderActive: true } : {}),
      claudeHook,
    };
  }

  async setAwayMode(awayMode: boolean): Promise<PodiumSettings> {
    const nextAwayMode = Boolean(awayMode);
    this.awayModePreference = nextAwayMode;
    // Per spec §1, release all pending external hook prompts synchronously when
    // toggling Away Mode OFF so no approval can sneak through while awaiting
    // `globalState.update(...)` (and even if persistence fails).
    if (!nextAwayMode) {
      this.clearDisconnectGraceTimer();
      this.getClaudeDriver()?.releasePendingHookInteractions({
        outcome: "expired",
      });
    }
    this.settingsVersion++;
    try {
      await this.context.globalState?.update(
        PODIUM_AWAY_MODE_STATE_KEY,
        nextAwayMode,
      );
    } catch (error) {
      // Broadcast the already-applied in-memory toggle (and release) even if
      // persistence failed, then surface the error to the caller.
      void this.broadcastCurrentPodiumState();
      throw error;
    }
    const settings = await this.getPodiumSettings();
    this.publishPodiumSettingsSnapshot(settings);
    return settings;
  }

  async installClaudeHook(options?: {
    allowPortRepair?: boolean;
  }): Promise<PodiumSettings> {
    const secrets = this.context.secrets;
    if (!secrets) {
      throw new AgentControlError(
        "runtime_unavailable",
        "VS Code SecretStorage is unavailable",
      );
    }

    const claudeHome = this.resolveClaudeHome();
    const settingsPath = getClaudeSettingsPath(claudeHome);
    let mutatedSecret = false;

    try {
      await withClaudeSettingsLock(settingsPath, async () => {
        const status = await inspectClaudePermissionHookStatus({
          claudeHome,
          port: this.port,
          secretState: this.claudeHookSecret,
          platform: this.platformOverride,
        });
        if (
          status.state === "unsupported" ||
          status.state === "invalid_settings"
        ) {
          throw new AgentControlError(
            "unsupported",
            status.warning ?? "Claude settings cannot be modified",
          );
        }
        // Prevent silently hijacking a hook that points to another Agent Maestro
        // port (including when `secret_locked` masks `port_mismatch`) unless the
        // caller explicitly confirmed port repair.
        const hasPortConflict =
          status.state === "port_mismatch" ||
          (Boolean(status.configuredUrl) &&
            status.configuredUrl !== status.expectedUrl);
        if (hasPortConflict && options?.allowPortRepair !== true) {
          throw new AgentControlError(
            "port_mismatch",
            `Claude hook points to ${status.configuredUrl ?? "another port"} instead of ${status.expectedUrl}. Confirm Repair Hook to update it.`,
          );
        }

        // Reuse the current stored secret only when already cleanly installed;
        // always generate/rotate on fresh install or repair (port/secret mismatch).
        const shouldRotate =
          status.state !== "installed" ||
          this.claudeHookSecret.status !== "set";
        const secret = shouldRotate
          ? randomBytes(32).toString("base64url")
          : (this.claudeHookSecret as { status: "set"; value: string }).value;

        const previousSecret = this.claudeHookSecret;

        // Only write to SecretStorage when actually rotating/creating a secret
        // (avoids spurious `onDidChange` self-echoes on idempotent installs).
        if (shouldRotate) {
          try {
            await secrets.store(CLAUDE_HOOK_SECRET_KEY, secret);
          } catch (error) {
            logger.error("Failed to store Claude hook secret:", error);
            throw new AgentControlError(
              "runtime_unavailable",
              "Could not save hook secret to VS Code SecretStorage",
            );
          }
          // Invalidate any in-flight `refreshClaudeHookSecret` read so it cannot
          // overwrite our rotated secret, then write settings.json.
          this.hookSecretRefreshSeq++;
          this.claudeHookSecretGeneration++;
          this.claudeHookSecret = { status: "set", value: secret };
          mutatedSecret = true;
          this.getClaudeDriver()?.releasePendingHookInteractions({
            outcome: "expired",
            olderThanGeneration: this.claudeHookSecretGeneration,
          });
        }

        try {
          await installClaudePermissionHook({
            claudeHome,
            port: this.port,
            secret,
            platform: this.platformOverride,
            lockAlreadyHeld: true,
          });
        } catch (writeError) {
          // Best-effort rollback of SecretStorage + in-memory secret if writing
          // settings.json failed after a rotation so state stays coherent.
          if (shouldRotate) {
            try {
              if (previousSecret.status === "set") {
                await secrets.store(
                  CLAUDE_HOOK_SECRET_KEY,
                  previousSecret.value,
                );
                this.claudeHookSecretGeneration++;
                this.claudeHookSecret = previousSecret;
              } else if (previousSecret.status === "unset") {
                await secrets.delete(CLAUDE_HOOK_SECRET_KEY);
                this.claudeHookSecretGeneration++;
                this.claudeHookSecret = { status: "unset" };
              }
            } catch (rollbackError) {
              logger.warn(
                "Failed to roll back Claude hook secret after settings.json write failure:",
                rollbackError,
              );
            } finally {
              // Bump AFTER awaiting rollback storage I/O so any `onDidChange`
              // fired during rollback cannot re-populate the aborted secret.
              this.hookSecretRefreshSeq++;
            }
          }
          throw writeError;
        }
      });
    } catch (error) {
      if (mutatedSecret) {
        this.settingsVersion++;
        void this.broadcastCurrentPodiumState();
      }
      throw error;
    }

    this.settingsVersion++;
    const settings = await this.getPodiumSettings();
    this.publishPodiumSettingsSnapshot(settings);
    return settings;
  }

  async uninstallClaudeHook(): Promise<PodiumSettings> {
    const claudeHome = this.resolveClaudeHome();
    const settingsPath = getClaudeSettingsPath(claudeHome);
    let mutatedState = false;

    try {
      await withClaudeSettingsLock(settingsPath, async () => {
        await uninstallClaudePermissionHook({
          claudeHome,
          platform: this.platformOverride,
          lockAlreadyHeld: true,
        });

        this.hookSecretRefreshSeq++;
        this.claudeHookSecretGeneration++;
        this.claudeHookSecret = { status: "unset" };
        this.awayModePreference = false;
        this.clearDisconnectGraceTimer();
        mutatedState = true;
        this.getClaudeDriver()?.releasePendingHookInteractions({
          outcome: "expired",
        });
        let globalStateError: unknown;
        try {
          await this.context.globalState?.update(
            PODIUM_AWAY_MODE_STATE_KEY,
            false,
          );
        } catch (error) {
          logger.error(
            "Failed to persist Away Mode OFF during hook uninstall:",
            error,
          );
          globalStateError = error;
        }

        // Always delete the hook secret from SecretStorage even if persisting
        // `awayModePreference = false` failed, so a subsequent restart can never
        // restore the revoked secret.
        if (this.context.secrets) {
          try {
            await this.context.secrets.delete(CLAUDE_HOOK_SECRET_KEY);
          } catch (error) {
            logger.error("Failed to delete Claude hook secret:", error);
            throw new AgentControlError(
              "runtime_unavailable",
              "Hook removed from settings.json, but failed to delete secret from SecretStorage",
            );
          } finally {
            // Bump AFTER awaiting delete so any `onDidChange` fired before or
            // during delete (including on delete failure) cannot repopulate the
            // cleared in-memory secret.
            this.hookSecretRefreshSeq++;
          }
        }

        if (globalStateError) {
          throw globalStateError;
        }
      });
    } catch (error) {
      // Per spec §1, if settings.json removal succeeded and in-memory state was
      // cleared/reset before SecretStorage.delete failed, still bump version and
      // broadcast podium_state so connected tabs reflect Away Mode OFF + removal.
      if (mutatedState) {
        this.settingsVersion++;
        void this.broadcastCurrentPodiumState();
      }
      throw error;
    }

    this.settingsVersion++;
    const settings = await this.getPodiumSettings();
    this.publishPodiumSettingsSnapshot(settings);
    return settings;
  }

  /**
   * Restores any previously stored Claude hook secret from SecretStorage.
   * Never creates a secret and never modifies `settings.json`.
   */
  restoreClaudeHookSecret(): Promise<void> {
    return this.refreshClaudeHookSecret();
  }

  refreshClaudeHookSecret(): Promise<void> {
    if (!this.context.secrets) {
      return Promise.resolve();
    }
    const seq = ++this.hookSecretRefreshSeq;
    const run = this.readStoredClaudeHookSecret().then((state) => {
      if (seq !== this.hookSecretRefreshSeq) {
        return;
      }
      const changed = !sameKeyState(this.claudeHookSecret, state);
      this.claudeHookSecret = state;
      if (changed) {
        this.claudeHookSecretGeneration++;
        this.getClaudeDriver()?.releasePendingHookInteractions({
          outcome: "expired",
          olderThanGeneration: this.claudeHookSecretGeneration,
        });
        this.settingsVersion++;
        void this.broadcastCurrentPodiumState();
      }
    });
    this.pendingHookSecretRefresh = Promise.all([
      this.pendingHookSecretRefresh,
      run,
    ]).then(() => undefined);
    return this.waitForPendingHookSecretRefresh();
  }

  private async waitForPendingHookSecretRefresh(): Promise<void> {
    let current: Promise<void>;
    do {
      current = this.pendingHookSecretRefresh;
      await current;
    } while (current !== this.pendingHookSecretRefresh);
  }

  private async readStoredClaudeHookSecret(): Promise<ApiKeyState> {
    try {
      const stored = (
        await this.context.secrets.get(CLAUDE_HOOK_SECRET_KEY)
      )?.trim();
      return stored ? { status: "set", value: stored } : { status: "unset" };
    } catch (error) {
      logger.error(
        "Failed to restore Claude hook secret from secret storage:",
        error,
      );
      return { status: "locked" };
    }
  }

  /** Test/internal accessor for the current Claude hook secret state. */
  getClaudeHookSecretState(): ApiKeyState {
    return this.claudeHookSecret;
  }

  /** Test/internal mutator for setting Claude hook secret in unit tests. */
  setClaudeHookSecretForTest(state: ApiKeyState): void {
    this.hookSecretRefreshSeq++;
    this.claudeHookSecretGeneration++;
    this.claudeHookSecret = state;
    this.getClaudeDriver()?.releasePendingHookInteractions({
      outcome: "expired",
      olderThanGeneration: this.claudeHookSecretGeneration,
    });
  }

  private resolveCodexHome(): string {
    if (this.customGetCodexHome) {
      return this.normalizeConfiguredHome(this.customGetCodexHome());
    }
    const configured = readConfiguration().codexHome.trim();
    if (configured) {
      return this.normalizeConfiguredHome(configured);
    }
    return this.normalizeConfiguredHome(
      process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
    );
  }

  private getOpenLocalWorkspaceFolders(): Array<{
    name: string;
    path: string;
  }> {
    if (this.customGetWorkspaceFolders) {
      return this.customGetWorkspaceFolders();
    }
    // Strictly filter to `file://` folders so virtual workspaces (vscode-vfs://,
    // memfs://, github://) never masquerade as local host directories.
    return (vscode.workspace.workspaceFolders ?? [])
      .filter((folder) => folder.uri.scheme === "file")
      .map((folder) => ({
        name: folder.name,
        path: folder.uri.fsPath,
      }));
  }

  private getAllowOutsideWorkspaceAccess(): boolean {
    if (this.customGetAllowOutsideWorkspaceAccess) {
      return this.customGetAllowOutsideWorkspaceAccess();
    }
    return readConfiguration().allowOutsideWorkspaceAccess;
  }

  private async isTrustedLocalWorkspacePath(
    canonicalCwd: string,
  ): Promise<boolean> {
    if (!vscode.workspace.isTrusted) {
      return false;
    }
    const folders = this.getOpenLocalWorkspaceFolders();
    const platform = this.platformOverride ?? process.platform;
    for (const folder of folders) {
      try {
        const canonicalFolder = await resolveLocalRealpath(folder.path, {
          platform,
        });
        if (await isWithinRoot(canonicalFolder, canonicalCwd, { platform })) {
          return true;
        }
      } catch {
        // Skip invalid/unavailable workspace folder.
      }
    }
    return false;
  }

  private createDefaultSessionHub(): SessionHub {
    const hub = new SessionHub(
      [
        new CodexDriver({
          getCodexHome: () => this.resolveCodexHome(),
          platform: this.platformOverride,
        }),
        new ClaudeDriver({
          getClaudeHome: () => this.resolveClaudeHome(),
          platform: this.platformOverride,
          isAwayModeActive: () => this.isAwayModeEffective(),
          getHookSecretGeneration: () => this.claudeHookSecretGeneration,
          isTrustedWorkspacePath: (canonicalCwd) =>
            this.isTrustedLocalWorkspacePath(canonicalCwd),
        }),
        new CopilotDriver({
          connector: this.connector,
          getCopilotHome: () => this.resolveCopilotHome(),
          platform: this.platformOverride,
        }),
        new AgyDriver({
          getAgyHome: () => this.resolveAgyHome(),
          platform: this.platformOverride,
          sessionConfigStore: new PodiumSessionConfigStore(
            this.customQueueHome ?? os.homedir(),
          ),
        }),
      ],
      this.customQueueHome ? { queueHome: this.customQueueHome } : undefined,
    );
    return hub;
  }

  /**
   * Strong host-config / host-account capability gate: requires a local Admin
   * API Key to be set and validated on the request, plus same-origin (for
   * browser requests with `Origin`, supporting configured LAN/Tailscale
   * origins and Dev Tunnel rewritten origins) or non-cookie bearer auth.
   */
  private canMutateHostConfig(c: Context): boolean {
    if (
      this.stopping ||
      this.apiKeys.admin.status !== "set" ||
      !checkAdminRequest(c, this.apiKeys, this.sessionStore).ok
    ) {
      return false;
    }
    const origin = c.req.header("origin");
    return origin !== undefined
      ? isSameOrigin(origin, c, readConfiguration().proxyServerCorsOrigins)
      : !c.req.header("cookie");
  }

  private canManageLocalCopilotConnector(c: Context): boolean {
    if (this.stopping) {
      return false;
    }
    if (this.canMutateHostConfig(c)) {
      return true;
    }
    // Preserve keyless direct localhost browser compatibility when no Admin key is set.
    const origin = c.req.header("origin");
    return (
      this.apiKeys.admin.status === "unset" &&
      isDirectLocalRequest(c) &&
      origin !== undefined &&
      isSameOrigin(origin, c, readConfiguration().proxyServerCorsOrigins)
    );
  }

  private getApiV1Routes(): OpenAPIHono {
    const routes = new OpenAPIHono();

    registerAuthRoutes(routes, {
      getApiKeys: () => this.apiKeys,
      sessionStore: this.sessionStore,
      onLogout: (token) => this.closeClientSseStreams(token),
    });
    registerPodiumRoutes(routes, {
      getHub: () => this.sessionHub,
      endpointManager: this.endpointManager,
      notificationManager: this.notificationManager,
      checkFederationAccess: (c) => this.checkFederationAccess(c),
      canSetWorkspaceAccess: (c) => this.canMutateHostConfig(c),
      canMutateHostConfig: (c) => this.canMutateHostConfig(c),
      canManageLocalCopilotConnector: (c) =>
        this.canManageLocalCopilotConnector(c),
      configureCopilotConnector: (action) => this.connector.configure(action),
      defaultPort: this.port,
      setAllowOutsideWorkspaceAccess: this.setAllowOutsideWorkspaceAccess,
      canUseExternalReplies: (c) =>
        this.checkFederationAccess(c) &&
        (!c.req.header("x-am-peer-hop") || this.apiKeys.admin.status === "set"),
      registerClientSseCloser: (c, close) =>
        this.registerClientSseCloser(c, close),
      keepAliveMs: this.podiumSseKeepAliveMs,
      sseStallTimeoutMs: this.podiumSseStallTimeoutMs,
      getWorkspaceFolders: () => this.getOpenLocalWorkspaceFolders(),
      getAllowOutsideWorkspaceAccess: () =>
        this.getAllowOutsideWorkspaceAccess(),
      getCodexHome: () => this.resolveCodexHome(),
      getAgentHomes: () => [
        this.resolveCodexHome(),
        this.resolveClaudeHome(),
        this.resolveCopilotHome(),
        this.resolveAgyHome(),
      ],
      platform: this.platformOverride,
      settingsController: {
        getPodiumSettings: () => this.getPodiumSettings(),
        setAwayMode: (awayMode) => this.setAwayMode(awayMode),
        installClaudeHook: (opts) => this.installClaudeHook(opts),
        uninstallClaudeHook: () => this.uninstallClaudeHook(),
      },
    });
    registerInfoRoutes(routes);
    registerLmRoutes(routes);
    registerWorkspaceRoutes(routes, {
      getAllowOutsideWorkspaceAccess: () =>
        this.getAllowOutsideWorkspaceAccess(),
    });
    registerFsRoutes(routes);

    return routes;
  }

  private getApiAnthropicRoutes(): OpenAPIHono {
    const routes = new OpenAPIHono();
    registerAnthropicRoutes(routes, {
      webSearchProvider: this.webSearchProvider,
    });
    return routes;
  }

  private getApiOpenAiRoutes(): OpenAPIHono {
    const routes = new OpenAPIHono();
    registerOpenaiRoutes(routes, {
      codexSearch: this.codexSearch,
      webSearchProvider: this.webSearchProvider,
    });
    return routes;
  }

  private getApiGeminiRoutes(): OpenAPIHono {
    const routes = new OpenAPIHono();
    registerGeminiRoutes(routes);
    return routes;
  }

  private getOpenApiDocTpl() {
    return {
      openapi: "3.0.0",
      info: {
        title: "Agent Maestro API",
        description:
          "Anthropic-, OpenAI-, and Gemini-compatible model APIs backed by VS Code language models, plus control routes for files, workspace, and model discovery",
        version: "1.0.0",
      },
      servers: [
        {
          url: `http://0.0.0.0:${this.port}`,
          description: "Development server",
        },
      ],
      tags: [
        {
          name: "FileSystem",
          description: "File system operations",
        },
        {
          name: "System",
          description: "System information and status",
        },
        {
          name: "Workspace",
          description: "Workspace management and editor operations",
        },
        {
          name: "Language Models",
          description: "VSCode language model operations",
        },
        {
          name: "Anthropic API",
          description:
            "Anthropic-compatible API endpoints using VSCode Language Models",
        },
        {
          name: "OpenAI API",
          description:
            "OpenAI-compatible API endpoints using VSCode Language Models",
        },
        {
          name: "Codex Compatibility",
          description:
            "Experimental, versioned compatibility endpoints for Codex clients",
        },
        {
          name: "Google Gemini API",
          description:
            "Gemini-compatible API endpoints using VSCode Language Models",
        },
        {
          name: "Podium",
          description:
            "Remote live-watch web UI sessions, agents, and browser auth",
        },
        {
          name: "Documentation",
          description: "API documentation",
        },
      ],
    };
  }

  async start(): Promise<{ started: boolean; reason: string; port?: number }> {
    if (this.isRunning) {
      return { started: false, reason: "Proxy server is already running" };
    }
    this.stopping = false;
    if (this.hubDisposed) {
      if (!this.customSessionHub) {
        this.sessionHub = this.createDefaultSessionHub();
        this.bindSessionHubListeners(this.sessionHub);
        this.hubDisposed = false;
      } else {
        throw new Error(
          "Cannot restart ProxyServer with a disposed custom sessionHub",
        );
      }
    }

    // Analyze the current port usage
    const analysis = await analyzePortUsage(this.port, this.listenHostname);
    logger.debug(`Port analysis for ${this.port}:`, analysis);

    switch (analysis.action) {
      // Confirmed bind before starting background push watchers & loading per-port disk state.
      case "use":
        // Port is available, proceed normally
        try {
          let boundResolve: (() => void) | undefined;
          let boundReject: ((err: Error) => void) | undefined;
          const boundPromise = new Promise<void>((resolve, reject) => {
            boundResolve = resolve;
            boundReject = reject;
          });
          const onBindError = (err: unknown) => {
            boundReject?.(err instanceof Error ? err : new Error(String(err)));
          };
          const server = serve(
            {
              fetch: this.app.fetch,
              port: this.port,
              ...(this.listenHostname ? { hostname: this.listenHostname } : {}),
            },
            () => {
              server.off("error", onBindError);
              boundResolve?.();
            },
          );
          server.once("error", onBindError);
          await boundPromise;
          this.endpointManager.resume();
          this.server = server;
          this.isRunning = true;
          this.podiumStatusChanged.fire();
          void this.sessionHub.armQueueManager(this.port).catch((err) => {
            logger.warn("Failed to arm Podium session queue manager:", err);
          });
          void this.notificationManager.start(this.sessionHub).catch((err) => {
            logger.warn(
              "Failed to initialize Podium notification manager:",
              err,
            );
          });
          const displayHost = this.listenHostname ?? "0.0.0.0";
          logger.info(`Server started on http://${displayHost}:${this.port}`);
          logger.info(
            `API documentation: http://${displayHost}:${this.port}/openapi.json`,
          );
          return {
            started: true,
            reason: "Server started successfully",
            port: this.port,
          };
        } catch (error) {
          logger.error("Failed to start server:", error);
          throw error;
        }

      case "skip":
        // Another instance of our server is already running, start monitoring
        logger.info(
          `${analysis.message}. API available at http://0.0.0.0:${this.port}/openapi.json`,
        );
        if (analysis.legacy) {
          this.warnLegacyInstance();
        }
        // Start monitoring for when the port becomes available
        this.startPortMonitoring();
        return {
          started: false,
          reason: ANOTHER_INSTANCE_RUNNING_MESSAGE,
          port: this.port,
        };

      case "findAlternative":
        // Port is occupied by another application
        logger.error(`Port ${this.port} is in use by another application`);
        throw new Error(
          `Port ${this.port} is already in use by another application. Please configure a different port in settings.`,
        );

      default:
        throw new Error(`Unknown port analysis action: ${analysis.action}`);
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.disconnectEpoch++;
    this.clearDisconnectGraceTimer();
    this.offClientCountChange?.();
    this.offClientCountChange = undefined;
    this.offPeerResponderCountChange?.();
    this.offPeerResponderCountChange = undefined;

    // Stop port monitoring if active
    this.stopPortMonitoring();
    this.notificationManager.stop();
    this.closeClientSseStreams();
    const pendingEndpoints = this.endpointManager.stop();
    this.connector.reset();
    // Disarm the Host-side queue synchronously before disposing drivers so
    // tearing down child processes never starts draining another queued turn.
    this.sessionHub.disarmQueueManager();
    this.sessionHub.dispose();
    this.hubDisposed = true;

    // The next port owner must read a settled snapshot of pairings, queue state, driver persistence, and notification settings.
    await Promise.all([
      pendingEndpoints,
      this.notificationManager.waitForIdleMutations(),
      this.sessionHub.waitForIdleQueueMutations(),
      this.sessionHub.waitForIdleDriverPersistence(),
    ]);

    if (!this.isRunning) {
      logger.warn("Server is not running");
      return;
    }

    try {
      const server = this.server;
      this.server = undefined;
      this.isRunning = false;
      this.podiumStatusChanged.fire();
      if (server) {
        // Close idle keep-alive sockets immediately; if open streams do not
        // close within a short grace window, force-close remaining sockets so
        // shutdown/restart never hangs on wedged connections.
        const httpServer = server as HttpServer;
        httpServer.closeIdleConnections?.();
        await new Promise<void>((resolve) => {
          const forceTimer = setTimeout(() => {
            httpServer.closeAllConnections?.();
          }, 1_000);
          forceTimer.unref?.();
          server.close(() => {
            clearTimeout(forceTimer);
            resolve();
          });
        });
      }
      logger.info("Server stopped");
    } catch (error) {
      logger.error("Failed to stop server:", error);
      throw error;
    }
  }

  async restart(): Promise<{
    started: boolean;
    reason: string;
    port?: number;
  }> {
    logger.info("Restarting server...");
    await this.stop();
    return await this.start();
  }

  getStatus(): { isRunning: boolean; port: number; url: string } {
    return {
      isRunning: this.isRunning,
      port: this.port,
      url: `http://0.0.0.0:${this.port}`,
    };
  }

  getOpenApiUrl(): string {
    return `http://0.0.0.0:${this.port}/openapi.json`;
  }

  /**
   * The instance serving the port predates the Admin API Key, so keys set in
   * this window do not protect it. Not awaited: activation must not block.
   */
  private warnLegacyInstance(): void {
    const message = `Port ${this.port} is served by an older Agent Maestro in another window. It does not support the Admin API Key, so its /api/v1 routes stay unauthenticated. Reload or close that window before relying on API key protection.`;
    logger.warn(message);
    void vscode.window.showWarningMessage(message);
  }

  private startPortMonitoring() {
    if (this.portMonitorInterval) {
      return; // Monitoring is already active
    }

    logger.info(
      `Starting proxy server port monitoring for port ${this.port}...`,
    );

    this.portMonitorInterval = setInterval(async () => {
      try {
        const analysis = await analyzePortUsage(this.port, this.listenHostname);
        logger.debug(
          `Proxy server port monitoring check for ${this.port}:`,
          analysis,
        );

        if (analysis.action !== "use") {
          return; // Port is still not available
        }

        logger.info(
          `Port ${this.port} is now available, starting proxy server...`,
        );
        this.stopPortMonitoring();

        try {
          await this.start();
        } catch (error) {
          logger.error("Failed to start proxy server after monitoring:", error);
        }
      } catch (error) {
        logger.error("Error during proxy server port monitoring:", error);
      }
    }, PORT_MONITOR_INTERVAL_MS);
  }

  private stopPortMonitoring() {
    if (this.portMonitorInterval) {
      clearInterval(this.portMonitorInterval);
      this.portMonitorInterval = undefined;
    }
  }

  setLlmApiKey(key: string | null): void {
    this.setApiKey("llm", key);
  }

  setAdminApiKey(key: string | null): void {
    this.setApiKey("admin", key);
  }

  getApiKeys(): ApiKeys {
    return this.apiKeys;
  }

  getLlmApiKey(): string | null {
    return this.apiKeys.llm.status === "set" ? this.apiKeys.llm.value : null;
  }

  private setApiKey(kind: keyof ApiKeys, key: string | null): void {
    const trimmed = key?.trim();
    const state: ApiKeyState = trimmed
      ? { status: "set", value: trimmed }
      : { status: "unset" };
    this.keyGeneration[kind]++;
    this.updateApiKeys({ ...this.apiKeys, [kind]: state });
  }

  private updateApiKeys(
    next: ApiKeys,
    options?: { isInitialRestore?: boolean },
  ): void {
    const prev = this.apiKeys;
    const changed = (Object.keys(next) as (keyof ApiKeys)[]).filter(
      (kind) => !sameKeyState(prev[kind], next[kind]),
    );
    this.apiKeys = next;
    // SecretStorage can notify listeners before the asynchronous refresh finishes.
    if (prev.admin.status !== next.admin.status) {
      this.podiumStatusChanged.fire();
    }
    if (changed.length === 0) {
      return;
    }
    let shouldCloseSse = false;
    let adminChanged = false;
    for (const kind of changed) {
      logger.info(`${KEY_LABELS[kind]} API key is now ${next[kind].status}`);
      if (kind === "admin") {
        // Invalidate existing browser session cookies and open SSE streams
        // whenever the Admin key is set, rotated, cleared, or locked.
        this.sessionStore.clear();
        shouldCloseSse = true;
        adminChanged = true;
      } else if (
        kind === "llm" &&
        (next.llm.status === "set" || next.llm.status === "locked")
      ) {
        shouldCloseSse = true;
      }
    }
    if (shouldCloseSse) {
      this.closeClientSseStreams();
    }
    const hadPushResponderBefore =
      this.notificationManager.hasActiveApprovalPushSubscriber();
    this.notificationManager.onApiKeysChanged({
      adminChanged,
      isInitialRestore: Boolean(options?.isInitialRestore),
    });
    // `onApiKeysChanged()` already invokes `handleRemoteResponderAvailabilityChanged()`
    // via `onApprovalResponderChange` whenever push responder state transitioned.
    // Only call it explicitly if push responder state did not change (e.g. SSE was closed).
    if (
      !hadPushResponderBefore &&
      !this.notificationManager.hasActiveApprovalPushSubscriber() &&
      shouldCloseSse
    ) {
      this.handleRemoteResponderAvailabilityChanged();
    }
    this.warnIfWildcardWithoutKeys();
  }

  /**
   * Restores both keys from secret storage. Must run before the server
   * starts. A failed read locks the key so its routes fail closed instead of
   * silently opening.
   */
  restoreApiKeys(): Promise<void> {
    void this.refreshApiKey("llm", { isInitialRestore: true });
    return this.refreshApiKey("admin", { isInitialRestore: true });
  }

  /**
   * Re-reads one key from secret storage, replacing its in-memory value.
   *
   * Refreshes are per key, so a change to one secret never reloads the other.
   * That keeps a key that is set only in memory (its save failed) from being
   * replaced by an unrelated secret event. Overlapping refreshes of the same
   * key publish only the latest, so a slow read cannot re-enable a revoked
   * key, and a local set during the read wins. The returned promise settles
   * once no refresh is in flight, so activation never starts on superseded
   * state.
   */
  refreshApiKey(
    kind: keyof ApiKeys,
    options?: { isInitialRestore?: boolean },
  ): Promise<void> {
    const generation = ++this.keyGeneration[kind];
    const run = this.readStoredApiKey(kind).then((state) => {
      if (generation === this.keyGeneration[kind]) {
        this.updateApiKeys({ ...this.apiKeys, [kind]: state }, options);
      }
    });
    this.pendingRefreshes = Promise.all([this.pendingRefreshes, run]).then(
      () => undefined,
    );
    return this.waitForPendingRefreshes();
  }

  private async waitForPendingRefreshes(): Promise<void> {
    let current: Promise<void>;
    do {
      current = this.pendingRefreshes;
      await current;
    } while (current !== this.pendingRefreshes);
  }

  private async readStoredApiKey(kind: keyof ApiKeys): Promise<ApiKeyState> {
    try {
      const stored = (
        await this.context.secrets.get(SECRET_KEYS[kind])
      )?.trim();
      return stored ? { status: "set", value: stored } : { status: "unset" };
    } catch (error) {
      logger.error(
        `Failed to restore ${KEY_LABELS[kind]} API key from secret storage. Routes it protects will return 503 until the key is set again:`,
        error,
      );
      return { status: "locked" };
    }
  }

  /** Keeps in-memory keys in sync with key changes made in other windows. */
  watchApiKeySecrets(): vscode.Disposable {
    return this.context.secrets.onDidChange((event) => {
      if (event.key === CLAUDE_HOOK_SECRET_KEY) {
        void this.refreshClaudeHookSecret();
        return;
      }
      if (event.key.startsWith(ENDPOINT_API_KEY_SECRET_PREFIX)) {
        this.endpointManager.handleSecretChange(event.key);
        return;
      }
      if (
        event.key.startsWith(PODIUM_VAPID_SECRET_PREFIX) ||
        event.key.startsWith(PODIUM_PUSH_AUTH_STATE_SECRET_PREFIX) ||
        event.key.startsWith(PODIUM_PUSH_SUB_SECRET_PREFIX)
      ) {
        this.notificationManager.handleSecretChange(event.key);
        return;
      }
      for (const kind of Object.keys(SECRET_KEYS) as (keyof ApiKeys)[]) {
        if (SECRET_KEYS[kind] === event.key) {
          void this.refreshApiKey(kind);
        }
      }
    });
  }

  warnIfWildcardWithoutKeys(): void {
    const { llm, admin } = this.apiKeys;
    if (llm.status !== "unset" && admin.status !== "unset") {
      return;
    }
    if (readConfiguration().proxyServerCorsOrigins.includes("*")) {
      logger.warn(
        `agent-maestro.proxyServerCorsOrigins allows any origin ("*"). List specific trusted origins. Cross-origin requests still require credentials.`,
      );
    }
  }
}
