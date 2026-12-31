import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import * as path from "node:path";
import { z } from "zod";

import { withClaudeSettingsLock } from "../../agents/drivers/claudeHookConfig";
import { isSafeNativeId } from "../../agents/drivers/pathSafety";
import { type QueuePauseReason, parseSessionId } from "../../agents/types";
import { MAX_MESSAGE_TEXT_LENGTH } from "../schemas/podium";

export const MAX_HOST_QUEUE_ITEMS_PER_SESSION = 20;
export const MAX_SESSIONS_WITH_QUEUES = 200;
export const MAX_QUEUE_STORE_BYTES = 4 * 1024 * 1024;
export const MAX_SESSION_QUEUE_SNAPSHOT_BYTES = 1024 * 1024;

const HOST_QUEUE_AGENT_IDS = new Set(["claude", "copilot", "antigravity"]);

const queueOwnerSchema = z
  .object({
    instanceId: z.string().min(1).max(128),
    pid: z.number().int().positive(),
    port: z.number().int().min(1).max(65535),
  })
  .strict();

export type PersistedQueueOwner = z.infer<typeof queueOwnerSchema>;

const queuePauseReasonSchema = z.enum([
  "turn_failed",
  "interrupted",
  "session_busy",
  "dispatch_failed",
  "restarted",
  "delivery_uncertain",
  "read_only_owner",
  "native_resumes_on_load",
]);

const persistedQueueItemSchema = z
  .object({
    id: z.string().min(1).max(128),
    text: z.string().min(1).max(MAX_MESSAGE_TEXT_LENGTH),
    status: z.enum(["queued", "dispatching"]),
    clientRequestId: z.string().min(1).max(128).optional(),
    deliveryUncertain: z.boolean().optional(),
    createdAt: z.string().min(1).max(64),
    updatedAt: z.string().min(1).max(64),
  })
  .strict();

export type PersistedQueueItem = z.infer<typeof persistedQueueItemSchema>;

const persistedSessionQueueSchema = z
  .object({
    owner: queueOwnerSchema.optional(),
    paused: z.boolean(),
    pauseReason: queuePauseReasonSchema.optional(),
    lastError: z.string().max(4096).optional(),
    updatedAt: z.string().min(1).max(64),
    items: z
      .array(persistedQueueItemSchema)
      .max(MAX_HOST_QUEUE_ITEMS_PER_SESSION),
  })
  .strict();

export type PersistedSessionQueue = z.infer<typeof persistedSessionQueueSchema>;

export function isHostQueueSessionId(sessionId: string): boolean {
  if (sessionId.length > 260) {
    return false;
  }
  const parsed = parseSessionId(sessionId);
  return (
    parsed !== undefined &&
    HOST_QUEUE_AGENT_IDS.has(parsed.agentId) &&
    isSafeNativeId(parsed.nativeId)
  );
}

const queueStoreFileSchema = z
  .object({
    version: z.literal(1),
    sessions: z
      .record(z.string(), persistedSessionQueueSchema)
      .refine(
        (sessions) =>
          Object.keys(sessions).every((key) => isHostQueueSessionId(key)),
        "Invalid session key in podium-queues.json",
      )
      .refine(
        (sessions) => Object.keys(sessions).length <= MAX_SESSIONS_WITH_QUEUES,
        "Too many queued sessions in podium-queues.json",
      ),
  })
  .strict();

export interface PersistedQueueFile {
  version: 1;
  sessions: Record<string, PersistedSessionQueue>;
}

export class QueueStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QueueStoreError";
  }
}

/**
 * Durable local store for Host-side Podium message queues at
 * `~/.agent-maestro/podium-queues.json`.
 *
 * Every mutation reads the authoritative file inside `withClaudeSettingsLock`
 * and atomically replaces it (temp file + `fsync` + `rename`) so concurrent
 * Agent Maestro instances never clobber another session's entry, and corrupt or
 * unsupported files stay untouched on disk for recovery.
 */
