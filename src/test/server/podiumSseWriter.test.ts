import * as assert from "assert";
import { mock } from "node:test";

import {
  type NodeOutgoingResponseLike,
  type SseWritableStream,
  createPodiumSseWriter,
  createSseMemoryBudget,
} from "../../server/routes/podiumSseWriter";

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => process.nextTick(resolve));
  }
}

interface FakeStreamControls {
  stream: SseWritableStream;
  chunks: string[];
  closeCount: number;
  abort(): void;
  setWriteImpl(impl: (chunk: string) => Promise<void>): void;
}

function createFakeStream(
  writeImpl?: (chunk: string) => Promise<void>,
): FakeStreamControls {
  const chunks: string[] = [];
  const abortListeners: Array<() => void> = [];
  let aborted = false;
  let closeCount = 0;
  let currentWrite =
    writeImpl ??
    (async (chunk: string) => {
      chunks.push(chunk);
    });

  return {
    stream: {
      get aborted(): boolean {
        return aborted;
      },
      write(chunk: string): Promise<void> {
        return currentWrite(chunk);
      },
      async close(): Promise<void> {
        closeCount += 1;
      },
      onAbort(listener: () => void): void {
        abortListeners.push(listener);
      },
    },
    chunks,
    get closeCount(): number {
      return closeCount;
    },
    abort(): void {
      if (aborted) {
        return;
      }
      aborted = true;
      for (const listener of abortListeners.splice(0)) {
        listener();
      }
    },
    setWriteImpl(impl: (chunk: string) => Promise<void>): void {
      currentWrite = impl;
    },
  };
}

interface FakeOutgoingControls {
  outgoing: NodeOutgoingResponseLike;
  destroyed: boolean;
  listenerCount: number;
  emitClose(): void;
}

function createFakeOutgoing(): FakeOutgoingControls {
  const listeners = new Set<() => void>();
  let destroyed = false;

  return {
    outgoing: {
      once(ev: string, cb: () => void): void {
        if (ev === "close") {
          listeners.add(cb);
        }
      },
      off(ev: string, cb: () => void): void {
        if (ev === "close") {
          listeners.delete(cb);
        }
      },
      destroy(): void {
        destroyed = true;
      },
    },
    get destroyed(): boolean {
      return destroyed;
    },
    get listenerCount(): number {
      return listeners.size;
    },
    emitClose(): void {
      for (const listener of Array.from(listeners)) {
        listeners.delete(listener);
        listener();
      }
    },
  };
}

