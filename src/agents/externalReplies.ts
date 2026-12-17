import { createHash, randomUUID } from "node:crypto";

import type { AgentDriver } from "./driver";
import {
  AgentControlError,
  type SendMessageInput,
  type SendMessageResult,
  type UnifiedSession,
} from "./types";

interface Offer {
  questionId?: string;
  state: string;
  token: string;
  until: number;
  pending?: boolean;
}
interface Attempt {
  fingerprint: string;
  result: Promise<SendMessageResult>;
  expires: number;
}
const MAX_ENTRIES = 512;
const RETENTION_MS = 120_000;

/** In-memory, per host. No background replay, including after an ambiguous write. */
export class ExternalReplies {
  private readonly instanceId = randomUUID();
  private offers = new Map<string, Offer>();
  private attempts = new Map<string, Attempt>();
  private disposed = false;
  constructor(private readonly now: () => number = Date.now) {}

  dispose() {
    this.disposed = true;
    this.offers.clear();
    this.attempts.clear();
  }
  private prune() {
    const now = this.now();
    for (const [k, v] of this.offers) {
      if (v.until <= now && !v.pending) {
        this.offers.delete(k);
      }
    }
    for (const [k, v] of this.attempts) {
      if (v.expires <= now) {
        this.attempts.delete(k);
      }
    }
  }
  private context(session: UnifiedSession, offer: Offer): string {
    // Keep raw writer IDs and paths on the owning host. This marker is only
    // for draft comparison. Dispatch still requires the fresh one-use token.
    return createHash("sha256")
      .update(JSON.stringify([this.instanceId, session.id, offer.state]))
      .digest("hex");
  }
  private withOffer(session: UnifiedSession, offer: Offer): UnifiedSession {
    return {
      ...session,
      ...(offer.questionId ? { status: "waiting_question" as const } : {}),
      externalReplyContext: this.context(session, offer),
      externalReplyToken: offer.token,
      capabilities: { ...session.capabilities, replyToExternalSession: true },
    };
  }

  async detail(
    driver: AgentDriver,
    s: UnifiedSession,
  ): Promise<UnifiedSession> {
    this.prune();
    const current = this.offers.get(s.id);
    const questionId =
      s.agentId === "codex" &&
      (s.status === "waiting_question" || s.status === "idle")
        ? s.observedRequestId
        : undefined;
    if (
      this.disposed ||
      !driver.externalReplyState ||
      !driver.sendExternalReply ||
      (s.status !== "idle" && !questionId) ||
      s.controlMode !== "discovered" ||
      s.pendingInteractions?.length
    ) {
      if (!current?.pending) {
        this.offers.delete(s.id);
      }
      return s;
    }
    const locked: UnifiedSession = {
      ...s,
      // A held or consumed offer can explain a lock but cannot be reused.
      ...(current?.pending
        ? { externalReplyContext: this.context(s, current) }
        : {}),
      lockState: "busy",
      capabilities: {
        ...s.capabilities,
        sendMessage: false,
        steerTurn: false,
        interruptTurn: false,
        approveInteraction: false,
        configureSession: false,
        renameSession: false,
      },
    };
    if (current?.until === Infinity) {
      return locked;
    }
    const state = await driver
      .externalReplyState(s.nativeId, questionId)
      .catch(() => undefined);
    if (this.disposed) {
      return s;
    }
    const latest = this.offers.get(s.id);
    if (latest?.pending && !locked.externalReplyContext) {
      locked.externalReplyContext = this.context(s, latest);
    }
    if (typeof state === "object") {
      if (latest === current && !current?.pending) {
        this.offers.delete(s.id);
      }
      // Live question cards already explain where to answer. A quiet idle row
      // still needs the blocked reason to route Retry through the owner check.
      if (s.status === "idle") {
        locked.externalReplyBlockedReason = state.blockedReason;
      }
      return locked;
    }
    // Two concurrent detail reads of the same observation must share one offer.
    if (latest !== current) {
      if (!state && !latest?.pending) {
        return s;
      }
      if (
        !latest ||
        !state ||
        latest.until <= this.now() ||
        latest.state !== state ||
        latest.pending
      ) {
        return locked;
      }
      return this.withOffer(locked, latest);
    }
    if (!state) {
      if (!current?.pending) {
        this.offers.delete(s.id);
      }
      return current?.pending && current.until > this.now() ? locked : s;
    }
    if (current?.pending && current.state === state) {
      return locked;
    }
    if (!current && this.offers.size >= MAX_ENTRIES) {
      // Only unused offers expire. A quiet period is not proof that a consumed turn has advanced.
      this.prune();
      if (this.offers.size >= MAX_ENTRIES) {
        return locked;
      }
    }
    const offer =
      current?.state === state
        ? current
        : {
            state,
            questionId,
            token: randomUUID(),
            until: this.now() + RETENTION_MS,
          };
    this.offers.set(s.id, offer);
    return this.withOffer(locked, offer);
  }

  pending(id: string) {
    this.prune();
    const current = this.offers.get(id);
    return !!current?.pending && current.until > this.now();
  }

  send(
    driver: AgentDriver,
    id: string,
    nativeId: string,
    input: SendMessageInput,
  ): Promise<SendMessageResult> {
    const { clientRequestId, externalReplyToken, text } = input;
    if (
      this.disposed ||
      !driver.sendExternalReply ||
      !clientRequestId ||
      !externalReplyToken ||
      !text.trim()
    ) {
      throw new AgentControlError("unsupported", "External reply unavailable");
    }
    this.prune();
    const key = JSON.stringify([id, clientRequestId]);
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([text, externalReplyToken]))
      .digest("hex");
    const previous = this.attempts.get(key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        throw new AgentControlError(
          "idempotency_conflict",
          "Request ID already used for a different reply",
        );
      }
      return previous.result;
    }
    const offer = this.offers.get(id);
    if (!offer || offer.pending || offer.token !== externalReplyToken) {
      throw new AgentControlError(
        "session_busy",
        "Refresh this session before sending again",
      );
    }
    if (this.attempts.size >= MAX_ENTRIES) {
      throw new AgentControlError(
        "runtime_unavailable",
        "Too many recent replies. Try again later.",
      );
    }
    // Reserve synchronously so two tabs cannot both consume the same observation.
    offer.pending = true;
    offer.until = Infinity;
    const send = driver.sendExternalReply.bind(driver);
    const result = Promise.resolve()
      .then(async (): Promise<SendMessageResult> => {
        if (this.disposed) {
          throw new AgentControlError("runtime_unavailable", "Host stopped");
        }
        const receiptId = await send(
          nativeId,
          offer.state,
          text,
          offer.questionId,
        );
        return { action: "submitted", receiptId };
      })
      .catch((error: unknown) => {
        if (
          error instanceof AgentControlError &&
          !error.uncertainDispatch &&
          error.code !== "delivery_unconfirmed"
        ) {
          this.offers.delete(id);
          throw error;
        }
        throw new AgentControlError(
          "delivery_unconfirmed",
          "Delivery unconfirmed. Check the original conversation before sending again.",
        );
      })
      .finally(() => {
        // Release the short managed-send hold. The external token stays consumed until a different owner or turn.
        offer.until = this.now() + 30_000;
        const entry = this.attempts.get(key);
        if (entry) {
          entry.expires = this.now() + RETENTION_MS;
        }
      });
    this.attempts.set(key, { fingerprint, result, expires: Infinity });
    return result;
  }
}
