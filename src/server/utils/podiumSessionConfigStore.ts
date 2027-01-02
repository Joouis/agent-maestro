import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import * as path from "node:path";
import { z } from "zod";

import { withClaudeSettingsLock } from "../../agents/drivers/claudeHookConfig";
import { isSafeNativeId } from "../../agents/drivers/pathSafety";
import { type SessionConfig, parseSessionId } from "../../agents/types";
import { logger } from "../../utils/logger";

export const MAX_SAVED_SESSION_CONFIGS = 500;
export const MAX_SESSION_CONFIG_STORE_BYTES = 512 * 1024;

const savedSessionConfigEntrySchema = z
  .object({
    model: z.string().trim().min(1).max(200).optional(),
    effort: z.string().trim().min(1).max(64).optional(),
    permissionMode: z.string().trim().min(1).max(64).optional(),
    updatedAt: z.string().min(1).max(64),
  })
  .strict();

type SavedSessionConfigEntry = z.infer<typeof savedSessionConfigEntrySchema>;

function isValidSessionConfigKey(sessionId: string): boolean {
  if (sessionId.length > 260) {
    return false;
  }
  const parsed = parseSessionId(sessionId);
  return parsed !== undefined && isSafeNativeId(parsed.nativeId);
}

const sessionConfigStoreFileSchema = z
  .object({
    version: z.literal(1),
    sessions: z
      .record(z.string(), savedSessionConfigEntrySchema)
      .refine(
        (sessions) =>
          Object.keys(sessions).every((key) => isValidSessionConfigKey(key)),
        "Invalid session key in podium-session-configs.json",
      ),
  })
  .strict();

interface PersistedSessionConfigFile {
  version: 1;
  sessions: Record<string, SavedSessionConfigEntry>;
}

function toSessionConfig(
  entry: SavedSessionConfigEntry | undefined,
): SessionConfig | undefined {
  if (!entry) {
    return undefined;
  }
  const cfg: SessionConfig = {
    ...(entry.model ? { model: entry.model } : {}),
    ...(entry.effort ? { effort: entry.effort } : {}),
    ...(entry.permissionMode ? { permissionMode: entry.permissionMode } : {}),
  };
  return Object.keys(cfg).length > 0 ? cfg : undefined;
}

/**
 * Lightweight Podium-owned metadata store at
 * `~/.agent-maestro/podium-session-configs.json` mapping `sessionId` to the
 * user's last explicitly selected session config (`model`, `effort`,
 * `permissionMode`). Kept completely decoupled from agent-native session files.
 */
export class PodiumSessionConfigStore {
  readonly dir: string;
  readonly file: string;
  private readonly now: () => number;
  private chain: Promise<void> = Promise.resolve();
  private cache?: Map<string, SessionConfig>;
  private cacheFingerprint?: string;
  private cacheGeneration = 0;
  private loadState?: {
    fingerprint: string;
    generation: number;
    promise: Promise<Map<string, SessionConfig>>;
  };
  private lastWarnedLoadFingerprint?: string;

  constructor(home: string, options?: { now?: () => number }) {
    this.dir = path.join(home, ".agent-maestro");
    this.file = path.join(this.dir, "podium-session-configs.json");
    this.now = options?.now ?? (() => Date.now());
  }

  async waitForIdle(): Promise<void> {
    let current: Promise<void>;
    do {
      current = this.chain;
      await current;
    } while (current !== this.chain);
  }

  async get(sessionId: string): Promise<SessionConfig | undefined> {
    if (!isValidSessionConfigKey(sessionId)) {
      return undefined;
    }
    const map = await this.ensureLoaded();
    const saved = map.get(sessionId);
    return saved ? { ...saved } : undefined;
  }

