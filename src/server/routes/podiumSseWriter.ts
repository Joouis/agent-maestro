import { logger } from "../../utils/logger";

export const MAX_SSE_QUEUED_BYTES = 4 * 1024 * 1024;
export const SSE_BACKPRESSURE_HIGH_WATER_BYTES = Math.floor(
  MAX_SSE_QUEUED_BYTES / 2,
);
export const SSE_BACKPRESSURE_LOW_WATER_BYTES = Math.floor(
  MAX_SSE_QUEUED_BYTES / 4,
);
export const SSE_WRITE_SLICE_BYTES = 256 * 1024;
export const SSE_STALL_TIMEOUT_MS = 60_000;
export const MAX_GLOBAL_SSE_QUEUED_BYTES = 32 * 1024 * 1024;

export interface ActiveSseTracker {
  getQueuedBytes: () => number;
  close: () => void;
}

export interface SseMemoryBudget {
  readonly activeCount: number;
  add(tracker: ActiveSseTracker): void;
  delete(tracker: ActiveSseTracker): void;
  enforce(): void;
}

export function createSseMemoryBudget(
  maxGlobalBytes = MAX_GLOBAL_SSE_QUEUED_BYTES,
): SseMemoryBudget {
  const activeTrackers = new Set<ActiveSseTracker>();
  let enforcing = false;

  const enforce = (): void => {
    if (enforcing) {
      return;
    }
    enforcing = true;
    try {
      while (activeTrackers.size > 0) {
        let total = 0;
        let victim: ActiveSseTracker | undefined;
        let maxBytes = -1;
        for (const tracker of activeTrackers) {
          const bytes = tracker.getQueuedBytes();
          total += bytes;
          if (bytes > maxBytes) {
            maxBytes = bytes;
            victim = tracker;
          }
        }
        if (total <= maxGlobalBytes || !victim || maxBytes <= 0) {
          break;
        }
        logger.warn(
          `Closing stalled SSE stream (${maxBytes} bytes queued) to enforce global SSE memory cap`,
        );
        activeTrackers.delete(victim);
        victim.close();
      }
    } finally {
      enforcing = false;
    }
  };

  return {
    get activeCount(): number {
      return activeTrackers.size;
    },
    add(tracker: ActiveSseTracker): void {
      activeTrackers.add(tracker);
    },
    delete(tracker: ActiveSseTracker): void {
      activeTrackers.delete(tracker);
    },
    enforce,
  };
}

export interface SseWritableStream {
  readonly aborted: boolean;
  write(chunk: string): Promise<unknown>;
  close(): Promise<unknown>;
  onAbort(listener: () => void): void;
}

export interface NodeOutgoingResponseLike {
  once?: (ev: string, cb: () => void) => void;
  off?: (ev: string, cb: () => void) => void;
  destroy?: () => void;
}

export interface PodiumSseWriterOptions {
  stream: SseWritableStream;
  outgoing?: NodeOutgoingResponseLike;
  requestSignal?: AbortSignal;
  budget: SseMemoryBudget;
  maxQueuedBytes?: number;
  backpressureHighWaterBytes?: number;
  backpressureLowWaterBytes?: number;
  writeSliceBytes?: number;
  stallTimeoutMs?: number;
  /** Caller-owned additional buffered bytes (e.g. live replay buffer) counted against the global SSE budget. */
  getExtraBytes?: () => number;
  /** Log label used for overflow and stall eviction diagnostics (e.g. "global SSE client"). */
  clientLabel: string;
  /** Log label used for write-failure debug logs (e.g. "Global SSE stream write failed"). */
  writeErrorLabel: string;
  /** Level-triggered callback when queued bytes reach or exceed `backpressureHighWaterBytes`; must be idempotent. */
  onHighWater?: () => void;
  /** Level-triggered callback when queued bytes drain to or below `backpressureLowWaterBytes`; must be idempotent. */
  onLowWater?: () => void;
  onClose?: (info: { reason: string; evicted: boolean }) => void;
}

export interface PodiumSseWriter {
  readonly closed: boolean;
  readonly evicted: boolean;
  readonly queuedBytes: number;
  readonly finishPromise: Promise<void>;
  /** Registers the stream with the global memory budget so early evictions can close it. */
  registerBudget(): void;
  /** Attaches stream/response/signal abort listeners and optional keep-alive timer (also registers budget). */
  attachLifecycle(options?: {
    keepAliveMs?: number;
    keepAliveChunk?: string;
    keepAliveOnlyWhenIdle?: boolean;
  }): void;
  /** Enqueues an SSE chunk onto the serialized write chain with byte accounting and stall detection. */
  enqueue(chunk: string): void;
  /**
   * Writes a potentially large replay chunk with cooperative backpressure and
   * UTF-16 surrogate-safe slicing so single oversized frames do not synchronously
   * overflow `maxQueuedBytes`.
   */
  writeChunkWithBackpressure(chunk: string): Promise<boolean>;
  /** Evicts a stalled or overflowing stream with warning log, teardown, and socket destruction. */
  evict(logReason: string, closeReason?: string): void;
  /** Triggers global memory budget enforcement (e.g. after caller-owned live buffer grows). */
  enforceBudget(): void;
  /** Idempotently closes the writer, clears timers/listeners, runs `onClose`, and resolves `finishPromise`. */
  close(reason?: string): void;
  /** Waits for pending writes to settle when the stream was not evicted. */
  drainPendingWrites(options?: { skipWhenClosed?: boolean }): Promise<void>;
}

