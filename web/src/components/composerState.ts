import { AGENT_DISPLAY, needsExternalReplyProbe } from "../agentMeta";
import type {
  ConnectionState,
  SessionQueueSnapshot,
  UnifiedSession,
} from "../types";
import { messageShortcuts } from "../utils/messageInput";
import type { ReplyDraft } from "./replyDrafts";

const SUBMITTED_STATUS =
  "Submitted to the original client. Waiting for the conversation to update.";
const CHECKING_IDLE_ROUTE = "checking-idle";
const DEFAULT_LOCK_HINT = "Open in another window — live watch only";
const CODEX_COLD_QUEUE_NOTICE =
  "Codex has queued messages that start when this session resumes. Use Start next or clear the queue above.";

export function makeQueueRoute(sessionId: string): string {
  return JSON.stringify(["queue", sessionId]);
}

interface ComposerInput {
  session: UnifiedSession;
  queue?: SessionQueueSnapshot | null;
  revision: ReplyDraft;
  globalConnectionState: ConnectionState;
  ownerReady: boolean;
  deliveryReady: boolean;
  streamConnected: boolean;
  replayComplete: boolean;
  probeFailed: boolean;
  awaitingEcho: boolean;
  hasPendingInteractions: boolean;
  configUpdating: boolean;
  retryUnlocked: boolean;
  hasError: boolean;
}