export class PodiumQueueStore {
  readonly dir: string;
  readonly file: string;
  private chain: Promise<void> = Promise.resolve();

  constructor(home: string) {
    this.dir = path.join(home, ".agent-maestro");
    this.file = path.join(this.dir, "podium-queues.json");
  }

  async waitForIdle(): Promise<void> {
    let current: Promise<void>;
    do {
      current = this.chain;
      await current;
    } while (current !== this.chain);
  }

  async readAll(): Promise<PersistedQueueFile> {
    await this.chain;
    return this.readFileDirect();
  }

  /**
   * Serialized read-modify-write under the cross-process file lock.
   * Return `true` from `mutate` to persist the updated document, or `false` to skip writing.
   */
  update<T>(
    mutate: (
      state: PersistedQueueFile,
    ) =>
      | Promise<{ changed: boolean; result: T }>
      | { changed: boolean; result: T },
  ): Promise<T> {
    const operation = this.chain.then(async () => {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const dirStat = await lstat(this.dir);
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
        throw new QueueStoreError("Invalid Podium queue directory.");
      }

      return withClaudeSettingsLock(this.file, async () => {
        const state = await this.readFileDirect();
        const { changed, result } = await mutate(state);
        if (!changed) {
          return result;
        }

        // Prune empty session entries before writing so disk state stays compact.
        for (const [sessionId, entry] of Object.entries(state.sessions)) {
          if (!entry || entry.items.length === 0) {
            delete state.sessions[sessionId];
          }
        }

        if (Object.keys(state.sessions).length > MAX_SESSIONS_WITH_QUEUES) {
          throw new QueueStoreError(
            `Queue session limit reached (${MAX_SESSIONS_WITH_QUEUES}). Clear older session queues first.`,
          );
        }

        const serialized = JSON.stringify(state, null, 2) + "\n";
        if (Buffer.byteLength(serialized, "utf8") > MAX_QUEUE_STORE_BYTES) {
          throw new QueueStoreError(
            "Podium queue storage limit reached (4 MiB). Clear older queues first.",
          );
        }

        const temp = path.join(this.dir, `.podium-queues-${randomUUID()}.tmp`);
        try {
          const handle = await open(
            temp,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
            0o600,
          );
          try {
            await handle.writeFile(serialized, "utf8");
            await handle.sync();
          } finally {
            await handle.close();
          }
          await rename(temp, this.file);
        } finally {
          await unlink(temp).catch(() => undefined);
        }

        return result;
      });
    });

    this.chain = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private async readFileDirect(): Promise<PersistedQueueFile> {
    try {
      const dirStat = await lstat(this.dir);
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
        throw new QueueStoreError(
          "Podium queue directory must be a real directory.",
        );
      }
      const fileStat = await lstat(this.file);
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
        throw new QueueStoreError(
          "Check the type and permissions of podium-queues.json.",
        );
      }

      const handle = await open(
        this.file,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
      );
      try {
        const st = await handle.stat();
        if (!st.isFile() || st.size > MAX_QUEUE_STORE_BYTES) {
          throw new QueueStoreError(
            "Check the type and size of podium-queues.json.",
          );
        }
        const buf = Buffer.alloc(st.size + 1);
        const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
        if (bytesRead > MAX_QUEUE_STORE_BYTES || bytesRead !== st.size) {
          throw new QueueStoreError(
            "Could not read podium-queues.json cleanly. Try again.",
          );
        }
        const raw = buf.subarray(0, bytesRead).toString("utf8");
        const parsed = queueStoreFileSchema.safeParse(JSON.parse(raw));
        if (!parsed.success) {
          throw new QueueStoreError(
            "Cannot read podium-queues.json. Check its format and version.",
          );
        }
        return parsed.data;
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { version: 1, sessions: {} };
      }
      if (error instanceof QueueStoreError) {
        throw error;
      }
      throw new QueueStoreError(
        "Cannot read podium-queues.json. Check its format and permissions.",
      );
    }
  }
}
