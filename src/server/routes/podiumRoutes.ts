import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { stream } from "hono/streaming";

import type { SessionHub } from "../../agents/sessionHub";
import type { SessionDelta, SessionStreamEvent } from "../../agents/types";
import { logger } from "../../utils/logger";
import { ErrorResponseSchema } from "../schemas/common";
import {
  AgentIdSchema,
  AgentInfoSchema,
  UnifiedEventSchema,
  UnifiedSessionSchema,
} from "../schemas/podium";

const PODIUM_SSE_KEEPALIVE_MS = 15_000;

export interface PodiumRoutesOptions {
  hub: SessionHub;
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
  const { hub, keepAliveMs = PODIUM_SSE_KEEPALIVE_MS } = options;

  app.openapi(listAgentsRoute, async (c) => {
    const agents = await hub.probeAgents();
    return c.json(agents, 200);
  });

  app.openapi(listSessionsRoute, async (c) => {
    const { agentId, limit } = c.req.valid("query");
    const sessions = await hub.listSessions({ agentId, limit });
    return c.json(sessions, 200);
  });

  app.openapi(getSessionRoute, async (c) => {
    const { id } = c.req.valid("param");
    const session = await hub.getSession(id);
    if (!session) {
      return c.json({ message: "Session not found" }, 404);
    }
    return c.json(session, 200);
  });

  app.openapi(globalEventsRoute, (c) => {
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
        const done = () => {
          if (closed) {
            return;
          }
          closed = true;
          clearInterval(keepAliveTimer);
          unsubscribe();
          resolve();
        };

        sseStream.onAbort(done);
        c.req.raw.signal.addEventListener("abort", done, { once: true });
      });

      await writeChain;
    }) as never;
  });

  app.openapi(getSessionEventsRoute, async (c) => {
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
        const done = () => {
          if (closed) {
            return;
          }
          closed = true;
          clearInterval(keepAliveTimer);
          unsubscribe();
          resolve();
        };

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

      buffering = false;
      for (const buffered of liveBuffer) {
        if (closed) {
          break;
        }
        emitStreamEvent(buffered);
      }
      liveBuffer.length = 0;

      await finishPromise;
      await writeChain;
    }) as never;
  });
}