  /**
   * Merges `patch` into the saved metadata for `sessionId` and persists it.
   * When `patch.model` changes without specifying `patch.effort` (or when
   * `options.clearEffort` is set), any stale saved `effort` is cleared.
   */
  async set(
    sessionId: string,
    patch: SessionConfig,
    options?: { clearEffort?: boolean },
  ): Promise<SessionConfig | undefined> {
    if (!isValidSessionConfigKey(sessionId)) {
      return undefined;
    }
    const normalized: SessionConfig = {
      ...(patch.model?.trim() ? { model: patch.model.trim() } : {}),
      ...(patch.effort?.trim() ? { effort: patch.effort.trim() } : {}),
      ...(patch.permissionMode?.trim()
        ? { permissionMode: patch.permissionMode.trim() }
        : {}),
    };
    const clearEffort = Boolean(options?.clearEffort);
    if (Object.keys(normalized).length === 0 && !clearEffort) {
      return this.get(sessionId);
    }

    const computeNext = (prev?: SessionConfig): SessionConfig | undefined => {
      const modelChanged =
        normalized.model !== undefined &&
        normalized.model !== prev?.model &&
        normalized.effort === undefined;
      const dropEffort =
        (modelChanged || clearEffort) && normalized.effort === undefined;
      const dropBoundModel =
        clearEffort &&
        normalized.model === undefined &&
        normalized.effort === undefined;
      const merged: SessionConfig = {
        ...(!dropBoundModel && prev?.model ? { model: prev.model } : {}),
        ...(!dropEffort && prev?.effort ? { effort: prev.effort } : {}),
        ...(prev?.permissionMode
          ? { permissionMode: prev.permissionMode }
          : {}),
        ...normalized,
      };
      return Object.keys(merged).length > 0 ? merged : undefined;
    };

    const next = await this.mutate((state) => {
      const prev = toSessionConfig(state.sessions[sessionId]);
      const merged = computeNext(prev);
      if (
        prev?.model === merged?.model &&
        prev?.effort === merged?.effort &&
        prev?.permissionMode === merged?.permissionMode
      ) {
        return { changed: false, result: merged };
      }
      if (!merged) {
        delete state.sessions[sessionId];
      } else {
        state.sessions[sessionId] = {
          ...merged,
          updatedAt: new Date(this.now()).toISOString(),
        };
        this.pruneOldest(state.sessions);
      }
      return { changed: true, result: merged };
    });

    return next ? { ...next } : undefined;
  }

  /**
   * Clears specific fields (e.g. `{ permissionMode: true }`) or deletes the
   * entire entry when `fields` is omitted. When `options.onlyIfPermissionMode`
   * is provided, clears `permissionMode` only if it matches that value.
   */
  async clear(
    sessionId: string,
    fields?: Partial<Record<keyof SessionConfig, boolean>>,
    options?: { onlyIfPermissionMode?: string },
  ): Promise<void> {
    if (!isValidSessionConfigKey(sessionId)) {
      return;
    }
    await this.mutate((state) => {
      const existing = state.sessions[sessionId];
      if (!existing) {
        return { changed: false, result: undefined };
      }
      if (
        options?.onlyIfPermissionMode !== undefined &&
        existing.permissionMode !== options.onlyIfPermissionMode
      ) {
        return { changed: false, result: undefined };
      }
      if (!fields) {
        delete state.sessions[sessionId];
        return { changed: true, result: undefined };
      }
      const remaining: SessionConfig = {
        ...(!fields.model && existing.model ? { model: existing.model } : {}),
        ...(!fields.effort && existing.effort
          ? { effort: existing.effort }
          : {}),
        ...(!fields.permissionMode && existing.permissionMode
          ? { permissionMode: existing.permissionMode }
          : {}),
      };
      const prev = toSessionConfig(existing);
      if (
        prev?.model === remaining.model &&
        prev?.effort === remaining.effort &&
        prev?.permissionMode === remaining.permissionMode
      ) {
        return { changed: false, result: undefined };
      }
      if (Object.keys(remaining).length === 0) {
        delete state.sessions[sessionId];
      } else {
        state.sessions[sessionId] = {
          ...remaining,
          updatedAt: new Date(this.now()).toISOString(),
        };
      }
      return { changed: true, result: undefined };
    });
  }

  private pruneOldest(sessions: Record<string, SavedSessionConfigEntry>): void {
    const keys = Object.keys(sessions);
    if (keys.length <= MAX_SAVED_SESSION_CONFIGS) {
      return;
    }
    keys.sort((a, b) =>
      (sessions[a]?.updatedAt ?? "").localeCompare(
        sessions[b]?.updatedAt ?? "",
      ),
    );
    const toRemove = keys.length - MAX_SAVED_SESSION_CONFIGS;
    for (let i = 0; i < toRemove; i++) {
      delete sessions[keys[i]];
    }
  }