export function createPodiumSseWriter(
  options: PodiumSseWriterOptions,
): PodiumSseWriter {
  const {
    stream: sseStream,
    outgoing,
    requestSignal,
    budget,
    maxQueuedBytes = MAX_SSE_QUEUED_BYTES,
    stallTimeoutMs = SSE_STALL_TIMEOUT_MS,
    getExtraBytes,
    clientLabel,
    writeErrorLabel,
    onHighWater,
    onLowWater,
    onClose,
  } = options;
  const backpressureHighWaterBytes =
    options.backpressureHighWaterBytes ?? Math.floor(maxQueuedBytes / 2);
  const backpressureLowWaterBytes =
    options.backpressureLowWaterBytes ?? Math.floor(maxQueuedBytes / 4);
  const writeSliceBytes =
    options.writeSliceBytes ??
    Math.min(SSE_WRITE_SLICE_BYTES, Math.max(1, backpressureHighWaterBytes));

  let closed = false;
  let evicted = false;
  let queuedBytes = 0;
  let retainedFrameBytes = 0;
  let writeChain: Promise<void> = Promise.resolve();
  let stallTimer: NodeJS.Timeout | undefined;
  let keepAliveTimer: NodeJS.Timeout | undefined;
  let resolveFinish: (() => void) | undefined;
  let resolveEvicted: (() => void) | undefined;

  const finishPromise = new Promise<void>((resolve) => {
    resolveFinish = resolve;
  });
  const evictedPromise = new Promise<void>((resolve) => {
    resolveEvicted = resolve;
  });

  const onOutgoingClose = () => close("response_close");
  const onSignalAbort = () => close("signal_abort");
  const onStreamAbort = () => close("stream_abort");
  let lifecycleAttached = false;

  const clearStallTimer = () => {
    if (stallTimer) {
      clearTimeout(stallTimer);
      stallTimer = undefined;
    }
  };

  const destroyTransport = () => {
    outgoing?.destroy?.();
    void sseStream.close().catch(() => undefined);
  };

  const tracker: ActiveSseTracker = {
    getQueuedBytes: () =>
      queuedBytes + retainedFrameBytes + (getExtraBytes?.() ?? 0),
    close: () => {
      if (closed) {
        return;
      }
      evicted = true;
      close("evicted");
      destroyTransport();
    },
  };

  const evict = (logReason: string, closeReason = "evicted"): void => {
    if (closed) {
      return;
    }
    logger.warn(`Closing stalled ${clientLabel} ${logReason}`);
    evicted = true;
    close(closeReason);
    destroyTransport();
  };

  const armStallTimer = () => {
    clearStallTimer();
    if (closed || queuedBytes <= 0 || stallTimeoutMs <= 0) {
      return;
    }
    stallTimer = setTimeout(() => {
      if (closed || queuedBytes <= 0) {
        return;
      }
      evict("after write drain timeout", "write_stall");
    }, stallTimeoutMs);
    stallTimer.unref?.();
  };

  const close = (reason = "unknown"): void => {
    if (closed) {
      return;
    }
    closed = true;
    queuedBytes = 0;
    retainedFrameBytes = 0;
    clearStallTimer();
    budget.delete(tracker);
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = undefined;
    }
    if (lifecycleAttached) {
      outgoing?.off?.("close", onOutgoingClose);
      requestSignal?.removeEventListener("abort", onSignalAbort);
    }
    try {
      onClose?.({ reason, evicted });
    } catch (err) {
      logger.warn(`SSE close handler failed for ${clientLabel}:`, err);
    } finally {
      if (evicted) {
        resolveEvicted?.();
      }
      resolveFinish?.();
    }
  };

  const registerBudget = (): void => {
    if (closed) {
      return;
    }
    budget.add(tracker);
  };

  const attachLifecycle: PodiumSseWriter["attachLifecycle"] = (
    lifecycleOptions,
  ) => {
    if (closed || lifecycleAttached) {
      return;
    }
    if (requestSignal?.aborted) {
      close("signal_abort");
      return;
    }
    if (sseStream.aborted) {
      close("stream_abort");
      return;
    }
    lifecycleAttached = true;
    budget.add(tracker);
    sseStream.onAbort(onStreamAbort);
    // `onAbort` implementations may invoke the callback synchronously when the
    // stream closed between the check above and listener registration; bail out
    // before installing listeners or starting a keep-alive interval.
    if (closed) {
      return;
    }
    // Bind Node ServerResponse `close` (never `incoming.close`, which fires
    // immediately on zero-body GET requests in Node 22+).
    outgoing?.once?.("close", onOutgoingClose);
    requestSignal?.addEventListener("abort", onSignalAbort, { once: true });

    const keepAliveMs = lifecycleOptions?.keepAliveMs;
    const keepAliveChunk = lifecycleOptions?.keepAliveChunk;
    const keepAliveOnlyWhenIdle =
      lifecycleOptions?.keepAliveOnlyWhenIdle ?? false;
    if (
      keepAliveMs !== undefined &&
      keepAliveMs > 0 &&
      keepAliveChunk !== undefined
    ) {
      keepAliveTimer = setInterval(() => {
        if (keepAliveOnlyWhenIdle && queuedBytes > 0) {
          return;
        }
        enqueue(keepAliveChunk);
      }, keepAliveMs);
      keepAliveTimer.unref?.();
    }
  };

  const enqueue = (chunk: string): void => {
    if (closed || sseStream.aborted) {
      close("stream_aborted");
      return;
    }
    const chunkBytes = Buffer.byteLength(chunk, "utf8");
    if (queuedBytes + chunkBytes > maxQueuedBytes) {
      evict("after exceeding queued byte limit", "queue_overflow");
      return;
    }
    const wasIdle = queuedBytes === 0;
    queuedBytes += chunkBytes;
    budget.enforce();
    if (closed) {
      return;
    }
    if (wasIdle) {
      armStallTimer();
    }
    if (queuedBytes >= backpressureHighWaterBytes) {
      onHighWater?.();
    }
    writeChain = writeChain
      .then(async () => {
        if (closed || sseStream.aborted) {
          close("stream_aborted");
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
        if (queuedBytes <= backpressureLowWaterBytes) {
          onLowWater?.();
        }
        if (sseStream.aborted) {
          close("stream_aborted");
        }
      })
      .catch((error) => {
        logger.debug(`${writeErrorLabel}:`, error);
        close("write_error");
      });
  };

  const flushPendingWrites = async (): Promise<boolean> => {
    if (queuedBytes <= 0) {
      return !closed;
    }
    await Promise.race([writeChain, finishPromise]);
    if (closed || sseStream.aborted) {
      close("stream_aborted");
      return false;
    }
    return true;
  };

  const writeChunkWithBackpressure = async (
    chunk: string,
  ): Promise<boolean> => {
    if (closed || sseStream.aborted) {
      close("stream_aborted");
      return false;
    }
    const totalBytes = Buffer.byteLength(chunk, "utf8");
    if (totalBytes <= backpressureHighWaterBytes) {
      if (
        queuedBytes > 0 &&
        queuedBytes + totalBytes > backpressureHighWaterBytes
      ) {
        if (!(await flushPendingWrites())) {
          return false;
        }
      }
      enqueue(chunk);
      return !closed;
    }

    // Oversized single SSE frame: slice the UTF-16 string incrementally so
    // only one bounded slice is UTF-8 encoded in flight at a time (avoiding
    // full-frame Buffer copies per reader) while never splitting surrogate pairs.
    // Because each UTF-16 code unit encodes to at most 3 UTF-8 bytes (and a
    // surrogate pair to 4 bytes), stepping by `floor(writeSliceBytes / 3)`
    // guarantees every slice stays <= `writeSliceBytes`.
    const maxCodeUnitsPerSlice = Math.max(2, Math.floor(writeSliceBytes / 3));
    // Account for the un-enqueued remainder of this oversized frame string
    // inside the global SSE memory tracker while awaiting slice writes.
    retainedFrameBytes = totalBytes;
    budget.enforce();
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
            end = end > offset + 1 ? end - 1 : Math.min(chunk.length, end + 1);
          }
        }
        const slice = chunk.slice(offset, end);
        offset = end;
        const sliceBytes = Buffer.byteLength(slice, "utf8");
        if (
          queuedBytes > 0 &&
          queuedBytes + sliceBytes > backpressureHighWaterBytes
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

  const drainPendingWrites: PodiumSseWriter["drainPendingWrites"] = async (
    drainOptions,
  ) => {
    if (evicted) {
      return;
    }
    if (drainOptions?.skipWhenClosed) {
      if (closed) {
        return;
      }
      await Promise.race([writeChain, finishPromise]);
      return;
    }
    await Promise.race([writeChain, evictedPromise]);
  };

  return {
    get closed(): boolean {
      return closed;
    },
    get evicted(): boolean {
      return evicted;
    },
    get queuedBytes(): number {
      return queuedBytes;
    },
    finishPromise,
    registerBudget,
    attachLifecycle,
    enqueue,
    writeChunkWithBackpressure,
    evict,
    enforceBudget: () => budget.enforce(),
    close,
    drainPendingWrites,
  };
}
