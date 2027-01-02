import * as fsPromises from "fs/promises";

import { logger } from "../../utils/logger";
import { TurnJournal } from "../turnJournal";
import {
  AgentControlError,
  type AgentId,
  type ApprovalAction,
  type AuthorizedCwdIdentity,
  type InteractionKind,
  type InteractionOutcome,
  type InteractionQuestion,
  type InteractionReply,
  type PendingInteraction,
  type PendingInteractionOrigin,
  type SendMessageInput,
  type SendMessageResult,
  type SessionConfig,
  type SessionStatus,
  type SessionStreamEvent,
  type TurnFinishOutcome,
  type TurnFinishedEvent,
  makeSessionId,
} from "../types";
import {
  AcpClient,
  type AcpClientOptions,
  type AcpPermissionOption,
  type AcpPermissionRequest,
  AcpPreWriteClosedError,
  type AcpPromptResult,
  AcpPromptWriteError,
  AcpRpcError,
} from "./acpClient";
import { verifyAuthorizedDirectoryIdentity } from "./cwdValidation";
import { isSafeNativeId } from "./pathSafety";

export interface ManagedAcpRuntimeInfo {
  nativeId: string;
  cwd: string;
  status: SessionStatus;
  pid?: number;
  usesWindowsCmdWrapper: boolean;
  turnInFlight: boolean;
}

export interface AcpForm {
  questions: InteractionQuestion[];
  encode(
    answers: Record<string, string[]>,
  ): Record<string, unknown> | undefined;
}

export interface AcpManagedControllerOptions {
  agentId: AgentId;
  displayName: string;
  busyLockReason: string;
  readForm?: (params: Record<string, unknown>) => AcpForm | undefined;
  idleTimeoutMs?: number;
  closingWaitTimeoutMs?: number;
  platform?: NodeJS.Platform;
  /** Create an AcpClient bound to callbacks for a specific session and working directory. */
  createClient: (
    nativeId: string,
    cwd: string,
    callbacks: Pick<
      AcpClientOptions,
      | "onElicitation"
      | "onPermissionRequest"
      | "onSessionUpdate"
      | "onVendorNotification"
      | "onClose"
    >,
    preSpawnContext?: unknown,
  ) => AcpClient;
  /** Optional pre-spawn/pre-send external lock check. Throw `AgentControlError("session_busy", ...)` if busy. */
  assertNotExternallyLocked: (nativeId: string) => Promise<void>;
  /** Create an AcpClient bound to callbacks for a new session (nativeId unknown until `session/new`). */
  createClientForNew?: (
    cwd: string,
    callbacks: Pick<
      AcpClientOptions,
      | "onElicitation"
      | "onPermissionRequest"
      | "onSessionUpdate"
      | "onVendorNotification"
      | "onClose"
    >,
    requestedConfig?: SessionConfig,
  ) => AcpClient;
  /** Optional hook called right before `createClient` + `session/load` (e.g. snapshot pre-spawn lock files, verify launch cwd). */
  beforeSpawn?: (nativeId: string, cwd: string) => Promise<unknown>;
  /** Optional hook called right after `session/load` succeeds (e.g. record Windows wrapper PID & configOptions). */
  afterLoad?: (
    nativeId: string,
    info: {
      pid?: number;
      usesWindowsCmdWrapper: boolean;
      spawnStartedAtMs: number;
      loadResolvedAtMs: number;
      preSpawnContext: unknown;
      loadResult: Record<string, unknown>;
      /** Config/mode updates that arrived BEFORE the `session/load` JSON-RPC reply on the wire. */
      preReplyUpdates: Array<Record<string, unknown>>;
      /** Config/mode updates that arrived AFTER the `session/load` JSON-RPC reply (same stdout chunk). */
      postReplyUpdates: Array<Record<string, unknown>>;
      client: AcpClient;
    },
  ) => Promise<void>;
  /**
   * Optional hook called after `session/new` succeeds and BEFORE registering
   * the runtime or dispatching turn 1 (single owner of initial config parsing,
   * early-update replay, safe permission defaults, and `createdSessions` metadata).
   */
  afterCreate?: (
    nativeId: string,
    info: {
      cwd: string;
      text: string;
      pid?: number;
      usesWindowsCmdWrapper: boolean;
      spawnStartedAtMs: number;
      createResolvedAtMs: number;
      newResult: Record<string, unknown>;
      /** Notifications that arrived BEFORE the `session/new` JSON-RPC reply on the wire. */
      preReplyUpdates: Array<Record<string, unknown>>;
      /** Notifications that arrived AFTER the `session/new` JSON-RPC reply (same stdout chunk). */
      postReplyUpdates: Array<Record<string, unknown>>;
      client: AcpClient;
      requestedConfig?: SessionConfig;
    },
  ) => Promise<void>;
  /**
   * Optional hook invoked synchronously right after `startPrompt` confirms the
   * turn-1 frame write succeeds, so provisional `createdSessions` entries are
   * never exposed in public `listSessions`/`getSession` snapshots before turn 1
   * actually dispatches.
   */
  onCreateCommitted?: (nativeId: string) => void;
  /** Optional hook called when `session/update` delivers live config/mode updates. */
  onConfigUpdate?: (nativeId: string, update: Record<string, unknown>) => void;
  /** Optional hook called when a vendor notification arrives on an active managed runtime. */
  onVendorNotification?: (
    nativeId: string,
    method: string,
    params: Record<string, unknown>,
  ) => void;
  /** Optional predicate returning true when a vendor notification should trigger a disk poll. */
  shouldPollOnVendorNotification?: (
    nativeId: string,
    method: string,
    params: Record<string, unknown>,
  ) => boolean;
  /** Capture the transcript revision on idle, before another writer or watcher teardown can change it. */
  prepareIdleRelease?: (nativeId: string) => () => void;
  /**
   * Optional async idle-release evaluator invoked on each idle timer tick after
   * verifying the runtime is still idle. Drivers with background-task deferral
   * use this to check external ownership, actively refresh disk/runtime state
   * even when watchers are stopped, and decide whether to release, defer, or
   * retire for external lock.
   */
  evaluateIdleRelease?: (
    nativeId: string,
  ) => Promise<"release" | "defer" | "external_lock">;
  /** Optional driver-side send-admission guard (true while `sendMessage` is in pre-dispatch setup). */
  isSendAdmitted?: (nativeId: string) => boolean;
  /** Optional hook called when a runtime closes (cleanly or crash) to release tracked PIDs and handle terminal errors. */
  onRuntimeClosed?: (
    nativeId: string,
    pid?: number,
    terminalError?: string,
    options?: {
      silent?: boolean;
      preserveFileless?: boolean;
      idleRelease?: boolean;
      externalLock?: boolean;
    },
  ) => Promise<void> | void;
  /** Optional hook called when an active turn rejects with a non-interrupt error (e.g. model/auth error). */
  onPromptError?: (
    nativeId: string,
    errorMessage: string,
  ) => Promise<{ fileless: boolean }> | { fileless: boolean };
  /** Optional hook called on an open idle runtime right before `startPrompt` (e.g. flush deferred mid-turn config changes). */
  beforePrompt?: (nativeId: string, client: AcpClient) => Promise<void>;
  /** Optional hook called right before a new turn starts on an existing runtime (e.g. clear prior lastError). */
  onTurnStart?: (nativeId: string) => void;
  /** Optional hook called when an active managed turn ends (before post-turn disk polling / snapshot emission). */
  onTurnEnded?: (nativeId: string, outcome: TurnFinishOutcome) => void;
  /** Optional hook called right after the post-turn disk poll completes (while `completingTurn` is still true). */
  onAfterTurnPoll?: (
    nativeId: string,
    outcome: TurnFinishOutcome,
    pollVerified: boolean,
  ) => void;
  /** Optional hook invoked after an idle-time `session/cancel` (no foreground turn in flight) cancels pending interaction(s). */
  onIdleCancel?: (nativeId: string) => void;
  /**
   * Optional hook resolving subagent attribution and cancel-button safety for an
   * incoming ACP `session/request_permission` prompt. Returning `origin` or
   * `omitCancel: true` omits session-wide `cancel` from actions and prevents
   * parent `runtime.status` / `interruptTurn` mutation.
   */
  resolvePermissionContext?: (
    nativeId: string,
    req: AcpPermissionRequest,
  ) =>
    | Promise<
        { origin?: PendingInteractionOrigin; omitCancel?: boolean } | undefined
      >
    | { origin?: PendingInteractionOrigin; omitCancel?: boolean }
    | undefined;
  /** Optional hook invoked whenever a session's pending interaction set changes (e.g. to refresh `pendingInteractionIds` on task snapshots). */
  onInteractionChanged?: (nativeId: string) => void;
  /** Optional hook called right after `startPrompt` confirms the prompt frame write succeeded. */
  onPromptDispatched?: (nativeId: string) => void;
  beginTurn?: (
    nativeId: string,
    text: string,
    verified: boolean,
  ) => TurnJournal | undefined;
  /** True only when this poll verified the current transcript cursor. */
  onPollDisk: (nativeId: string) => Promise<boolean>;
  /** Emit updated session metadata (`session_upsert`). */
  onSessionChanged: (nativeId: string) => Promise<void>;
  /** Emit a per-session stream event (`interaction_request` / `interaction_resolved` / `turn_status`). */
  onStreamEvent: (nativeId: string, event: SessionStreamEvent) => void;
  /** Optional callback when pending interaction count changes (for SessionHub watcher lifecycle). */
  onPendingInteractionsChanged?: () => void;
  /** Optional callback fired when a managed ACP turn finishes (for Host queue draining). */
  onTurnFinished?: (event: TurnFinishedEvent) => void;
}

interface PendingAcpInteractionEntry {
  pending: PendingInteraction;
  form?: AcpForm;
  nativeId: string;
  connSeq: number;
  rpcId: string | number;
  omitCancel?: boolean;
  allowOnceOptionId?: string;
  allowAlwaysOptionId?: string;
  rejectOnceOptionId?: string;
}

interface ManagedTurnFinishState {
  notified: boolean;
  /** Terminal outcome captured synchronously by `handleUnexpectedClose` before clearing runtime flags. */
  unexpectedCloseEvent?: TurnFinishedEvent;
  /** Optional hook invoked right before `onTurnFinishedCb` to release a waiting closing guard so `hasActiveTurn` is false during queue drain. */
  beforeNotify?: () => void;
  /** Resolves once `onTurnFinishedCb` has run (or been skipped on dispose) for this turn. */
  done: Promise<void>;
  markDone: () => void;
}

interface ResolvingPermissionEntry {
  rpcId: string | number;
  turnSeq: number;
  wasTurnInFlight: boolean;
  cancelled?: boolean;
}

interface ManagedAcpRuntime {
  journal?: TurnJournal;
  nativeId: string;
  cwd: string;
  connSeq: number;
  client: AcpClient;
  status: SessionStatus;
  turnInFlight: boolean;
  /** True while `beforePrompt` is flushing deferred config before `startPrompt`. */
  dispatching?: boolean;
  /** True while `attachPromptCompletion` is running post-turn disk polling / fileless error handling. */
  completingTurn?: boolean;
  /** Shared teardown promise when `teardownRuntime`, `releaseIdleRuntime`, or `handleUnexpectedClose` closes this runtime. */
  teardownPromise?: Promise<void>;
  /** Per-turn finish coordination state shared between `attachPromptCompletion` and `handleUnexpectedClose`. */
  activeTurnFinish?: ManagedTurnFinishState;
  interruptRequested: boolean;
  idleTimer?: NodeJS.Timeout;
  /** Monotonic generation counter bumped whenever the idle timer is cleared or re-armed. */
  idleScheduleSeq: number;
  /** Monotonic counter bumped whenever a managed turn starts on this runtime. */
  turnSeq: number;
  /** True while an async `evaluateIdleRelease` check is awaiting for this runtime. */
  idleReleaseInFlight?: boolean;
  /** Deferred reschedule requested while `idleReleaseInFlight` was true. */
  pendingIdleReschedule?: { refreshRevision: boolean };
  /** True when a managed background completion requested an idle revision refresh while an idle-time interaction was pending. */
  pendingIdleRevisionRefresh?: boolean;
  /** Async `resolvePermissionContext` calls currently in flight for this runtime. */
  resolvingPermissions: Map<string | number, ResolvingPermissionEntry>;
  onIdleRelease?: () => void;
  pollDebounceTimer?: NodeJS.Timeout;
}