  private async statFingerprint(): Promise<string> {
    try {
      const st = await lstat(this.file);
      if (!st.isFile() || st.isSymbolicLink()) {
        return "invalid";
      }
      return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return "absent";
      }
      return "error";
    }
  }

  private async ensureLoaded(): Promise<Map<string, SessionConfig>> {
    await this.chain;
    const fp = await this.statFingerprint();
    if (
      this.cache &&
      this.cacheFingerprint === fp &&
      fp !== "invalid" &&
      fp !== "error"
    ) {
      return this.cache;
    }
    const genAtStart = this.cacheGeneration;
    if (
      this.loadState &&
      this.loadState.fingerprint === fp &&
      this.loadState.generation === genAtStart &&
      fp !== "invalid" &&
      fp !== "error"
    ) {
      return this.loadState.promise;
    }
    this.cache = undefined;
    this.cacheFingerprint = undefined;
    let promise: Promise<Map<string, SessionConfig>> | undefined;
    promise = (async () => {
      try {
        const { doc, fingerprint } = await this.readFileDirectWithFingerprint();
        const map = this.docToMap(doc);
        this.lastWarnedLoadFingerprint = undefined;
        if (this.cacheGeneration === genAtStart) {
          this.cache = map;
          this.cacheFingerprint = fingerprint;
          return map;
        }
        return this.cache ?? map;
      } catch (err) {
        if (this.cacheGeneration === genAtStart) {
          this.cache = undefined;
          this.cacheFingerprint = undefined;
        }
        if (this.lastWarnedLoadFingerprint !== fp) {
          this.lastWarnedLoadFingerprint = fp;
          logger.warn(
            "[podium] Failed to load podium-session-configs.json:",
            err,
          );
        }
        return new Map<string, SessionConfig>();
      } finally {
        if (this.loadState?.promise === promise) {
          this.loadState = undefined;
        }
      }
    })();
    this.loadState = { fingerprint: fp, generation: genAtStart, promise };
    return promise;
  }

  private docToMap(
    doc: PersistedSessionConfigFile,
  ): Map<string, SessionConfig> {
    const map = new Map<string, SessionConfig>();
    for (const [id, entry] of Object.entries(doc.sessions)) {
      const cfg = toSessionConfig(entry);
      if (cfg) {
        map.set(id, cfg);
      }
    }
    return map;
  }

  private mutate<T>(
    fn: (state: PersistedSessionConfigFile) => { changed: boolean; result: T },
  ): Promise<T | undefined> {
    this.cacheGeneration += 1;
    this.loadState = undefined;
    const operation = this.chain.then(async () => {
      try {
        await mkdir(this.dir, { recursive: true, mode: 0o700 });
        const dirStat = await lstat(this.dir);
        if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
          this.cache = undefined;
          this.cacheFingerprint = undefined;
          return undefined;
        }
        return await withClaudeSettingsLock(this.file, async () => {
          const { doc: state, fingerprint } =
            await this.readFileDirectWithFingerprint();
          const { changed, result } = fn(state);
          if (!changed) {
            this.cacheGeneration += 1;
            this.lastWarnedLoadFingerprint = undefined;
            this.cache = this.docToMap(state);
            this.cacheFingerprint = fingerprint;
            return result;
          }
          const serialized = JSON.stringify(state, null, 2) + "\n";
          if (
            Buffer.byteLength(serialized, "utf8") >
            MAX_SESSION_CONFIG_STORE_BYTES
          ) {
            this.cacheGeneration += 1;
            this.cache = undefined;
            this.cacheFingerprint = undefined;
            logger.warn(
              "[podium] Skipping podium-session-configs.json write: file size limit exceeded",
            );
            return undefined;
          }
          const temp = path.join(
            this.dir,
            `.podium-session-configs-${randomUUID()}.tmp`,
          );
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
          this.cacheGeneration += 1;
          this.lastWarnedLoadFingerprint = undefined;
          this.cache = this.docToMap(state);
          this.cacheFingerprint = await this.statFingerprint();
          return result;
        });
      } catch (err) {
        this.cacheGeneration += 1;
        this.cache = undefined;
        this.cacheFingerprint = undefined;
        logger.warn(
          "[podium] Failed to update podium-session-configs.json:",
          err,
        );
        return undefined;
      }
    });

    this.chain = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private async readFileDirectWithFingerprint(): Promise<{
    doc: PersistedSessionConfigFile;
    fingerprint: string;
  }> {
    try {
      const dirStat = await lstat(this.dir);
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
        throw new Error("Podium config directory must be a real directory.");
      }
      const fileStat = await lstat(this.file);
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
        throw new Error("Invalid podium-session-configs.json file type.");
      }
      const handle = await open(
        this.file,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
      );
      try {
        const st = await handle.stat();
        if (!st.isFile() || st.size > MAX_SESSION_CONFIG_STORE_BYTES) {
          throw new Error("Invalid podium-session-configs.json size.");
        }
        const buf = Buffer.alloc(st.size + 1);
        const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
        if (
          bytesRead > MAX_SESSION_CONFIG_STORE_BYTES ||
          bytesRead !== st.size
        ) {
          throw new Error("Short read on podium-session-configs.json.");
        }
        const raw = buf.subarray(0, bytesRead).toString("utf8");
        const parsed = sessionConfigStoreFileSchema.safeParse(JSON.parse(raw));
        if (!parsed.success) {
          throw new Error("Invalid podium-session-configs.json schema.");
        }
        return {
          doc: parsed.data,
          fingerprint: `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`,
        };
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { doc: { version: 1, sessions: {} }, fingerprint: "absent" };
      }
      throw error;
    }
  }
}
