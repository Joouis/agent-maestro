import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { stream } from "hono/streaming";

import type { SessionHub } from "../../agents/sessionHub";
import {
  AgentControlError,
  type AgentControlErrorCode,
  type SessionDelta,
  type SessionStreamEvent,
} from "../../agents/types";
import { logger } from "../../utils/logger";
import { ErrorResponseSchema } from "../schemas/common";
import {
  AgentIdSchema,
  AgentInfoSchema,
  InteractionReplyRequestSchema,
  InteractionReplyResponseSchema,
  InterruptTurnResponseSchema,
  SendMessageRequestSchema,
  SendMessageResponseSchema,
  UnifiedEventSchema,
  UnifiedSessionSchema,
} from "../schemas/podium";

const PODIUM_SSE_KEEPALIVE_MS = 15_000;

export interface PodiumRoutesOptions {
  hub?: SessionHub;
  getHub?: () => SessionHub;
  keepAliveMs?: number;
}

const listAgentsRoute = createRoute({
  method: "get",
  path: "/agents",
  tags: ["Podium"],
  summary: "Probe registered local agent drivers and capabilities",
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

function controlErrorStatus(
  code: AgentControlErrorCode,
): 400 | 404 | 409 | 503 {
  switch (code) {
    case "session_not_found":
      return 404;
    case "unsupported":
      return 400;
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
): { status: 400 | 404 | 409 | 500 | 503; body: { message: string } } {
  if (error instanceof AgentControlError) {
    return {
      status: controlErrorStatus(error.code),
      body: { message: error.message },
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

export function registerPodiumRoutes(
  app: OpenAPIHono,
  options: PodiumRoutesOptions,
): void {
  const { keepAliveMs = PODIUM_SSE_KEEPALIVE_MS } = options;
  const resolveHub = (): SessionHub => {
    const resolved = options.getHub ? options.getHub() : options.hub;
    if (!resolved) {
      throw new Error("SessionHub is not configured");
    }
    return resolved;
  };

  app.openapi(listAgentsRoute, async (c) => {
    const agents = await resolveHub().probeAgents();
    return c.json(agents, 200);
  });

  app.openapi(listSessionsRoute, async (c) => {
    const { agentId, limit } = c.req.valid("query");
    const sessions = await resolveHub().listSessions({ agentId, limit });
    return c.json(sessions, 200);
  });

  app.openapi(getSessionRoute, async (c) => {
    const { id } = c.req.valid("param");
    const session = await resolveHub().getSession(id);
    if (!session) {
      return c.json({ message: "Session not found" }, 404);
    }
    return c.json(session, 200);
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

      const enqueue = (chunk: string) => {
        if (closed) {
          return;
        }
        writeChain = writeChain
          .then(async () => {
            if (!closed) {
              await sseStream.write(chunk);
            }
          })
          .catch((error) => {
            closed = true;
            logger.debug("Global SSE stream write failed:", error);
          });
      };

      const unsubscribe = hub.subscribeGlobal((delta: SessionDelta) => {
        enqueue(formatSseFrame(delta.type, delta));
      });

      const keepAliveTimer = setInterval(() => {
        enqueue(": keep-alive\n\n");
      }, keepAliveMs);
      keepAliveTimer.unref();

      // Send initial comment so proxies flush response headers immediately.
      enqueue(": connected\n\n");

      await new Promise<void>((resolve) => {
        let offDispose: (() => void) | undefined;
        const done = () => {
          if (closed) {
            return;
          }
          closed = true;
          clearInterval(keepAliveTimer);
          offDispose?.();
          unsubscribe();
          resolve();
        };

        offDispose = hub.onDispose(done);
        sseStream.onAbort(done);
        c.req.raw.signal.addEventListener("abort", done, { once: true });
      });

      await writeChain;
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

      const enqueue = (chunk: string) => {
        if (closed) {
          return;
        }
        writeChain = writeChain
          .then(async () => {
            if (!closed) {
              await sseStream.write(chunk);
            }
          })
          .catch((error) => {
            closed = true;
            logger.debug(`Session SSE stream write failed for ${id}:`, error);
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

      // Subscribe before reading the snapshot so live appends during the async
      // snapshot read are buffered and replayed in order without gaps.
      const unsubscribe = hub.subscribeSession(id, (item) => {
        if (buffering) {
          liveBuffer.push(item);
        } else {
          emitStreamEvent(item);
        }
      });

      if (!unsubscribe) {
        return;
      }

      const keepAliveTimer = setInterval(() => {
        enqueue(": keep-alive\n\n");
      }, keepAliveMs);
      keepAliveTimer.unref();

      const finishPromise = new Promise<void>((resolve) => {
        let offDispose: (() => void) | undefined;
        const done = () => {
          if (closed) {
            return;
          }
          closed = true;
          clearInterval(keepAliveTimer);
          offDispose?.();
          unsubscribe();
          resolve();
        };

        offDispose = hub.onDispose(done);
        sseStream.onAbort(done);
        c.req.raw.signal.addEventListener("abort", done, { once: true });
      });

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
}