const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_CLOSING_WAIT_TIMEOUT_MS = 5_000;
const DISK_POLL_DEBOUNCE_MS = 120;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

function isBusyAcpLoadError(err: unknown): boolean {
  if (!(err instanceof AcpRpcError)) {
    return false;
  }
  // Empirically verified on `copilot --acp`: loading a session locked by
  // another live Copilot process returns JSON-RPC error `-32002` ("Resource not found").
  if (err.code === -32002) {
    return true;
  }
  return /\b(in use|already open|busy|locked)\b/i.test(err.message);
}

function extractCommandText(
  toolCall: AcpPermissionRequest["toolCall"],
): string | undefined {
  const rawInput = asRecord(toolCall?.rawInput);
  const args = toolCall?.args;
  return (
    asString(rawInput?.command) ??
    asString(rawInput?.CommandLine) ??
    asString(rawInput?.cmd) ??
    asString(args?.command) ??
    asString(args?.CommandLine) ??
    asString(args?.cmd)
  );
}

function classifyAcpPermissionKind(
  toolCall: AcpPermissionRequest["toolCall"],
): InteractionKind {
  const kind = toolCall?.kind?.toLowerCase() ?? "";
  const name = toolCall?.name?.toLowerCase() ?? "";
  if (
    kind === "edit" ||
    kind === "write" ||
    kind === "delete" ||
    kind === "move" ||
    /^(write_file|edit_file|edit|create|apply_patch|replace_)/i.test(name)
  ) {
    return "file_change_approval";
  }
  return "command_approval";
}

function buildPermissionDetail(
  toolCall: AcpPermissionRequest["toolCall"],
  command?: string,
): string | undefined {
  const source = toolCall?.rawInput ?? toolCall?.args;
  if (source === undefined || source === null) {
    return undefined;
  }
  if (command) {
    // Avoid duplicating a single-field command object when `command` is already rendered.
    const rec = asRecord(source);
    if (rec) {
      const meaningfulKeys = Object.keys(rec).filter(
        (k) =>
          ![
            "command",
            "CommandLine",
            "cmd",
            "commands",
            "description",
            "toolSummary",
            "WaitMsBeforeAsync",
            "NotificationTimeoutSeconds",
          ].includes(k),
      );
      if (meaningfulKeys.length === 0) {
        return undefined;
      }
    }
  }
  try {
    const serialized = JSON.stringify(source, null, 2);
    if (!serialized || serialized === "{}") {
      return undefined;
    }
    return serialized.length > 600
      ? `${serialized.slice(0, 600)}\n…`
      : serialized;
  } catch {
    return undefined;
  }
}

function pickPermissionOption(
  options: AcpPermissionOption[],
  kinds: string[],
): AcpPermissionOption | undefined {
  for (const kind of kinds) {
    const found = options.find((opt) => opt.kind === kind);
    if (found) {
      return found;
    }
  }
  return undefined;
}

/**
 * Shared managed-session coordinator for ACP-based drivers (`CopilotDriver`
 * and `AgyDriver`). Owns lazy child spawn/load deduplication, pre-send external
 * lock re-checks, non-blocking `session/prompt`, unified `interruptTurn`,
 * permission card bridging, 60s idle release, and crash/dispose cleanup.
 */
export class AcpManagedSessionController {
  private readonly opts: AcpManagedControllerOptions;
  private readonly idleTimeoutMs: number;
  private readonly closingWaitTimeoutMs: number;
  private createTurnFinishState(): ManagedTurnFinishState {
    let markDone!: () => void;
    const done = new Promise<void>((resolve) => {
      markDone = resolve;
    });
    return { notified: false, done, markDone };
  }

  private emitTurnFinishedOnce(
    turnFinish: ManagedTurnFinishState,
    event: TurnFinishedEvent,
  ): void {
    if (turnFinish.notified) {
      return;
    }
    turnFinish.notified = true;
    turnFinish.beforeNotify?.();
    try {
      if (!this.disposed) {
        this.onTurnFinishedCb?.(event);
      }
    } finally {
      turnFinish.markDone();
    }
  }

  private readonly runtimes = new Map<string, ManagedAcpRuntime>();
  private readonly inFlightSpawns = new Map<
    string,
    Promise<ManagedAcpRuntime>
  >();
  private readonly connectingClients = new Set<AcpClient>();
  private readonly creatingSessionIds = new Set<string>();
  private readonly closingRuntimes = new Map<string, Promise<void>>();
  private readonly closingClients = new Map<
    string,
    Map<AcpClient, Promise<void>>
  >();
  private readonly closingPids = new Set<number>();
  private readonly pendingInteractions = new Map<
    string,
    PendingAcpInteractionEntry
  >();
  private onPendingChangedCb?: () => void;
  private onTurnFinishedCb?: (event: TurnFinishedEvent) => void;
  private nextConnSeq = 1;
  private disposed = false;

  constructor(options: AcpManagedControllerOptions) {
    this.opts = options;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.closingWaitTimeoutMs =
      options.closingWaitTimeoutMs ?? DEFAULT_CLOSING_WAIT_TIMEOUT_MS;
    this.onPendingChangedCb = options.onPendingInteractionsChanged;
    this.onTurnFinishedCb = options.onTurnFinished;
  }

  setOnPendingInteractionsChanged(cb: (() => void) | undefined): void {
    this.onPendingChangedCb = cb;
  }

  setOnTurnFinished(
    cb: ((event: TurnFinishedEvent) => void) | undefined,
  ): void {
    this.onTurnFinishedCb = cb;
  }

  getTurnJournal(nativeId: string) {
    return this.runtimes.get(nativeId)?.journal;
  }

  attachTurnJournal(nativeId: string, create: () => TurnJournal): TurnJournal {
    return TurnJournal.attach(this.runtimes.get(nativeId), create);
  }

  getRuntime(nativeId: string): ManagedAcpRuntimeInfo | undefined {
    const rt = this.runtimes.get(nativeId);
    if (!rt) {
      return undefined;
    }
    return {
      nativeId: rt.nativeId,
      cwd: rt.cwd,
      status: rt.status,
      pid: rt.client.pid,
      usesWindowsCmdWrapper: rt.client.usesWindowsCmdWrapper,
      turnInFlight: rt.turnInFlight,
    };
  }

  /**
   * Executes a `session/set_config_option` (or custom callback) against an active
   * managed ACP runtime, resetting the idle timer if the runtime is idle.
   * Returns `false` if no live runtime is open for `nativeId`.
   */
  async withActiveClient<T>(
    nativeId: string,
    fn: (client: AcpClient) => Promise<T>,
  ): Promise<{ applied: true; result: T } | { applied: false }> {
    if (this.creatingSessionIds.has(nativeId)) {
      throw new AgentControlError(
        "turn_in_progress",
        "Session is still initializing; wait a moment before changing configuration",
      );
    }
    const rt = this.runtimes.get(nativeId);
    if (!rt || rt.client.isClosed) {
      return { applied: false };
    }
    if (
      rt.turnInFlight ||
      rt.dispatching ||
      this.getPendingEntriesForSession(nativeId).length > 0 ||
      rt.resolvingPermissions.size > 0
    ) {
      throw new AgentControlError(
        "turn_in_progress",
        "Cannot change configuration while a turn is running; wait for completion first",
      );
    }
    this.clearIdleTimer(rt);
    let confirmed = false;
    try {
      const result = await fn(rt.client);
      confirmed = true;
      return { applied: true, result };
    } finally {
      if (this.isRuntimeIdleForRelease(rt)) {
        this.scheduleIdleRelease(rt, confirmed);
      }
    }
  }

  /**
   * Re-arms a fresh idle-release timer for an idle managed runtime (e.g., when
   * the last tracked background task finishes so the CLI gets a full 60s window
   * to deliver any autonomous follow-up before release). No-op when no runtime
   * exists or a turn/dispatch/interaction/send-admission is active.
   */
  rescheduleIdleRelease(nativeId: string, refreshRevision = false): void {
    const rt = this.runtimes.get(nativeId);
    if (!rt) {
      return;
    }
    if (!this.isRuntimeIdleForRelease(rt)) {
      if (
        refreshRevision &&
        !this.disposed &&
        !rt.client.isClosed &&
        !rt.turnInFlight &&
        !rt.dispatching &&
        !rt.completingTurn &&
        (this.getPendingEntriesForSession(nativeId).length > 0 ||
          rt.resolvingPermissions.size > 0)
      ) {
        // Preserve revision refresh across an idle-time pending subagent
        // approval so resolving the approval still captures our own managed
        // transcript update in `prepareIdleRelease`.
        rt.pendingIdleRevisionRefresh = true;
      }
      return;
    }
    this.scheduleIdleRelease(rt, refreshRevision);
  }

  /**
   * Retires an idle managed runtime when an external CLI lock is observed at a
   * write boundary (never kills an active or spawning runtime).
   */
  retireIdleForExternalLock(nativeId: string): boolean {
    if (this.isSpawning(nativeId)) {
      return false;
    }
    const rt = this.runtimes.get(nativeId);
    if (
      !rt ||
      rt.turnInFlight ||
      rt.dispatching ||
      rt.completingTurn ||
      rt.status === "running" ||
      this.getPendingEntriesForSession(nativeId).length > 0 ||
      rt.resolvingPermissions.size > 0
    ) {
      return false;
    }
    const capture = this.opts.prepareIdleRelease?.(nativeId);
    capture?.();
    this.teardownRuntime(rt, true, true, undefined, { externalLock: true });
    return true;
  }

  /**
   * Gracefully closes an idle managed ACP runtime for `nativeId` (e.g. when a
   * CLI-flag-backed setting changes or before deleting a session).
   * Returns `false` if no live runtime is open.
   */
  async releaseIdleRuntime(
    nativeId: string,
    actionLabel = "changing configuration",
    options?: {
      silent?: boolean;
      preserveFileless?: boolean;
      timeoutMs?: number;
      /** Allow tearing down an idle runtime that only has child-origin pending approvals (confirmed Delete). */
      allowChildPending?: boolean;
    },
  ): Promise<boolean> {
    if (this.creatingSessionIds.has(nativeId)) {
      throw new AgentControlError(
        "turn_in_progress",
        `Session is still initializing; wait a moment before ${actionLabel}`,
      );
    }
    if (this.inFlightSpawns.has(nativeId)) {
      throw new AgentControlError(
        "turn_in_progress",
        `Session is currently starting; wait a moment before ${actionLabel}`,
      );
    }
    if (
      this.closingRuntimes.has(nativeId) ||
      (this.closingClients.get(nativeId)?.size ?? 0) > 0
    ) {
      throw new AgentControlError(
        "session_busy",
        `Previous session process is still closing; wait a moment before ${actionLabel}`,
      );
    }
    const rt = this.runtimes.get(nativeId);
    if (!rt) {
      return false;
    }
    const blockingPending = options?.allowChildPending
      ? this.getForegroundPendingEntriesForSession(nativeId)
      : this.getPendingEntriesForSession(nativeId);
    // Always wait for in-flight permission attribution to settle before release
    // (even for confirmed Delete) so an unattributed idle foreground permission
    // cannot be discarded before we know whether it belongs to the parent.
    const hasBlockingResolving = rt.resolvingPermissions.size > 0;
    if (
      rt.turnInFlight ||
      rt.dispatching ||
      rt.completingTurn ||
      blockingPending.length > 0 ||
      hasBlockingResolving
    ) {
      throw new AgentControlError(
        "turn_in_progress",
        `Cannot perform ${actionLabel} while a turn is running; wait for completion first`,
      );
    }

    const silent = Boolean(options?.silent);
    const preserveFileless = Boolean(options?.preserveFileless);
    const closeOpts =
      silent || preserveFileless
        ? {
            ...(silent ? { silent: true } : {}),
            ...(preserveFileless ? { preserveFileless: true } : {}),
          }
        : undefined;
    const timeoutMs = options?.timeoutMs ?? 5_000;
    this.clearIdleTimer(rt);
    if (rt.pollDebounceTimer) {
      clearTimeout(rt.pollDebounceTimer);
      rt.pollDebounceTimer = undefined;
    }
    if (this.runtimes.get(nativeId) === rt) {
      this.runtimes.delete(nativeId);
    }
    this.cancelResolvingPermissions(rt, {
      turnOnly: false,
      sendCancelResponse: !rt.client.isClosed,
    });
    this.resolvePendingForRuntime(rt, "expired");

    const pid = rt.client.pid;
    if (pid !== undefined) {
      this.closingPids.add(pid);
    }

    let resolveGuard!: () => void;
    const guardPromise = new Promise<void>((resolve) => {
      resolveGuard = resolve;
    });
    rt.teardownPromise = guardPromise;
    this.closingRuntimes.set(nativeId, guardPromise);

    const finalizeGuard = () => {
      if (pid !== undefined) {
        this.closingPids.delete(pid);
      }
      if (this.closingRuntimes.get(nativeId) === guardPromise) {
        this.closingRuntimes.delete(nativeId);
      }
      this.releaseClosingClient(nativeId, rt.client);
      resolveGuard();
    };
    this.trackClosingClient(nativeId, rt.client, guardPromise);

    try {
      if (!rt.client.isClosed) {
        await rt.client.closeSession(nativeId);
      }
      const exited = await rt.client.closeAndWait(timeoutMs);
      if (!exited) {
        // Retain closingRuntimes and closingPids until the OS process actually
        // exits so a subsequent Delete retry cannot bypass the guard while the
        // child is still alive.
        void rt.client
          .waitForExit()
          .catch(() => undefined)
          .finally(() => {
            finalizeGuard();
            if (this.opts.onRuntimeClosed) {
              void Promise.resolve(
                this.opts.onRuntimeClosed(nativeId, pid, undefined, closeOpts),
              ).catch(() => undefined);
            }
          });
        throw new AgentControlError(
          "session_busy",
          `${this.opts.displayName} child process did not exit cleanly within ${timeoutMs}ms`,
          { runtimeReleased: true },
        );
      }
      finalizeGuard();
      if (this.opts.onRuntimeClosed) {
        await Promise.resolve(
          this.opts.onRuntimeClosed(nativeId, pid, undefined, closeOpts),
        );
      }
      return true;
    } catch (err) {
      if (err instanceof AgentControlError) {
        throw err;
      }
      finalizeGuard();
      throw err;
    }
  }

