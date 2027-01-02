import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type * as vscode from "vscode";
import { z } from "zod";

import { isNotificationExcludedSession } from "../../agents/backgroundTasks";
import { isSafeNativeId } from "../../agents/drivers/pathSafety";
import { notificationRequests } from "../../agents/interactionSignals";
import type { SessionHub } from "../../agents/sessionHub";
import {
  type AgentId,
  type NotificationPreferences,
  type NotificationsConfigResponse,
  type PushSubscriptionPublicView,
  type PushTestResult,
  type SessionDelta,
  type SessionStatus,
  type UnifiedSession,
  parseFederatedSessionId,
  parseSessionId,
} from "../../agents/types";
import {
  PODIUM_PUSH_AUTH_STATE_SECRET_PREFIX,
  PODIUM_PUSH_SUB_SECRET_PREFIX,
  PODIUM_VAPID_SECRET_PREFIX,
} from "../../utils/constant";
import { constantTimeEqual } from "../../utils/crypto";
import { logger } from "../../utils/logger";
import type {
  EndpointManager,
  EndpointManagerEvent,
} from "../endpoints/endpointManager";
import type { ApiKeys } from "../middleware/authMiddleware";
import {
  PushEndpointValidationError,
  PushTransportError,
  type PushTransportOptions,
  type WebPushHttpRequest,
  type WebPushHttpResponse,
  normalizeAndValidatePushEndpointUrl,
  sendWebPushRequest,
} from "./pushTransport";
import {
  type LoadedVapidKeypair,
  type StoredVapidKeypair,
  WebPushCryptoError,
  buildVapidAuthorizationHeader,
  encryptWebPushPayload,
  generateVapidKeypair,
  importVapidKeypair,
  validatePushSubscriptionKeys,
} from "./webPushCrypto";

export const MAX_PUSH_SUBSCRIPTIONS = 16;
export const MAX_CONSECUTIVE_PUSH_FAILURES = 5;
export const MAX_CONCURRENT_PUSHES = 8;
export const MAX_PENDING_PUSH_JOBS = 64;
export const APPROVAL_RESPONDER_FRESHNESS_MS = 7 * 24 * 60 * 60 * 1000;
export const WATCHER_KEEPALIVE_FRESHNESS_MS = 30 * 24 * 60 * 60 * 1000;

const MAX_TRACKED_SESSIONS = 1_000;
const MAX_NOTIFIED_REQUEST_KEYS = 500;
const MAX_LOCAL_SYNC_BUFFER = 500;
const SESSION_COOLDOWN_MS = 5_000;
const DEFAULT_WAITING_TURN_COMPLETE_DEBOUNCE_MS = 2_000;
const MUTATION_RATE_LIMIT_CAPACITY = 15;
const MUTATION_RATE_LIMIT_WINDOW_MS = 60_000;
const LOOKUP_RATE_LIMIT_CAPACITY = 60;
const LOOKUP_RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_SET_TIMEOUT_MS = 2_147_483_647;
const VAPID_JWT_REFRESH_BUFFER_MS = 300_000;

const SUBSCRIPTION_ID_PATTERN = /^[a-z0-9]{10,16}$/;
// Strips ASCII control chars and Unicode bidirectional override/isolation characters.
const UNSAFE_LABEL_CHARS_PATTERN =
  /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\u200e\u200f]/g;

export type NotificationErrorStatus = 400 | 403 | 404 | 409 | 429 | 500 | 503;

export class NotificationOperationError extends Error {
  readonly status: NotificationErrorStatus;
  readonly code: string;

  constructor(status: NotificationErrorStatus, code: string, message: string) {
    super(message);
    this.name = "NotificationOperationError";
    this.status = status;
    this.code = code;
  }
}

export type PodiumNotificationKind =
  "approval" | "question" | "error" | "turn_complete" | "test";

export interface PodiumPushPayload {
  v: 1;
  id: string;
  kind: PodiumNotificationKind;
  title: string;
  body: string;
  tag: string;
  url: string;
  sessionId?: string;
  ts: string;
  requireInteraction?: boolean;
  renotify?: boolean;
}

interface StoredPushSubscriptionMeta {
  id: string;
  endpointHash: string;
  endpointHost: string;
  registeredOrigin?: string;
  authRevisionId: string;
  label: string;
  secretRef: string;
  preferences: NotificationPreferences;
  createdAt: string;
  updatedAt: string;
  lastAcceptedAt?: string;
  lastErrorAt?: string;
  lastErrorCode?: string;
  consecutiveFailures: number;
}

interface StoredPushSecretEnvelope {
  v: 1;
  endpoint: string;
  p256dh: string;
  auth: string;
}

interface StoredAuthStateEnvelope {
  v: 1;
  revisionId: string;
  hmacKey: string;
  adminKeyMac: string;
}

interface TrackedSessionState {
  status: SessionStatus;
  lastError?: string;
  updatedAt: string;
  pendingRequestIds: Set<string>;
  foregroundActive: boolean;
  excluded: boolean;
}

interface QueuedPushJob {
  subscriptionId: string;
  secretRef: string;
  authGeneration: number;
  authRevisionId: string;
  payload: PodiumPushPayload;
  ttlSeconds: number;
  urgency: "high" | "normal";
  topic?: string;
  isApproval: boolean;
}

export interface NotificationManagerOptions {
  context: vscode.ExtensionContext;
  port: number;
  endpointManager: EndpointManager;
  getApiKeys: () => ApiKeys;
  /** Optional directory override for independent per-port subscription files (tests/harnesses). */
  storageDir?: string;
  /** Programmatic transport overrides (including `allowLoopbackForTesting` and mock DNS). */
  transportOptions?: PushTransportOptions;
  /** Optional HTTP sender override for fast deterministic unit tests. */
  sendPushFn?: (
    input: WebPushHttpRequest,
    options?: PushTransportOptions,
  ) => Promise<WebPushHttpResponse>;
  /** Override VAPID subject URI. */
  vapidSubject?: string;
  /** Clock injection for deterministic expiry and rate-limit tests. */
  now?: () => number;
  /** Cooldown window in ms for error/turnComplete per-session dedup (default 5_000ms). */
  cooldownMs?: number;
  /** Debounce delay in ms before `waiting_* -> idle` emits `turn_complete` (default 2_000ms). */
  waitingTurnCompleteDebounceMs?: number;
}

const DEFAULT_PREFERENCES: NotificationPreferences = {
  approval: true,
  error: true,
  turnComplete: true,
  muted: false,
};

/**
 * Approvals & questions and session errors are always active whenever a device
 * is unmuted (no longer individually toggleable in UI). Normalizing them to
 * `true` prevents legacy stored `approval: false` / `error: false` preferences
 * from silently stranding devices while preserving `turnComplete` and `muted`.
 */
function normalizeNotificationPreferences(
  prefs: NotificationPreferences,
): NotificationPreferences {
  return {
    approval: true,
    error: true,
    turnComplete: prefs.turnComplete,
    muted: prefs.muted,
  };
}

function isSessionForegroundActive(
  session: Pick<UnifiedSession, "status">,
  foregroundPendingCount: number,
): boolean {
  return (
    session.status === "running" ||
    session.status === "waiting_approval" ||
    session.status === "waiting_question" ||
    foregroundPendingCount > 0
  );
}

const AGENT_LOCKSCREEN_LABELS: Record<AgentId, string> = {
  codex: "Codex",
  claude: "Claude Code",
  copilot: "Copilot",
  antigravity: "Antigravity",
};

const EVENT_LOCKSCREEN_LABELS: Record<
  Exclude<PodiumNotificationKind, "test">,
  string
> = {
  approval: "Approval needed",
  question: "Input needed",
  error: "Run error",
  turn_complete: "Reply finished",
};

const STORED_SUBSCRIPTION_SCHEMA = z.object({
  id: z.string().regex(SUBSCRIPTION_ID_PATTERN),
  endpointHash: z.string().regex(/^[a-f0-9]{64}$/),
  endpointHost: z.string().min(1).max(255),
  registeredOrigin: z.string().min(1).max(256).optional(),
  authRevisionId: z.string().min(8).max(128),
  label: z.string().min(1).max(60),
  secretRef: z.string().min(8).max(128),
  preferences: z.object({
    approval: z.boolean(),
    error: z.boolean(),
    turnComplete: z.boolean(),
    muted: z.boolean(),
  }),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  lastAcceptedAt: z.string().min(1).optional(),
  lastErrorAt: z.string().min(1).optional(),
  lastErrorCode: z.string().min(1).max(64).optional(),
  consecutiveFailures: z.number().int().nonnegative(),
});

const STORED_FILE_SCHEMA = z.object({
  v: z.literal(1),
  subscriptions: z.array(STORED_SUBSCRIPTION_SCHEMA),
});

const SECRET_ENVELOPE_SCHEMA = z.object({
  v: z.literal(1),
  endpoint: z.string().min(1).max(2048),
  p256dh: z.string().min(1).max(256),
  auth: z.string().min(1).max(128),
});

const AUTH_STATE_ENVELOPE_SCHEMA = z.object({
  v: z.literal(1),
  revisionId: z.string().min(8).max(128),
  hmacKey: z.string().regex(/^[a-f0-9]{64}$/),
  adminKeyMac: z.string().min(1).max(128),
});

function generateSubscriptionId(): string {
  // Rejection-sampled lowercase alphanumeric ID (12 chars, ~62 bits uniform entropy).
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const maxUnbiased = 256 - (256 % alphabet.length); // 252
  let out = "";
  while (out.length < 12) {
    const bytes = randomBytes(16);
    for (let i = 0; i < bytes.length && out.length < 12; i += 1) {
      const b = bytes[i]!;
      if (b < maxUnbiased) {
        out += alphabet[b % alphabet.length];
      }
    }
  }
  return out;
}