suite("Podium SSE Writer", () => {
  teardown(() => {
    // Use `mock.reset()` (not `mock.restoreAll()`) BEFORE `mock.timers.reset()`:
    // `mock.restoreAll()` keeps restored spies in Node's internal `#mocks` list,
    // so a subsequent teardown without `mock.timers.enable()` would re-restore
    // a stale `setInterval` spy pointing at the disabled mock-timer function.
    mock.reset();
    mock.timers.reset();
  });

  test("serializes writes, tracks UTF-8 queued bytes, and drains cleanly", async () => {
    const budget = createSseMemoryBudget(1024);
    const firstStarted = createDeferred<void>();
    const secondStarted = createDeferred<void>();
    const firstWrite = createDeferred<void>();
    const secondWrite = createDeferred<void>();
    const received: string[] = [];
    const fake = createFakeStream(async (chunk) => {
      received.push(chunk);
      if (received.length === 1) {
        firstStarted.resolve();
        await firstWrite.promise;
      } else if (received.length === 2) {
        secondStarted.resolve();
        await secondWrite.promise;
      }
    });

    const writer = createPodiumSseWriter({
      stream: fake.stream,
      budget,
      maxQueuedBytes: 256,
      stallTimeoutMs: 0,
      clientLabel: "test client",
      writeErrorLabel: "Test write failed",
    });
    writer.attachLifecycle();

    const chunkA = "event: a\ndata: 你好\n\n";
    const chunkB = "event: b\ndata: ok\n\n";
    const bytesA = Buffer.byteLength(chunkA, "utf8");
    const bytesB = Buffer.byteLength(chunkB, "utf8");

    writer.enqueue(chunkA);
    writer.enqueue(chunkB);
    assert.strictEqual(writer.queuedBytes, bytesA + bytesB);

    await firstStarted.promise;
    assert.deepStrictEqual(received, [chunkA]);

    firstWrite.resolve();
    await secondStarted.promise;
    assert.deepStrictEqual(received, [chunkA, chunkB]);
    assert.strictEqual(writer.queuedBytes, bytesB);

    secondWrite.resolve();
    await writer.drainPendingWrites();
    assert.strictEqual(writer.queuedBytes, 0);
    assert.strictEqual(writer.closed, false);

    writer.close("done");
    assert.strictEqual(writer.closed, true);
    assert.strictEqual(budget.activeCount, 0);
  });

  test("evicts on per-stream queued byte overflow without hanging on an in-flight stalled write", async () => {
    const budget = createSseMemoryBudget(1024);
    const firstStarted = createDeferred<void>();
    const stalled = createDeferred<void>();
    const fake = createFakeStream(async () => {
      firstStarted.resolve();
      await stalled.promise;
    });
    const outgoing = createFakeOutgoing();
    const closeEvents: Array<{ reason: string; evicted: boolean }> = [];

    const writer = createPodiumSseWriter({
      stream: fake.stream,
      outgoing: outgoing.outgoing,
      budget,
      maxQueuedBytes: 16,
      stallTimeoutMs: 0,
      clientLabel: "test client",
      writeErrorLabel: "Test write failed",
      onClose: (info) => closeEvents.push(info),
    });
    writer.attachLifecycle();

    writer.enqueue("1234567890");
    await firstStarted.promise;
    assert.strictEqual(writer.closed, false);

    // Start draining BEFORE triggering eviction so we verify an in-flight drain
    // unblocks immediately when eviction occurs while `write` remains blocked.
    const inFlightDrain = writer.drainPendingWrites();

    writer.enqueue("1234567");
    assert.strictEqual(writer.closed, true);
    assert.strictEqual(writer.evicted, true);
    assert.strictEqual(writer.queuedBytes, 0);
    assert.strictEqual(outgoing.destroyed, true);
    assert.strictEqual(outgoing.listenerCount, 0);
    assert.strictEqual(fake.closeCount, 1);
    assert.strictEqual(budget.activeCount, 0);
    assert.deepStrictEqual(closeEvents, [
      { reason: "queue_overflow", evicted: true },
    ]);

    await writer.finishPromise;
    await inFlightDrain;
    // Subsequent calls on an already-evicted writer must also return without hanging.
    await writer.drainPendingWrites();
  });

  test("drainPendingWrites with skipWhenClosed unblocks immediately if writer closes mid-drain", async () => {
    const budget = createSseMemoryBudget(1024);
    const firstStarted = createDeferred<void>();
    const stalled = createDeferred<void>();
    const fake = createFakeStream(async () => {
      firstStarted.resolve();
      await stalled.promise;
    });

    const writer = createPodiumSseWriter({
      stream: fake.stream,
      budget,
      maxQueuedBytes: 256,
      stallTimeoutMs: 0,
      clientLabel: "remote client",
      writeErrorLabel: "Remote write failed",
    });
    writer.attachLifecycle();

    writer.enqueue("pending-frame");
    await firstStarted.promise;

    const drain = writer.drainPendingWrites({ skipWhenClosed: true });
    writer.close("signal_abort");
    await drain;
    assert.strictEqual(writer.closed, true);
    assert.strictEqual(writer.evicted, false);
  });

  test("evicts stalled writer after write drain timeout and re-arms timer on write progress", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

    const budget = createSseMemoryBudget(1024);
    const firstStarted = createDeferred<void>();
    const secondStarted = createDeferred<void>();
    const firstWrite = createDeferred<void>();
    const secondWrite = createDeferred<void>();
    let call = 0;
    const fake = createFakeStream(async () => {
      call += 1;
      if (call === 1) {
        firstStarted.resolve();
        await firstWrite.promise;
      } else {
        secondStarted.resolve();
        await secondWrite.promise;
      }
    });
    const outgoing = createFakeOutgoing();
    const closeEvents: Array<{ reason: string; evicted: boolean }> = [];

    const writer = createPodiumSseWriter({
      stream: fake.stream,
      outgoing: outgoing.outgoing,
      budget,
      maxQueuedBytes: 1024,
      stallTimeoutMs: 100,
      clientLabel: "test client",
      writeErrorLabel: "Test write failed",
      onClose: (info) => closeEvents.push(info),
    });
    writer.attachLifecycle();

    writer.enqueue("first");
    writer.enqueue("second");
    await firstStarted.promise;

    // Advance 60ms and complete the first write: stall timer must re-arm for a fresh 100ms.
    mock.timers.tick(60);
    assert.strictEqual(writer.closed, false);
    firstWrite.resolve();
    await secondStarted.promise;

    // Advance 60ms more (120ms total > original 100ms deadline, < renewed 160ms deadline).
    mock.timers.tick(60);
    assert.strictEqual(
      writer.closed,
      false,
      "stall timer must have re-armed after first write completed",
    );

    // Advance 40ms more to cross the renewed 100ms deadline on the stalled second write.
    mock.timers.tick(40);
    assert.strictEqual(writer.closed, true);
    assert.strictEqual(writer.evicted, true);
    assert.strictEqual(outgoing.destroyed, true);
    assert.strictEqual(fake.closeCount, 1);
    assert.deepStrictEqual(closeEvents, [
      { reason: "write_stall", evicted: true },
    ]);
  });

  test("enforces global SSE memory budget by evicting the largest queued stream and recomputing live total", async () => {
    const budget = createSseMemoryBudget(100);
    const stalledA = createDeferred<void>();
    const stalledB = createDeferred<void>();
    const stalledC = createDeferred<void>();
    const fakeA = createFakeStream(() => stalledA.promise);
    const fakeB = createFakeStream(() => stalledB.promise);
    const fakeC = createFakeStream(() => stalledC.promise);
    const outA = createFakeOutgoing();
    const outB = createFakeOutgoing();
    const outC = createFakeOutgoing();

    let extraBytesA = 0;
    let extraBytesB = 0;
    const writerA = createPodiumSseWriter({
      stream: fakeA.stream,
      outgoing: outA.outgoing,
      budget,
      maxQueuedBytes: 200,
      stallTimeoutMs: 0,
      getExtraBytes: () => extraBytesA,
      clientLabel: "client A",
      writeErrorLabel: "Client A write failed",
      onClose: () => {
        // Re-enter enforce() BEFORE releasing sibling bytes: the re-entrancy guard
        // must defer re-summing to the outer pass instead of evicting B/C early.
        budget.enforce();
        extraBytesB = 0;
      },
    });
    const writerB = createPodiumSseWriter({
      stream: fakeB.stream,
      outgoing: outB.outgoing,
      budget,
      maxQueuedBytes: 200,
      stallTimeoutMs: 0,
      getExtraBytes: () => extraBytesB,
      clientLabel: "client B",
      writeErrorLabel: "Client B write failed",
    });
    const writerC = createPodiumSseWriter({
      stream: fakeC.stream,
      outgoing: outC.outgoing,
      budget,
      maxQueuedBytes: 200,
      stallTimeoutMs: 0,
      clientLabel: "client C",
      writeErrorLabel: "Client C write failed",
    });
    writerA.attachLifecycle();
    writerB.attachLifecycle();
    writerC.attachLifecycle();

    writerA.enqueue("a".repeat(30));
    writerB.enqueue("b".repeat(20));
    extraBytesA = 60; // A total = 90
    extraBytesB = 60; // B total = 80
    // C adds 40 -> total = 210 > 100. Evicting A (90) leaves a stale cached total
    // of 120 > 100 (which would wrongly evict C), whereas clearing extraBytesB (60)
    // leaves a live total of B (20) + C (40) = 60 <= 100, sparing both B and C.
    writerC.enqueue("c".repeat(40));

    assert.strictEqual(writerA.closed, true);
    assert.strictEqual(writerA.evicted, true);
    assert.strictEqual(outA.destroyed, true);
    assert.strictEqual(writerB.closed, false);
    assert.strictEqual(writerC.closed, false);
    assert.strictEqual(budget.activeCount, 2);

    writerB.close("cleanup");
    writerC.close("cleanup");
    assert.strictEqual(budget.activeCount, 0);
  });

  test("fires high-water and low-water backpressure callbacks around thresholds", async () => {
    const budget = createSseMemoryBudget(1024);
    const firstStarted = createDeferred<void>();
    const secondStarted = createDeferred<void>();
    const firstWrite = createDeferred<void>();
    const secondWrite = createDeferred<void>();
    let call = 0;
    const fake = createFakeStream(async () => {
      call += 1;
      if (call === 1) {
        firstStarted.resolve();
        await firstWrite.promise;
      } else {
        secondStarted.resolve();
        await secondWrite.promise;
      }
    });

    let highWaterHits = 0;
    let lowWaterHits = 0;
    const writer = createPodiumSseWriter({
      stream: fake.stream,
      budget,
      maxQueuedBytes: 100,
      backpressureHighWaterBytes: 20,
      backpressureLowWaterBytes: 10,
      stallTimeoutMs: 0,
      clientLabel: "remote client",
      writeErrorLabel: "Remote write failed",
      onHighWater: () => {
        highWaterHits += 1;
      },
      onLowWater: () => {
        lowWaterHits += 1;
      },
    });
    writer.attachLifecycle();

    writer.enqueue("a".repeat(15));
    await firstStarted.promise;
    assert.strictEqual(highWaterHits, 0);
    writer.enqueue("b".repeat(10)); // queued = 25 >= 20
    assert.strictEqual(highWaterHits, 1);

    firstWrite.resolve();
    await secondStarted.promise;
    // queued = 10 <= 10 -> low water fires
    assert.strictEqual(lowWaterHits, 1);

    secondWrite.resolve();
    await writer.drainPendingWrites();
    assert.strictEqual(lowWaterHits, 2);
    writer.close("done");
  });

  test("slices oversized UTF-16 frames with backpressure without splitting surrogate pairs", async () => {
    const budget = createSseMemoryBudget(4096);
    const fake = createFakeStream();
    const writer = createPodiumSseWriter({
      stream: fake.stream,
      budget,
      maxQueuedBytes: 64,
      backpressureHighWaterBytes: 24,
      backpressureLowWaterBytes: 12,
      writeSliceBytes: 12, // maxCodeUnitsPerSlice = 4
      stallTimeoutMs: 0,
      clientLabel: "local client",
      writeErrorLabel: "Local write failed",
    });
    writer.attachLifecycle();

    // Mix BMP chars and surrogate pairs so boundary lands inside a surrogate pair.
    const emoji = "😀"; // 2 UTF-16 code units, 4 UTF-8 bytes
    const payload = `abc${emoji}def${emoji}${emoji}xyz${emoji}123`;

    const ok = await writer.writeChunkWithBackpressure(payload);
    assert.strictEqual(ok, true);
    await writer.drainPendingWrites();

    assert.ok(
      fake.chunks.length > 1,
      "expected oversized payload to be sliced",
    );
    assert.strictEqual(fake.chunks.join(""), payload);
    for (const slice of fake.chunks) {
      // No dangling high or low surrogates at slice boundaries.
      const first = slice.charCodeAt(0);
      const last = slice.charCodeAt(slice.length - 1);
      assert.ok(
        !(first >= 0xdc00 && first <= 0xdfff),
        "slice started with dangling low surrogate",
      );
      assert.ok(
        !(last >= 0xd800 && last <= 0xdbff),
        "slice ended with dangling high surrogate",
      );
    }
    writer.close("done");
  });

  test("writeChunkWithBackpressure counts retainedFrameBytes against global budget and aborts cleanly when closed mid-flush", async () => {
    // Part 1: global budget above high-water (24) but below oversized frame size (80) -> immediate eviction.
    const tightBudget = createSseMemoryBudget(50);
    const tightFake = createFakeStream();
    const tightOut = createFakeOutgoing();
    const tightWriter = createPodiumSseWriter({
      stream: tightFake.stream,
      outgoing: tightOut.outgoing,
      budget: tightBudget,
      maxQueuedBytes: 64,
      backpressureHighWaterBytes: 24,
      writeSliceBytes: 12,
      stallTimeoutMs: 0,
      clientLabel: "local client",
      writeErrorLabel: "Local write failed",
    });
    tightWriter.attachLifecycle();

    const tightOk = await tightWriter.writeChunkWithBackpressure(
      "x".repeat(80),
    );
    assert.strictEqual(tightOk, false);
    assert.strictEqual(tightWriter.closed, true);
    assert.strictEqual(tightWriter.evicted, true);
    assert.strictEqual(tightOut.destroyed, true);
    assert.strictEqual(tightBudget.activeCount, 0);

    // Part 2: closing while awaiting flushPendingWrites unblocks writeChunkWithBackpressure with false.
    const budget = createSseMemoryBudget(4096);
    const firstStarted = createDeferred<void>();
    const stalled = createDeferred<void>();
    const fake = createFakeStream(async () => {
      firstStarted.resolve();
      await stalled.promise;
    });
    const writer = createPodiumSseWriter({
      stream: fake.stream,
      budget,
      maxQueuedBytes: 64,
      backpressureHighWaterBytes: 20,
      writeSliceBytes: 12,
      stallTimeoutMs: 0,
      clientLabel: "local client",
      writeErrorLabel: "Local write failed",
    });
    writer.attachLifecycle();

    writer.enqueue("a".repeat(15));
    await firstStarted.promise;

    // Payload > high-water (20) exercises the oversized-frame slicing loop's mid-flush abort.
    const pendingReplay = writer.writeChunkWithBackpressure("b".repeat(30));
    await flushMicrotasks();
    writer.close("disconnect");

    const replayOk = await pendingReplay;
    assert.strictEqual(replayOk, false);
    assert.strictEqual(writer.closed, true);
  });

  test("close is idempotent and directly tears down keep-alive interval, signal listener, and outgoing listener", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

    let intervalCallbackHits = 0;
    const mockedSetInterval = globalThis.setInterval;
    const clearIntervalSpy = mock.method(globalThis, "clearInterval");
    mock.method(globalThis, "setInterval", ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) =>
      mockedSetInterval(
        (...cbArgs: unknown[]) => {
          intervalCallbackHits += 1;
          fn(...cbArgs);
        },
        ms,
        ...args,
      )) as typeof setInterval);

    const budget = createSseMemoryBudget(1024);
    const fake = createFakeStream();
    const outgoing = createFakeOutgoing();
    const ac = new AbortController();
    const removeSignalSpy = mock.method(ac.signal, "removeEventListener");
    const closeReasons: string[] = [];

    const writer = createPodiumSseWriter({
      stream: fake.stream,
      outgoing: outgoing.outgoing,
      requestSignal: ac.signal,
      budget,
      stallTimeoutMs: 500,
      clientLabel: "test client",
      writeErrorLabel: "Test write failed",
      onClose: ({ reason }) => closeReasons.push(reason),
    });

    writer.attachLifecycle({
      keepAliveMs: 25,
      keepAliveChunk: ": keep-alive\n\n",
      keepAliveOnlyWhenIdle: true,
    });
    assert.strictEqual(outgoing.listenerCount, 1);
    assert.strictEqual(budget.activeCount, 1);

    outgoing.emitClose();
    writer.close("second_call");
    ac.abort();
    fake.abort();

    assert.deepStrictEqual(closeReasons, ["response_close"]);
    assert.strictEqual(outgoing.listenerCount, 0);
    assert.strictEqual(budget.activeCount, 0);
    assert.strictEqual(clearIntervalSpy.mock.callCount(), 1);
    assert.strictEqual(removeSignalSpy.mock.callCount(), 1);
    assert.strictEqual(removeSignalSpy.mock.calls[0].arguments[0], "abort");
    await writer.finishPromise;

    mock.timers.tick(100);
    assert.strictEqual(
      intervalCallbackHits,
      0,
      "keep-alive interval callback must not fire after close",
    );
  });

  test("keepAliveOnlyWhenIdle skips heartbeats while writes are queued and resumes when idle", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

    const budget = createSseMemoryBudget(1024);
    const firstStarted = createDeferred<void>();
    const stalled = createDeferred<void>();
    const received: string[] = [];
    const fake = createFakeStream(async (chunk) => {
      received.push(chunk);
      if (received.length === 1) {
        firstStarted.resolve();
        await stalled.promise;
      }
    });

    const writer = createPodiumSseWriter({
      stream: fake.stream,
      budget,
      stallTimeoutMs: 0,
      clientLabel: "test client",
      writeErrorLabel: "Test write failed",
    });
    writer.attachLifecycle({
      keepAliveMs: 20,
      keepAliveChunk: ": keep-alive\n\n",
      keepAliveOnlyWhenIdle: true,
    });

    writer.enqueue(": connected\n\n");
    await firstStarted.promise;

    mock.timers.tick(60);
    assert.strictEqual(
      writer.queuedBytes,
      Buffer.byteLength(": connected\n\n", "utf8"),
    );
    assert.deepStrictEqual(received, [": connected\n\n"]);

    stalled.resolve();
    await flushMicrotasks();
    assert.strictEqual(writer.queuedBytes, 0);

    mock.timers.tick(20);
    await flushMicrotasks();
    assert.deepStrictEqual(received, [": connected\n\n", ": keep-alive\n\n"]);
    writer.close("done");
  });

  test("derives default watermarks and slice size from a smaller maxQueuedBytes override", async () => {
    const budget = createSseMemoryBudget(256 * 1024);
    const fake = createFakeStream();
    const writer = createPodiumSseWriter({
      stream: fake.stream,
      budget,
      maxQueuedBytes: 64 * 1024,
      stallTimeoutMs: 0,
      clientLabel: "custom cap client",
      writeErrorLabel: "Custom cap write failed",
    });
    writer.attachLifecycle();

    const payload = "x".repeat(96 * 1024);
    const ok = await writer.writeChunkWithBackpressure(payload);
    assert.strictEqual(ok, true);
    assert.strictEqual(writer.closed, false);
    assert.strictEqual(writer.evicted, false);
    await writer.drainPendingWrites();
    assert.ok(fake.chunks.length > 1, "expected 96 KiB frame to be sliced");
    assert.strictEqual(fake.chunks.join(""), payload);
    writer.close("done");
  });

  test("attachLifecycle handles pre-aborted signals and synchronous onAbort without leaking timers or listeners", async () => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

    const setIntervalSpy = mock.method(globalThis, "setInterval");
    const budget = createSseMemoryBudget(1024);

    // Case 1: requestSignal is already aborted before attachLifecycle().
    const preAborted = new AbortController();
    preAborted.abort();
    const fake1 = createFakeStream();
    const out1 = createFakeOutgoing();
    const reasons1: string[] = [];
    const writer1 = createPodiumSseWriter({
      stream: fake1.stream,
      outgoing: out1.outgoing,
      requestSignal: preAborted.signal,
      budget,
      stallTimeoutMs: 0,
      clientLabel: "pre-aborted client",
      writeErrorLabel: "Write failed",
      onClose: ({ reason }) => reasons1.push(reason),
    });
    writer1.registerBudget();
    writer1.attachLifecycle({
      keepAliveMs: 20,
      keepAliveChunk: ": keep-alive\n\n",
    });
    assert.strictEqual(writer1.closed, true);
    assert.deepStrictEqual(reasons1, ["signal_abort"]);
    assert.strictEqual(budget.activeCount, 0);
    assert.strictEqual(out1.listenerCount, 0);
    assert.strictEqual(setIntervalSpy.mock.callCount(), 0);

    // Case 2: stream.onAbort() fires synchronously during attachLifecycle().
    const ac2 = new AbortController();
    const addSignalSpy = mock.method(ac2.signal, "addEventListener");
    const out2 = createFakeOutgoing();
    const reasons2: string[] = [];
    const syncAbortStream: SseWritableStream = {
      aborted: false,
      async write() {
        return;
      },
      async close() {
        return;
      },
      onAbort(listener) {
        listener();
      },
    };
    const writer2 = createPodiumSseWriter({
      stream: syncAbortStream,
      outgoing: out2.outgoing,
      requestSignal: ac2.signal,
      budget,
      stallTimeoutMs: 0,
      clientLabel: "sync-abort client",
      writeErrorLabel: "Write failed",
      onClose: ({ reason }) => reasons2.push(reason),
    });
    writer2.attachLifecycle({
      keepAliveMs: 20,
      keepAliveChunk: ": keep-alive\n\n",
    });
    assert.strictEqual(writer2.closed, true);
    assert.deepStrictEqual(reasons2, ["stream_abort"]);
    assert.strictEqual(budget.activeCount, 0);
    assert.strictEqual(out2.listenerCount, 0);
    assert.strictEqual(addSignalSpy.mock.callCount(), 0);
    assert.strictEqual(setIntervalSpy.mock.callCount(), 0);
  });

  test("eviction still destroys transport and completes budget enforcement when onClose throws", async () => {
    const budget = createSseMemoryBudget(20);
    const stalled = createDeferred<void>();
    const fake1 = createFakeStream(() => stalled.promise);
    const out1 = createFakeOutgoing();
    const fake2 = createFakeStream(() => stalled.promise);
    const out2 = createFakeOutgoing();

    const writer1 = createPodiumSseWriter({
      stream: fake1.stream,
      outgoing: out1.outgoing,
      budget,
      maxQueuedBytes: 64,
      stallTimeoutMs: 0,
      clientLabel: "throwing client",
      writeErrorLabel: "Write failed",
      onClose: () => {
        throw new Error("cleanup boom");
      },
    });
    const writer2 = createPodiumSseWriter({
      stream: fake2.stream,
      outgoing: out2.outgoing,
      budget,
      maxQueuedBytes: 64,
      stallTimeoutMs: 0,
      clientLabel: "sibling client",
      writeErrorLabel: "Write failed",
    });

    writer1.attachLifecycle();
    writer2.attachLifecycle();

    // writer1 has 15 bytes, then writer2 adds 15 bytes (total 30 > 20).
    // Budget enforcement evicts writer1; its throwing onClose must not prevent
    // transport teardown or abort budget enforcement.
    writer1.enqueue("a".repeat(15));
    writer2.enqueue("b".repeat(15));

    assert.strictEqual(writer1.closed, true);
    assert.strictEqual(writer1.evicted, true);
    assert.strictEqual(out1.destroyed, true);
    assert.strictEqual(fake1.closeCount, 1);
    assert.strictEqual(writer2.closed, false);
    assert.strictEqual(budget.activeCount, 1);

    // Direct evict() path (e.g., per-client overflow / stall timeout) also destroys transport.
    const out3 = createFakeOutgoing();
    const fake3 = createFakeStream(() => stalled.promise);
    const writer3 = createPodiumSseWriter({
      stream: fake3.stream,
      outgoing: out3.outgoing,
      budget: createSseMemoryBudget(1024),
      maxQueuedBytes: 10,
      stallTimeoutMs: 0,
      clientLabel: "overflow throwing client",
      writeErrorLabel: "Write failed",
      onClose: () => {
        throw new Error("direct evict cleanup boom");
      },
    });
    writer3.attachLifecycle();
    writer3.enqueue("z".repeat(20));

    assert.strictEqual(writer3.closed, true);
    assert.strictEqual(writer3.evicted, true);
    assert.strictEqual(out3.destroyed, true);
    assert.strictEqual(fake3.closeCount, 1);

    writer2.close("done");
    stalled.resolve();
  });
});