  hasRuntime(nativeId: string): boolean {
    return this.runtimes.has(nativeId);
  }

  hasClosingRuntime(nativeId: string): boolean {
    return (
      this.closingRuntimes.has(nativeId) ||
      (this.closingClients.get(nativeId)?.size ?? 0) > 0
    );
  }

  isSpawning(nativeId: string): boolean {
    return (
      this.inFlightSpawns.has(nativeId) || this.creatingSessionIds.has(nativeId)
    );
  }

  isTransitioning(nativeId: string): boolean {
    return (
      this.isSpawning(nativeId) ||
      this.hasClosingRuntime(nativeId) ||
      Boolean(this.runtimes.get(nativeId)?.dispatching)
    );
  }

  hasActiveTurn(nativeId: string): boolean {
    if (this.isTransitioning(nativeId)) {
      return true;
    }
    const rt = this.runtimes.get(nativeId);
    if (!rt) {
      return false;
    }
    return (
      rt.turnInFlight ||
      Boolean(rt.dispatching) ||
      Boolean(rt.completingTurn) ||
      rt.status === "running" ||
      this.getPendingInteractions(nativeId).length > 0
    );
  }

  /**
   * True only while a foreground managed turn or foreground pending interaction
   * is active, excluding idle-time pending subagent interactions.
   */
  hasForegroundTurn(nativeId: string): boolean {
    if (this.isTransitioning(nativeId)) {
      return true;
    }
    const rt = this.runtimes.get(nativeId);
    if (!rt) {
      return false;
    }
    return (
      rt.turnInFlight ||
      Boolean(rt.dispatching) ||
      Boolean(rt.completingTurn) ||
      rt.status === "running" ||
      this.getForegroundPendingEntriesForSession(nativeId).length > 0
    );
  }

  hasChildPendingInteractions(nativeId: string): boolean {
    for (const entry of this.pendingInteractions.values()) {
      if (
        entry.nativeId === nativeId &&
        (entry.pending.origin || entry.omitCancel)
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Monotonic count of foreground turns started on the live runtime (`0` after
   * `session/load` before the first prompt dispatches; `undefined` when no runtime exists).
   */
  getRuntimeTurnSeq(nativeId: string): number | undefined {
    return this.runtimes.get(nativeId)?.turnSeq;
  }

  getOwnedPids(): Set<number> {
    const pids = new Set<number>(this.closingPids);
    for (const client of this.connectingClients) {
      if (client.pid !== undefined) {
        pids.add(client.pid);
      }
    }
    for (const rt of this.runtimes.values()) {
      if (rt.client.pid !== undefined) {
        pids.add(rt.client.pid);
      }
    }
    return pids;
  }

  getPendingInteractions(nativeId: string): PendingInteraction[] {
    const out: PendingInteraction[] = [];
    for (const entry of this.pendingInteractions.values()) {
      if (entry.nativeId === nativeId) {
        out.push(entry.pending);
      }
    }
    return out;
  }

  getForegroundPendingInteractions(nativeId: string): PendingInteraction[] {
    return this.getForegroundPendingEntriesForSession(nativeId).map(
      (entry) => entry.pending,
    );
  }

  hasPendingInteractions(): boolean {
    return this.pendingInteractions.size > 0;
  }

  async createSession(
    cwd: string,
    text: string,
    requestedConfig?: SessionConfig,
    expectedCwdIdentity?: AuthorizedCwdIdentity,
  ): Promise<{ nativeId: string }> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        `${this.opts.displayName} driver has been disposed`,
      );
    }
    if (!this.opts.createClientForNew) {
      throw new AgentControlError(
        "unsupported",
        `${this.opts.displayName} does not support creating new sessions`,
      );
    }
    const platform = this.opts.platform ?? process.platform;
    let canonicalCwd: string;
    try {
      const verified = await verifyAuthorizedDirectoryIdentity(
        cwd,
        expectedCwdIdentity,
        { platform },
      );
      canonicalCwd = verified.canonicalPath;
    } catch (error) {
      if (error instanceof AgentControlError) {
        throw error;
      }
      throw new AgentControlError(
        "invalid_cwd",
        "Working directory does not exist",
      );
    }

    const connSeq = this.nextConnSeq++;
    const spawnStartedAtMs = Date.now();
    let resolvedNativeId: string | undefined;
    let newReplyReceived = false;
    let runtimeRef: ManagedAcpRuntime | undefined;
    let configuring = false;
    let promptDispatched = false;
    let deferredCloseReason: string | undefined;
    let closedDuringDispatch = false;
    let runtimeClosedNotified = false;
    const preReplyUpdates: Array<{
      sid: string;
      update: Record<string, unknown>;
    }> = [];
    const postReplyUpdates: Array<{
      sid: string;
      update: Record<string, unknown>;
    }> = [];

    const client = this.opts.createClientForNew(
      canonicalCwd,
      {
        onElicitation: this.elicitationHandler(() => runtimeRef),
        onPermissionRequest: (req) => {
          if (runtimeRef) {
            this.handlePermissionRequest(runtimeRef, req);
          } else {
            client.respondPermission(req.rpcId, { outcome: "cancelled" });
          }
        },
        onSessionUpdate: (sid, update) => {
          if (runtimeRef) {
            if (sid === runtimeRef.nativeId) {
              this.handleSessionUpdate(runtimeRef, update);
            }
            return;
          }
          if (resolvedNativeId === undefined) {
            // Preserve exact wire order relative to the `session/new` reply:
            // notifications arriving BEFORE the reply go into `preReplyUpdates`,
            // while same-chunk notifications arriving AFTER the reply go into
            // `postReplyUpdates`.
            if (!newReplyReceived) {
              preReplyUpdates.push({ sid, update });
            } else {
              postReplyUpdates.push({ sid, update });
            }
            return;
          }
          if (configuring && sid === resolvedNativeId) {
            const kind = asString(update.sessionUpdate);
            if (
              kind === "config_option_update" ||
              kind === "current_mode_update"
            ) {
              this.opts.onConfigUpdate?.(resolvedNativeId, update);
            }
          }
        },
        onVendorNotification: (method, params) => {
          if (!runtimeRef) {
            return;
          }
          this.opts.onVendorNotification?.(runtimeRef.nativeId, method, params);
          if (
            this.opts.shouldPollOnVendorNotification?.(
              runtimeRef.nativeId,
              method,
              params,
            )
          ) {
            this.scheduleDiskPoll(runtimeRef);
          }
        },
        onClose: (reason) => {
          if (!runtimeRef) {
            return;
          }
          if (!promptDispatched) {
            // Defer close handling until `startPrompt` settles so a transport
            // exit mid-write never double-fires `onRuntimeClosed` or emits
            // `session_removed` for a session that never returned `201`.
            closedDuringDispatch = true;
            deferredCloseReason = reason;
            return;
          }
          this.handleUnexpectedClose(runtimeRef, reason);
        },
      },
      requestedConfig,
    );

    this.connectingClients.add(client);

    try {
      await client.initialize();
      if (this.disposed) {
        throw new AgentControlError(
          "runtime_unavailable",
          `${this.opts.displayName} driver has been disposed`,
        );
      }

      const newResult = await client.newSession({
        cwd: canonicalCwd,
        mcpServers: [],
        onResult: () => {
          newReplyReceived = true;
        },
      });
      const createResolvedAtMs = Date.now();
      if (this.disposed) {
        throw new AgentControlError(
          "runtime_unavailable",
          `${this.opts.displayName} driver has been disposed`,
        );
      }

      const nativeId = asString(newResult.sessionId);
      if (!nativeId || !isSafeNativeId(nativeId)) {
        throw new AgentControlError(
          "runtime_unavailable",
          `${this.opts.displayName} returned an invalid session identifier`,
        );
      }
      if (
        this.runtimes.has(nativeId) ||
        this.inFlightSpawns.has(nativeId) ||
        this.creatingSessionIds.has(nativeId) ||
        this.closingRuntimes.has(nativeId) ||
        (this.closingClients.get(nativeId)?.size ?? 0) > 0
      ) {
        throw new AgentControlError(
          "runtime_unavailable",
          `${this.opts.displayName} returned a colliding session identifier: ${nativeId}`,
        );
      }

      resolvedNativeId = nativeId;
      configuring = true;
      this.creatingSessionIds.add(nativeId);

      const matchingPreReplyUpdates = preReplyUpdates
        .filter((entry) => entry.sid === nativeId)
        .map((entry) => entry.update);
      preReplyUpdates.length = 0;
      const matchingPostReplyUpdates = postReplyUpdates
        .filter((entry) => entry.sid === nativeId)
        .map((entry) => entry.update);
      postReplyUpdates.length = 0;

      await this.opts.afterCreate?.(nativeId, {
        cwd: canonicalCwd,
        text,
        pid: client.pid,
        usesWindowsCmdWrapper: client.usesWindowsCmdWrapper,
        spawnStartedAtMs,
        createResolvedAtMs,
        newResult,
        preReplyUpdates: matchingPreReplyUpdates,
        postReplyUpdates: matchingPostReplyUpdates,
        client,
        requestedConfig,
      });

      if (this.disposed || client.isClosed) {
        throw new AgentControlError(
          "runtime_unavailable",
          `${this.opts.displayName} session runtime closed before turn 1 could start`,
        );
      }

      const turnFinish = this.createTurnFinishState();
      const runtime: ManagedAcpRuntime = {
        nativeId,
        cwd: canonicalCwd,
        connSeq,
        client,
        status: "running",
        turnInFlight: true,
        activeTurnFinish: turnFinish,
        interruptRequested: false,
        idleScheduleSeq: 0,
        turnSeq: 1,
        resolvingPermissions: new Map(),
      };
      configuring = false;
      runtimeRef = runtime;
      this.connectingClients.delete(client);
      this.runtimes.set(nativeId, runtime);
      this.creatingSessionIds.delete(nativeId);

      runtime.journal = this.opts.beginTurn?.(nativeId, text, true);
      let promptCompletion: Promise<AcpPromptResult>;
      try {
        const started = await runtime.client.startPrompt({
          sessionId: nativeId,
          text,
        });
        promptCompletion = started.completion;
      } catch (err) {
        const errMsg =
          err instanceof Error
            ? err.message
            : `Failed to dispatch initial prompt to ${this.opts.displayName}`;
        const uncertain = err instanceof AcpPromptWriteError;
        if (this.runtimes.get(nativeId) === runtime) {
          this.runtimes.delete(nativeId);
        }
        runtimeRef = undefined;
        this.retainClosingClient(nativeId, client);
        client.close();
        runtimeClosedNotified = true;
        await this.opts.onRuntimeClosed?.(nativeId, client.pid, errMsg, {
          silent: true,
        });
        throw new AgentControlError(
          "runtime_unavailable",
          `Failed to dispatch initial prompt to ${this.opts.displayName}: ${errMsg}`,
          uncertain
            ? {
                uncertainDispatch: true,
                sessionId: makeSessionId(this.opts.agentId, nativeId),
              }
            : undefined,
        );
      }

      // Publish provisional metadata ONLY after `startPrompt` confirms the frame
      // write succeeded so a failed write never leaks a provisional sidebar row.
      this.opts.onCreateCommitted?.(nativeId);
      promptDispatched = true;
      this.attachPromptCompletion(runtime, promptCompletion, turnFinish);
      if (closedDuringDispatch) {
        // Note: callers (CopilotDriver / AgyDriver) still verify snapshot state
        // after `createSession` resolves and throw `uncertainDispatch` if the
        // session closed before returning a snapshot.
        this.handleUnexpectedClose(runtime, deferredCloseReason);
      } else {
        void this.opts.onSessionChanged(nativeId).catch(() => undefined);
      }
      return { nativeId };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (runtimeRef === undefined) {
        // Unified handshake cleanup while `client` remains tracked in `connectingClients`.
        try {
          if (resolvedNativeId && !client.isClosed) {
            await client.closeSession(resolvedNativeId);
          }
        } catch {
          // Best-effort cleanup.
        } finally {
          if (resolvedNativeId) {
            this.retainClosingClient(resolvedNativeId, client);
          }
          client.close();
          this.connectingClients.delete(client);
          if (resolvedNativeId) {
            this.creatingSessionIds.delete(resolvedNativeId);
            if (!runtimeClosedNotified) {
              await this.opts.onRuntimeClosed?.(
                resolvedNativeId,
                client.pid,
                errMsg,
                { silent: true },
              );
            }
          }
        }
      }
      if (err instanceof AgentControlError) {
        throw err;
      }
      throw new AgentControlError(
        "runtime_unavailable",
        `Failed to create ${this.opts.displayName} ACP session: ${errMsg}`,
      );
    }
  }

