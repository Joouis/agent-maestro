import * as assert from "node:assert/strict";

import { SessionConfigGate } from "../../agents/drivers/sessionConfigGate";
import { AgentControlError } from "../../agents/types";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

suite("SessionConfigGate", () => {
  test("serializes per-session updates, keeps unrelated sessions concurrent, and cleans up", async () => {
    const gate = new SessionConfigGate();
    const order: string[] = [];
    const first = deferred<string>();
    const second = deferred<string>();
    const other = deferred<string>();

    const p1 = gate.run("s1", async () => {
      order.push("s1:start-1");
      const val = await first.promise;
      order.push("s1:end-1");
      return val;
    });
    const p2 = gate.run("s1", async () => {
      order.push("s1:start-2");
      const val = await second.promise;
      order.push("s1:end-2");
      return val;
    });
    const pOther = gate.run("s2", async () => {
      order.push("s2:start");
      const val = await other.promise;
      order.push("s2:end");
      return val;
    });

    // Synchronous registration happens before the first await.
    assert.equal(gate.hasPending("s1"), true);
    assert.equal(gate.hasPending("s2"), true);
    assert.equal(gate.capture("s1").length, 2);

    // Flush microtasks so p1 and pOther start while p2 waits behind p1.
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(order, ["s1:start-1", "s2:start"]);

    other.resolve("ok-s2");
    assert.equal(await pOther, "ok-s2");
    assert.equal(gate.hasPending("s2"), false);

    first.resolve("ok-1");
    assert.equal(await p1, "ok-1");
    // p2 still active, so s1 remains pending.
    assert.equal(gate.hasPending("s1"), true);

    second.resolve("ok-2");
    assert.equal(await p2, "ok-2");
    assert.equal(gate.hasPending("s1"), false);
    assert.deepEqual(gate.capture("s1"), []);
    assert.deepEqual(order, [
      "s1:start-1",
      "s2:start",
      "s2:end",
      "s1:end-1",
      "s1:start-2",
      "s1:end-2",
    ]);
  });

  test("earlier failure does not poison later queued updates on the same session", async () => {
    const gate = new SessionConfigGate();
    const first = deferred<void>();

    const p1 = gate.run("s1", async () => {
      await first.promise;
      throw new AgentControlError("session_busy", "locked");
    });
    const p2 = gate.run("s1", async () => "recovered");

    first.resolve();
    await assert.rejects(p1, (err: unknown) => {
      return err instanceof AgentControlError && err.code === "session_busy";
    });
    assert.equal(await p2, "recovered");
    assert.equal(gate.hasPending("s1"), false);
  });

  test("fails closed when a pre-await captured update rejects before awaitPending is reached", async () => {
    const gate = new SessionConfigGate();
    const failUpdate = deferred<void>();
    const originalError = new AgentControlError(
      "runtime_unavailable",
      "downgrade RPC failed",
    );

    const updatePromise = gate.run("s1", async () => {
      await failUpdate.promise;
      throw originalError;
    });
    // Suppress unhandled rejection while simulating caller yielding before awaitPending.
    updatePromise.catch(() => undefined);

    // Caller captures synchronously BEFORE yielding to preliminary async checks.
    const capturedOnEntry = gate.capture("s1");
    assert.equal(capturedOnEntry.length, 1);

    failUpdate.resolve();
    await Promise.allSettled([updatePromise]);
    // Gate maps are already empty now, yet capturedOnEntry must still fail closed.
    assert.equal(gate.hasPending("s1"), false);

    await assert.rejects(
      gate.awaitPending("s1", capturedOnEntry),
      (err: unknown) => err === originalError,
    );
  });

  test("wraps non-Error failures with default send label and cleans up synchronous throws", async () => {
    const gate = new SessionConfigGate();
    const p1 = gate.run("s1", () => Promise.reject("non-error-reason"));
    p1.catch(() => undefined);
    const captured = gate.capture("s1");

    await assert.rejects(
      gate.awaitPending("s1", captured),
      (err: unknown) =>
        err instanceof AgentControlError &&
        err.code === "unsupported" &&
        err.message ===
          "Aborted send because pending configuration update failed",
    );
    assert.equal(gate.hasPending("s1"), false);

    const syncErr = new Error("sync boom");
    const p2 = gate.run("s1", () => {
      throw syncErr;
    });
    p2.catch(() => undefined);
    await assert.rejects(
      gate.awaitPending("s1", gate.capture("s1")),
      (err: unknown) =>
        err instanceof AgentControlError &&
        err.code === "unsupported" &&
        err.message ===
          "Aborted send because pending configuration update failed: sync boom",
    );
    assert.equal(gate.hasPending("s1"), false);
  });

  test("wraps non-AgentControlError failures with actionLabel and awaits newly arrived updates", async () => {
    const gate = new SessionConfigGate();
    const first = deferred<void>();
    const second = deferred<void>();

    const p1 = gate.run("s1", async () => {
      await first.promise;
    });
    const captured = gate.capture("s1");

    const waitPromise = gate.awaitPending("s1", captured, {
      actionLabel: "queueing",
    });

    // Enqueue a second failing update while awaitPending is parked on p1.
    const p2 = gate.run("s1", async () => {
      await second.promise;
      throw new Error("disk full");
    });
    p2.catch(() => undefined);

    first.resolve();
    await p1;
    second.resolve();

    await assert.rejects(
      waitPromise,
      (err: unknown) =>
        err instanceof AgentControlError &&
        err.code === "unsupported" &&
        err.message ===
          "Aborted queueing because pending configuration update failed: disk full",
    );
    assert.equal(gate.hasPending("s1"), false);
  });

  test("awaits optional side barrier (e.g. rename chain) ignoring side-barrier rejections while still failing closed on config failures", async () => {
    const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
    const gate = new SessionConfigGate();
    const rename = deferred<void>();
    let renameActive: Promise<unknown> | undefined = rename.promise;
    rename.promise.catch(() => undefined);
    let sideBarrierObserved = false;

    const waitPromise = gate.awaitPending("s1", gate.capture("s1"), {
      getSideBarrier: () => {
        if (renameActive) {
          sideBarrierObserved = true;
        }
        return renameActive;
      },
    });
    let settled = false;
    const markSettled = () => {
      settled = true;
    };
    void waitPromise.then(markSettled, markSettled);

    // Must park on the rename barrier alone before any config update exists.
    await flush();
    assert.equal(sideBarrierObserved, true);
    assert.equal(settled, false);

    // Start a failing config update while parked on the rename barrier.
    const cfg = deferred<void>();
    const cfgPromise = gate.run("s1", async () => {
      await cfg.promise;
    });
    cfgPromise.catch(() => undefined);

    renameActive = undefined;
    rename.reject(new Error("rename failed"));
    // Rename rejection must be ignored while waitPromise stays parked on cfg.
    await flush();
    assert.equal(settled, false);

    cfg.reject(new Error("downgrade failed"));
    await assert.rejects(
      waitPromise,
      (err: unknown) =>
        err instanceof AgentControlError &&
        err.code === "unsupported" &&
        err.message ===
          "Aborted send because pending configuration update failed: downgrade failed",
    );
    assert.equal(gate.hasPending("s1"), false);

    // Also verify a side barrier arriving during a successful config update is awaited.
    const cfg2 = deferred<void>();
    const rename2 = deferred<void>();
    let rename2Active: Promise<unknown> | undefined;
    const p2 = gate.run("s1", async () => {
      await cfg2.promise;
      rename2Active = rename2.promise;
    });
    const wait2 = gate.awaitPending("s1", gate.capture("s1"), {
      getSideBarrier: () => rename2Active,
    });
    let wait2Settled = false;
    void wait2.then(() => {
      wait2Settled = true;
    });
    cfg2.resolve();
    await p2;
    await flush();
    assert.equal(wait2Settled, false);
    rename2Active = undefined;
    rename2.resolve();
    await wait2;
    assert.equal(wait2Settled, true);
  });

  test("waitForAllSettled drains initial and newly arriving updates across all sessions without throwing", async () => {
    const gate = new SessionConfigGate();
    const d1 = deferred<void>();
    const d2 = deferred<void>();

    const p1 = gate.run("s1", async () => {
      await d1.promise;
      throw new Error("boom");
    });
    p1.catch(() => undefined);

    const drainPromise = gate.waitForAllSettled();
    const p2 = gate.run("s2", async () => {
      await d2.promise;
    });

    d1.resolve();
    await Promise.allSettled([p1]);

    let drained = false;
    void drainPromise.then(() => {
      drained = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(drained, false);

    d2.resolve();
    await p2;
    await drainPromise;
    assert.equal(gate.hasPending("s1"), false);
    assert.equal(gate.hasPending("s2"), false);
  });

  test("invokes onDrained synchronously with zero microtask gap on empty capture", async () => {
    const gate = new SessionConfigGate();
    let admitted = false;

    const captured = gate.capture("s1");
    assert.equal(captured.length, 0);

    const waitPromise = gate.awaitPending("s1", captured, {
      onDrained: () => {
        admitted = true;
        return "token";
      },
    });

    // Without yielding a microtask, onDrained has already reserved admission
    // synchronously because nothing was pending on entry or in the gate.
    assert.equal(admitted, true);
    assert.equal(await waitPromise, "token");
  });

  test("drains chained updates before running onDrained and skips onDrained when a chained update rejects", async () => {
    const gate = new SessionConfigGate();
    const first = deferred<void>();
    const second = deferred<void>();
    const events: string[] = [];
    let admitted = false;

    // Mirror non-async driver `updateSessionConfig` returning `gate.run(...)` directly.
    const updateConfig = (fn: () => Promise<void>) => gate.run("s1", fn);

    const pA = updateConfig(async () => {
      events.push("A:start");
      await first.promise;
      events.push("A:end");
    });

    const captured = gate.capture("s1");
    const waitPromise = gate.awaitPending("s1", captured, {
      onDrained: () => {
        events.push("onDrained");
        admitted = true;
        return "reserved";
      },
    });

    // Caller chains a second config update B immediately on pA's settlement.
    let pB!: Promise<void>;
    const chained = pA.then(() => {
      events.push(`B:enqueue(admitted=${admitted})`);
      pB = updateConfig(async () => {
        events.push(`B:start(admitted=${admitted})`);
        await second.promise;
        events.push("B:end");
      });
      return pB;
    });

    first.resolve();
    await pA;
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(admitted, false);

    second.resolve();
    await chained;
    assert.equal(await waitPromise, "reserved");
    assert.equal(admitted, true);
    assert.deepEqual(events, [
      "A:start",
      "A:end",
      "B:enqueue(admitted=false)",
      "B:start(admitted=false)",
      "B:end",
      "onDrained",
    ]);

    // Fail-closed case: chained update rejects -> awaitPending rejects and onDrained never runs.
    const third = deferred<void>();
    let failedAdmitted = false;
    const pC = updateConfig(async () => {
      await third.promise;
    });
    const capturedFail = gate.capture("s1");
    const waitFail = gate.awaitPending("s1", capturedFail, {
      onDrained: () => {
        failedAdmitted = true;
      },
    });
    const chainedFail = pC.then(() =>
      updateConfig(async () => {
        throw new AgentControlError(
          "runtime_unavailable",
          "chained downgrade failed",
        );
      }),
    );
    chainedFail.catch(() => undefined);

    third.resolve();
    await assert.rejects(
      waitFail,
      (err: unknown) =>
        err instanceof AgentControlError &&
        err.code === "runtime_unavailable" &&
        err.message === "chained downgrade failed",
    );
    assert.equal(failedAdmitted, false);
    assert.equal(gate.hasPending("s1"), false);
  });

  test("propagates synchronous errors thrown inside onDrained without corrupting gate state", async () => {
    const gate = new SessionConfigGate();
    const conflict = new AgentControlError(
      "queue_conflict",
      "Already starting queued message",
    );

    await assert.rejects(
      gate.awaitPending("s1", gate.capture("s1"), {
        onDrained: () => {
          throw conflict;
        },
      }),
      (err: unknown) => err === conflict,
    );
    assert.equal(gate.hasPending("s1"), false);

    // Subsequent updates and waits still work cleanly.
    const value = await gate.run("s1", async () => "ok");
    assert.equal(value, "ok");
    assert.equal(
      await gate.awaitPending("s1", gate.capture("s1"), {
        onDrained: () => 42,
      }),
      42,
    );
  });
});