export function getComposerState({
  session,
  queue = null,
  revision,
  globalConnectionState,
  ownerReady,
  deliveryReady,
  streamConnected,
  replayComplete,
  probeFailed,
  awaitingEcho,
  hasPendingInteractions,
  configUpdating,
  retryUnlocked,
  hasError,
}: ComposerInput) {
  const draft = revision.preview ? "" : revision.text;
  const sending = !!revision.pending;
  const submitted = session.status === "idle" ? revision.submitted : undefined;

  const replyToken =
    session.status === "idle" &&
    session.capabilities.replyToExternalSession &&
    globalConnectionState === "connected"
      ? session.externalReplyToken
      : undefined;
  // Older peers only provide the single-use token. Keep their stricter review behavior.
  const observation = replyToken
    ? (session.externalReplyContext ?? replyToken)
    : undefined;
  const external = !!replyToken && submitted !== observation;
  const steerableQuestion =
    session.agentId === "codex" &&
    session.status === "waiting_question" &&
    !!session.observedRequestId &&
    !!session.activeTurnId &&
    session.capabilities.steerTurn &&
    !hasPendingInteractions;
  const isRunning = session.status === "running" || steerableQuestion;

  const queueRoute = makeQueueRoute(session.id);
  const queueCapable = session.capabilities.queueMessage === true;
  const queueWritable = queue ? queue.writable : true;
  const queueAllowsEnqueue = queue ? queue.canEnqueue : true;
  const coldCodexQueueBlocking =
    session.agentId === "codex" &&
    !isRunning &&
    !external &&
    !!queue &&
    queue.items.length > 0 &&
    queue.pauseReason === "native_resumes_on_load";

  const isQueueRunning =
    isRunning && !session.capabilities.steerTurn && queueCapable;
  // Identify uncertain queue retries from the retained queue route as well as
  // `revision.attempt` so editing an uncertain queue draft (which clears
  // `attempt` to renew `clientRequestId`) keeps the queue retry action on both
  // steerable (Codex) and non-steerable sessions even if the turn finishes.
  const uncertainQueueRetry =
    !!revision.uncertain &&
    (revision.attempt?.action === "queue" || revision.route === queueRoute);

  const mode: "externalReply" | "steer" | "queue" | "start" = external
    ? "externalReply"
    : isRunning
      ? session.capabilities.steerTurn
        ? "steer"
        : queueCapable
          ? "queue"
          : "steer"
      : "start";

  // An idle Agy process can be released while the user types. Starting the
  // next turn still goes through Podium's managed ACP controller.
  const resumeAgy =
    session.agentId === "antigravity" &&
    mode === "start" &&
    session.controlMode === "discovered";
  const route =
    mode === "queue"
      ? queueRoute
      : JSON.stringify([
          resumeAgy ? "managed" : session.controlMode,
          mode,
          mode === "steer" ? session.activeTurnId : observation,
        ]);

  const baseConnectionVerified =
    ownerReady && deliveryReady && globalConnectionState === "connected";
  const routeVerified =
    baseConnectionVerified &&
    (mode !== "steer" ||
      !session.capabilities.steerTurn ||
      !!session.activeTurnId);
  const ready = routeVerified && streamConnected;
  const queueReady = baseConnectionVerified && streamConnected;
  const pausedForSessionReconnect =
    routeVerified && !streamConnected && !sending && !awaitingEcho;
  const idleLookup = needsExternalReplyProbe(session);
  // Bind the draft as soon as the destination is known. Only dispatch needs
  // the final sequence number to distinguish the echo from an older prompt.
  const waitingForHistory =
    external && session.agentId === "codex" && !replayComplete;
  const checkingReply =
    !pausedForSessionReconnect && ((idleLookup && !ready) || waitingForHistory);
  const editRoute = !ownerReady
    ? undefined
    : checkingReply && !replyToken
      ? CHECKING_IDLE_ROUTE
      : route;
  // Before the first lookup, the list row cannot tell us who will receive
  // the reply. Never overwrite a route already confirmed for this draft.
  const firstLookup =
    (revision.route === CHECKING_IDLE_ROUTE && idleLookup) ||
    (mode === "steer" &&
      !!session.activeTurnId &&
      revision.route === JSON.stringify([session.controlMode, "steer", null]));
  // A rejected start reached no writer. The first confirmed external offer
  // can take this draft, but a change of known writer or turn still needs review.
  const recoveredReply =
    external &&
    !!session.externalReplyContext &&
    revision.failure?.busy === true &&
    revision.route === JSON.stringify(["discovered", "start", null]);
  // If a non-uncertain draft was typed while queueing on a non-steerable agent
  // and the turn finishes cleanly, smoothly transition it to a normal send.
  // NEVER auto-convert an uncertain queue draft into `start` (would risk double-send).
  const finishedQueueToStart =
    !revision.uncertain &&
    !sending &&
    mode === "start" &&
    !coldCodexQueueBlocking &&
    revision.route === queueRoute;
  const needsBinding =
    !revision.route || firstLookup || recoveredReply || finishedQueueToStart;
  const staleDraft =
    !!revision.uncertain ||
    (ready && !needsBinding && revision.route !== route);
  const isBusyLocked =
    session.lockState === "busy" &&
    !external &&
    (!retryUnlocked || !!replyToken || !!session.externalReplyBlockedReason);
  const queued = !!revision.queued;
  const canSend =
    isBusyLocked || queued || (submitted && !external)
      ? false
      : external || session.capabilities.sendMessage || retryUnlocked;
  const isWaitingInteraction =
    hasPendingInteractions ||
    session.status === "waiting_approval" ||
    (session.status === "waiting_question" && !steerableQuestion);
  // A timeout alone cannot tell us that the original client picked up the message.
  const receiptResolved =
    session.status !== "idle" ||
    isWaitingInteraction ||
    (ready &&
      (external ||
        (!isBusyLocked &&
          (session.capabilities.sendMessage || retryUnlocked))));

  const canEnqueueNow =
    canSend &&
    queueCapable &&
    queueWritable &&
    queueAllowsEnqueue &&
    !awaitingEcho &&
    !isWaitingInteraction &&
    !coldCodexQueueBlocking;

  const canSubmitNow =
    canSend &&
    !awaitingEcho &&
    !isWaitingInteraction &&
    !coldCodexQueueBlocking &&
    (!isRunning ||
      session.capabilities.steerTurn ||
      (isQueueRunning && queueWritable && queueAllowsEnqueue));
  const canInterrupt =
    session.capabilities.interruptTurn && (isRunning || isWaitingInteraction);
  const hasDraftText = !!draft.trim();
  const bindDraft =
    routeVerified &&
    canSubmitNow &&
    hasDraftText &&
    needsBinding &&
    !revision.uncertain &&
    !sending;
  const waitingForUpdate =
    !!submitted &&
    !external &&
    !hasError &&
    !isWaitingInteraction &&
    session.status === "idle";
  // The list row alone cannot confirm a lock on an externally owned session.
  const showLock = isBusyLocked && !checkingReply;
  const retryLock =
    showLock &&
    !isRunning &&
    !isWaitingInteraction &&
    ((!waitingForUpdate && !awaitingEcho) ||
      (ready &&
        !!submitted &&
        session.agentId === "codex" &&
        !replyToken &&
        !session.externalReplyContext));
  // The submission can finish before Codex writes the message to the transcript.
  const showRetry =
    retryLock ||
    (probeFailed &&
      !sending &&
      !awaitingEcho &&
      !waitingForUpdate &&
      !isRunning &&
      !isWaitingInteraction);
  const previewBusy = awaitingEcho && !showRetry;
  const waitingForTurn =
    isRunning && !canInterrupt && !canSubmitNow && !isWaitingInteraction;
  const sendBusy =
    sending ||
    previewBusy ||
    waitingForUpdate ||
    checkingReply ||
    waitingForTurn;
  const showSteer =
    isRunning && session.capabilities.steerTurn && canSubmitNow && hasDraftText;
  const showQueuePrimary = isQueueRunning && canSubmitNow && hasDraftText;
  const showQueueSecondary =
    isRunning &&
    session.capabilities.steerTurn &&
    canEnqueueNow &&
    hasDraftText &&
    !uncertainQueueRetry;
  const showStopSecondary = showQueuePrimary && canInterrupt && !showRetry;
  const canDispatch =
    ready && canSubmitNow && !sendBusy && !waitingForHistory && !configUpdating;
  const canDispatchQueue =
    queueReady &&
    canEnqueueNow &&
    !sending &&
    !previewBusy &&
    !waitingForUpdate &&
    !checkingReply &&
    !waitingForHistory &&
    !configUpdating;
  const composerReady = canDispatch && !staleDraft;
  const canResendQueue =
    uncertainQueueRetry &&
    revision.route === queueRoute &&
    canDispatchQueue &&
    hasDraftText;
  const canResend = uncertainQueueRetry
    ? canResendQueue
    : !!revision.uncertain &&
      revision.route === route &&
      canDispatch &&
      hasDraftText;
  const placeholder =
    session.status === "idle" && composerReady
      ? `Work with ${AGENT_DISPLAY[session.agentId].label}`
      : isQueueRunning && composerReady
        ? "Queue a follow-up message…"
        : "";
  const lockHint =
    showLock && !waitingForUpdate && !revision.preview
      ? session.externalReplyBlockedReason ||
        session.lockReason ||
        DEFAULT_LOCK_HINT
      : undefined;

  const sendLabel = showSteer
    ? "Steer turn"
    : showQueuePrimary
      ? "Queue message"
      : canSubmitNow || sendBusy
        ? "Send message"
        : "Reply unavailable";
  let sendTitle = sendLabel;
  if (previewBusy) {
    sendTitle = sending
      ? "Sending to Codex…"
      : "Waiting for the message to appear in Codex…";
  } else if (pausedForSessionReconnect) {
    sendTitle = "Sending is paused while this session reconnects.";
  } else if (waitingForHistory) {
    sendTitle = "Loading recent messages…";
  } else if (checkingReply) {
    sendTitle = "Checking reply availability…";
  } else if (!ownerReady) {
    sendTitle = "Checking the session before sending…";
  } else if (waitingForUpdate) {
    sendTitle = SUBMITTED_STATUS;
  } else if (waitingForTurn) {
    sendTitle = "Running…";
  } else if (coldCodexQueueBlocking) {
    sendTitle = CODEX_COLD_QUEUE_NOTICE;
  } else if (canSubmitNow) {
    sendTitle += ` ${messageShortcuts()}`;
  } else if (lockHint) {
    sendTitle = lockHint;
  }

  return {
    draft,
    route,
    queueRoute,
    mode,
    replyToken,
    observation,
    editRoute,
    bindDraft,
    canInterrupt,
    uncertainQueueRetry,
    coldCodexQueueNotice: coldCodexQueueBlocking
      ? CODEX_COLD_QUEUE_NOTICE
      : undefined,
    recheckOwner: !!submitted,
    queued,
    recheckReceipt:
      ready &&
      (!!revision.edited || (queued && session.status === "idle" && !external)),
    // A different turn can run before pickup. Only a verified fresh offer
    // proves the queue is empty without an exact echo or a delivery check.
    clearReceipt: queued
      ? ready && external
      : !!revision.submitted &&
        receiptResolved &&
        !((isRunning || isWaitingInteraction) && awaitingEcho),
    announcement:
      sending && revision.preview
        ? "Sending to Codex…"
        : waitingForUpdate
          ? SUBMITTED_STATUS
          : undefined,
    showDiscard:
      (showLock || (uncertainQueueRetry && !canResendQueue)) &&
      hasDraftText &&
      !sending,
    showChecking:
      !probeFailed &&
      !waitingForUpdate &&
      !ready &&
      !pausedForSessionReconnect &&
      (hasDraftText || (!ownerReady && !checkingReply)) &&
      !sending,
    showReview: staleDraft && !sending,
    canResend,
    canReview:
      (uncertainQueueRetry
        ? canEnqueueNow && queueReady
        : canSubmitNow && ready) && !sending,
    showClaudeHint: session.lockState === "busy" && !isWaitingInteraction,
    configDisabled:
      sending ||
      isBusyLocked ||
      isWaitingInteraction ||
      session.status === "waiting_question",
    input: {
      disabled:
        sending ||
        (!canSubmitNow && !canEnqueueNow && (!draft || showLock)) ||
        (coldCodexQueueBlocking && !draft),
      checking: checkingReply && !probeFailed,
      placeholder,
      lockHint,
      readOnly: !canSend || coldCodexQueueBlocking,
      compact:
        (!canSend || previewBusy || coldCodexQueueBlocking) && !hasDraftText,
    },
    secondaryAction: showQueueSecondary
      ? {
          kind: "queue" as const,
          canSubmit: canDispatchQueue && hasDraftText,
          busy: sending,
          label: "Queue message",
          title: "Queue message for after the current turn",
        }
      : showStopSecondary
        ? {
            kind: "stop" as const,
            canSubmit: true,
            busy: false,
            label: "Stop turn",
            title: "Stop current turn",
          }
        : undefined,
    action: {
      kind: showRetry
        ? "retry"
        : canInterrupt && !showSteer && !showQueuePrimary
          ? "stop"
          : "send",
      canSubmit: composerReady && hasDraftText,
      busy: sendBusy,
      label: sendLabel,
      title: sendTitle,
    },
  };
}