  async sendMessage(
    nativeId: string,
    cwd: string,
    input: SendMessageInput,
  ): Promise<SendMessageResult> {
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        `${this.opts.displayName} driver has been disposed`,
      );
    }
    if (this.creatingSessionIds.has(nativeId)) {
      throw new AgentControlError(
        "turn_in_progress",
        "Session is still starting turn 1; wait for completion or click Stop",
      );
    }
    if (input.mode === "steer") {
      throw new AgentControlError(
        "unsupported",
        `${this.opts.displayName} does not support mid-turn steering; wait for the turn to finish or click Stop`,
      );
    }

    // Wait for any closing runtime or still-exiting failed-start/crashed client
    // so we never spawn a second child while the previous child is still alive
    // (especially because `getOwnedPids()` exempts `closingPids` from external
    // lock checks). Bounded so a hung child returns 409 instead of stalling.
    const deadlineMs = Date.now() + this.closingWaitTimeoutMs;
    while (this.hasClosingRuntime(nativeId)) {
      const waits: Promise<void>[] = [];
      const closing = this.closingRuntimes.get(nativeId);
      if (closing) {
        waits.push(closing.catch(() => undefined));
      }
      const clients = this.closingClients.get(nativeId);
      if (clients) {
        for (const exitDone of clients.values()) {
          waits.push(exitDone);
        }
      }
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        throw new AgentControlError(
          "session_busy",
          `Previous ${this.opts.displayName} session process is still closing; retry shortly`,
        );
      }
      let timer: NodeJS.Timeout | undefined;
      const settled = await Promise.race([
        Promise.all(waits).then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), remainingMs);
          timer.unref();
        }),
      ]).finally(() => {
        if (timer) {
          clearTimeout(timer);
        }
      });
      if (!settled) {
        throw new AgentControlError(
          "session_busy",
          `Previous ${this.opts.displayName} session process is still closing; retry shortly`,
        );
      }
      if (this.disposed) {
        throw new AgentControlError(
          "runtime_unavailable",
          `${this.opts.displayName} driver has been disposed`,
        );
      }
    }

    const existing = this.runtimes.get(nativeId);
    if (
      existing?.turnInFlight ||
      existing?.dispatching ||
      existing?.completingTurn
    ) {
      throw new AgentControlError(
        "turn_in_progress",
        "A turn is already running in this session; wait for completion or click Stop",
      );
    }

    // Re-check external lock even when reusing an idle child (e.g. if the user
    // opened the session in an external terminal while our ACP child sat idle).
    try {
      await this.opts.assertNotExternallyLocked(nativeId);
    } catch (err) {
      if (
        existing &&
        this.runtimes.get(nativeId) === existing &&
        !existing.turnInFlight &&
        !existing.dispatching &&
        !existing.completingTurn
      ) {
        const capture = this.opts.prepareIdleRelease?.(nativeId);
        capture?.();
        void this.teardownRuntime(existing, true, true, undefined, {
          externalLock: true,
        });
      }
      throw err;
    }

    const runtime = await this.ensureRuntime(nativeId, cwd);
    let refreshed = false;
    if (this.opts.beginTurn) {
      try {
        refreshed = await this.opts.onPollDisk(nativeId);
      } catch (error) {
        // A stale cursor cannot identify this dispatch. The ACP client can
        // still accept it, and the next dispatch will refresh independently.
        logger.debug(
          "Skipping managed turn tracking after transcript refresh failed",
          error,
        );
      }
    }
    if (this.disposed || this.runtimes.get(nativeId) !== runtime) {
      throw new AgentControlError(
        "runtime_unavailable",
        `${this.opts.displayName} session runtime closed before prompt could start`,
      );
    }
    if (runtime.turnInFlight || runtime.dispatching || runtime.completingTurn) {
      throw new AgentControlError(
        "turn_in_progress",
        "A turn is already running in this session; wait for completion or click Stop",
      );
    }

    this.clearIdleTimer(runtime);
    if (this.opts.beforePrompt) {
      // Exclusively reserve this idle runtime across `beforePrompt` so a
      // concurrent Send / queue drain cannot interleave deferred config RPCs.
      runtime.dispatching = true;
      try {
        await this.opts.beforePrompt(nativeId, runtime.client);
      } catch (err) {
        runtime.dispatching = false;
        const externalLockAbort =
          err instanceof AgentControlError && err.code === "session_busy";
        if (
          this.runtimes.get(nativeId) === runtime &&
          !runtime.turnInFlight &&
          !runtime.client.isClosed
        ) {
          if (externalLockAbort) {
            const capture = this.opts.prepareIdleRelease?.(nativeId);
            capture?.();
            // Do not await child exit here — `sendMessage` returns the
            // rejection immediately while `teardownRuntime` registers
            // `closingRuntimes`/`closingClients` so the next `sendMessage`
            // waits for exit cleanly.
            void this.teardownRuntime(runtime, true, true, undefined, {
              externalLock: true,
            });
          } else {
            this.scheduleIdleRelease(runtime, false);
          }
        } else if (
          this.runtimes.get(nativeId) === runtime &&
          runtime.client.isClosed
        ) {
          // `beforePrompt` explicitly closed the diverged runtime (e.g. failed
          // pre-turn fork persistence). Evict it cleanly, track child exit, and
          // clear driver runtime caches so retry does not race or read stale state.
          this.runtimes.delete(nativeId);
          this.retainClosingClient(nativeId, runtime.client);
          void Promise.resolve(
            this.opts.onRuntimeClosed?.(
              nativeId,
              runtime.client.pid,
              undefined,
              { silent: true, preserveFileless: true },
            ),
          ).catch(() => undefined);
        }
        throw err;
      }
      runtime.dispatching = false;
      if (
        this.disposed ||
        this.runtimes.get(nativeId) !== runtime ||
        runtime.client.isClosed
      ) {
        throw new AgentControlError(
          "runtime_unavailable",
          `${this.opts.displayName} session runtime closed before prompt could start`,
        );
      }
      if (
        runtime.turnInFlight ||
        runtime.dispatching ||
        runtime.completingTurn
      ) {
        throw new AgentControlError(
          "turn_in_progress",
          "A turn is already running in this session; wait for completion or click Stop",
        );
      }
    }
    const turnFinish = this.createTurnFinishState();
    runtime.turnSeq += 1;
    runtime.pendingIdleRevisionRefresh = false;
    runtime.turnInFlight = true;
    runtime.activeTurnFinish = turnFinish;
    runtime.interruptRequested = false;
    runtime.status = "running";
    runtime.journal = this.opts.beginTurn?.(nativeId, input.text, refreshed);
    this.opts.onTurnStart?.(nativeId);

    // Send `session/prompt` via `startPrompt` so we distinguish definite
    // pre-write transport closure (`AcpPreWriteClosedError`) from mid-write
    // ambiguity (`AcpPromptWriteError` -> `uncertainDispatch: true`) while still
    // returning `{ action: "started" }` immediately without awaiting turn end.
    let promptPromise: Promise<AcpPromptResult>;
    try {
      const started = await runtime.client.startPrompt({
        sessionId: nativeId,
        text: input.text,
      });
      promptPromise = started.completion;
    } catch (err) {
      const errMsg =
        err instanceof Error
          ? err.message
          : `Failed to dispatch prompt to ${this.opts.displayName}`;
      const uncertain =
        err instanceof AcpPromptWriteError &&
        !(err instanceof AcpPreWriteClosedError);
      runtime.turnInFlight = false;
      if (runtime.activeTurnFinish === turnFinish) {
        runtime.activeTurnFinish = undefined;
      }
      turnFinish.markDone();
      runtime.interruptRequested = false;
      runtime.status = "idle";
      if (this.runtimes.get(nativeId) === runtime) {
        if (runtime.client.isClosed || uncertain) {
          this.runtimes.delete(nativeId);
          this.retainClosingClient(nativeId, runtime.client);
          runtime.client.close();
          void Promise.resolve(
            this.opts.onRuntimeClosed?.(nativeId, runtime.client.pid),
          ).catch(() => undefined);
        } else {
          this.scheduleIdleRelease(runtime);
        }
      }
      throw new AgentControlError(
        "runtime_unavailable",
        `Failed to dispatch prompt to ${this.opts.displayName}: ${errMsg}`,
        uncertain
          ? {
              uncertainDispatch: true,
              sessionId: makeSessionId(this.opts.agentId, nativeId),
            }
          : undefined,
      );
    }

    this.opts.onPromptDispatched?.(nativeId);
    void this.opts.onSessionChanged(nativeId).catch(() => undefined);
    this.attachPromptCompletion(runtime, promptPromise, turnFinish);

    return { action: "started" };
  }

  private attachPromptCompletion(
    runtime: ManagedAcpRuntime,
    promptPromise: Promise<import("./acpClient").AcpPromptResult>,
    turnFinish: ManagedTurnFinishState,
  ): void {
    const nativeId = runtime.nativeId;
    const emitTurnFinishedOnce = (event: TurnFinishedEvent): void => {
      this.emitTurnFinishedOnce(turnFinish, event);
    };
    void promptPromise
      .then(async (result) => {
        if (this.runtimes.get(nativeId) !== runtime) {
          if (runtime.teardownPromise) {
            await runtime.teardownPromise.catch(() => undefined);
          }
          if (this.disposed) {
            turnFinish.markDone();
            return;
          }
          if (turnFinish.unexpectedCloseEvent) {
            emitTurnFinishedOnce(turnFinish.unexpectedCloseEvent);
            return;
          }
          const wasInterrupted =
            runtime.interruptRequested || result.stopReason === "cancelled";
          const outcome: TurnFinishOutcome = wasInterrupted
            ? "interrupted"
            : result.stopReason === "end_turn"
              ? "completed"
              : "failed";
          const reason =
            outcome === "failed"
              ? result.stopReason
                ? `${this.opts.displayName} turn ended with stopReason "${result.stopReason}"`
                : `${this.opts.displayName} turn did not finish with end_turn`
              : undefined;
          emitTurnFinishedOnce({
            nativeId,
            outcome,
            ...(reason ? { reason } : {}),
          });
          return;
        }
        const wasInterrupted =
          runtime.interruptRequested || result.stopReason === "cancelled";
        if (result.stopReason === "cancelled") {
          runtime.journal?.finish("interrupted");
        } else if (result.stopReason === "end_turn" && !wasInterrupted) {
          runtime.journal?.finish("completed");
        }
        runtime.turnInFlight = false;
        runtime.completingTurn = true;
        runtime.interruptRequested = false;
        if (wasInterrupted) {
          this.cancelResolvingPermissions(runtime, {
            turnOnly: false,
            sendCancelResponse: !runtime.client.isClosed,
          });
        }
        this.resolvePendingForRuntime(
          runtime,
          wasInterrupted ? "cancelled" : "expired",
          {
            foregroundOnly: !wasInterrupted,
            sendCancelResponse: wasInterrupted && !runtime.client.isClosed,
          },
        );
        runtime.status = "idle";
        const turnOutcome: TurnFinishOutcome = wasInterrupted
          ? "interrupted"
          : result.stopReason === "end_turn"
            ? "completed"
            : "failed";
        this.opts.onTurnEnded?.(nativeId, turnOutcome);
        let retirementDone: Promise<void> | undefined;
        try {
          const pollVerified = await this.opts
            .onPollDisk(nativeId)
            .catch(() => false);
          if (this.runtimes.get(nativeId) === runtime) {
            this.opts.onAfterTurnPoll?.(nativeId, turnOutcome, pollVerified);
          }
          retirementDone = runtime.teardownPromise;
          if (
            this.runtimes.get(nativeId) === runtime &&
            !runtime.turnInFlight &&
            !runtime.dispatching
          ) {
            if (
              this.getPendingEntriesForSession(nativeId).length === 0 &&
              runtime.resolvingPermissions.size === 0
            ) {
              this.scheduleIdleRelease(runtime);
            } else {
              runtime.pendingIdleRevisionRefresh = true;
            }
          }
          if (retirementDone) {
            await retirementDone.catch(() => undefined);
          }
        } finally {
          runtime.completingTurn = false;
          if (runtime.activeTurnFinish === turnFinish) {
            runtime.activeTurnFinish = undefined;
          }
        }
        if (this.disposed) {
          turnFinish.markDone();
          return;
        }
        const outcome: TurnFinishOutcome = wasInterrupted
          ? "interrupted"
          : result.stopReason === "end_turn"
            ? "completed"
            : "failed";
        const reason =
          outcome === "failed"
            ? result.stopReason
              ? `${this.opts.displayName} turn ended with stopReason "${result.stopReason}"`
              : `${this.opts.displayName} turn did not finish with end_turn`
            : undefined;
        // Emit the turn-finished notification synchronously right after
        // releasing `completingTurn` (before awaiting `onSessionChanged`) so
        // Turn 1's completion/failure is always delivered in strict turn order
        // before any Turn 2 can start and finish.
        emitTurnFinishedOnce({
          nativeId,
          outcome,
          ...(reason ? { reason } : {}),
        });
        if (!retirementDone && this.runtimes.get(nativeId) === runtime) {
          await this.opts.onSessionChanged(nativeId).catch(() => undefined);
        }
      })
      .catch(async (err) => {
        const wasInterrupted = runtime.interruptRequested;
        const errorMessage = err instanceof Error ? err.message : String(err);
        if (this.runtimes.get(nativeId) !== runtime) {
          if (runtime.teardownPromise) {
            await runtime.teardownPromise.catch(() => undefined);
          }
          if (this.disposed) {
            turnFinish.markDone();
            return;
          }
          if (turnFinish.unexpectedCloseEvent) {
            emitTurnFinishedOnce(turnFinish.unexpectedCloseEvent);
            return;
          }
          emitTurnFinishedOnce({
            nativeId,
            outcome: wasInterrupted ? "interrupted" : "failed",
            ...(!wasInterrupted ? { reason: errorMessage } : {}),
          });
          return;
        }
        runtime.turnInFlight = false;
        runtime.completingTurn = true;
        runtime.interruptRequested = false;
        if (wasInterrupted) {
          this.cancelResolvingPermissions(runtime, {
            turnOnly: false,
            sendCancelResponse: !runtime.client.isClosed,
          });
        }
        this.resolvePendingForRuntime(
          runtime,
          wasInterrupted ? "cancelled" : "expired",
          {
            foregroundOnly: !wasInterrupted,
            sendCancelResponse: wasInterrupted && !runtime.client.isClosed,
          },
        );
        runtime.status = wasInterrupted ? "idle" : "error";
        const turnOutcome: TurnFinishOutcome = wasInterrupted
          ? "interrupted"
          : "failed";
        this.opts.onTurnEnded?.(nativeId, turnOutcome);
        if (!wasInterrupted) {
          runtime.journal?.finish("failed", errorMessage);
        }
        if (!wasInterrupted) {
          logger.warn(
            `[${this.opts.agentId}] ACP prompt failed for ${nativeId}:`,
            err,
          );
        }
        let filelessFailed = false;
        let shouldEmitSessionChanged = false;
        try {
          const pollVerified = await this.opts
            .onPollDisk(nativeId)
            .catch(() => false);
          if (this.runtimes.get(nativeId) === runtime) {
            this.opts.onAfterTurnPoll?.(nativeId, turnOutcome, pollVerified);
          }
          if (this.runtimes.get(nativeId) !== runtime) {
            if (runtime.teardownPromise) {
              await runtime.teardownPromise.catch(() => undefined);
            }
          } else {
            if (!wasInterrupted && this.opts.onPromptError) {
              const outcome = await this.opts.onPromptError(
                nativeId,
                errorMessage,
              );
              if (outcome.fileless) {
                filelessFailed = true;
                const filelessDone = this.teardownRuntime(
                  runtime,
                  false,
                  true,
                  errorMessage,
                );
                await filelessDone.catch(() => undefined);
              }
            }
            if (!filelessFailed) {
              let retirementDone: Promise<void> | undefined =
                runtime.teardownPromise;
              if (this.runtimes.get(nativeId) === runtime) {
                if (runtime.client.isClosed) {
                  this.runtimes.delete(nativeId);
                  const exitDone = this.retainClosingClient(
                    nativeId,
                    runtime.client,
                  );
                  const closedDone = Promise.resolve(
                    this.opts.onRuntimeClosed?.(
                      nativeId,
                      runtime.client.pid,
                      wasInterrupted ? undefined : errorMessage,
                    ),
                  ).catch(() => undefined);
                  retirementDone = Promise.all([exitDone, closedDone]).then(
                    () => undefined,
                  );
                  runtime.teardownPromise = retirementDone;
                } else {
                  if (
                    this.getPendingEntriesForSession(nativeId).length === 0 &&
                    runtime.resolvingPermissions.size === 0
                  ) {
                    this.scheduleIdleRelease(runtime);
                  } else {
                    runtime.pendingIdleRevisionRefresh = true;
                  }
                  shouldEmitSessionChanged = true;
                }
              }
              if (retirementDone) {
                await retirementDone.catch(() => undefined);
              }
            }
          }
        } finally {
          runtime.completingTurn = false;
          if (runtime.activeTurnFinish === turnFinish) {
            runtime.activeTurnFinish = undefined;
          }
        }
        if (this.disposed) {
          turnFinish.markDone();
          return;
        }
        if (filelessFailed) {
          emitTurnFinishedOnce({
            nativeId,
            outcome: "failed",
            reason: errorMessage,
          });
          return;
        }
        if (turnFinish.unexpectedCloseEvent) {
          emitTurnFinishedOnce(turnFinish.unexpectedCloseEvent);
          return;
        }
        emitTurnFinishedOnce({
          nativeId,
          outcome: wasInterrupted ? "interrupted" : "failed",
          ...(!wasInterrupted ? { reason: errorMessage } : {}),
        });
        if (
          shouldEmitSessionChanged &&
          this.runtimes.get(nativeId) === runtime
        ) {
          await this.opts.onSessionChanged(nativeId).catch(() => undefined);
        }
      });
  }

  async interruptTurn(nativeId: string): Promise<void> {
    const runtime = this.runtimes.get(nativeId);
    const foregroundPending =
      this.getForegroundPendingEntriesForSession(nativeId);
    if (!runtime || (!runtime.turnInFlight && foregroundPending.length === 0)) {
      throw new AgentControlError(
        "turn_not_running",
        "No active managed turn is running in this session",
      );
    }

    const hadTurnInFlight = runtime.turnInFlight;
    if (hadTurnInFlight) {
      runtime.interruptRequested = true;
      this.cancelResolvingPermissions(runtime, {
        turnOnly: false,
        sendCancelResponse: !runtime.client.isClosed,
      });
    }

    // When stopping an active turn, answer EVERY pending interaction immediately
    // (including child-origin and uncertain `omitCancel` requests) so a CLI
    // blocked on a permission response before settling the cancelled prompt
    // cannot deadlock. When the parent is idle, only foreground entries qualify.
    const entriesToAnswer = hadTurnInFlight
      ? this.getPendingEntriesForSession(nativeId)
      : foregroundPending;

    for (const entry of entriesToAnswer) {
      this.pendingInteractions.delete(entry.pending.requestId);
      try {
        if (entry.form) {
          runtime.client.respondElicitation(entry.rpcId);
        } else {
          runtime.client.respondPermission(entry.rpcId, {
            outcome: "cancelled",
          });
        }
      } catch {
        // Ignore send errors on closing child.
      }
      this.emitInteractionResolved(entry, "cancelled");
    }
    if (entriesToAnswer.length > 0) {
      if (runtime.turnInFlight) {
        runtime.status = "running";
      } else {
        runtime.status = "idle";
        if (this.isRuntimeIdleForRelease(runtime)) {
          const refreshRevision = Boolean(runtime.pendingIdleRevisionRefresh);
          runtime.pendingIdleRevisionRefresh = false;
          this.scheduleIdleRelease(runtime, refreshRevision);
        }
      }
      this.onPendingChangedCb?.();
      this.opts.onInteractionChanged?.(nativeId);
    }

    try {
      runtime.client.cancel(nativeId);
    } catch (err) {
      if (hadTurnInFlight) {
        runtime.interruptRequested = false;
      }
      throw new AgentControlError(
        "runtime_unavailable",
        `Failed to cancel turn: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!hadTurnInFlight && this.runtimes.get(nativeId) === runtime) {
      this.opts.onIdleCancel?.(nativeId);
    }

    await this.opts.onSessionChanged(nativeId).catch(() => undefined);
  }

  async respondInteraction(
    nativeId: string,
    requestId: string,
    reply: InteractionReply,
  ): Promise<void> {
    const entry = this.pendingInteractions.get(requestId);
    if (!entry || entry.nativeId !== nativeId) {
      throw new AgentControlError(
        "interaction_not_found",
        `Pending interaction not found: ${requestId}`,
      );
    }
    const runtime = this.runtimes.get(nativeId);
    if (!runtime || runtime.connSeq !== entry.connSeq) {
      this.pendingInteractions.delete(requestId);
      this.emitInteractionResolved(entry, "expired");
      this.onPendingChangedCb?.();
      this.opts.onInteractionChanged?.(nativeId);
      throw new AgentControlError(
        "interaction_not_found",
        `Pending interaction expired: ${requestId}`,
      );
    }

    if (
      entry.omitCancel &&
      (reply.kind === "cancel" ||
        (reply.kind === "approval" && reply.decision === "cancel"))
    ) {
      throw new AgentControlError(
        "unsupported",
        "Session-wide cancel is not available for background subagent interactions",
      );
    }

    let outcome: InteractionOutcome;
    if (reply.kind === "user_input") {
      const content = entry.form?.encode(reply.answers);
      if (!content) {
        throw new AgentControlError(
          "unsupported",
          "Answers do not match the pending question",
        );
      }
      runtime.client.respondElicitation(entry.rpcId, content);
      outcome = "answered";
    } else if (entry.form && reply.kind === "approval") {
      throw new AgentControlError(
        "unsupported",
        "A question cannot be approved",
      );
    } else if (reply.kind === "approval" && reply.decision === "accept") {
      if (!entry.allowOnceOptionId) {
        throw new AgentControlError(
          "unsupported",
          "Allow-once approval option is not available for this request",
        );
      }
      runtime.client.respondPermission(entry.rpcId, {
        outcome: "selected",
        optionId: entry.allowOnceOptionId,
      });
      outcome = "accepted";
    } else if (
      reply.kind === "approval" &&
      reply.decision === "accept_session"
    ) {
      if (!entry.allowAlwaysOptionId) {
        throw new AgentControlError(
          "unsupported",
          "Session/always-allow option is not available for this request",
        );
      }
      runtime.client.respondPermission(entry.rpcId, {
        outcome: "selected",
        optionId: entry.allowAlwaysOptionId,
      });
      outcome = "accepted";
    } else if (reply.kind === "approval" && reply.decision === "decline") {
      if (!entry.rejectOnceOptionId) {
        throw new AgentControlError(
          "unsupported",
          "Decline option is not available for this request",
        );
      }
      runtime.client.respondPermission(entry.rpcId, {
        outcome: "selected",
        optionId: entry.rejectOnceOptionId,
      });
      outcome = "declined";
    } else {
      const hadTurnInFlight = runtime.turnInFlight;
      if (hadTurnInFlight) {
        runtime.interruptRequested = true;
        this.cancelResolvingPermissions(runtime, {
          turnOnly: false,
          sendCancelResponse: !runtime.client.isClosed,
        });
      }
      if (entry.form) {
        runtime.client.respondElicitation(entry.rpcId);
      } else {
        runtime.client.respondPermission(entry.rpcId, {
          outcome: "cancelled",
        });
      }
      // When cancelling a foreground approval during an active turn, also
      // cancel any sibling pending permissions (including child-origin or
      // uncertain requests) so a CLI waiting for those replies before settling
      // `session/cancel` cannot deadlock, matching `interruptTurn`.
      if (hadTurnInFlight) {
        for (const other of this.getPendingEntriesForSession(nativeId)) {
          if (other.pending.requestId === requestId) {
            continue;
          }
          this.pendingInteractions.delete(other.pending.requestId);
          try {
            if (other.form) {
              runtime.client.respondElicitation(other.rpcId);
            } else {
              runtime.client.respondPermission(other.rpcId, {
                outcome: "cancelled",
              });
            }
          } catch {
            // Ignore send errors on closing child.
          }
          this.emitInteractionResolved(other, "cancelled");
        }
      }
      let cancelSent = false;
      try {
        runtime.client.cancel(nativeId);
        cancelSent = true;
      } catch {
        // Ignore cancel send error if process already exiting.
      }
      outcome = "cancelled";
      if (
        cancelSent &&
        !hadTurnInFlight &&
        this.runtimes.get(nativeId) === runtime
      ) {
        this.opts.onIdleCancel?.(nativeId);
      }
    }

    this.pendingInteractions.delete(requestId);
    this.emitInteractionResolved(entry, outcome);
    this.onPendingChangedCb?.();
    this.opts.onInteractionChanged?.(nativeId);

    const foregroundRemaining =
      this.getForegroundPendingEntriesForSession(nativeId);
    if (foregroundRemaining.length > 0) {
      runtime.status = foregroundRemaining.some(
        (e) => e.pending.kind === "user_input",
      )
        ? "waiting_question"
        : "waiting_approval";
    } else if (runtime.turnInFlight) {
      runtime.status = "running";
    } else {
      // A background subagent can emit an approval request while the parent
      // turn is idle; once the last pending interaction resolves, restore
      // `idle` and re-arm the idle timer (which may have exited while the
      // interaction was pending).
      runtime.status = "idle";
      if (this.isRuntimeIdleForRelease(runtime)) {
        const refreshRevision = Boolean(runtime.pendingIdleRevisionRefresh);
        runtime.pendingIdleRevisionRefresh = false;
        this.scheduleIdleRelease(runtime, refreshRevision);
      }
    }
    await this.opts.onSessionChanged(nativeId).catch(() => undefined);
  }

  dispose(): void {
    this.disposed = true;
    for (const client of Array.from(this.connectingClients)) {
      client.close();
    }
    this.connectingClients.clear();
    this.creatingSessionIds.clear();
    for (const clients of this.closingClients.values()) {
      for (const client of clients.keys()) {
        client.close();
      }
    }
    for (const runtime of Array.from(this.runtimes.values())) {
      this.teardownRuntime(runtime, true, true);
    }
    this.runtimes.clear();
    this.inFlightSpawns.clear();
  }

  private async ensureRuntime(
    nativeId: string,
    cwd: string,
  ): Promise<ManagedAcpRuntime> {
    if (this.creatingSessionIds.has(nativeId)) {
      throw new AgentControlError(
        "turn_in_progress",
        "Session is still initializing; wait for turn 1 to start",
      );
    }
    const existing = this.runtimes.get(nativeId);
    if (existing && !existing.client.isClosed) {
      return existing;
    }

    if (this.hasClosingRuntime(nativeId)) {
      throw new AgentControlError(
        "session_busy",
        `Previous ${this.opts.displayName} session process is still closing; retry shortly`,
      );
    }

    const pendingSpawn = this.inFlightSpawns.get(nativeId);
    if (pendingSpawn) {
      return pendingSpawn;
    }

    const spawnPromise = this.spawnAndLoadRuntime(nativeId, cwd);
    this.inFlightSpawns.set(nativeId, spawnPromise);
    try {
      return await spawnPromise;
    } finally {
      if (this.inFlightSpawns.get(nativeId) === spawnPromise) {
        this.inFlightSpawns.delete(nativeId);
      }
    }
  }

  private async spawnAndLoadRuntime(
    nativeId: string,
    cwd: string,
  ): Promise<ManagedAcpRuntime> {
    if (!cwd) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Session working directory is unknown — cannot resume session",
      );
    }
    try {
      const st = await fsPromises.stat(cwd);
      if (!st.isDirectory()) {
        throw new Error("not a directory");
      }
    } catch {
      throw new AgentControlError(
        "runtime_unavailable",
        `Session working directory no longer exists: ${cwd}`,
      );
    }

    await this.opts.assertNotExternallyLocked(nativeId);
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        `${this.opts.displayName} driver has been disposed`,
      );
    }

    const preSpawnContext = await this.opts.beforeSpawn?.(nativeId, cwd);
    if (this.disposed) {
      throw new AgentControlError(
        "runtime_unavailable",
        `${this.opts.displayName} driver has been disposed`,
      );
    }

    const preSpawnRec = asRecord(preSpawnContext);
    const verifiedCwd =
      typeof preSpawnRec?.verifiedCwd === "string" &&
      preSpawnRec.verifiedCwd.length > 0
        ? preSpawnRec.verifiedCwd
        : undefined;
    if (preSpawnRec?.requiresVerifiedCwd === true && !verifiedCwd) {
      throw new AgentControlError(
        "workspace_forbidden",
        `${this.opts.displayName} fork requires a verified authorized working directory before launch`,
      );
    }
    const launchCwd = verifiedCwd ?? cwd;

    const connSeq = this.nextConnSeq++;
    const spawnStartedAtMs = Date.now();
    let runtimeRef: ManagedAcpRuntime | undefined;
    let loadReplySeen = false;
    let configuring = false;
    let configBufferOverflowed = false;
    const preReplyUpdates: Array<Record<string, unknown>> = [];
    const postReplyUpdates: Array<Record<string, unknown>> = [];
    const MAX_BUFFERED_CONFIG_UPDATES = 512;

    const client = this.opts.createClient(
      nativeId,
      launchCwd,
      {
        onElicitation: this.elicitationHandler(() => runtimeRef),
        onPermissionRequest: (req) => {
          if (runtimeRef) {
            this.handlePermissionRequest(runtimeRef, req);
          } else {
            client.respondPermission(req.rpcId, { outcome: "cancelled" });
          }
        },
        onSessionUpdate: (sid, update) => {
          if (sid !== nativeId) {
            return;
          }
          if (runtimeRef) {
            this.handleSessionUpdate(runtimeRef, update);
            return;
          }
          if (configuring) {
            this.opts.onConfigUpdate?.(nativeId, update);
            return;
          }
          const bucket = loadReplySeen ? postReplyUpdates : preReplyUpdates;
          if (bucket.length < MAX_BUFFERED_CONFIG_UPDATES) {
            bucket.push(update);
          } else {
            configBufferOverflowed = true;
          }
        },
        onVendorNotification: (method, params) => {
          if (!runtimeRef) {
            return;
          }
          this.opts.onVendorNotification?.(nativeId, method, params);
          if (
            this.opts.shouldPollOnVendorNotification?.(nativeId, method, params)
          ) {
            this.scheduleDiskPoll(runtimeRef);
          }
        },
        onClose: (reason) => {
          if (runtimeRef) {
            this.handleUnexpectedClose(runtimeRef, reason);
          }
        },
      },
      preSpawnContext,
    );
    this.connectingClients.add(client);

    try {
      await client.initialize();
      if (this.disposed) {
        throw new AgentControlError(
          "runtime_unavailable",
          `${this.opts.displayName} driver has been disposed`,
        );
      }

      const loadResult = await client.loadSession({
        sessionId: nativeId,
        cwd: launchCwd,
        mcpServers: [],
        onResult: () => {
          loadReplySeen = true;
        },
      });
      const loadResolvedAtMs = Date.now();

      if (this.disposed) {
        throw new AgentControlError(
          "runtime_unavailable",
          `${this.opts.displayName} driver has been disposed`,
        );
      }

      if (configBufferOverflowed) {
        throw new AgentControlError(
          "runtime_unavailable",
          `${this.opts.displayName} emitted too many configuration updates during session/load`,
        );
      }

      configuring = true;
      const capturedPreReplyUpdates = preReplyUpdates.splice(0);
      const capturedPostReplyUpdates = postReplyUpdates.splice(0);

      if (this.opts.afterLoad) {
        await this.opts.afterLoad(nativeId, {
          pid: client.pid,
          usesWindowsCmdWrapper: client.usesWindowsCmdWrapper,
          spawnStartedAtMs,
          loadResolvedAtMs,
          preSpawnContext,
          loadResult,
          preReplyUpdates: capturedPreReplyUpdates,
          postReplyUpdates: capturedPostReplyUpdates,
          client,
        });
      } else {
        // Drivers with `afterLoad` perform ownership verification before
        // committing fork markers or consuming pending overrides; drivers
        // without `afterLoad` still verify ownership before registering.
        await this.opts.assertNotExternallyLocked(nativeId);
      }

      if (this.disposed || client.isClosed) {
        throw new AgentControlError(
          "runtime_unavailable",
          `${this.opts.displayName} session runtime closed before prompt could start`,
        );
      }

      const runtime: ManagedAcpRuntime = {
        nativeId,
        cwd: launchCwd,
        connSeq,
        client,
        status: "idle",
        turnInFlight: false,
        interruptRequested: false,
        idleScheduleSeq: 0,
        turnSeq: 0,
        resolvingPermissions: new Map(),
      };
      configuring = false;
      runtimeRef = runtime;
      this.connectingClients.delete(client);
      this.runtimes.set(nativeId, runtime);
      return runtime;
    } catch (err) {
      const externalLockClose =
        (err instanceof AgentControlError && err.code === "session_busy") ||
        isBusyAcpLoadError(err);
      if (externalLockClose) {
        const capture = this.opts.prepareIdleRelease?.(nativeId);
        capture?.();
      }
      this.retainClosingClient(nativeId, client);
      client.close();
      this.connectingClients.delete(client);
      this.opts.onRuntimeClosed?.(
        nativeId,
        client.pid,
        undefined,
        externalLockClose ? { externalLock: true } : undefined,
      );
      if (err instanceof AgentControlError) {
        throw err;
      }
      if (isBusyAcpLoadError(err)) {
        throw new AgentControlError("session_busy", this.opts.busyLockReason);
      }
      throw new AgentControlError(
        "runtime_unavailable",
        `Failed to start ${this.opts.displayName} ACP session: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private elicitationHandler(
    current: () => ManagedAcpRuntime | undefined,
  ): AcpClientOptions["onElicitation"] {
    const { readForm } = this.opts;
    if (!readForm) {
      return;
    }
    return (rpcId, params) => {
      const runtime = current();
      if (
        !runtime?.turnInFlight ||
        runtime.interruptRequested ||
        params.sessionId !== runtime.nativeId ||
        this.runtimes.get(runtime.nativeId) !== runtime
      ) {
        return false;
      }
      const form = readForm(params);
      if (!form) {
        logger.warn(
          `[${this.opts.agentId}] Cancelling unsupported ACP form elicitation for ${runtime.nativeId}`,
        );
        return false;
      }
      this.registerInteraction(
        runtime,
        rpcId,
        {
          kind: "user_input",
          title: form.questions[0].header,
          questions: form.questions,
          actions: ["cancel"],
        },
        { form },
      );
      return true;
    };
  }

  private handlePermissionRequest(
    runtime: ManagedAcpRuntime,
    req: AcpPermissionRequest,
  ): void {
    if (this.runtimes.get(runtime.nativeId) !== runtime || this.disposed) {
      runtime.client.respondPermission(req.rpcId, { outcome: "cancelled" });
      return;
    }

    const finalize = (
      ctx?: { origin?: PendingInteractionOrigin; omitCancel?: boolean },
      resolvingEntry?: ResolvingPermissionEntry,
    ): void => {
      if (resolvingEntry) {
        runtime.resolvingPermissions.delete(req.rpcId);
      }
      const turnInvalidated = Boolean(
        resolvingEntry &&
        (resolvingEntry.cancelled ||
          (resolvingEntry.wasTurnInFlight &&
            (runtime.interruptRequested ||
              (!ctx?.origin &&
                !ctx?.omitCancel &&
                (!runtime.turnInFlight ||
                  runtime.turnSeq !== resolvingEntry.turnSeq))))),
      );
      if (
        this.runtimes.get(runtime.nativeId) !== runtime ||
        this.disposed ||
        runtime.client.isClosed ||
        turnInvalidated
      ) {
        if (!resolvingEntry?.cancelled && !runtime.client.isClosed) {
          try {
            runtime.client.respondPermission(req.rpcId, {
              outcome: "cancelled",
            });
          } catch {
            // Ignore send errors on closing child.
          }
        }
        if (this.isRuntimeIdleForRelease(runtime)) {
          const refreshRevision = Boolean(runtime.pendingIdleRevisionRefresh);
          runtime.pendingIdleRevisionRefresh = false;
          this.scheduleIdleRelease(runtime, refreshRevision);
        }
        return;
      }
      const omitCancel = Boolean(ctx?.origin || ctx?.omitCancel);
      const allowOnce = pickPermissionOption(req.options, ["allow_once"]);
      const allowAlways = pickPermissionOption(req.options, ["allow_always"]);
      const rejectOnce = pickPermissionOption(req.options, ["reject_once"]);

      const actions: ApprovalAction[] = [];
      if (allowOnce) {
        actions.push("accept");
      }
      if (allowAlways) {
        actions.push("accept_session");
      }
      if (rejectOnce) {
        actions.push("decline");
      }
      if (!omitCancel) {
        actions.push("cancel");
      }

      const kind = classifyAcpPermissionKind(req.toolCall);
      const command = extractCommandText(req.toolCall);
      const detail = buildPermissionDetail(req.toolCall, command);
      const toolLabel =
        req.toolCall?.title ?? req.toolCall?.name ?? "tool action";
      const title =
        kind === "file_change_approval"
          ? `Approve edit: ${toolLabel}`
          : `Approve ${toolLabel}`;
      this.registerInteraction(
        runtime,
        req.rpcId,
        {
          kind,
          title,
          ...(command ? { command } : {}),
          ...(detail ? { detail } : {}),
          cwd: runtime.cwd,
          ...(allowAlways
            ? {
                sessionScopeSummary: allowAlways.name,
                sessionScopeRules: [allowAlways.name],
              }
            : {}),
          ...(ctx?.origin ? { origin: ctx.origin } : {}),
          actions,
        },
        {
          omitCancel,
          allowOnceOptionId: allowOnce?.optionId,
          allowAlwaysOptionId: allowAlways?.optionId,
          rejectOnceOptionId: rejectOnce?.optionId,
        },
      );
    };

    if (!this.opts.resolvePermissionContext) {
      finalize(undefined);
      return;
    }

    let resolved:
      | Promise<
          | { origin?: PendingInteractionOrigin; omitCancel?: boolean }
          | undefined
        >
      | { origin?: PendingInteractionOrigin; omitCancel?: boolean }
      | undefined;
    try {
      resolved = this.opts.resolvePermissionContext(runtime.nativeId, req);
    } catch (err) {
      logger.debug(
        `[${this.opts.agentId}] resolvePermissionContext failed for ${runtime.nativeId}:`,
        err,
      );
      finalize(undefined);
      return;
    }

    if (resolved && typeof (resolved as Promise<unknown>).then === "function") {
      const resolvingEntry: ResolvingPermissionEntry = {
        rpcId: req.rpcId,
        turnSeq: runtime.turnSeq,
        wasTurnInFlight: runtime.turnInFlight,
      };
      runtime.resolvingPermissions.set(req.rpcId, resolvingEntry);
      void (
        resolved as Promise<
          | { origin?: PendingInteractionOrigin; omitCancel?: boolean }
          | undefined
        >
      )
        .then((ctx) => {
          finalize(ctx, resolvingEntry);
        })
        .catch((err) => {
          logger.debug(
            `[${this.opts.agentId}] async resolvePermissionContext failed for ${runtime.nativeId}:`,
            err,
          );
          finalize(undefined, resolvingEntry);
        });
      return;
    }

    finalize(
      resolved as
        { origin?: PendingInteractionOrigin; omitCancel?: boolean } | undefined,
    );
  }

  private registerInteraction(
    runtime: ManagedAcpRuntime,
    rpcId: string | number,
    details: Omit<PendingInteraction, "requestId" | "sessionId" | "ts">,
    response: Omit<
      PendingAcpInteractionEntry,
      "pending" | "nativeId" | "connSeq" | "rpcId"
    >,
  ): void {
    const { nativeId, connSeq } = runtime;
    const requestId = `${nativeId}:acp:${connSeq}:${rpcId}`;
    const pending: PendingInteraction = {
      requestId,
      sessionId: makeSessionId(this.opts.agentId, nativeId),
      ts: new Date().toISOString(),
      ...details,
    };
    this.pendingInteractions.set(requestId, {
      pending,
      nativeId,
      connSeq,
      rpcId,
      ...response,
    });

    const activeForeground =
      this.getForegroundPendingEntriesForSession(nativeId);
    if (activeForeground.length > 0) {
      runtime.status = activeForeground.some(
        (e) => e.pending.kind === "user_input",
      )
        ? "waiting_question"
        : "waiting_approval";
    }
    this.opts.onStreamEvent(runtime.nativeId, {
      kind: "interaction_request",
      interaction: pending,
    });
    this.onPendingChangedCb?.();
    this.opts.onInteractionChanged?.(runtime.nativeId);
    void this.opts.onSessionChanged(runtime.nativeId).catch(() => undefined);
  }

  private handleSessionUpdate(
    runtime: ManagedAcpRuntime,
    update: Record<string, unknown>,
  ): void {
    const kind = asString(update.sessionUpdate);
    if (
      kind === "agent_message_chunk" &&
      runtime.turnInFlight &&
      asString(asRecord(update.content)?.text)
    ) {
      runtime.journal?.message(asString(update.messageId));
    }
    if (kind === "config_option_update" || kind === "current_mode_update") {
      this.opts.onConfigUpdate?.(runtime.nativeId, update);
    }
    this.scheduleDiskPoll(runtime);
  }

  private scheduleDiskPoll(runtime: ManagedAcpRuntime): void {
    if (runtime.pollDebounceTimer) {
      return;
    }
    runtime.pollDebounceTimer = setTimeout(() => {
      runtime.pollDebounceTimer = undefined;
      if (this.runtimes.get(runtime.nativeId) === runtime) {
        void this.opts.onPollDisk(runtime.nativeId).catch(() => undefined);
      }
    }, DISK_POLL_DEBOUNCE_MS);
    runtime.pollDebounceTimer.unref();
  }

  private isRuntimeIdleForRelease(runtime: ManagedAcpRuntime): boolean {
    return (
      !this.disposed &&
      this.runtimes.get(runtime.nativeId) === runtime &&
      !runtime.client.isClosed &&
      !runtime.turnInFlight &&
      !runtime.dispatching &&
      !runtime.completingTurn &&
      !this.opts.isSendAdmitted?.(runtime.nativeId) &&
      this.getPendingEntriesForSession(runtime.nativeId).length === 0 &&
      runtime.resolvingPermissions.size === 0
    );
  }

  private scheduleIdleRelease(
    runtime: ManagedAcpRuntime,
    refreshRevision = true,
  ): void {
    const prevPendingRefresh = runtime.idleReleaseInFlight
      ? Boolean(runtime.pendingIdleReschedule?.refreshRevision)
      : false;
    this.clearIdleTimer(runtime);
    if (this.idleTimeoutMs <= 0) {
      return;
    }
    if (runtime.idleReleaseInFlight) {
      runtime.pendingIdleReschedule = {
        refreshRevision: prevPendingRefresh || refreshRevision,
      };
      return;
    }
    const seq = runtime.idleScheduleSeq;
    // A rejected edit restarts the timer without adopting an external writer's revision.
    if (refreshRevision) {
      runtime.onIdleRelease = this.opts.prepareIdleRelease?.(runtime.nativeId);
    }
    runtime.idleTimer = setTimeout(() => {
      runtime.idleTimer = undefined;
      if (
        runtime.idleScheduleSeq !== seq ||
        runtime.idleReleaseInFlight ||
        !this.isRuntimeIdleForRelease(runtime)
      ) {
        return;
      }
      if (this.opts.evaluateIdleRelease) {
        const startTurnSeq = runtime.turnSeq;
        runtime.idleReleaseInFlight = true;
        void (async () => {
          let decision: "release" | "defer" | "external_lock" = "release";
          try {
            decision = await this.opts.evaluateIdleRelease!(runtime.nativeId);
          } catch (error) {
            logger.debug(
              `[${this.opts.agentId}] Idle-release evaluation failed for ${runtime.nativeId}:`,
              error,
            );
            decision = "defer";
          } finally {
            runtime.idleReleaseInFlight = false;
          }
          const pendingReschedule = runtime.pendingIdleReschedule;
          runtime.pendingIdleReschedule = undefined;
          if (!this.isRuntimeIdleForRelease(runtime)) {
            if (pendingReschedule?.refreshRevision) {
              this.rescheduleIdleRelease(runtime.nativeId, true);
            }
            return;
          }
          // External ownership always wins over a concurrent background-task
          // reschedule when no intervening managed turn ran during the probe
          // (a concurrent turn can briefly hold our own session lock, making
          // the older probe's `external_lock` result stale).
          if (
            decision === "external_lock" &&
            runtime.turnSeq === startTurnSeq
          ) {
            this.retireIdleForExternalLock(runtime.nativeId);
            return;
          }
          if (runtime.idleScheduleSeq !== seq) {
            if (pendingReschedule) {
              this.scheduleIdleRelease(
                runtime,
                pendingReschedule.refreshRevision,
              );
            }
            return;
          }
          if (decision === "defer") {
            this.scheduleIdleRelease(runtime, false);
            return;
          }
          runtime.onIdleRelease?.();
          this.teardownRuntime(runtime, true, false, undefined, {
            idleRelease: true,
          });
        })();
        return;
      }
      runtime.onIdleRelease?.();
      this.teardownRuntime(runtime, true, false, undefined, {
        idleRelease: true,
      });
    }, this.idleTimeoutMs);
    runtime.idleTimer.unref();
  }

  private clearIdleTimer(runtime: ManagedAcpRuntime): void {
    runtime.idleScheduleSeq += 1;
    runtime.pendingIdleReschedule = undefined;
    if (runtime.idleTimer) {
      clearTimeout(runtime.idleTimer);
      runtime.idleTimer = undefined;
    }
  }

  private handleUnexpectedClose(
    runtime: ManagedAcpRuntime,
    reason?: string,
  ): void {
    if (this.runtimes.get(runtime.nativeId) !== runtime) {
      return;
    }
    this.clearIdleTimer(runtime);
    if (runtime.pollDebounceTimer) {
      clearTimeout(runtime.pollDebounceTimer);
      runtime.pollDebounceTimer = undefined;
    }
    const wasTurnInFlight = runtime.turnInFlight;
    const wasInterrupted = runtime.interruptRequested;
    const wasRunning = wasTurnInFlight && !wasInterrupted;
    const terminalError = wasRunning
      ? (reason ?? `${this.opts.displayName} process closed unexpectedly`)
      : undefined;
    const turnFinish = runtime.activeTurnFinish;
    const unexpectedEvent: TurnFinishedEvent | undefined = wasTurnInFlight
      ? {
          nativeId: runtime.nativeId,
          outcome: wasInterrupted ? "interrupted" : "failed",
          ...(terminalError ? { reason: terminalError } : {}),
        }
      : undefined;
    if (turnFinish && unexpectedEvent) {
      // Preserve the authoritative terminal outcome synchronously BEFORE
      // clearing `interruptRequested` so a concurrent rejected `promptPromise`
      // microtask reports the exact same outcome (e.g. `"interrupted"` rather
      // than `"failed"` after Stop + child exit) and waits for `teardownPromise`.
      turnFinish.unexpectedCloseEvent = unexpectedEvent;
    }
    runtime.turnInFlight = false;
    runtime.completingTurn = false;
    runtime.activeTurnFinish = undefined;
    runtime.interruptRequested = false;
    runtime.status = wasRunning ? "error" : "idle";
    this.opts.onTurnEnded?.(
      runtime.nativeId,
      wasInterrupted ? "interrupted" : wasRunning ? "failed" : "completed",
    );
    if (terminalError && runtime.journal) {
      runtime.journal.finish("failed", terminalError);
      void this.opts.onPollDisk(runtime.nativeId).catch(() => undefined);
    }
    this.runtimes.delete(runtime.nativeId);
    this.cancelResolvingPermissions(runtime, {
      turnOnly: false,
      sendCancelResponse: false,
    });
    this.resolvePendingForRuntime(runtime, "expired");
    const nativeId = runtime.nativeId;
    const prevGuard = this.closingRuntimes.get(nativeId);
    let resolveGuard!: () => void;
    const guardPromise = new Promise<void>((resolve) => {
      resolveGuard = resolve;
    });
    this.closingRuntimes.set(nativeId, guardPromise);
    const exitDone = this.retainClosingClient(nativeId, runtime.client);
    // Let `onRuntimeClosed` own the post-close notification (`session_removed`
    // for fileless sessions or `session_upsert` for persisted sessions) so a
    // concurrent `onSessionChanged` never resurrects a removed fileless row.
    const notifyClose = this.opts.onRuntimeClosed
      ? Promise.resolve(
          this.opts.onRuntimeClosed(
            nativeId,
            runtime.client.pid,
            terminalError,
          ),
        )
      : this.opts.onSessionChanged(nativeId);
    const closeSettled = Promise.all([
      prevGuard?.catch(() => undefined),
      exitDone.catch(() => undefined),
      notifyClose.catch(() => undefined),
    ]).then(() => undefined);
    // Expose `closeSettled` (NOT `guardPromise`) on `runtime.teardownPromise`
    // so an in-flight `attachPromptCompletion` (e.g. closing during post-turn
    // `onPollDisk` when `turnInFlight` is already false) awaits cleanup without
    // deadlocking on its own `turnFinish.done` guard.
    if (!runtime.teardownPromise) {
      runtime.teardownPromise = closeSettled;
    }
    const awaitingCompletionFinish =
      !unexpectedEvent && turnFinish && !turnFinish.notified;
    if (awaitingCompletionFinish) {
      const prevBeforeNotify = turnFinish.beforeNotify;
      turnFinish.beforeNotify = () => {
        prevBeforeNotify?.();
        if (this.closingRuntimes.get(nativeId) === guardPromise) {
          this.closingRuntimes.delete(nativeId);
        }
      };
    }
    void (async () => {
      await closeSettled;
      if (awaitingCompletionFinish) {
        // The retired turn already left `turnInFlight` and is still running
        // post-turn polling in `attachPromptCompletion`; keep `closingRuntimes`
        // (blocking `sendMessage`) until `beforeNotify` clears it right before
        // `onTurnFinishedCb` runs, and resolve `guardPromise` right after so no
        // replacement turn can finish ahead of the prior turn's notification.
        await turnFinish.done;
        if (this.closingRuntimes.get(nativeId) === guardPromise) {
          this.closingRuntimes.delete(nativeId);
        }
        resolveGuard();
      } else {
        if (this.closingRuntimes.get(nativeId) === guardPromise) {
          this.closingRuntimes.delete(nativeId);
        }
        if (unexpectedEvent) {
          if (turnFinish) {
            this.emitTurnFinishedOnce(turnFinish, unexpectedEvent);
          } else if (!this.disposed) {
            this.onTurnFinishedCb?.(unexpectedEvent);
          }
        }
        resolveGuard();
      }
      if (
        !this.disposed &&
        !this.opts.onRuntimeClosed &&
        !this.hasClosingRuntime(nativeId)
      ) {
        void this.opts.onSessionChanged(nativeId).catch(() => undefined);
      }
    })();
  }

  private retainClosingClient(
    nativeId: string,
    client: AcpClient,
  ): Promise<void> {
    const pid = client.pid;
    if (pid !== undefined) {
      this.closingPids.add(pid);
    }
    const exitDone = client
      .waitForExit()
      .catch(() => undefined)
      .finally(() => {
        if (pid !== undefined) {
          this.closingPids.delete(pid);
        }
        this.releaseClosingClient(nativeId, client);
        if (!this.disposed && !this.hasClosingRuntime(nativeId)) {
          void this.opts.onSessionChanged(nativeId).catch(() => undefined);
        }
      });
    this.trackClosingClient(nativeId, client, exitDone);
    return exitDone;
  }

  private trackClosingClient(
    nativeId: string,
    client: AcpClient,
    done?: Promise<void>,
  ): void {
    let map = this.closingClients.get(nativeId);
    if (!map) {
      map = new Map();
      this.closingClients.set(nativeId, map);
    }
    map.set(client, done ?? client.waitForExit().catch(() => undefined));
  }

  private releaseClosingClient(nativeId: string, client: AcpClient): void {
    const map = this.closingClients.get(nativeId);
    if (!map) {
      return;
    }
    map.delete(client);
    if (map.size === 0) {
      this.closingClients.delete(nativeId);
    }
  }

  private teardownRuntime(
    runtime: ManagedAcpRuntime,
    emitSessionChange: boolean,
    immediate = false,
    terminalError?: string,
    closeOptions?: { idleRelease?: boolean; externalLock?: boolean },
  ): Promise<void> {
    if (runtime.teardownPromise) {
      return runtime.teardownPromise;
    }
    this.clearIdleTimer(runtime);
    if (runtime.pollDebounceTimer) {
      clearTimeout(runtime.pollDebounceTimer);
      runtime.pollDebounceTimer = undefined;
    }
    if (this.runtimes.get(runtime.nativeId) === runtime) {
      this.runtimes.delete(runtime.nativeId);
    }
    this.cancelResolvingPermissions(runtime, {
      turnOnly: false,
      sendCancelResponse: !runtime.client.isClosed,
    });
    this.resolvePendingForRuntime(runtime, "expired");
    const pid = runtime.client.pid;
    const nativeId = runtime.nativeId;
    const retainUntilExit = (closeGracefully: boolean): Promise<void> => {
      if (pid !== undefined) {
        this.closingPids.add(pid);
      }
      const closePromise = (
        closeGracefully
          ? runtime.client
              .closeSession(nativeId)
              .catch(() => undefined)
              .then(() => {
                runtime.client.close();
                return runtime.client.waitForExit().catch(() => undefined);
              })
          : (() => {
              runtime.client.close();
              return runtime.client.waitForExit().catch(() => undefined);
            })()
      )
        .then(async () => {
          if (pid !== undefined) {
            this.closingPids.delete(pid);
          }
          if (this.opts.onRuntimeClosed) {
            await Promise.resolve(
              this.opts.onRuntimeClosed(
                nativeId,
                pid,
                terminalError,
                closeOptions,
              ),
            ).catch(() => undefined);
          } else if (emitSessionChange && !this.disposed) {
            await this.opts.onSessionChanged(nativeId).catch(() => undefined);
          }
        })
        .finally(() => {
          if (pid !== undefined) {
            this.closingPids.delete(pid);
          }
          this.releaseClosingClient(nativeId, runtime.client);
          if (this.closingRuntimes.get(nativeId) === closePromise) {
            this.closingRuntimes.delete(nativeId);
          }
          // Re-publish final capability state AFTER clearing closing guards so
          // `configureSession` is not stuck `false` until the next periodic rescan.
          if (
            emitSessionChange &&
            !this.disposed &&
            !this.hasClosingRuntime(nativeId)
          ) {
            void this.opts.onSessionChanged(nativeId).catch(() => undefined);
          }
        });
      runtime.teardownPromise = closePromise;
      this.trackClosingClient(nativeId, runtime.client, closePromise);
      this.closingRuntimes.set(nativeId, closePromise);
      return closePromise;
    };
    if (immediate || runtime.client.isClosed) {
      return retainUntilExit(false);
    }
    return retainUntilExit(true);
  }

  private getPendingEntriesForSession(
    nativeId: string,
  ): PendingAcpInteractionEntry[] {
    const out: PendingAcpInteractionEntry[] = [];
    for (const entry of this.pendingInteractions.values()) {
      if (entry.nativeId === nativeId) {
        out.push(entry);
      }
    }
    return out;
  }

  private getForegroundPendingEntriesForSession(
    nativeId: string,
  ): PendingAcpInteractionEntry[] {
    const out: PendingAcpInteractionEntry[] = [];
    for (const entry of this.pendingInteractions.values()) {
      if (
        entry.nativeId === nativeId &&
        !entry.pending.origin &&
        !entry.omitCancel
      ) {
        out.push(entry);
      }
    }
    return out;
  }

  private cancelResolvingPermissions(
    runtime: ManagedAcpRuntime,
    options: { turnOnly: boolean; sendCancelResponse: boolean },
  ): void {
    for (const entry of runtime.resolvingPermissions.values()) {
      if (options.turnOnly && !entry.wasTurnInFlight) {
        continue;
      }
      if (entry.cancelled) {
        continue;
      }
      entry.cancelled = true;
      if (options.sendCancelResponse && !runtime.client.isClosed) {
        try {
          runtime.client.respondPermission(entry.rpcId, {
            outcome: "cancelled",
          });
        } catch {
          // Ignore send errors on closing child.
        }
      }
    }
  }

  private resolvePendingForRuntime(
    runtime: ManagedAcpRuntime,
    outcome: InteractionOutcome,
    options?: { foregroundOnly?: boolean; sendCancelResponse?: boolean },
  ): void {
    let changed = false;
    for (const [reqId, entry] of Array.from(
      this.pendingInteractions.entries(),
    )) {
      if (
        entry.nativeId === runtime.nativeId &&
        entry.connSeq === runtime.connSeq &&
        (!options?.foregroundOnly ||
          (!entry.pending.origin && !entry.omitCancel))
      ) {
        this.pendingInteractions.delete(reqId);
        if (options?.sendCancelResponse && !runtime.client.isClosed) {
          try {
            if (entry.form) {
              runtime.client.respondElicitation(entry.rpcId);
            } else {
              runtime.client.respondPermission(entry.rpcId, {
                outcome: "cancelled",
              });
            }
          } catch {
            // Ignore send errors on closing child.
          }
        }
        this.emitInteractionResolved(entry, outcome);
        changed = true;
      }
    }
    if (changed) {
      this.onPendingChangedCb?.();
      this.opts.onInteractionChanged?.(runtime.nativeId);
    }
  }

  private emitInteractionResolved(
    entry: PendingAcpInteractionEntry,
    outcome: InteractionOutcome,
  ): void {
    this.opts.onStreamEvent(entry.nativeId, {
      kind: "interaction_resolved",
      resolution: {
        requestId: entry.pending.requestId,
        sessionId: entry.pending.sessionId,
        outcome,
      },
    });
  }
}