export function sanitizeDeviceLabel(
  raw: string | undefined,
  fallbackHost: string,
): string {
  const cleaned = (raw ?? "")
    .replace(UNSAFE_LABEL_CHARS_PATTERN, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  if (cleaned.length > 0) {
    return cleaned;
  }
  return fallbackHost.slice(0, 60) || "Podium Device";
}

/**
 * Strictly validates both local (`<agentId>:<nativeId>`) and 1-hop federated
 * (`ep:<endpointId>:<agentId>:<nativeId>`) session IDs using `isSafeNativeId`.
 */
export function isSafePodiumSessionId(raw: string | undefined): raw is string {
  if (!raw || raw.length > 260) {
    return false;
  }
  const parsed = parseFederatedSessionId(raw);
  if (!parsed) {
    return false;
  }
  const inner =
    parsed.scope === "local" ? parsed.localSessionId : parsed.remoteSessionId;
  const agentParsed = parseSessionId(inner);
  if (!agentParsed) {
    return false;
  }
  return isSafeNativeId(agentParsed.nativeId);
}

export function computeNotificationTag(
  kind: PodiumNotificationKind,
  sessionId?: string,
): string {
  if (!sessionId) {
    return `podium-${kind}`;
  }
  const digest = createHash("sha256")
    .update(sessionId, "utf8")
    .digest("hex")
    .slice(0, 16);
  return `podium-${kind}-${digest}`;
}

export function computePushTopic(
  kind: Exclude<PodiumNotificationKind, "test">,
  sessionId?: string,
): string | undefined {
  if (!sessionId) {
    return undefined;
  }
  const prefix =
    kind === "approval"
      ? "ap"
      : kind === "question"
        ? "qn"
        : kind === "error"
          ? "er"
          : "tc";
  const digest = createHash("sha256")
    .update(sessionId, "utf8")
    .digest("hex")
    .slice(0, 16);
  return `${prefix}_${digest}`;
}

// Local push enrollment follows the control policy independently of model credentials.
export function isBackgroundDeliveryEligible(keys: ApiKeys): boolean {
  return (
    keys.admin.status === "set" ||
    (keys.admin.status === "unset" && keys.llm.status !== "locked")
  );
}

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function normalizeOriginHeader(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export class NotificationManager {
  private readonly context: vscode.ExtensionContext;
  private readonly port: number;
  private readonly endpointManager: EndpointManager;
  private readonly getApiKeys: () => ApiKeys;
  private readonly storageDirOverride?: string;
  private readonly transportOptions: PushTransportOptions;
  private readonly sendPushFn: (
    input: WebPushHttpRequest,
    options?: PushTransportOptions,
  ) => Promise<WebPushHttpResponse>;
  private readonly vapidSubject?: string;
  private readonly now: () => number;
  private readonly cooldownMs: number;
  private readonly waitingTurnCompleteDebounceMs: number;

  private readonly subscriptions = new Map<
    string,
    StoredPushSubscriptionMeta
  >();
  private readonly secretCache = new Map<string, StoredPushSecretEnvelope>();
  private readonly jwtCache = new Map<
    string,
    { authorization: string; expiresAtMs: number }
  >();
  private readonly mutationRateTimestamps: number[] = [];
  private readonly lookupRateTimestamps: number[] = [];
  private readonly approvalResponderListeners = new Set<() => void>();

  // Delivery queue & concurrency control
  private readonly pendingJobs: QueuedPushJob[] = [];
  private readonly inFlightControllers = new Map<AbortController, string>();
  private activePushCount = 0;
  private readonly pushSlotWaiters: Array<() => void> = [];

  // Baseline & trigger state
  private readonly trackedSessions = new Map<string, TrackedSessionState>();
  private readonly pendingTurnCompleteTimers = new Map<
    string,
    NodeJS.Timeout
  >();
  private readonly notifiedRequestKeys = new Set<string>();
  private readonly sessionCooldowns = new Map<string, number>();
  private readonly endpointSeeded = new Set<string>();
  private readonly endpointDisabled = new Set<string>();
  private localSyncing = false;
  private localBaselineReady = false;
  private localBuffer: SessionDelta[] = [];
  private localBufferOverflowed = false;
  private liveDuringSyncKeys = new Set<string>();
  private watcherAttachGeneration = 0;

  // Lifecycle, serialization, and auth state
  private mutationQueue: Promise<void> = Promise.resolve();
  private vapidInitPromise: Promise<LoadedVapidKeypair> | null = null;
  private cachedVapid: LoadedVapidKeypair | null = null;
  private vapidSecretLocked = false;
  private vapidSecretCorrupt = false;
  private vapidSecretMissing = false;
  private currentAuthRevisionId: string | null = null;
  private authRevisionLoaded = false;
  private authRevisionLock = Promise.resolve();
  // Set whenever an Admin key transition occurs that has not yet been durably
  // rotated in SecretStorage (e.g., while stopped, during startup, or after a
  // transient SecretStorage write error). Forces a fresh non-repeating revision
  // even if the key later returns to its previous value.
  private forceMintAuthRevision = false;
  // Self-write tracking for VS Code SecretStorage `onDidChange` echoes (which may
  // arrive synchronously in tests OR asynchronously over extension-host IPC after
  // `secrets.store()` / `delete()` resolves).
  private pendingSelfAuthWrites = 0;
  private expectedSelfAuthEchoes = 0;
  private pendingSelfVapidWrites = 0;
  private expectedSelfVapidEchoes = 0;
  private lastWrittenAuthRaw: string | null = null;
  private lastWrittenVapidRaw: string | null | undefined = undefined;
  private pendingVapidEchoCheck: Promise<void> | null = null;
  private pendingAuthEchoCheck: Promise<void> | null = null;
  private secretRefreshSeq = 0;
  private _authGeneration = 1;
  private lifecycleEpoch = 0;
  private started = false;
  private metadataLoaded = false;
  private metadataLoadPromise: Promise<void> | null = null;
  private metadataLoadFailed = false;
  private inMemoryFallbackStore = false;
  private activeHub?: SessionHub;
  private offLocalGlobal?: () => void;
  private offRemoteFederated?: () => void;
  private expiryTimer?: NodeJS.Timeout;
  private lastApprovalResponderState = false;

  constructor(options: NotificationManagerOptions) {
    this.context = options.context;
    this.port = options.port;
    this.endpointManager = options.endpointManager;
    this.getApiKeys = options.getApiKeys;
    this.storageDirOverride = options.storageDir;
    this.transportOptions = options.transportOptions ?? {};
    this.sendPushFn = options.sendPushFn ?? sendWebPushRequest;
    this.vapidSubject = options.vapidSubject;
    this.now = options.now ?? (() => Date.now());
    this.cooldownMs = options.cooldownMs ?? SESSION_COOLDOWN_MS;
    this.waitingTurnCompleteDebounceMs =
      options.waitingTurnCompleteDebounceMs ??
      DEFAULT_WAITING_TURN_COMPLETE_DEBOUNCE_MS;
  }

  /** Monotonic auth generation stamped synchronously in middleware before async body reads. */
  get authGeneration(): number {
    return this._authGeneration;
  }

  /** Number of currently attached background watchers (0 = zero idle overhead). */
  get isPortalWatching(): boolean {
    return Boolean(this.offLocalGlobal || this.offRemoteFederated);
  }

  get subscriptionCount(): number {
    return this.subscriptions.size;
  }

  private get vapidSecretKey(): string {
    return `${PODIUM_VAPID_SECRET_PREFIX}${this.port}`;
  }

  private get authStateSecretKey(): string {
    return `${PODIUM_PUSH_AUTH_STATE_SECRET_PREFIX}${this.port}`;
  }

  private makeSubSecretKey(id: string, secretRef: string): string {
    return `${PODIUM_PUSH_SUB_SECRET_PREFIX}${this.port}.${id}.${secretRef}`;
  }

  private get storageFilePath(): string | undefined {
    const dir =
      this.storageDirOverride ?? this.context.globalStorageUri?.fsPath;
    if (!dir) {
      return undefined;
    }
    return path.join(dir, `podium-push-subs-${this.port}.json`);
  }

  private withMutationLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutationQueue.then(fn, fn);
    this.mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private consumeRateToken(
    bucket: number[],
    capacity: number,
    windowMs: number,
  ): void {
    const now = this.now();
    const cutoff = now - windowMs;
    while (bucket.length > 0 && bucket[0]! <= cutoff) {
      bucket.shift();
    }
    if (bucket.length >= capacity) {
      throw new NotificationOperationError(
        429,
        "rate_limited",
        "Too many notification requests; please wait a moment and try again",
      );
    }
    bucket.push(now);
  }

  onApprovalResponderChange(listener: () => void): () => void {
    this.approvalResponderListeners.add(listener);
    return () => {
      this.approvalResponderListeners.delete(listener);
    };
  }

  private notifyApprovalResponderIfChanged(): void {
    const next = this.hasActiveApprovalPushSubscriber();
    if (next !== this.lastApprovalResponderState) {
      this.lastApprovalResponderState = next;
      for (const listener of Array.from(this.approvalResponderListeners)) {
        try {
          listener();
        } catch (err) {
          logger.debug("NotificationManager responder listener error:", err);
        }
      }
    }
  }

  private isAuthMatched(sub: StoredPushSubscriptionMeta): boolean {
    if (!this.currentAuthRevisionId) {
      return false;
    }
    return constantTimeEqual(sub.authRevisionId, this.currentAuthRevisionId);
  }

  private isWithinWatcherFreshness(sub: StoredPushSubscriptionMeta): boolean {
    const now = this.now();
    const acceptedTs = sub.lastAcceptedAt
      ? Date.parse(sub.lastAcceptedAt)
      : NaN;
    const updatedTs = Date.parse(sub.updatedAt);
    const reference = Number.isFinite(acceptedTs)
      ? Math.max(
          acceptedTs,
          Number.isFinite(updatedTs) ? updatedTs : acceptedTs,
        )
      : updatedTs;
    if (!Number.isFinite(reference)) {
      return false;
    }
    return now - reference <= WATCHER_KEEPALIVE_FRESHNESS_MS;
  }

  private isWithinResponderFreshness(sub: StoredPushSubscriptionMeta): boolean {
    if (!sub.lastAcceptedAt) {
      return false;
    }
    const acceptedTs = Date.parse(sub.lastAcceptedAt);
    if (!Number.isFinite(acceptedTs)) {
      return false;
    }
    return this.now() - acceptedTs <= APPROVAL_RESPONDER_FRESHNESS_MS;
  }

  private isSubscriptionWatcherEligible(
    sub: StoredPushSubscriptionMeta,
  ): boolean {
    return (
      !sub.preferences.muted &&
      this.isAuthMatched(sub) &&
      sub.consecutiveFailures < MAX_CONSECUTIVE_PUSH_FAILURES &&
      this.isWithinWatcherFreshness(sub)
    );
  }

  private hasActivePushSubscriber(): boolean {
    if (!isBackgroundDeliveryEligible(this.getApiKeys())) {
      return false;
    }
    if (
      this.vapidSecretLocked ||
      this.vapidSecretCorrupt ||
      this.vapidSecretMissing
    ) {
      return false;
    }
    for (const sub of this.subscriptions.values()) {
      if (this.isSubscriptionWatcherEligible(sub)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Returns true ONLY when at least one unmuted, auth-matched, zero-failure
   * subscription has a gateway-accepted delivery within 7 days and a valid
   * VAPID keypair is available.
   */
  hasActiveApprovalPushSubscriber(): boolean {
    if (!this.started) {
      return false;
    }
    if (!isBackgroundDeliveryEligible(this.getApiKeys())) {
      return false;
    }
    if (
      this.vapidSecretLocked ||
      this.vapidSecretCorrupt ||
      this.vapidSecretMissing ||
      !this.currentAuthRevisionId
    ) {
      return false;
    }
    for (const sub of this.subscriptions.values()) {
      if (
        !sub.preferences.muted &&
        this.isAuthMatched(sub) &&
        sub.consecutiveFailures === 0 &&
        this.isWithinResponderFreshness(sub)
      ) {
        return true;
      }
    }
    return false;
  }

  private toPublicView(
    sub: StoredPushSubscriptionMeta,
  ): PushSubscriptionPublicView {
    const serverDeliveryHealthy =
      isBackgroundDeliveryEligible(this.getApiKeys()) &&
      !this.vapidSecretLocked &&
      !this.vapidSecretCorrupt &&
      !this.vapidSecretMissing;
    return {
      id: sub.id,
      label: sub.label,
      endpointHost: sub.endpointHost,
      ...(sub.registeredOrigin
        ? { registeredOrigin: sub.registeredOrigin }
        : {}),
      preferences: { ...sub.preferences },
      reauthRequired: !this.isAuthMatched(sub),
      watcherEligible:
        serverDeliveryHealthy && this.isSubscriptionWatcherEligible(sub),
      createdAt: sub.createdAt,
      updatedAt: sub.updatedAt,
      ...(sub.lastAcceptedAt ? { lastAcceptedAt: sub.lastAcceptedAt } : {}),
      ...(sub.lastErrorAt ? { lastErrorAt: sub.lastErrorAt } : {}),
      ...(sub.lastErrorCode ? { lastErrorCode: sub.lastErrorCode } : {}),
      consecutiveFailures: sub.consecutiveFailures,
    };
  }

  // ==========================================================================
  // LIFECYCLE & AUTH RECONCILIATION
  // ==========================================================================

  /**
   * Called strictly by `ProxyServer.start()` ONLY in the `"use"` branch after bind succeeds.
   * Reloads per-port disk metadata inside `withMutationLock` and clears cached secrets so
   * port-takeover windows never race with concurrent requests or resume revoked devices.
   */
  async start(sessionHub: SessionHub): Promise<void> {
    const epoch = ++this.lifecycleEpoch;
    this.started = true;
    this.activeHub = sessionHub;
    this.secretCache.clear();
    this.jwtCache.clear();
    this.cachedVapid = null;
    this.vapidSecretLocked = false;
    this.vapidSecretCorrupt = false;
    this.vapidSecretMissing = false;
    this.authRevisionLoaded = false;
    this.currentAuthRevisionId = null;

    try {
      await this.withMutationLock(async () => {
        if (!this.started || epoch !== this.lifecycleEpoch) {
          return;
        }
        await this.loadMetadataFromDisk(true);
      });
    } catch (err) {
      logger.warn(
        "NotificationManager failed to load disk metadata on start:",
        err,
      );
      this.detachPortalWatchers();
      this.notifyApprovalResponderIfChanged();
      return;
    }
    if (!this.started || epoch !== this.lifecycleEpoch) {
      return;
    }

    // Zero-idle guarantee: if 0 subscriptions exist on disk, clear any pending
    // auth-invalidation latch and touch ZERO SecretStorage keys.
    if (this.subscriptions.size === 0) {
      this.forceMintAuthRevision = false;
    } else {
      await this.reconcileAuthRevision(false).catch((err) => {
        logger.debug(
          "NotificationManager startup auth reconciliation failed:",
          err,
        );
      });
      if (!this.started || epoch !== this.lifecycleEpoch) {
        return;
      }
      await this.readExistingVapidKeypair().catch(() => undefined);
      if (!this.started || epoch !== this.lifecycleEpoch) {
        return;
      }
    }

    this.reconcilePortalLifecycle();
    this.notifyApprovalResponderIfChanged();
  }

  /**
   * Immediately halts watchers, increments `authGeneration`, clears pending jobs,
   * aborts in-flight HTTP push requests, and clears expiry timers.
   */
  stop(): void {
    this.started = false;
    this.lifecycleEpoch++;
    this._authGeneration++;
    this.activeHub = undefined;
    this.detachPortalWatchers();
    this.clearPendingAndInFlightJobs();
    this.clearExpiryTimer();
    this.notifyApprovalResponderIfChanged();
  }

  /**
   * Waits for any already-admitted storage/SecretStorage mutations (such as an
   * in-progress Clear command) to settle before releasing port ownership.
   */
  async waitForIdleMutations(): Promise<void> {
    let current: Promise<void>;
    do {
      current = this.mutationQueue;
      await current;
    } while (current !== this.mutationQueue);
  }

  /**
   * Called from `ProxyServer.updateApiKeys()` on ANY change to `admin` or `llm`.
   * Increments `authGeneration`, clears queued/in-flight pushes, and on real
   * Admin key transitions persists a fresh non-repeating revision in SecretStorage
   * immediately (even while stopped, if subscriptions exist on disk) so revocation
   * survives window reload and returning to an old key can never reactivate devices.
   */
  onApiKeysChanged(options?: {
    adminChanged?: boolean;
    isInitialRestore?: boolean;
  }): void {
    const adminChanged = options?.adminChanged ?? true;
    const isInitialRestore = Boolean(options?.isInitialRestore);
    const observedGen = ++this._authGeneration;
    const observedKeys = this.cloneApiKeys(this.getApiKeys());
    this.clearPendingAndInFlightJobs();

    // Only real post-restore Admin key transitions invalidate the auth revision.
    // Initial `restoreApiKeys()` hydration and LLM-only key changes never force
    // a new revision (startup `reconcileAuthRevision(false)` still verifies the
    // restored Admin key HMAC against SecretStorage to catch offline rotations).
    if (isInitialRestore) {
      return;
    }

    this.authRevisionLoaded = false;
    if (adminChanged && (!this.metadataLoaded || this.subscriptions.size > 0)) {
      this.forceMintAuthRevision = true;
    }

    // Synchronously invalidate current revision until async SecretStorage check completes
    // so nothing dispatches under the old key while SecretStorage is reconciling.
    this.currentAuthRevisionId = null;
    this.detachPortalWatchers();
    this.clearExpiryTimer();
    this.notifyApprovalResponderIfChanged();

    const shouldPersistNow = adminChanged
      ? !this.metadataLoaded || this.subscriptions.size > 0
      : this.started && this.subscriptions.size > 0;
    if (shouldPersistNow) {
      const epoch = this.lifecycleEpoch;
      void (async () => {
        if (!this.metadataLoaded) {
          try {
            await this.loadMetadataFromDisk();
          } catch {
            // Keep `forceMintAuthRevision` latched if disk metadata cannot be checked yet.
            return;
          }
        }
        if (this.subscriptions.size === 0) {
          if (observedGen === this._authGeneration) {
            this.forceMintAuthRevision = false;
          }
          return;
        }
        await this.reconcileAuthRevision(false, {
          snapshotKeys: observedKeys,
          snapshotAuthGen: observedGen,
          forceMint: adminChanged,
        });
      })()
        .then(() => {
          if (
            !this.started ||
            epoch !== this.lifecycleEpoch ||
            observedGen !== this._authGeneration
          ) {
            return;
          }
          if (isBackgroundDeliveryEligible(this.getApiKeys())) {
            this.reconcilePortalLifecycle();
          } else {
            this.detachPortalWatchers();
            this.clearExpiryTimer();
          }
          this.notifyApprovalResponderIfChanged();
        })
        .catch((err) => {
          logger.debug("Failed to reconcile notification auth revision:", err);
        });
    }
  }

  private cloneApiKeys(keys: ApiKeys): ApiKeys {
    return {
      admin:
        keys.admin.status === "set"
          ? { status: "set", value: keys.admin.value }
          : { status: keys.admin.status },
      llm:
        keys.llm.status === "set"
          ? { status: "set", value: keys.llm.value }
          : { status: keys.llm.status },
    };
  }

  handleSecretChange(secretKey: string): void {
    if (secretKey === this.vapidSecretKey) {
      // Ignore synchronous self-writes while our own `secrets.store()`/`delete()` is in flight.
      if (this.pendingSelfVapidWrites > 0) {
        this.expectedSelfVapidEchoes = Math.max(
          0,
          this.expectedSelfVapidEchoes - 1,
        );
        return;
      }
      // In real VS Code, `onDidChange` can arrive asynchronously over IPC AFTER our
      // `store()`/`delete()` resolves. If a self-echo is still expected, verify the
      // stored value against our last self-written value before wiping cached VAPID state.
      if (
        this.expectedSelfVapidEchoes > 0 &&
        this.lastWrittenVapidRaw !== undefined &&
        this.context.secrets
      ) {
        this.expectedSelfVapidEchoes = Math.max(
          0,
          this.expectedSelfVapidEchoes - 1,
        );
        const expectedRaw = this.lastWrittenVapidRaw;
        const epoch = this.lifecycleEpoch;
        const check = Promise.resolve(
          this.context.secrets.get(this.vapidSecretKey),
        )
          .then((actualRaw) => {
            if (epoch !== this.lifecycleEpoch) {
              return;
            }
            if (this.expectedSelfVapidEchoes === 0) {
              this.lastWrittenVapidRaw = undefined;
            }
            if ((actualRaw ?? null) === expectedRaw) {
              return;
            }
            this.applyExternalVapidSecretChange();
          })
          .catch(() => {
            if (epoch === this.lifecycleEpoch) {
              this.applyExternalVapidSecretChange();
            }
          })
          .finally(() => {
            if (this.pendingVapidEchoCheck === check) {
              this.pendingVapidEchoCheck = null;
            }
          });
        this.pendingVapidEchoCheck = check;
        return;
      }
      this.applyExternalVapidSecretChange();
      return;
    }
    if (secretKey === this.authStateSecretKey) {
      // Ignore synchronous self-writes while our own `secrets.store()` is in flight.
      if (this.pendingSelfAuthWrites > 0) {
        this.expectedSelfAuthEchoes = Math.max(
          0,
          this.expectedSelfAuthEchoes - 1,
        );
        return;
      }
      // In real VS Code, `onDidChange` can arrive asynchronously over IPC AFTER
      // `secrets.store()` resolves. If a self-echo is still expected, verify the
      // persisted value differs from our last self-written auth envelope before
      // bumping `_authGeneration` / detaching watchers.
      if (
        this.expectedSelfAuthEchoes > 0 &&
        this.lastWrittenAuthRaw !== null &&
        this.context.secrets
      ) {
        this.expectedSelfAuthEchoes = Math.max(
          0,
          this.expectedSelfAuthEchoes - 1,
        );
        const expectedRaw = this.lastWrittenAuthRaw;
        const epoch = this.lifecycleEpoch;
        const check = Promise.resolve(
          this.context.secrets.get(this.authStateSecretKey),
        )
          .then((actualRaw) => {
            if (epoch !== this.lifecycleEpoch) {
              return;
            }
            if (this.expectedSelfAuthEchoes === 0) {
              this.lastWrittenAuthRaw = null;
            }
            if (actualRaw === expectedRaw) {
              return;
            }
            this.applyExternalAuthStateSecretChange();
          })
          .catch(() => {
            if (epoch === this.lifecycleEpoch) {
              this.applyExternalAuthStateSecretChange();
            }
          })
          .finally(() => {
            if (this.pendingAuthEchoCheck === check) {
              this.pendingAuthEchoCheck = null;
            }
          });
        this.pendingAuthEchoCheck = check;
        return;
      }
      this.applyExternalAuthStateSecretChange();
      return;
    }
    const subPrefix = `${PODIUM_PUSH_SUB_SECRET_PREFIX}${this.port}.`;
    if (secretKey.startsWith(subPrefix)) {
      this.secretCache.delete(secretKey);
    }
  }

  private applyExternalVapidSecretChange(): void {
    this.expectedSelfVapidEchoes = 0;
    this.lastWrittenVapidRaw = undefined;
    this.cachedVapid = null;
    this.jwtCache.clear();
    this.vapidSecretLocked = false;
    this.vapidSecretCorrupt = false;
    this.vapidSecretMissing = false;
    this.secretRefreshSeq++;
    if (this.started && this.subscriptions.size > 0) {
      const epoch = this.lifecycleEpoch;
      void this.readExistingVapidKeypair()
        .then(() => {
          if (!this.started || epoch !== this.lifecycleEpoch) {
            return;
          }
          this.reconcilePortalLifecycle();
          this.notifyApprovalResponderIfChanged();
        })
        .catch(() => undefined);
    }
  }

  private applyExternalAuthStateSecretChange(): void {
    this.expectedSelfAuthEchoes = 0;
    this.lastWrittenAuthRaw = null;
    const observedGen = ++this._authGeneration;
    const observedKeys = this.cloneApiKeys(this.getApiKeys());
    this.clearPendingAndInFlightJobs();
    this.authRevisionLoaded = false;
    this.currentAuthRevisionId = null;
    this.secretRefreshSeq++;
    this.detachPortalWatchers();
    this.clearExpiryTimer();
    this.notifyApprovalResponderIfChanged();
    if (this.started && this.subscriptions.size > 0) {
      const epoch = this.lifecycleEpoch;
      void this.reconcileAuthRevision(false, {
        snapshotKeys: observedKeys,
        snapshotAuthGen: observedGen,
      })
        .then(() => {
          if (
            !this.started ||
            epoch !== this.lifecycleEpoch ||
            observedGen !== this._authGeneration
          ) {
            return;
          }
          if (isBackgroundDeliveryEligible(this.getApiKeys())) {
            this.reconcilePortalLifecycle();
          } else {
            this.detachPortalWatchers();
            this.clearExpiryTimer();
          }
          this.notifyApprovalResponderIfChanged();
        })
        .catch(() => undefined);
    }
  }

  private clearPendingAndInFlightJobs(): void {
    this.pendingJobs.length = 0;
    for (const ctrl of Array.from(this.inFlightControllers.keys())) {
      ctrl.abort();
    }
    this.inFlightControllers.clear();
  }

  private cancelJobsForSubscription(subscriptionId: string): void {
    for (let i = this.pendingJobs.length - 1; i >= 0; i -= 1) {
      if (this.pendingJobs[i]?.subscriptionId === subscriptionId) {
        this.pendingJobs.splice(i, 1);
      }
    }
    for (const [ctrl, subId] of Array.from(
      this.inFlightControllers.entries(),
    )) {
      if (subId === subscriptionId) {
        ctrl.abort();
        this.inFlightControllers.delete(ctrl);
      }
    }
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = undefined;
    }
  }

  private scheduleEligibilityExpiryTimer(): void {
    this.clearExpiryTimer();
    if (!this.started || !isBackgroundDeliveryEligible(this.getApiKeys())) {
      return;
    }
    const now = this.now();
    let earliestDeadline = Infinity;

    for (const sub of this.subscriptions.values()) {
      if (sub.preferences.muted || !this.isAuthMatched(sub)) {
        continue;
      }
      if (sub.consecutiveFailures === 0 && sub.lastAcceptedAt) {
        const acceptedMs = Date.parse(sub.lastAcceptedAt);
        if (Number.isFinite(acceptedMs)) {
          const responderDeadline =
            acceptedMs + APPROVAL_RESPONDER_FRESHNESS_MS;
          if (responderDeadline > now && responderDeadline < earliestDeadline) {
            earliestDeadline = responderDeadline;
          }
        }
      }
      if (sub.consecutiveFailures < MAX_CONSECUTIVE_PUSH_FAILURES) {
        const acceptedMs = sub.lastAcceptedAt
          ? Date.parse(sub.lastAcceptedAt)
          : NaN;
        const updatedMs = Date.parse(sub.updatedAt);
        const refMs = Number.isFinite(acceptedMs)
          ? Math.max(
              acceptedMs,
              Number.isFinite(updatedMs) ? updatedMs : acceptedMs,
            )
          : updatedMs;
        if (Number.isFinite(refMs)) {
          const watcherDeadline = refMs + WATCHER_KEEPALIVE_FRESHNESS_MS;
          if (watcherDeadline > now && watcherDeadline < earliestDeadline) {
            earliestDeadline = watcherDeadline;
          }
        }
      }
    }

    if (!Number.isFinite(earliestDeadline)) {
      return;
    }
    const delayMs = Math.max(
      1,
      Math.min(earliestDeadline - now + 50, MAX_SET_TIMEOUT_MS),
    );
    const epoch = this.lifecycleEpoch;
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = undefined;
      if (!this.started || epoch !== this.lifecycleEpoch) {
        return;
      }
      this.reconcilePortalLifecycle();
      this.notifyApprovalResponderIfChanged();
      this.scheduleEligibilityExpiryTimer();
    }, delayMs);
    this.expiryTimer.unref?.();
  }

  private reconcilePortalLifecycle(): void {
    if (!this.started || !this.activeHub) {
      this.detachPortalWatchers();
      this.clearExpiryTimer();
      return;
    }
    const shouldWatch = this.hasActivePushSubscriber();
    if (shouldWatch) {
      if (!this.isPortalWatching) {
        this.attachPortalWatchers(this.activeHub);
      }
      this.scheduleEligibilityExpiryTimer();
    } else {
      this.detachPortalWatchers();
      this.clearExpiryTimer();
    }
  }

  private attachPortalWatchers(hub: SessionHub): void {
    const epoch = this.lifecycleEpoch;
    const attachGen = ++this.watcherAttachGeneration;
    this.clearAllPendingTurnCompleteTimers();
    this.trackedSessions.clear();
    this.endpointSeeded.clear();
    this.endpointDisabled.clear();
    this.localSyncing = true;
    this.localBaselineReady = false;
    this.localBuffer = [];
    this.localBufferOverflowed = false;
    this.liveDuringSyncKeys = new Set<string>();

    const isStillCurrentAttach = (): boolean =>
      this.started &&
      epoch === this.lifecycleEpoch &&
      attachGen === this.watcherAttachGeneration &&
      Boolean(this.offLocalGlobal);

    const runLocalSnapshot = () => {
      void hub
        .listSessions({ limit: 500 })
        .then((snapshot) => {
          if (!isStillCurrentAttach()) {
            return;
          }
          if (this.localBufferOverflowed) {
            // Buffer hit cap during scan — discard stale partial buffer and re-snapshot cleanly,
            // preserving `liveDuringSyncKeys` (so any live approval seen before overflow is still
            // emitted once from the replacement snapshot) and preserving remote tracked sessions.
            logger.debug(
              "NotificationManager local sync buffer reached cap; re-snapshotting baseline",
            );
            const pendingLiveBeforeOverflow = new Set(this.liveDuringSyncKeys);
            this.localBuffer = [];
            this.localBufferOverflowed = false;
            this.liveDuringSyncKeys = pendingLiveBeforeOverflow;
            for (const key of Array.from(this.trackedSessions.keys())) {
              if (!key.startsWith("ep:")) {
                this.cancelPendingTurnCompleteTimer(key);
                this.trackedSessions.delete(key);
              }
            }
            runLocalSnapshot();
            return;
          }
          for (const session of snapshot) {
            const excluded = isNotificationExcludedSession(session);
            if (excluded) {
              this.setTrackedSession(session.id, {
                status: session.status,
                lastError: session.lastError,
                updatedAt: session.updatedAt,
                pendingRequestIds: new Set<string>(),
                foregroundActive: false,
                excluded: true,
              });
              continue;
            }
            const pending = notificationRequests(session);
            const foregroundPending = pending.filter((p) => !p.origin);
            const seededPending = new Set<string>();
            for (const interaction of pending) {
              const reqKey = `${session.id}:${interaction.requestId}`;
              // Exclude interactions observed live during the snapshot scan from
              // both `seededPending` and `notifiedRequestKeys` so buffer drain emits them once.
              if (!this.liveDuringSyncKeys.has(reqKey)) {
                seededPending.add(interaction.requestId);
                this.recordNotifiedRequestKey(reqKey);
              } else if (
                !this.localBuffer.some(
                  (d) =>
                    d.type === "session_upsert" &&
                    d.session?.id === session.id &&
                    notificationRequests(d.session).some(
                      (p) => p.requestId === interaction.requestId,
                    ),
                )
              ) {
                // Live approval observed before an overflow reset is still pending in the
                // replacement snapshot — emit it once now and mark it baselined.
                seededPending.add(interaction.requestId);
                if (!this.notifiedRequestKeys.has(reqKey)) {
                  this.recordNotifiedRequestKey(reqKey);
                  const kind =
                    interaction.kind === "user_input" ? "question" : "approval";
                  this.enqueueSessionNotification(session, kind);
                }
              }
            }
            this.setTrackedSession(session.id, {
              status: session.status,
              lastError: session.lastError,
              updatedAt: session.updatedAt,
              pendingRequestIds: seededPending,
              foregroundActive: isSessionForegroundActive(
                session,
                foregroundPending.length,
              ),
              excluded: false,
            });
          }
          this.localSyncing = false;
          this.localBaselineReady = true;
          const buffered = this.localBuffer;
          this.localBuffer = [];
          this.liveDuringSyncKeys.clear();
          for (const delta of buffered) {
            if (!isStillCurrentAttach()) {
              break;
            }
            this.handleSessionDelta(delta, "local");
          }
        })
        .catch((err) => {
          if (!isStillCurrentAttach()) {
            return;
          }
          logger.debug("NotificationManager local baseline scan failed:", err);
          this.localSyncing = false;
          this.localBaselineReady = true;
          const buffered = this.localBuffer;
          this.localBuffer = [];
          this.localBufferOverflowed = false;
          this.liveDuringSyncKeys.clear();
          for (const delta of buffered) {
            if (!isStillCurrentAttach()) {
              break;
            }
            this.handleSessionDelta(delta, "local");
          }
        });
    };

    // Attach-buffer-snapshot-drain for local sessions.
    this.offLocalGlobal = hub.subscribeGlobal(
      (delta) => {
        if (!isStillCurrentAttach()) {
          return;
        }
        if (this.localSyncing) {
          if (
            delta.type === "session_upsert" &&
            delta.session &&
            !isNotificationExcludedSession(delta.session)
          ) {
            // Always record live pending request IDs even after buffer overflow so
            // the replacement snapshot emits still-pending approvals once instead of
            // silently marking them as baselined.
            for (const interaction of notificationRequests(delta.session)) {
              const reqKey = `${delta.session.id}:${interaction.requestId}`;
              if (!this.notifiedRequestKeys.has(reqKey)) {
                this.liveDuringSyncKeys.add(reqKey);
              }
            }
          }
          if (this.localBuffer.length < MAX_LOCAL_SYNC_BUFFER) {
            this.localBuffer.push(delta);
          } else {
            this.localBufferOverflowed = true;
          }
          return;
        }
        this.handleSessionDelta(delta, "local");
      },
      { isBackground: true },
    );

    runLocalSnapshot();

    // Attach to EndpointManager for multi-endpoint Portal aggregation with immediate idle teardown.
    this.offRemoteFederated = this.endpointManager.subscribeFederatedEvents(
      (frame) => {
        if (!isStillCurrentAttach()) {
          return;
        }
        this.handleEndpointEvent(frame);
      },
      { immediateStopWhenIdle: true },
    );
  }

  private detachPortalWatchers(): void {
    this.watcherAttachGeneration++;
    this.offLocalGlobal?.();
    this.offLocalGlobal = undefined;
    this.offRemoteFederated?.();
    this.offRemoteFederated = undefined;
    this.localSyncing = false;
    this.localBaselineReady = false;
    this.localBuffer = [];
    this.localBufferOverflowed = false;
    this.liveDuringSyncKeys.clear();
    this.clearAllPendingTurnCompleteTimers();
    this.trackedSessions.clear();
    this.endpointSeeded.clear();
    this.endpointDisabled.clear();
  }

  // ==========================================================================
  // DISK & SECRET STORAGE PERSISTENCE
  // ==========================================================================

  private async loadMetadataFromDisk(force = false): Promise<void> {
    if (this.metadataLoaded && !this.metadataLoadFailed && !force) {
      return;
    }
    if (this.metadataLoadPromise && !force) {
      return this.metadataLoadPromise;
    }
    const doLoad = async (): Promise<void> => {
      const filePath = this.storageFilePath;
      if (!filePath) {
        this.inMemoryFallbackStore = true;
        this.metadataLoaded = true;
        this.metadataLoadFailed = false;
        return;
      }
      this.inMemoryFallbackStore = false;
      const loadedMap = new Map<string, StoredPushSubscriptionMeta>();
      try {
        const raw = await fs.readFile(filePath, "utf8");
        const parsed = STORED_FILE_SCHEMA.safeParse(parseJsonSafe(raw));
        if (!parsed.success) {
          logger.warn(
            `Malformed push subscription metadata at ${filePath}; refusing to overwrite`,
          );
          this.metadataLoaded = false;
          this.metadataLoadFailed = true;
          throw new NotificationOperationError(
            503,
            "notifications_storage_unavailable",
            "Push subscription metadata file is malformed; run 'Agent Maestro: Clear Podium Push Subscriptions' in VS Code to reset.",
          );
        }
        for (const item of parsed.data.subscriptions.slice(
          0,
          MAX_PUSH_SUBSCRIPTIONS,
        )) {
          loadedMap.set(item.id, {
            ...item,
            preferences: normalizeNotificationPreferences(item.preferences),
          });
        }
        this.subscriptions.clear();
        for (const [id, item] of loadedMap) {
          this.subscriptions.set(id, item);
        }
        this.metadataLoaded = true;
        this.metadataLoadFailed = false;
      } catch (err) {
        if (err instanceof NotificationOperationError) {
          throw err;
        }
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          this.subscriptions.clear();
          this.metadataLoaded = true;
          this.metadataLoadFailed = false;
          return;
        }
        logger.warn(`Failed to load push subscriptions from ${filePath}:`, err);
        this.metadataLoaded = false;
        this.metadataLoadFailed = true;
        throw new NotificationOperationError(
          503,
          "notifications_storage_unavailable",
          "Failed to read push subscription metadata from disk",
        );
      }
    };

    const p = doLoad();
    this.metadataLoadPromise = p;
    try {
      await p;
    } finally {
      if (this.metadataLoadPromise === p) {
        this.metadataLoadPromise = null;
      }
    }
  }

  private async persistMetadataToDisk(): Promise<void> {
    const filePath = this.storageFilePath;
    if (!filePath || this.inMemoryFallbackStore) {
      return;
    }
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const payload = JSON.stringify(
      {
        v: 1,
        subscriptions: Array.from(this.subscriptions.values()),
      },
      null,
      2,
    );
    const tmpPath = `${filePath}.${randomUUID()}.tmp`;
    await fs.writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    try {
      await fs.rename(tmpPath, filePath);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Reconciles the non-repeating keyed auth revision in `SecretStorage`
   * (`agent-maestro.podiumPushAuthState.<port>`).
   * - Reload with unchanged Admin API Key retains the existing `revisionId`.
   * - Any real change (`unset -> set`, `set -> rotated`, `set -> unset`) mints a
   *   fresh UUIDv4 `revisionId`, revoking prior enrollments permanently (never repeating `"unset"`).
   */
  private async reconcileAuthRevision(
    createIfMissing: boolean,
    options?: {
      snapshotKeys?: ApiKeys;
      snapshotAuthGen?: number;
      forceMint?: boolean;
    },
  ): Promise<string | null> {
    const run = async (): Promise<string | null> => {
      const capturedGen = options?.snapshotAuthGen ?? this._authGeneration;
      const keys =
        options?.snapshotKeys ?? this.cloneApiKeys(this.getApiKeys());
      const mustMint = Boolean(
        options?.forceMint || this.forceMintAuthRevision,
      );
      const publish = (
        revId: string | null,
        markLoaded = true,
      ): string | null => {
        if (capturedGen === this._authGeneration) {
          this.currentAuthRevisionId = revId;
          if (markLoaded) {
            this.authRevisionLoaded = true;
          }
        }
        return revId;
      };

      if (keys.admin.status === "locked") {
        return publish(null, false);
      }
      if (!this.context.secrets) {
        return publish(null, false);
      }

      const computeMac = (hmacKeyHex: string): string => {
        if (keys.admin.status !== "set") {
          return "unset";
        }
        return createHmac("sha256", Buffer.from(hmacKeyHex, "hex"))
          .update(keys.admin.value, "utf8")
          .digest("hex");
      };

      let rawStored: string | undefined;
      try {
        rawStored = await this.context.secrets.get(this.authStateSecretKey);
      } catch (err) {
        logger.error(
          "Failed to read push auth revision from SecretStorage:",
          err,
        );
        // Do NOT mark `authRevisionLoaded = true` on transient read failure so later
        // refreshes retry SecretStorage and surface `secretLocked` accurately.
        publish(null, false);
        throw new NotificationOperationError(
          503,
          "notifications_secret_locked",
          "VS Code SecretStorage is locked or unavailable",
        );
      }

      const parsed = rawStored
        ? AUTH_STATE_ENVELOPE_SCHEMA.safeParse(parseJsonSafe(rawStored))
        : null;

      if (!mustMint && parsed?.success) {
        const expectedMac = computeMac(parsed.data.hmacKey);
        if (constantTimeEqual(parsed.data.adminKeyMac, expectedMac)) {
          return publish(parsed.data.revisionId, true);
        }
      }

      if (!createIfMissing && this.subscriptions.size === 0) {
        this.forceMintAuthRevision = false;
        return publish(null, true);
      }

      // Mint a fresh non-repeating revisionId with a new random 32-byte HMAC key.
      // Only a single active port owner runs `NotificationManager` for this port.
      const freshHmacKey = randomBytes(32).toString("hex");
      const freshEnvelope: StoredAuthStateEnvelope = {
        v: 1,
        revisionId: randomUUID(),
        hmacKey: freshHmacKey,
        adminKeyMac: computeMac(freshHmacKey),
      };
      const serializedEnvelope = JSON.stringify(freshEnvelope);
      this.lastWrittenAuthRaw = serializedEnvelope;
      this.pendingSelfAuthWrites++;
      this.expectedSelfAuthEchoes++;
      try {
        await this.context.secrets.store(
          this.authStateSecretKey,
          serializedEnvelope,
        );
      } catch (err) {
        this.expectedSelfAuthEchoes = Math.max(
          0,
          this.expectedSelfAuthEchoes - 1,
        );
        if (this.expectedSelfAuthEchoes === 0) {
          this.lastWrittenAuthRaw = null;
        }
        logger.error(
          "Failed to store push auth revision in SecretStorage:",
          err,
        );
        // Keep `forceMintAuthRevision = true` latched so returning to an old key
        // later cannot reuse the pre-rotation SecretStorage MAC!
        this.forceMintAuthRevision = true;
        publish(null, false);
        throw new NotificationOperationError(
          503,
          "notifications_secret_locked",
          "Failed to persist push notification auth state in VS Code SecretStorage",
        );
      } finally {
        this.pendingSelfAuthWrites = Math.max(
          0,
          this.pendingSelfAuthWrites - 1,
        );
        if (
          this.pendingSelfAuthWrites === 0 &&
          this.expectedSelfAuthEchoes === 0
        ) {
          this.lastWrittenAuthRaw = null;
        }
      }
      if (capturedGen === this._authGeneration) {
        this.forceMintAuthRevision = false;
      }
      return publish(freshEnvelope.revisionId, true);
    };

    const next = this.authRevisionLock.then(run, run);
    this.authRevisionLock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async readExistingVapidKeypair(options?: {
    markLockedOnError?: boolean;
    throwOnReadError?: boolean;
  }): Promise<LoadedVapidKeypair | null> {
    if (this.pendingVapidEchoCheck) {
      await this.pendingVapidEchoCheck;
    }
    if (this.cachedVapid) {
      return this.cachedVapid;
    }
    if (!this.context.secrets) {
      if (options?.markLockedOnError !== false) {
        this.vapidSecretLocked = true;
      }
      if (options?.throwOnReadError) {
        throw new NotificationOperationError(
          503,
          "notifications_secret_locked",
          "VS Code SecretStorage is unavailable",
        );
      }
      return null;
    }
    const startSeq = this.secretRefreshSeq;
    let raw: string | undefined;
    try {
      raw = await this.context.secrets.get(this.vapidSecretKey);
    } catch (err) {
      logger.error("Failed to read VAPID keypair from SecretStorage:", err);
      if (options?.markLockedOnError !== false) {
        this.vapidSecretLocked = true;
      }
      if (options?.throwOnReadError) {
        throw new NotificationOperationError(
          503,
          "notifications_secret_locked",
          "VS Code SecretStorage is locked or unavailable",
        );
      }
      return null;
    }
    if (!raw) {
      this.vapidSecretLocked = false;
      this.vapidSecretCorrupt = false;
      this.vapidSecretMissing = this.subscriptions.size > 0;
      return null;
    }
    try {
      const loaded = importVapidKeypair(parseJsonSafe(raw));
      if (this.secretRefreshSeq === startSeq) {
        this.cachedVapid = loaded;
        this.vapidSecretLocked = false;
        this.vapidSecretCorrupt = false;
        this.vapidSecretMissing = false;
      }
      return loaded;
    } catch (err) {
      logger.error("Stored VAPID keypair in SecretStorage is corrupt:", err);
      this.vapidSecretCorrupt = true;
      this.vapidSecretMissing = false;
      if (options?.throwOnReadError) {
        throw new NotificationOperationError(
          503,
          "notifications_secret_corrupt",
          "Stored push VAPID keypair is corrupt. Run 'Agent Maestro: Clear Podium Push Subscriptions' in VS Code to reset.",
        );
      }
      return null;
    }
  }

  /**
   * Lazily loads or creates the per-port VAPID keypair in `SecretStorage`.
   * Serialized via `withMutationLock` + `vapidInitPromise`.
   */
  async ensureVapidKeypair(): Promise<LoadedVapidKeypair> {
    if (this.pendingVapidEchoCheck) {
      await this.pendingVapidEchoCheck;
    }
    if (this.cachedVapid) {
      return this.cachedVapid;
    }
    if (this.vapidInitPromise) {
      return this.vapidInitPromise;
    }
    this.vapidInitPromise = this.withMutationLock(async () => {
      if (this.cachedVapid) {
        return this.cachedVapid;
      }
      if (!this.context.secrets) {
        this.vapidSecretLocked = true;
        throw new NotificationOperationError(
          503,
          "notifications_secret_locked",
          "VS Code SecretStorage is unavailable",
        );
      }
      let raw: string | undefined;
      try {
        raw = await this.context.secrets.get(this.vapidSecretKey);
      } catch (err) {
        logger.error("Failed to read VAPID keypair from SecretStorage:", err);
        this.vapidSecretLocked = true;
        throw new NotificationOperationError(
          503,
          "notifications_secret_locked",
          "VS Code SecretStorage is locked or unavailable",
        );
      }
      if (raw) {
        try {
          const loaded = importVapidKeypair(parseJsonSafe(raw));
          this.cachedVapid = loaded;
          this.vapidSecretLocked = false;
          this.vapidSecretCorrupt = false;
          return loaded;
        } catch (err) {
          logger.error(
            "Stored VAPID keypair in SecretStorage is corrupt:",
            err,
          );
          this.vapidSecretCorrupt = true;
          throw new NotificationOperationError(
            503,
            "notifications_secret_corrupt",
            "Stored push VAPID keypair is corrupt. Run 'Agent Maestro: Clear Podium Push Subscriptions' in VS Code to reset.",
          );
        }
      }

      const fresh = generateVapidKeypair();
      const envelope: StoredVapidKeypair = {
        v: 1,
        publicKey: fresh.publicKey,
        privateKeyJwk: fresh.privateKeyJwk,
      };
      const serializedVapid = JSON.stringify(envelope);
      this.lastWrittenVapidRaw = serializedVapid;
      this.pendingSelfVapidWrites++;
      this.expectedSelfVapidEchoes++;
      try {
        await this.context.secrets.store(this.vapidSecretKey, serializedVapid);
      } catch (err) {
        this.expectedSelfVapidEchoes = Math.max(
          0,
          this.expectedSelfVapidEchoes - 1,
        );
        if (this.expectedSelfVapidEchoes === 0) {
          this.lastWrittenVapidRaw = undefined;
        }
        logger.error("Failed to store VAPID keypair in SecretStorage:", err);
        this.vapidSecretLocked = true;
        throw new NotificationOperationError(
          503,
          "notifications_secret_locked",
          "Failed to save push VAPID keypair in VS Code SecretStorage",
        );
      } finally {
        this.pendingSelfVapidWrites = Math.max(
          0,
          this.pendingSelfVapidWrites - 1,
        );
        if (
          this.pendingSelfVapidWrites === 0 &&
          this.expectedSelfVapidEchoes === 0
        ) {
          this.lastWrittenVapidRaw = undefined;
        }
      }
      this.cachedVapid = fresh;
      this.vapidSecretLocked = false;
      this.vapidSecretCorrupt = false;
      this.vapidSecretMissing = false;
      this.jwtCache.clear();
      // If pre-existing subscriptions were enrolled against a previously deleted/missing
      // VAPID keypair, invalidate their old gateway acceptance timestamps and mark them
      // `vapid_mismatch` so Away Mode is never armed from verification under a lost key.
      if (this.subscriptions.size > 0) {
        const nowIso = new Date(this.now()).toISOString();
        let mutated = false;
        const prevRecords = new Map<string, StoredPushSubscriptionMeta>();
        for (const [subId, sub] of this.subscriptions.entries()) {
          if (
            sub.lastAcceptedAt !== undefined ||
            sub.lastErrorCode !== "vapid_mismatch" ||
            sub.consecutiveFailures < MAX_CONSECUTIVE_PUSH_FAILURES
          ) {
            prevRecords.set(subId, { ...sub });
            this.subscriptions.set(subId, {
              ...sub,
              lastAcceptedAt: undefined,
              lastErrorAt: nowIso,
              lastErrorCode: "vapid_mismatch",
              consecutiveFailures: MAX_CONSECUTIVE_PUSH_FAILURES,
              updatedAt: nowIso,
            });
            mutated = true;
          }
        }
        if (mutated) {
          try {
            await this.persistMetadataToDisk();
          } catch (err) {
            logger.warn(
              "Failed to persist VAPID rotation invalidation for existing subscriptions:",
              err,
            );
            // Keep the in-memory invalidation active so Away Mode never arms on stale records.
            void prevRecords;
          }
        }
      }
      this.reconcilePortalLifecycle();
      this.notifyApprovalResponderIfChanged();
      return fresh;
    }).finally(() => {
      this.vapidInitPromise = null;
    });
    return this.vapidInitPromise;
  }

  private async storeSubscriptionSecret(
    id: string,
    secretRef: string,
    envelope: StoredPushSecretEnvelope,
  ): Promise<void> {
    if (!this.context.secrets) {
      throw new NotificationOperationError(
        503,
        "notifications_secret_locked",
        "VS Code SecretStorage is unavailable",
      );
    }
    const key = this.makeSubSecretKey(id, secretRef);
    try {
      await this.context.secrets.store(key, JSON.stringify(envelope));
      this.secretCache.set(key, envelope);
    } catch (err) {
      logger.error(`Failed to save SecretStorage key for push sub ${id}:`, err);
      throw new NotificationOperationError(
        503,
        "notifications_secret_locked",
        "Failed to save push subscription keys in VS Code SecretStorage",
      );
    }
  }

  private async readSubscriptionSecret(
    sub: StoredPushSubscriptionMeta,
  ): Promise<StoredPushSecretEnvelope | null> {
    const key = this.makeSubSecretKey(sub.id, sub.secretRef);
    const cached = this.secretCache.get(key);
    if (cached) {
      return cached;
    }
    if (!this.context.secrets) {
      throw new NotificationOperationError(
        503,
        "notifications_secret_locked",
        "VS Code SecretStorage is unavailable",
      );
    }
    let raw: string | undefined;
    try {
      raw = await this.context.secrets.get(key);
    } catch (err) {
      logger.error(
        `Failed to read SecretStorage key for push sub ${sub.id}:`,
        err,
      );
      throw new NotificationOperationError(
        503,
        "notifications_secret_locked",
        "VS Code SecretStorage is locked or unavailable",
      );
    }
    if (!raw) {
      return null;
    }
    const parsed = SECRET_ENVELOPE_SCHEMA.safeParse(parseJsonSafe(raw));
    if (!parsed.success) {
      return null;
    }
    this.secretCache.set(key, parsed.data);
    return parsed.data;
  }

  private async deleteSubscriptionSecret(
    id: string,
    secretRef: string,
  ): Promise<string | undefined> {
    const key = this.makeSubSecretKey(id, secretRef);
    this.secretCache.delete(key);
    if (!this.context.secrets) {
      return undefined;
    }
    try {
      await this.context.secrets.delete(key);
      return undefined;
    } catch (err) {
      logger.warn(
        `Failed to delete SecretStorage key for push sub ${id}:`,
        err,
      );
      return "Subscription was removed, but its previous key could not be deleted from SecretStorage";
    }
  }

  // ==========================================================================
  // PUBLIC API (ROUTES & COMMANDS)
  // ==========================================================================

  /** Pure read for `GET /api/v1/notifications/config` — never creates a VAPID key. */
  async getConfig(
    admittedAuthGen?: number,
  ): Promise<NotificationsConfigResponse> {
    const checkGen = admittedAuthGen ?? this._authGeneration;
    if (checkGen !== this._authGeneration) {
      throw new NotificationOperationError(
        409,
        "auth_state_changed",
        "Authentication state changed during request. Please sign in and retry.",
      );
    }
    await this.loadMetadataFromDisk();
    let authSecretLocked = false;
    if (
      (this.subscriptions.size > 0 || this.forceMintAuthRevision) &&
      !this.authRevisionLoaded
    ) {
      try {
        await this.reconcileAuthRevision(false);
      } catch (err) {
        if (
          err instanceof NotificationOperationError &&
          err.code === "notifications_secret_locked"
        ) {
          authSecretLocked = true;
        }
      }
    }
    const vapid = await this.readExistingVapidKeypair();
    if (checkGen !== this._authGeneration) {
      throw new NotificationOperationError(
        409,
        "auth_state_changed",
        "Authentication state changed during request. Please sign in and retry.",
      );
    }
    // If SecretStorage recovered since startup (e.g. keyring unlocked after a
    // transient boot error), reconcile watchers and Away Mode immediately so
    // `watcherEligible: true` never disagrees with actual watcher state.
    if (this.started && this.subscriptions.size > 0) {
      this.reconcilePortalLifecycle();
      this.notifyApprovalResponderIfChanged();
    }
    const keys = this.getApiKeys();
    const subscriptions = Array.from(this.subscriptions.values())
      .map((s) => this.toPublicView(s))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    return {
      notificationsAllowed: true,
      vapidPublicKey: vapid ? vapid.publicKey : null,
      vapidReady: Boolean(vapid),
      ...(this.vapidSecretLocked || authSecretLocked
        ? { secretLocked: true }
        : {}),
      ...(this.vapidSecretCorrupt ? { secretCorrupt: true } : {}),
      authRequired: keys.admin.status === "set",
      subscriptions,
    };
  }

  /** Lazily loads or generates VAPID keypair (`POST /api/v1/notifications/vapid-key`). */
  async ensurePublicVapidKey(
    admittedAuthGen?: number,
  ): Promise<{ vapidPublicKey: string }> {
    const checkGen = admittedAuthGen ?? this._authGeneration;
    this.consumeRateToken(
      this.mutationRateTimestamps,
      MUTATION_RATE_LIMIT_CAPACITY,
      MUTATION_RATE_LIMIT_WINDOW_MS,
    );
    if (checkGen !== this._authGeneration) {
      throw new NotificationOperationError(
        409,
        "auth_state_changed",
        "Authentication state changed during request. Please sign in and retry.",
      );
    }
    const loaded = await this.ensureVapidKeypair();
    if (checkGen !== this._authGeneration) {
      throw new NotificationOperationError(
        409,
        "auth_state_changed",
        "Authentication state changed during request. Please sign in and retry.",
      );
    }
    return { vapidPublicKey: loaded.publicKey };
  }

  /** Lookup current device's subscription by endpoint without exposing others. */
  async lookupSubscription(
    rawEndpoint: string,
    admittedAuthGen?: number,
  ): Promise<{ subscription: PushSubscriptionPublicView | null }> {
    const checkGen = admittedAuthGen ?? this._authGeneration;
    this.consumeRateToken(
      this.lookupRateTimestamps,
      LOOKUP_RATE_LIMIT_CAPACITY,
      LOOKUP_RATE_LIMIT_WINDOW_MS,
    );
    if (checkGen !== this._authGeneration) {
      throw new NotificationOperationError(
        409,
        "auth_state_changed",
        "Authentication state changed during request. Please sign in and retry.",
      );
    }
    await this.loadMetadataFromDisk();
    if (this.subscriptions.size > 0 && !this.authRevisionLoaded) {
      try {
        await this.reconcileAuthRevision(false);
      } catch {
        // Ignore; auth-match evaluates safely to false.
      }
    }
    if (checkGen !== this._authGeneration) {
      throw new NotificationOperationError(
        409,
        "auth_state_changed",
        "Authentication state changed during request. Please sign in and retry.",
      );
    }
    let normalized;
    try {
      normalized = normalizeAndValidatePushEndpointUrl(
        rawEndpoint,
        this.transportOptions,
      );
    } catch (err) {
      if (err instanceof PushEndpointValidationError) {
        throw new NotificationOperationError(400, err.code, err.message);
      }
      throw new NotificationOperationError(
        400,
        "invalid_push_endpoint",
        "Invalid push endpoint URL",
      );
    }

    for (const sub of this.subscriptions.values()) {
      if (sub.endpointHash === normalized.endpointHash) {
        return { subscription: this.toPublicView(sub) };
      }
    }
    return { subscription: null };
  }

  /**
   * Enrolls, updates, or conditionally replaces (`replaceOnly: true`) a push subscription.
   * Uses `admittedAuthGen` stamped synchronously in middleware before async body parsing.
   */
  async upsertSubscription(
    input: {
      endpoint: string;
      previousEndpoint?: string;
      replaceOnly?: boolean;
      keys: { p256dh: string; auth: string };
      label?: string;
      preferences?: Partial<NotificationPreferences>;
      originHeader?: string;
    },
    admittedAuthGen: number,
  ): Promise<{ subscription: PushSubscriptionPublicView; created: boolean }> {
    this.consumeRateToken(
      this.mutationRateTimestamps,
      MUTATION_RATE_LIMIT_CAPACITY,
      MUTATION_RATE_LIMIT_WINDOW_MS,
    );

    if (this.getApiKeys().admin.status === "locked") {
      throw new NotificationOperationError(
        503,
        "notifications_secret_locked",
        "Admin API key is locked in SecretStorage",
      );
    }

    if (input.replaceOnly && !input.previousEndpoint) {
      throw new NotificationOperationError(
        400,
        "invalid_request",
        "previousEndpoint is required when replaceOnly is true",
      );
    }

    let normalized;
    try {
      normalized = normalizeAndValidatePushEndpointUrl(
        input.endpoint,
        this.transportOptions,
      );
    } catch (err) {
      if (err instanceof PushEndpointValidationError) {
        throw new NotificationOperationError(400, err.code, err.message);
      }
      throw new NotificationOperationError(
        400,
        "invalid_push_endpoint",
        "Invalid push endpoint URL",
      );
    }

    let previousHash: string | undefined;
    if (input.previousEndpoint) {
      try {
        previousHash = normalizeAndValidatePushEndpointUrl(
          input.previousEndpoint,
          this.transportOptions,
        ).endpointHash;
      } catch (err) {
        if (err instanceof PushEndpointValidationError) {
          throw new NotificationOperationError(400, err.code, err.message);
        }
        throw new NotificationOperationError(
          400,
          "invalid_push_endpoint",
          "Invalid previousEndpoint URL",
        );
      }
    }

    if (admittedAuthGen !== this._authGeneration) {
      throw new NotificationOperationError(
        409,
        "auth_state_changed",
        "Authentication state changed during enrollment. Please sign in and retry.",
      );
    }

    // Ensure VAPID keypair exists for active subscriptions BEFORE key validation
    // so server self-key rejection (`ownVapidPublicKey`) works even on the very first enrollment.
    if (!input.replaceOnly) {
      await this.ensureVapidKeypair();
    } else if (!this.cachedVapid) {
      // Load existing VAPID public key without generating a new one on replaceOnly.
      // Fail closed (503) if SecretStorage is locked, corrupt, or missing so self-key
      // validation and delivery are never bypassed.
      const existingVapid = await this.readExistingVapidKeypair({
        markLockedOnError: false,
        throwOnReadError: true,
      });
      if (!existingVapid) {
        throw new NotificationOperationError(
          503,
          "notifications_secret_locked",
          "Server VAPID keypair is missing; re-enable notifications in Podium settings",
        );
      }
    }

    let validatedKeys;
    try {
      validatedKeys = validatePushSubscriptionKeys(
        input.keys.p256dh,
        input.keys.auth,
        this.cachedVapid?.publicKey,
      );
    } catch (err) {
      if (err instanceof WebPushCryptoError) {
        throw new NotificationOperationError(400, err.code, err.message);
      }
      throw new NotificationOperationError(
        400,
        "invalid_push_keys",
        "Invalid push subscription encryption keys",
      );
    }

    return await this.withMutationLock(async () => {
      await this.loadMetadataFromDisk();

      if (admittedAuthGen !== this._authGeneration) {
        throw new NotificationOperationError(
          409,
          "auth_state_changed",
          "Authentication state changed during enrollment. Please sign in and retry.",
        );
      }

      const currentRevId = await this.reconcileAuthRevision(!input.replaceOnly);
      if (admittedAuthGen !== this._authGeneration) {
        throw new NotificationOperationError(
          409,
          "auth_state_changed",
          "Authentication state changed during enrollment. Please sign in and retry.",
        );
      }
      if (!currentRevId && !input.replaceOnly) {
        throw new NotificationOperationError(
          503,
          "notifications_secret_locked",
          "Push notification auth state is unavailable",
        );
      }

      const findByHash = (
        hash: string,
      ): StoredPushSubscriptionMeta | undefined => {
        for (const sub of this.subscriptions.values()) {
          if (sub.endpointHash === hash) {
            return sub;
          }
        }
        return undefined;
      };

      const existingByNew = findByHash(normalized.endpointHash);
      const existingByPrev = previousHash
        ? findByHash(previousHash)
        : undefined;

      if (input.replaceOnly) {
        // Conditional replacement (used by sw.js pushsubscriptionchange & post-auth retry):
        // NEVER resurrects a deleted device and NEVER clears reauthRequired or muted.
        const target = existingByPrev;
        if (!target) {
          throw new NotificationOperationError(
            404,
            "subscription_not_found",
            "Subscription no longer exists",
          );
        }
        if (!this.isAuthMatched(target)) {
          throw new NotificationOperationError(
            409,
            "subscription_reauth_required",
            "Subscription requires re-enrollment in Podium settings after an Admin API Key change",
          );
        }
        if (existingByNew && existingByNew.id !== target.id) {
          throw new NotificationOperationError(
            409,
            "subscription_conflict",
            "Target push endpoint is already registered on another device",
          );
        }

        const freshSecretRef = randomUUID();
        const oldSecretRef = target.secretRef;
        await this.storeSubscriptionSecret(target.id, freshSecretRef, {
          v: 1,
          endpoint: normalized.endpointUrl,
          p256dh: validatedKeys.p256dh,
          auth: validatedKeys.auth,
        });

        if (admittedAuthGen !== this._authGeneration) {
          await this.deleteSubscriptionSecret(target.id, freshSecretRef);
          throw new NotificationOperationError(
            409,
            "auth_state_changed",
            "Authentication state changed during subscription renewal",
          );
        }

        const prevSnapshot = { ...target };
        const nowIso = new Date(this.now()).toISOString();
        const updated: StoredPushSubscriptionMeta = {
          ...target,
          endpointHash: normalized.endpointHash,
          endpointHost: normalized.bareHostname,
          // Strictly preserve id, label, preferences (incl. muted), and authRevisionId.
          secretRef: freshSecretRef,
          updatedAt: nowIso,
          // Reset delivery health because endpoint/keys changed — must be re-verified.
          lastAcceptedAt: undefined,
          lastErrorAt: undefined,
          lastErrorCode: undefined,
          consecutiveFailures: 0,
        };
        const replaceCheck = STORED_SUBSCRIPTION_SCHEMA.safeParse(updated);
        if (!replaceCheck.success) {
          await this.deleteSubscriptionSecret(target.id, freshSecretRef);
          throw new NotificationOperationError(
            400,
            "invalid_push_endpoint",
            "Push subscription metadata failed validation",
          );
        }
        this.subscriptions.set(updated.id, updated);
        try {
          await this.persistMetadataToDisk();
        } catch (err) {
          this.subscriptions.set(prevSnapshot.id, prevSnapshot);
          await this.deleteSubscriptionSecret(target.id, freshSecretRef);
          throw err;
        }
        await this.deleteSubscriptionSecret(target.id, oldSecretRef);

        this.reconcilePortalLifecycle();
        this.notifyApprovalResponderIfChanged();
        return { subscription: this.toPublicView(updated), created: false };
      }

      // Normal explicit enrollment / re-enrollment from authenticated UI.
      const existing = existingByNew ?? existingByPrev;
      const isCreate = !existing;
      if (isCreate && this.subscriptions.size >= MAX_PUSH_SUBSCRIPTIONS) {
        throw new NotificationOperationError(
          400,
          "max_subscriptions_reached",
          `Maximum of ${MAX_PUSH_SUBSCRIPTIONS} push devices reached. Remove an old device first.`,
        );
      }

      const id = existing ? existing.id : this.allocateUniqueSubscriptionId();
      const freshSecretRef = randomUUID();
      const oldSecretRef = existing?.secretRef;

      await this.storeSubscriptionSecret(id, freshSecretRef, {
        v: 1,
        endpoint: normalized.endpointUrl,
        p256dh: validatedKeys.p256dh,
        auth: validatedKeys.auth,
      });

      if (admittedAuthGen !== this._authGeneration) {
        await this.deleteSubscriptionSecret(id, freshSecretRef);
        throw new NotificationOperationError(
          409,
          "auth_state_changed",
          "Authentication state changed during enrollment. Please sign in and retry.",
        );
      }

      const nowIso = new Date(this.now()).toISOString();
      const registeredOrigin =
        normalizeOriginHeader(input.originHeader) ?? existing?.registeredOrigin;
      // Preserve saved label and preferences (including Do Not Disturb / `muted`)
      // whenever updating/re-enrolling an existing device via `POST /subscriptions`
      // (`PATCH /subscriptions/:id` is the explicit mutation endpoint for changing
      // preferences on an existing device). Apply `input.preferences` only on initial
      // creation (`!existing`), and update `label` on an existing device only when
      // the caller did not simply pass first-enrollment defaults via `previousEndpoint`.
      const mergedPrefs: NotificationPreferences =
        normalizeNotificationPreferences(
          existing
            ? { ...existing.preferences }
            : {
                ...DEFAULT_PREFERENCES,
                ...(input.preferences ?? {}),
              },
        );
      const label = existing
        ? existing.label
        : input.label !== undefined
          ? sanitizeDeviceLabel(input.label, normalized.bareHostname)
          : sanitizeDeviceLabel(undefined, normalized.bareHostname);

      const prevSnapshot = existing ? { ...existing } : undefined;
      // Preserve verified delivery health (`lastAcceptedAt`) ONLY when re-submitting the
      // exact same endpoint, encryption keys, and auth revision AND the device has not
      // already tripped the failure backoff (`consecutiveFailures < MAX_CONSECUTIVE_PUSH_FAILURES`)
      // or been invalidated by `vapid_mismatch` / `missing_secret`. When the user clicks
      // "Re-enable Push" on a degraded device, resetting `consecutiveFailures` and
      // `lastAcceptedAt` lets the device recover cleanly and re-verify with a test push.
      let preserveHealth = false;
      if (
        existing &&
        existing.endpointHash === normalized.endpointHash &&
        existing.authRevisionId === currentRevId &&
        existing.consecutiveFailures < MAX_CONSECUTIVE_PUSH_FAILURES &&
        existing.lastErrorCode !== "vapid_mismatch" &&
        existing.lastErrorCode !== "missing_secret"
      ) {
        try {
          const prevSecret = await this.readSubscriptionSecret(existing);
          if (
            prevSecret &&
            prevSecret.endpoint === normalized.endpointUrl &&
            prevSecret.p256dh === validatedKeys.p256dh &&
            prevSecret.auth === validatedKeys.auth
          ) {
            preserveHealth = true;
          }
        } catch {
          preserveHealth = false;
        }
      }

      // Final pre-commit authGeneration check after all async secret reads.
      if (admittedAuthGen !== this._authGeneration) {
        await this.deleteSubscriptionSecret(id, freshSecretRef);
        throw new NotificationOperationError(
          409,
          "auth_state_changed",
          "Authentication state changed during enrollment. Please sign in and retry.",
        );
      }

      const nextRecord: StoredPushSubscriptionMeta = {
        id,
        endpointHash: normalized.endpointHash,
        endpointHost: normalized.bareHostname,
        ...(registeredOrigin ? { registeredOrigin } : {}),
        authRevisionId: currentRevId!,
        label,
        secretRef: freshSecretRef,
        preferences: mergedPrefs,
        createdAt: existing ? existing.createdAt : nowIso,
        updatedAt: nowIso,
        lastAcceptedAt: preserveHealth ? existing?.lastAcceptedAt : undefined,
        lastErrorAt: preserveHealth ? existing?.lastErrorAt : undefined,
        lastErrorCode: preserveHealth ? existing?.lastErrorCode : undefined,
        consecutiveFailures: preserveHealth
          ? (existing?.consecutiveFailures ?? 0)
          : 0,
      };
      const recordCheck = STORED_SUBSCRIPTION_SCHEMA.safeParse(nextRecord);
      if (!recordCheck.success) {
        await this.deleteSubscriptionSecret(id, freshSecretRef);
        throw new NotificationOperationError(
          400,
          "invalid_push_endpoint",
          "Push subscription metadata failed validation",
        );
      }

      this.subscriptions.set(id, nextRecord);
      try {
        await this.persistMetadataToDisk();
      } catch (err) {
        if (prevSnapshot) {
          this.subscriptions.set(id, prevSnapshot);
        } else {
          this.subscriptions.delete(id);
        }
        await this.deleteSubscriptionSecret(id, freshSecretRef);
        throw err;
      }

      if (oldSecretRef) {
        await this.deleteSubscriptionSecret(id, oldSecretRef);
      }

      this.reconcilePortalLifecycle();
      this.notifyApprovalResponderIfChanged();
      return { subscription: this.toPublicView(nextRecord), created: isCreate };
    });
  }

  private allocateUniqueSubscriptionId(): string {
    let id = generateSubscriptionId();
    while (this.subscriptions.has(id)) {
      id = generateSubscriptionId();
    }
    return id;
  }

  /** Updates device label and/or preferences (`PATCH`). Never modifies `authRevisionId`. */
  async updateSubscription(
    id: string,
    patch: {
      label?: string;
      preferences?: Partial<NotificationPreferences>;
    },
    admittedAuthGen?: number,
  ): Promise<PushSubscriptionPublicView> {
    const checkGen = admittedAuthGen ?? this._authGeneration;
    if (checkGen !== this._authGeneration) {
      throw new NotificationOperationError(
        409,
        "auth_state_changed",
        "Authentication state changed during request. Please sign in and retry.",
      );
    }
    return await this.withMutationLock(async () => {
      await this.loadMetadataFromDisk();
      if (checkGen !== this._authGeneration) {
        throw new NotificationOperationError(
          409,
          "auth_state_changed",
          "Authentication state changed during request. Please sign in and retry.",
        );
      }
      if (this.subscriptions.size > 0 && !this.authRevisionLoaded) {
        await this.reconcileAuthRevision(false).catch(() => undefined);
      }
      if (checkGen !== this._authGeneration) {
        throw new NotificationOperationError(
          409,
          "auth_state_changed",
          "Authentication state changed during request. Please sign in and retry.",
        );
      }
      const existing = this.subscriptions.get(id);
      if (!existing) {
        throw new NotificationOperationError(
          404,
          "subscription_not_found",
          "Push subscription not found",
        );
      }

      const prevSnapshot = { ...existing };
      const updated: StoredPushSubscriptionMeta = {
        ...existing,
        label:
          patch.label !== undefined
            ? sanitizeDeviceLabel(patch.label, existing.endpointHost)
            : existing.label,
        preferences: normalizeNotificationPreferences({
          ...existing.preferences,
          ...(patch.preferences ?? {}),
        }),
        updatedAt: new Date(this.now()).toISOString(),
      };

      this.subscriptions.set(id, updated);
      try {
        await this.persistMetadataToDisk();
      } catch (err) {
        this.subscriptions.set(id, prevSnapshot);
        throw err;
      }

      this.reconcilePortalLifecycle();
      this.notifyApprovalResponderIfChanged();
      return this.toPublicView(updated);
    });
  }

  /** Deletes a single subscription and its SecretStorage keys (`DELETE /:id`). */
  async deleteSubscription(
    id: string,
    admittedAuthGen?: number,
  ): Promise<{ deleted: true; warning?: string }> {
    const checkGen = admittedAuthGen ?? this._authGeneration;
    if (checkGen !== this._authGeneration) {
      throw new NotificationOperationError(
        409,
        "auth_state_changed",
        "Authentication state changed during request. Please sign in and retry.",
      );
    }
    return await this.withMutationLock(async () => {
      await this.loadMetadataFromDisk();
      if (checkGen !== this._authGeneration) {
        throw new NotificationOperationError(
          409,
          "auth_state_changed",
          "Authentication state changed during request. Please sign in and retry.",
        );
      }
      const existing = this.subscriptions.get(id);
      if (!existing) {
        throw new NotificationOperationError(
          404,
          "subscription_not_found",
          "Push subscription not found",
        );
      }

      this.subscriptions.delete(id);
      this.cancelJobsForSubscription(id);
      try {
        await this.persistMetadataToDisk();
      } catch (err) {
        this.subscriptions.set(id, existing);
        throw err;
      }

      const warning = await this.deleteSubscriptionSecret(
        existing.id,
        existing.secretRef,
      );
      this.reconcilePortalLifecycle();
      this.notifyApprovalResponderIfChanged();
      return {
        deleted: true,
        ...(warning ? { warning } : {}),
      };
    });
  }

  /**
   * Atomically clears all push subscriptions for this port (`DELETE /subscriptions`
   * and VS Code command `agent-maestro.clearPodiumPushSubscriptions`).
   */
  async clearAllSubscriptions(options?: {
    resetCorruptVapid?: boolean;
    admittedAuthGen?: number;
    requireStartedOwnership?: boolean;
  }): Promise<{ deletedCount: number; warning?: string }> {
    const checkGen = options?.admittedAuthGen;
    const capturedEpoch = this.lifecycleEpoch;
    if (checkGen !== undefined && checkGen !== this._authGeneration) {
      throw new NotificationOperationError(
        409,
        "auth_state_changed",
        "Authentication state changed during request. Please sign in and retry.",
      );
    }
    if (options?.requireStartedOwnership && !this.started) {
      throw new NotificationOperationError(
        409,
        "port_ownership_lost",
        `This VS Code window is no longer serving Agent Maestro on port ${this.port}`,
      );
    }
    return await this.withMutationLock(async () => {
      if (
        options?.requireStartedOwnership &&
        (!this.started || capturedEpoch !== this.lifecycleEpoch)
      ) {
        throw new NotificationOperationError(
          409,
          "port_ownership_lost",
          `This VS Code window is no longer serving Agent Maestro on port ${this.port}`,
        );
      }
      if (checkGen !== undefined && checkGen !== this._authGeneration) {
        throw new NotificationOperationError(
          409,
          "auth_state_changed",
          "Authentication state changed during request. Please sign in and retry.",
        );
      }
      // Allow explicit clear command to recover even if the metadata JSON file was malformed.
      try {
        await this.loadMetadataFromDisk();
      } catch (err) {
        if (!options?.requireStartedOwnership) {
          throw err;
        }
        this.subscriptions.clear();
        this.metadataLoaded = true;
        this.metadataLoadFailed = false;
      }
      const existingList = Array.from(this.subscriptions.values());
      const prevMap = new Map(this.subscriptions);

      this.subscriptions.clear();
      this.clearPendingAndInFlightJobs();

      try {
        await this.persistMetadataToDisk();
      } catch (err) {
        for (const [k, v] of prevMap) {
          this.subscriptions.set(k, v);
        }
        throw err;
      }

      const warnings: string[] = [];
      for (const sub of existingList) {
        const w = await this.deleteSubscriptionSecret(sub.id, sub.secretRef);
        if (w) {
          warnings.push(w);
        }
      }

      if (options?.resetCorruptVapid && this.context.secrets) {
        this.cachedVapid = null;
        this.jwtCache.clear();
        this.vapidSecretCorrupt = false;
        this.vapidSecretLocked = false;
        this.vapidSecretMissing = false;
        this.lastWrittenVapidRaw = null;
        this.pendingSelfVapidWrites++;
        this.expectedSelfVapidEchoes++;
        try {
          await this.context.secrets.delete(this.vapidSecretKey);
        } catch (err) {
          this.expectedSelfVapidEchoes = Math.max(
            0,
            this.expectedSelfVapidEchoes - 1,
          );
          if (this.expectedSelfVapidEchoes === 0) {
            this.lastWrittenVapidRaw = undefined;
          }
          logger.warn(
            "Failed to delete VAPID keypair from SecretStorage:",
            err,
          );
          warnings.push("Failed to reset VAPID keypair in SecretStorage");
        } finally {
          this.pendingSelfVapidWrites = Math.max(
            0,
            this.pendingSelfVapidWrites - 1,
          );
          if (
            this.pendingSelfVapidWrites === 0 &&
            this.expectedSelfVapidEchoes === 0
          ) {
            this.lastWrittenVapidRaw = undefined;
          }
        }
      }

      this.reconcilePortalLifecycle();
      this.notifyApprovalResponderIfChanged();
      return {
        deletedCount: existingList.length,
        ...(warnings.length > 0 ? { warning: warnings[0] } : {}),
      };
    });
  }

  private async acquirePushSlot(): Promise<void> {
    if (this.activePushCount < MAX_CONCURRENT_PUSHES) {
      this.activePushCount++;
      return;
    }
    // Ownership of the freed slot is transferred directly inside `releasePushSlot()`
    // WITHOUT decrementing/re-incrementing `activePushCount` across a microtask boundary.
    await new Promise<void>((resolve) => {
      this.pushSlotWaiters.push(resolve);
    });
  }

  private releasePushSlot(): void {
    // Prioritize approval background pushes ahead of manual test push waiters,
    // and transfer the occupied slot directly without dropping below MAX_CONCURRENT_PUSHES.
    const approvalIdx = this.pendingJobs.findIndex((j) => j.isApproval);
    if (approvalIdx !== -1) {
      const [job] = this.pendingJobs.splice(approvalIdx, 1);
      if (job) {
        void this.executePushJob(job).finally(() => {
          this.releasePushSlot();
        });
        return;
      }
    }
    const waiter = this.pushSlotWaiters.shift();
    if (waiter) {
      // Keep `activePushCount` unchanged — ownership of this slot passes directly to `waiter`.
      waiter();
      return;
    }
    this.activePushCount = Math.max(0, this.activePushCount - 1);
    this.pumpPushQueue();
  }

  /** Sends a live encrypted RFC 8291 test push to a single subscription (`POST /:id/test`). */
  async sendTestNotification(
    id: string,
    admittedAuthGen?: number,
  ): Promise<PushTestResult> {
    const capturedAuthGen = admittedAuthGen ?? this._authGeneration;
    this.consumeRateToken(
      this.mutationRateTimestamps,
      MUTATION_RATE_LIMIT_CAPACITY,
      MUTATION_RATE_LIMIT_WINDOW_MS,
    );
    if (capturedAuthGen !== this._authGeneration) {
      throw new NotificationOperationError(
        409,
        "auth_state_changed",
        "Authentication state changed during test push. Please sign in and retry.",
      );
    }
    await this.loadMetadataFromDisk();
    if (this.subscriptions.size > 0 && !this.authRevisionLoaded) {
      await this.reconcileAuthRevision(false);
    }
    if (
      capturedAuthGen !== this._authGeneration ||
      !isBackgroundDeliveryEligible(this.getApiKeys())
    ) {
      throw new NotificationOperationError(
        409,
        "auth_state_changed",
        "Authentication state changed during test push. Please sign in and retry.",
      );
    }

    const sub = this.subscriptions.get(id);
    if (!sub) {
      throw new NotificationOperationError(
        404,
        "subscription_not_found",
        "Push subscription not found",
      );
    }
    if (!this.isAuthMatched(sub)) {
      throw new NotificationOperationError(
        409,
        "subscription_reauth_required",
        "This device was paused after an Admin API Key change. Re-enable notifications on that device first.",
      );
    }

    const capturedSecretRef = sub.secretRef;
    const vapid = await this.ensureVapidKeypair();
    const secret = await this.readSubscriptionSecret(sub);
    if (!secret) {
      await this.recordDeliveryOutcome(id, capturedSecretRef, capturedAuthGen, {
        kind: "missing_secret",
      });
      throw new NotificationOperationError(
        503,
        "notifications_secret_locked",
        "Push subscription keys are missing from SecretStorage. Re-enable notifications on this device.",
      );
    }

    await this.acquirePushSlot();
    try {
      // Final pre-dispatch guard after secret reads and concurrency slot wait.
      const latest = this.subscriptions.get(id);
      if (
        capturedAuthGen !== this._authGeneration ||
        !isBackgroundDeliveryEligible(this.getApiKeys())
      ) {
        throw new NotificationOperationError(
          409,
          "auth_state_changed",
          "Authentication state changed before test push dispatch.",
        );
      }
      if (!latest) {
        throw new NotificationOperationError(
          404,
          "subscription_not_found",
          "Push subscription was removed before test push dispatch.",
        );
      }
      if (latest.secretRef !== capturedSecretRef) {
        throw new NotificationOperationError(
          409,
          "subscription_updated",
          "Push subscription was updated concurrently; please retry the test.",
        );
      }
      if (!this.isAuthMatched(latest)) {
        throw new NotificationOperationError(
          409,
          "subscription_reauth_required",
          "This device was paused after an Admin API Key change. Re-enable notifications on that device first.",
        );
      }

      const payload: PodiumPushPayload = {
        v: 1,
        id: randomUUID(),
        kind: "test",
        title: "Agent Maestro Podium",
        body: "Test notification delivered successfully.",
        tag: computeNotificationTag("test"),
        url: "/podium",
        ts: new Date(this.now()).toISOString(),
      };

      const startedAt = this.now();
      const outcome = await this.dispatchEncryptedPush({
        sub: latest,
        secret,
        vapid,
        payload,
        ttlSeconds: 60,
        urgency: "normal",
        capturedAuthGen,
        capturedSecretRef,
      });
      const latencyMs = Math.max(0, this.now() - startedAt);

      if (outcome.ok) {
        return { ok: true, status: outcome.status, latencyMs };
      }
      return {
        ok: false,
        code: outcome.code,
        message: outcome.message,
        ...(outcome.removed ? { removed: true } : {}),
      };
    } finally {
      this.releasePushSlot();
    }
  }

  // ==========================================================================
  // EVENT DETECTION & REDACTED PAYLOAD GENERATION
  // ==========================================================================

  private cancelPendingTurnCompleteTimer(sessionId: string): void {
    const timer = this.pendingTurnCompleteTimers.get(sessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.pendingTurnCompleteTimers.delete(sessionId);
    }
  }

  private clearAllPendingTurnCompleteTimers(): void {
    for (const timer of this.pendingTurnCompleteTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingTurnCompleteTimers.clear();
  }

  private scheduleWaitingTurnComplete(session: UnifiedSession): void {
    this.cancelPendingTurnCompleteTimer(session.id);
    if (this.waitingTurnCompleteDebounceMs <= 0) {
      if (!this.isSessionOnCooldown(session.id, "turn_complete")) {
        this.enqueueSessionNotification(session, "turn_complete");
      }
      return;
    }
    const attachGen = this.watcherAttachGeneration;
    const epoch = this.lifecycleEpoch;
    const snapshot = session;
    const timer = setTimeout(() => {
      this.pendingTurnCompleteTimers.delete(snapshot.id);
      if (
        !this.started ||
        epoch !== this.lifecycleEpoch ||
        attachGen !== this.watcherAttachGeneration
      ) {
        return;
      }
      const current = this.trackedSessions.get(snapshot.id);
      if (
        !current ||
        current.excluded ||
        current.status !== "idle" ||
        current.foregroundActive
      ) {
        return;
      }
      if (!this.isSessionOnCooldown(snapshot.id, "turn_complete")) {
        this.enqueueSessionNotification(snapshot, "turn_complete");
      }
    }, this.waitingTurnCompleteDebounceMs);
    timer.unref?.();
    this.pendingTurnCompleteTimers.set(session.id, timer);
  }

  private setTrackedSession(
    sessionId: string,
    state: TrackedSessionState,
  ): void {
    if (this.trackedSessions.has(sessionId)) {
      this.trackedSessions.delete(sessionId);
    }
    this.trackedSessions.set(sessionId, state);
    while (this.trackedSessions.size > MAX_TRACKED_SESSIONS) {
      const oldestKey = this.trackedSessions.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.cancelPendingTurnCompleteTimer(oldestKey);
      this.trackedSessions.delete(oldestKey);
    }
  }

  private recordNotifiedRequestKey(key: string): void {
    if (this.notifiedRequestKeys.has(key)) {
      this.notifiedRequestKeys.delete(key);
    }
    this.notifiedRequestKeys.add(key);
    while (this.notifiedRequestKeys.size > MAX_NOTIFIED_REQUEST_KEYS) {
      const oldest = this.notifiedRequestKeys.values().next().value;
      if (oldest === undefined) {
        break;
      }
      this.notifiedRequestKeys.delete(oldest);
    }
  }

  private isSessionOnCooldown(
    sessionId: string,
    kind: "error" | "turn_complete",
  ): boolean {
    if (this.cooldownMs <= 0) {
      return false;
    }
    const key = `${sessionId}:${kind}`;
    const now = this.now();
    const last = this.sessionCooldowns.get(key);
    if (last !== undefined && now - last < this.cooldownMs) {
      return true;
    }
    this.sessionCooldowns.set(key, now);
    if (this.sessionCooldowns.size > MAX_TRACKED_SESSIONS) {
      for (const [k, ts] of this.sessionCooldowns) {
        if (now - ts >= this.cooldownMs) {
          this.sessionCooldowns.delete(k);
        }
      }
    }
    return false;
  }

  private cancelEndpointPendingTurnCompleteTimers(endpointId: string): void {
    const prefix = `ep:${endpointId}:`;
    for (const key of Array.from(this.pendingTurnCompleteTimers.keys())) {
      if (key.startsWith(prefix)) {
        this.cancelPendingTurnCompleteTimer(key);
      }
    }
  }

  private evictEndpointTrackedSessions(endpointId: string): void {
    const prefix = `ep:${endpointId}:`;
    this.cancelEndpointPendingTurnCompleteTimers(endpointId);
    for (const key of Array.from(this.trackedSessions.keys())) {
      if (key.startsWith(prefix)) {
        this.trackedSessions.delete(key);
      }
    }
  }

  private handleEndpointEvent(frame: EndpointManagerEvent): void {
    if (frame.event === "endpoint_status") {
      if (frame.data.status === "disabled") {
        this.endpointDisabled.add(frame.data.endpointId);
        this.endpointSeeded.delete(frame.data.endpointId);
        this.evictEndpointTrackedSessions(frame.data.endpointId);
      } else {
        this.endpointDisabled.delete(frame.data.endpointId);
        if (frame.data.status !== "connected") {
          // Cancel pending waiting_* -> idle debounce timers when a peer drops
          // out of `connected` while keeping trackedSessions intact for reconnect.
          this.cancelEndpointPendingTurnCompleteTimers(frame.data.endpointId);
        }
      }
      return;
    }

    if (frame.event === "endpoint_removed") {
      this.endpointDisabled.delete(frame.data.endpointId);
      this.endpointSeeded.delete(frame.data.endpointId);
      this.evictEndpointTrackedSessions(frame.data.endpointId);
      return;
    }

    if (frame.event === "endpoint_sessions_sync") {
      const {
        endpointId,
        sessions,
        isCachedReplay,
        upstreamActive,
        liveRequestKeys,
        bufferedRemovedErrors,
      } = frame.data;
      if (this.endpointDisabled.has(endpointId)) {
        // Ignore the empty sync emitted immediately after endpoint_status(disabled).
        return;
      }
      if (isCachedReplay && !upstreamActive) {
        // Offline/stale cached bootstrap replay from a prior disconnected session may
        // predate the period while push watchers were muted/detached; wait for the
        // fresh live snapshot sync. (When `upstreamActive` is true, another live client
        // is already keeping this peer's cache current, so seed silently from it.)
        return;
      }

      const liveKeys = new Set(liveRequestKeys ?? []);
      const isFirstSeed = !this.endpointSeeded.has(endpointId);

      if (isFirstSeed) {
        for (const session of sessions) {
          const excluded = isNotificationExcludedSession(session);
          if (excluded) {
            this.setTrackedSession(session.id, {
              status: session.status,
              lastError: session.lastError,
              updatedAt: session.updatedAt,
              pendingRequestIds: new Set<string>(),
              foregroundActive: false,
              excluded: true,
            });
            continue;
          }
          const pending = notificationRequests(session);
          const foregroundPending = pending.filter((p) => !p.origin);
          const pendingIds = new Set<string>();
          for (const interaction of pending) {
            const reqKey = `${session.id}:${interaction.requestId}`;
            pendingIds.add(interaction.requestId);
            if (liveKeys.has(reqKey) && !this.notifiedRequestKeys.has(reqKey)) {
              this.recordNotifiedRequestKey(reqKey);
              const kind =
                interaction.kind === "user_input" ? "question" : "approval";
              this.enqueueSessionNotification(session, kind);
            } else {
              this.recordNotifiedRequestKey(reqKey);
            }
          }
          this.setTrackedSession(session.id, {
            status: session.status,
            lastError: session.lastError,
            updatedAt: session.updatedAt,
            pendingRequestIds: pendingIds,
            foregroundActive: isSessionForegroundActive(
              session,
              foregroundPending.length,
            ),
            excluded: false,
          });
        }
        this.endpointSeeded.add(endpointId);
        // Emit terminal failure alerts for any `session_removed` with `reason` that
        // arrived live in `syncBuffer` while the initial peer snapshot was in flight.
        for (const rem of bufferedRemovedErrors ?? []) {
          if (rem.excluded) {
            this.cancelPendingTurnCompleteTimer(rem.sessionId);
            this.trackedSessions.delete(rem.sessionId);
            continue;
          }
          this.handleSessionDelta(
            {
              type: "session_removed",
              sessionId: rem.sessionId,
              reason: rem.reason,
            },
            endpointId,
          );
        }
        return;
      }

      // Subsequent reconnect sync on an already-enabled endpoint: diff against
      // tracked sessions (notify new approvals/errors, never turnComplete).
      const presentIds = new Set<string>();
      for (const session of sessions) {
        presentIds.add(session.id);
        this.processSessionUpsert(session, { suppressTurnComplete: true });
      }
      // Handle buffered removal errors BEFORE evicting absent tracked sessions
      // so `prev.excluded` / `prev.status === "error"` are preserved.
      for (const rem of bufferedRemovedErrors ?? []) {
        if (rem.excluded) {
          this.cancelPendingTurnCompleteTimer(rem.sessionId);
          this.trackedSessions.delete(rem.sessionId);
          continue;
        }
        this.handleSessionDelta(
          {
            type: "session_removed",
            sessionId: rem.sessionId,
            reason: rem.reason,
          },
          endpointId,
        );
      }
      const prefix = `ep:${endpointId}:`;
      for (const key of Array.from(this.trackedSessions.keys())) {
        if (key.startsWith(prefix) && !presentIds.has(key)) {
          this.cancelPendingTurnCompleteTimer(key);
          this.trackedSessions.delete(key);
        }
      }
      return;
    }

    if (frame.event === "session_upsert" || frame.event === "session_removed") {
      const parsed = parseFederatedSessionId(frame.data.sessionId);
      if (!parsed || parsed.scope !== "remote") {
        return;
      }
      if (
        this.endpointDisabled.has(parsed.endpointId) ||
        !this.endpointSeeded.has(parsed.endpointId)
      ) {
        return;
      }
      this.handleSessionDelta(frame.data, parsed.endpointId);
    }
  }

  private handleSessionDelta(delta: SessionDelta, scope: string): void {
    if (scope === "local" && !this.localBaselineReady) {
      return;
    }
    if (delta.type === "session_removed") {
      this.cancelPendingTurnCompleteTimer(delta.sessionId);
      const prev = this.trackedSessions.get(delta.sessionId);
      if (prev?.excluded) {
        this.trackedSessions.delete(delta.sessionId);
        return;
      }
      const isRemote = scope !== "local";
      const parsed = parseFederatedSessionId(delta.sessionId);
      const inner = parsed
        ? parsed.scope === "local"
          ? parsed.localSessionId
          : parsed.remoteSessionId
        : "";
      const agentId = parseSessionId(inner)?.agentId;

      if (
        delta.reason &&
        delta.reason.trim().length > 0 &&
        agentId &&
        prev?.status !== "error" &&
        !this.isSessionOnCooldown(delta.sessionId, "error")
      ) {
        // Fileless terminal failure (e.g. turn-1 failed before history write):
        // emit redacted error linking to generic `/podium` before eviction.
        this.enqueueGenericErrorNotification(agentId, isRemote);
      }
      if (prev) {
        this.trackedSessions.delete(delta.sessionId);
      }
      return;
    }

    if (delta.type === "session_upsert" && delta.session) {
      this.processSessionUpsert(delta.session, { suppressTurnComplete: false });
    }
  }

  private processSessionUpsert(
    session: UnifiedSession,
    options: { suppressTurnComplete: boolean },
  ): void {
    const prev = this.trackedSessions.get(session.id);
    if (isNotificationExcludedSession(session)) {
      this.cancelPendingTurnCompleteTimer(session.id);
      this.setTrackedSession(session.id, {
        status: session.status,
        lastError: session.lastError,
        updatedAt: session.updatedAt,
        pendingRequestIds: new Set<string>(),
        foregroundActive: false,
        excluded: true,
      });
      return;
    }

    const pending = notificationRequests(session);
    const nextPendingIds = new Set<string>();
    const foregroundPending = pending.filter((p) => !p.origin);
    const nextForegroundActive = isSessionForegroundActive(
      session,
      foregroundPending.length,
    );

    // 1. Approval / Question notifications
    if (pending.length > 0) {
      for (const interaction of pending) {
        nextPendingIds.add(interaction.requestId);
        const reqKey = `${session.id}:${interaction.requestId}`;
        if (
          !prev?.pendingRequestIds.has(interaction.requestId) &&
          !this.notifiedRequestKeys.has(reqKey)
        ) {
          this.recordNotifiedRequestKey(reqKey);
          const kind: "approval" | "question" =
            interaction.kind === "user_input" ? "question" : "approval";
          this.enqueueSessionNotification(session, kind);
        }
      }
    } else if (
      session.status === "waiting_approval" ||
      session.status === "waiting_question"
    ) {
      // Older peers can send only the waiting status.
      const statusChanged =
        prev === undefined ||
        prev.status !== session.status ||
        prev.updatedAt !== session.updatedAt;
      if (statusChanged) {
        const fallbackKey = `${session.id}:status:${session.status}:${session.updatedAt}`;
        if (!this.notifiedRequestKeys.has(fallbackKey)) {
          this.recordNotifiedRequestKey(fallbackKey);
          const kind: "approval" | "question" =
            session.status === "waiting_question" ? "question" : "approval";
          this.enqueueSessionNotification(session, kind);
        }
      }
    }

    // 2. Error notifications:
    // If `prev === undefined`, only alert when the session is actively created/updated
    // cleanly rather than an already-historical error evicted beyond baseline cap
    // (`status === "error"` with `updatedAt` older than 60s before now).
    const isFreshErrorWhenUntracked =
      prev !== undefined ||
      (() => {
        const updatedMs = Date.parse(session.updatedAt);
        return !Number.isFinite(updatedMs) || this.now() - updatedMs <= 60_000;
      })();
    const enteredError = session.status === "error" && prev?.status !== "error";
    const newLastError =
      Boolean(session.lastError) && session.lastError !== prev?.lastError;
    const errorTriggered =
      isFreshErrorWhenUntracked && (enteredError || newLastError);
    if (errorTriggered && !this.isSessionOnCooldown(session.id, "error")) {
      this.enqueueSessionNotification(session, "error");
    }

    // 3. Turn-complete notifications (default on; immediate on `running -> idle`,
    // debounced on foreground `waiting_* -> idle`, and mutually exclusive with error).
    // Filter to foreground pending interactions (`!p.origin`) so a concurrent
    // subagent approval never suppresses a genuine parent turn completion push
    // and never marks an idle parent as foreground-active.
    if (
      session.status !== "idle" ||
      nextForegroundActive ||
      errorTriggered ||
      options.suppressTurnComplete
    ) {
      this.cancelPendingTurnCompleteTimer(session.id);
    } else if (prev !== undefined && prev.foregroundActive) {
      if (prev.status === "running") {
        this.cancelPendingTurnCompleteTimer(session.id);
        if (!this.isSessionOnCooldown(session.id, "turn_complete")) {
          this.enqueueSessionNotification(session, "turn_complete");
        }
      } else {
        this.scheduleWaitingTurnComplete(session);
      }
    }

    this.setTrackedSession(session.id, {
      status: session.status,
      lastError: session.lastError,
      updatedAt: session.updatedAt,
      pendingRequestIds: nextPendingIds,
      foregroundActive: nextForegroundActive,
      excluded: false,
    });
  }

  private buildRedactedTitle(
    agentId: AgentId,
    kind: Exclude<PodiumNotificationKind, "test">,
    isRemote: boolean,
  ): string {
    const agentLabel = AGENT_LOCKSCREEN_LABELS[agentId] ?? "Agent";
    const eventLabel = EVENT_LOCKSCREEN_LABELS[kind];
    return isRemote
      ? `Remote · ${agentLabel} · ${eventLabel}`
      : `${agentLabel} · ${eventLabel}`;
  }

  private enqueueSessionNotification(
    session: UnifiedSession,
    kind: Exclude<PodiumNotificationKind, "test">,
  ): void {
    const parsedId = parseFederatedSessionId(session.id);
    const isRemote =
      parsedId?.scope === "remote" ||
      Boolean(session.endpointId && session.endpointId !== "local");
    const safeSessionId = isSafePodiumSessionId(session.id)
      ? session.id
      : undefined;
    const url = safeSessionId
      ? `/podium?session=${encodeURIComponent(safeSessionId)}`
      : "/podium";

    const payload: PodiumPushPayload = {
      v: 1,
      id: randomUUID(),
      kind,
      title: this.buildRedactedTitle(session.agentId, kind, isRemote),
      body: "Tap to review in Podium.",
      tag: computeNotificationTag(kind, safeSessionId),
      url,
      ...(safeSessionId ? { sessionId: safeSessionId } : {}),
      ts: new Date(this.now()).toISOString(),
      ...(kind === "approval" || kind === "question"
        ? { requireInteraction: true, renotify: true }
        : {}),
    };

    this.fanOutPayload(payload, kind, computePushTopic(kind, safeSessionId));
  }

  private enqueueGenericErrorNotification(
    agentId: AgentId,
    isRemote: boolean,
  ): void {
    const payload: PodiumPushPayload = {
      v: 1,
      id: randomUUID(),
      kind: "error",
      title: this.buildRedactedTitle(agentId, "error", isRemote),
      body: "Tap to review in Podium.",
      tag: computeNotificationTag("error"),
      url: "/podium",
      ts: new Date(this.now()).toISOString(),
    };

    this.fanOutPayload(payload, "error", undefined);
  }

  private fanOutPayload(
    payload: PodiumPushPayload,
    kind: Exclude<PodiumNotificationKind, "test">,
    topic: string | undefined,
  ): void {
    if (!this.started || !isBackgroundDeliveryEligible(this.getApiKeys())) {
      return;
    }
    const authGen = this._authGeneration;
    const isApproval = kind === "approval" || kind === "question";
    const ttlSeconds = isApproval ? 300 : 3600;
    const urgency: "high" | "normal" =
      isApproval || kind === "error" ? "high" : "normal";

    for (const sub of this.subscriptions.values()) {
      if (!this.isSubscriptionWatcherEligible(sub)) {
        continue;
      }
      if (kind === "turn_complete" && !sub.preferences.turnComplete) {
        continue;
      }

      if (this.pendingJobs.length >= MAX_PENDING_PUSH_JOBS) {
        const dropIdx = this.pendingJobs.findIndex((j) => !j.isApproval);
        if (dropIdx !== -1) {
          this.pendingJobs.splice(dropIdx, 1);
        } else if (!isApproval) {
          continue;
        } else {
          this.pendingJobs.shift();
        }
      }

      this.pendingJobs.push({
        subscriptionId: sub.id,
        secretRef: sub.secretRef,
        authGeneration: authGen,
        authRevisionId: sub.authRevisionId,
        payload,
        ttlSeconds,
        urgency,
        topic,
        isApproval,
      });
    }

    this.pumpPushQueue();
  }

  private isPreferenceEnabledForKind(
    sub: StoredPushSubscriptionMeta,
    kind: PodiumNotificationKind,
  ): boolean {
    if (kind === "turn_complete") {
      return sub.preferences.turnComplete;
    }
    return true;
  }

  private pumpPushQueue(): void {
    while (
      this.activePushCount < MAX_CONCURRENT_PUSHES &&
      this.pendingJobs.length > 0
    ) {
      const job = this.pendingJobs.shift()!;
      this.activePushCount++;
      void this.executePushJob(job).finally(() => {
        this.releasePushSlot();
      });
    }
  }

  private async executePushJob(job: QueuedPushJob): Promise<void> {
    if (
      !this.started ||
      job.authGeneration !== this._authGeneration ||
      !isBackgroundDeliveryEligible(this.getApiKeys())
    ) {
      return;
    }

    const sub = this.subscriptions.get(job.subscriptionId);
    if (
      !sub ||
      sub.secretRef !== job.secretRef ||
      sub.authRevisionId !== job.authRevisionId ||
      !this.isSubscriptionWatcherEligible(sub) ||
      !this.isPreferenceEnabledForKind(sub, job.payload.kind)
    ) {
      return;
    }

    let vapid: LoadedVapidKeypair | null;
    try {
      // Do not permanently lock background delivery on a transient keyring read hiccup.
      vapid = await this.readExistingVapidKeypair({ markLockedOnError: false });
    } catch {
      return;
    }
    if (!vapid) {
      // Missing or corrupt VAPID keypair: reconcile lifecycle & Away Mode immediately
      // so Away Mode never stays armed without a working delivery path.
      if (this.vapidSecretMissing || this.vapidSecretCorrupt) {
        this.reconcilePortalLifecycle();
        this.notifyApprovalResponderIfChanged();
      }
      return;
    }

    let secret: StoredPushSecretEnvelope | null;
    try {
      secret = await this.readSubscriptionSecret(sub);
    } catch {
      return;
    }
    if (!secret) {
      // Missing/corrupt subscription secret: retire device immediately so Away Mode
      // and background watchers do not stay active on an undeliverable device.
      await this.recordDeliveryOutcome(
        sub.id,
        job.secretRef,
        job.authGeneration,
        { kind: "missing_secret" },
      );
      return;
    }

    // Re-check authGeneration, subscription revision, and event preference immediately before socket dispatch.
    const latest = this.subscriptions.get(job.subscriptionId);
    if (
      !this.started ||
      job.authGeneration !== this._authGeneration ||
      !latest ||
      latest.secretRef !== job.secretRef ||
      !this.isSubscriptionWatcherEligible(latest) ||
      !this.isPreferenceEnabledForKind(latest, job.payload.kind)
    ) {
      return;
    }

    await this.dispatchEncryptedPush({
      sub: latest,
      secret,
      vapid,
      payload: job.payload,
      ttlSeconds: job.ttlSeconds,
      urgency: job.urgency,
      topic: job.topic,
      capturedAuthGen: job.authGeneration,
      capturedSecretRef: job.secretRef,
    });
  }

  private getOrBuildVapidAuth(
    audience: string,
    vapid: LoadedVapidKeypair,
  ): string {
    const now = this.now();
    const cached = this.jwtCache.get(audience);
    if (cached && cached.expiresAtMs - now > VAPID_JWT_REFRESH_BUFFER_MS) {
      return cached.authorization;
    }
    const built = buildVapidAuthorizationHeader({
      audience,
      vapid,
      subject: this.vapidSubject,
      nowMs: now,
      ttlSeconds: 3600,
    });
    this.jwtCache.set(audience, built);
    return built.authorization;
  }

  private async dispatchEncryptedPush(params: {
    sub: StoredPushSubscriptionMeta;
    secret: StoredPushSecretEnvelope;
    vapid: LoadedVapidKeypair;
    payload: PodiumPushPayload;
    ttlSeconds: number;
    urgency: "high" | "normal";
    topic?: string;
    capturedAuthGen: number;
    capturedSecretRef: string;
  }): Promise<
    | { ok: true; status: number }
    | { ok: false; code: string; message: string; removed?: boolean }
  > {
    let normalized;
    let encrypted;
    try {
      normalized = normalizeAndValidatePushEndpointUrl(
        params.secret.endpoint,
        this.transportOptions,
      );
      const keys = validatePushSubscriptionKeys(
        params.secret.p256dh,
        params.secret.auth,
        params.vapid.publicKey,
      );
      encrypted = encryptWebPushPayload(
        JSON.stringify(params.payload),
        keys.uaPublicBytes,
        keys.authBytes,
      );
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Failed to encrypt push payload";
      await this.recordDeliveryOutcome(
        params.sub.id,
        params.capturedSecretRef,
        params.capturedAuthGen,
        { kind: "rejected", errorCode: "invalid_subscription_data" },
      );
      return { ok: false, code: "invalid_subscription_data", message: msg };
    }

    const authorization = this.getOrBuildVapidAuth(
      normalized.audience,
      params.vapid,
    );
    const headers: Record<string, string> = {
      Authorization: authorization,
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      TTL: String(params.ttlSeconds),
      Urgency: params.urgency,
      ...(params.topic ? { Topic: params.topic } : {}),
    };

    const ctrl = new AbortController();
    this.inFlightControllers.set(ctrl, params.sub.id);
    let response: WebPushHttpResponse;
    try {
      response = await this.sendPushFn(
        {
          endpoint: normalized.endpointUrl,
          headers,
          body: encrypted.body,
          signal: ctrl.signal,
        },
        this.transportOptions,
      );
    } catch (err) {
      if (err instanceof PushTransportError) {
        if (err.code === "aborted") {
          return {
            ok: false,
            code: "aborted",
            message: "Push delivery was cancelled",
          };
        }
        const errorCode =
          err.code === "proxy_unsupported"
            ? "proxy_unsupported"
            : err.code === "ssrf_blocked"
              ? "push_ip_blocked"
              : err.code === "timeout"
                ? "gateway_timeout"
                : "network_error";
        await this.recordDeliveryOutcome(
          params.sub.id,
          params.capturedSecretRef,
          params.capturedAuthGen,
          { kind: "transient_error", errorCode },
        );
        return { ok: false, code: errorCode, message: err.message };
      }
      const message =
        err instanceof Error ? err.message : "Push gateway network error";
      await this.recordDeliveryOutcome(
        params.sub.id,
        params.capturedSecretRef,
        params.capturedAuthGen,
        { kind: "transient_error", errorCode: "network_error" },
      );
      return { ok: false, code: "network_error", message };
    } finally {
      this.inFlightControllers.delete(ctrl);
    }

    const status = response.status;
    if (status >= 200 && status < 300) {
      await this.recordDeliveryOutcome(
        params.sub.id,
        params.capturedSecretRef,
        params.capturedAuthGen,
        { kind: "accepted" },
      );
      return { ok: true, status };
    }

    if (status === 404 || status === 410) {
      const removed = await this.recordDeliveryOutcome(
        params.sub.id,
        params.capturedSecretRef,
        params.capturedAuthGen,
        { kind: "expired" },
      );
      return {
        ok: false,
        code: "subscription_expired",
        message:
          "Push subscription has expired on the browser push service and was removed. Re-enable notifications on this device.",
        removed,
      };
    }

    if (status === 401 || status === 403) {
      await this.recordDeliveryOutcome(
        params.sub.id,
        params.capturedSecretRef,
        params.capturedAuthGen,
        { kind: "vapid_mismatch" },
      );
      return {
        ok: false,
        code: "vapid_mismatch",
        message:
          "Push gateway rejected VAPID authentication. Re-enable notifications on this device to refresh its registration.",
      };
    }

    if (status >= 300 && status < 400) {
      await this.recordDeliveryOutcome(
        params.sub.id,
        params.capturedSecretRef,
        params.capturedAuthGen,
        { kind: "transient_error", errorCode: "gateway_redirect" },
      );
      return {
        ok: false,
        code: "gateway_redirect",
        message: "Push gateway returned an unsupported HTTP redirect",
      };
    }

    if (status === 400 || status === 413) {
      await this.recordDeliveryOutcome(
        params.sub.id,
        params.capturedSecretRef,
        params.capturedAuthGen,
        { kind: "rejected", errorCode: "gateway_rejected" },
      );
      return {
        ok: false,
        code: "gateway_rejected",
        message: `Push gateway rejected the request (HTTP ${status})`,
      };
    }

    const errorCode = status === 429 ? "gateway_rate_limited" : "gateway_error";
    await this.recordDeliveryOutcome(
      params.sub.id,
      params.capturedSecretRef,
      params.capturedAuthGen,
      { kind: "transient_error", errorCode },
    );
    return {
      ok: false,
      code: errorCode,
      message:
        status === 429
          ? "Push gateway rate-limited delivery; please retry shortly"
          : `Push gateway returned HTTP ${status}`,
    };
  }

  /**
   * Applies delivery outcomes strictly under `withMutationLock` AND only when
   * BOTH `capturedAuthGen === this._authGeneration` AND `current.secretRef === capturedSecretRef`
   * match — preventing stale responses from pruning or tainting renewed subscriptions.
   */
  private async recordDeliveryOutcome(
    subscriptionId: string,
    capturedSecretRef: string,
    capturedAuthGen: number,
    outcome:
      | { kind: "accepted" }
      | { kind: "expired" }
      | { kind: "vapid_mismatch" }
      | { kind: "missing_secret" }
      | { kind: "rejected"; errorCode: string }
      | { kind: "transient_error"; errorCode: string },
  ): Promise<boolean> {
    return await this.withMutationLock(async () => {
      if (capturedAuthGen !== this._authGeneration) {
        return false;
      }
      const current = this.subscriptions.get(subscriptionId);
      if (!current || current.secretRef !== capturedSecretRef) {
        return false;
      }

      const nowIso = new Date(this.now()).toISOString();

      if (outcome.kind === "expired") {
        this.subscriptions.delete(subscriptionId);
        try {
          await this.persistMetadataToDisk();
        } catch (err) {
          this.subscriptions.set(subscriptionId, current);
          logger.warn(
            `Failed to persist auto-pruned subscription ${subscriptionId}:`,
            err,
          );
          return false;
        }
        await this.deleteSubscriptionSecret(current.id, current.secretRef);
        this.reconcilePortalLifecycle();
        this.notifyApprovalResponderIfChanged();
        return true;
      }

      const prevSnapshot = { ...current };
      let next: StoredPushSubscriptionMeta;
      if (outcome.kind === "accepted") {
        next = {
          ...current,
          lastAcceptedAt: nowIso,
          lastErrorAt: undefined,
          lastErrorCode: undefined,
          consecutiveFailures: 0,
          updatedAt: nowIso,
        };
      } else if (outcome.kind === "vapid_mismatch") {
        next = {
          ...current,
          lastErrorAt: nowIso,
          lastErrorCode: "vapid_mismatch",
          consecutiveFailures: MAX_CONSECUTIVE_PUSH_FAILURES,
          updatedAt: nowIso,
        };
      } else if (outcome.kind === "missing_secret") {
        next = {
          ...current,
          lastErrorAt: nowIso,
          lastErrorCode: "missing_secret",
          consecutiveFailures: MAX_CONSECUTIVE_PUSH_FAILURES,
          updatedAt: nowIso,
        };
      } else {
        next = {
          ...current,
          lastErrorAt: nowIso,
          lastErrorCode: outcome.errorCode,
          consecutiveFailures: Math.min(
            MAX_CONSECUTIVE_PUSH_FAILURES,
            current.consecutiveFailures + 1,
          ),
          updatedAt: nowIso,
        };
      }

      this.subscriptions.set(subscriptionId, next);
      try {
        await this.persistMetadataToDisk();
      } catch (err) {
        this.subscriptions.set(subscriptionId, prevSnapshot);
        logger.debug(
          `Failed to persist push delivery stats for ${subscriptionId}:`,
          err,
        );
        return false;
      }

      this.reconcilePortalLifecycle();
      this.notifyApprovalResponderIfChanged();
      return false;
    });
  }
}
