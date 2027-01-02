import { AgentControlError } from "../types";

export interface AwaitSessionConfigOptions<T = void> {
  /**
   * Action name embedded into wrapped non-`AgentControlError` failure messages
   * (e.g. `"send"`, `"queueing"`, `"queue start"`).
   */
  actionLabel?: string;
  /**
   * Optional per-session barrier to await alongside pending config updates on
   * every drain pass (e.g. Claude / Copilot `renameChains`). Errors from
   * `getSideBarrier` are ignored just like the drivers' rename waits.
   */
  getSideBarrier?: (sessionKey: string) => Promise<unknown> | undefined;
  /**
   * Optional synchronous callback invoked immediately after the final drain
   * check passes with zero intervening microtask yield (e.g. to reserve
   * `sendAdmissions` atomically before any chained config update can enter).
   */
  onDrained?: () => T;
}

/**
 * Per-session serialization and fail-closed admission gate for session
 * configuration updates shared across Podium agent drivers.
 *
 * Security invariant ("abort send if pending config update fails"):
 * - `run()` registers synchronously into `chains` and `active` BEFORE any
 *   `await` so a concurrent `sendMessage` / queue operation entering in the
 *   same tick captures it via `capture()` before yielding.
 * - Updates for the same `sessionKey` execute strictly serially; an earlier
 *   failure never poisons later queued updates on the chain.
 * - `awaitPending()` waits for every captured and subsequently observed update
 *   (plus any optional side barrier such as rename) and fails closed if any
 *   awaited update rejects — rethrowing `AgentControlError` verbatim or
 *   wrapping other errors as `AgentControlError("unsupported", ...)`.
 */
export class SessionConfigGate {
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly active = new Map<string, Set<Promise<unknown>>>();

  /**
   * Synchronously snapshot currently registered config-update promises for
   * `sessionKey`. Callers MUST invoke this BEFORE their first `await` so a
   * concurrent permission downgrade that rejects while the caller awaits
   * preliminary checks cannot be missed.
   */
  capture(sessionKey: string): Promise<unknown>[] {
    return Array.from(this.active.get(sessionKey) ?? []);
  }

  /**
   * True while any config update for `sessionKey` is queued or running.
   */
  hasPending(sessionKey: string): boolean {
    return (
      this.chains.has(sessionKey) ||
      (this.active.get(sessionKey)?.size ?? 0) > 0
    );
  }

  /**
   * Enqueue `fn` onto `sessionKey`'s serial config chain. Synchronous
   * registration happens before the first `await`; cleanup removes only this
   * promise and deletes empty map entries.
   */
  async run<T>(sessionKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(sessionKey) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => fn());
    this.chains.set(sessionKey, run);
    let activeSet = this.active.get(sessionKey);
    if (!activeSet) {
      activeSet = new Set();
      this.active.set(sessionKey, activeSet);
    }
    activeSet.add(run);
    try {
      return await run;
    } finally {
      activeSet.delete(run);
      if (activeSet.size === 0) {
        this.active.delete(sessionKey);
      }
      if (this.chains.get(sessionKey) === run) {
        this.chains.delete(sessionKey);
      }
    }
  }

  /**
   * Wait until all `capturedOnEntry` updates and any newly arrived config
   * updates (plus optional `getSideBarrier` promises) for `sessionKey` have
   * settled. Fails closed if any awaited config update rejects.
   *
   * When `options.onDrained` is provided, it runs synchronously right after
   * the final pending check succeeds so callers can reserve admission without
   * leaving a microtask gap for a concurrent config update to slip in.
   */
  async awaitPending<T = void>(
    sessionKey: string,
    capturedOnEntry: ReadonlyArray<Promise<unknown>>,
    options: AwaitSessionConfigOptions<T> = {},
  ): Promise<T> {
    const actionLabel = options.actionLabel ?? "send";
    const getSideBarrier = options.getSideBarrier;
    const awaited = new Set<Promise<unknown>>();
    const awaitList = async (list: ReadonlyArray<Promise<unknown>>) => {
      for (const p of list) {
        if (awaited.has(p)) {
          continue;
        }
        awaited.add(p);
        try {
          await p;
        } catch (err) {
          if (err instanceof AgentControlError) {
            throw err;
          }
          throw new AgentControlError(
            "unsupported",
            err instanceof Error
              ? `Aborted ${actionLabel} because pending configuration update failed: ${err.message}`
              : `Aborted ${actionLabel} because pending configuration update failed`,
          );
        }
      }
    };

    if (capturedOnEntry.length > 0) {
      await awaitList(capturedOnEntry);
    }
    while (
      Boolean(getSideBarrier?.(sessionKey)) ||
      this.chains.has(sessionKey) ||
      (this.active.get(sessionKey)?.size ?? 0) > 0
    ) {
      const sideBarrier = getSideBarrier?.(sessionKey);
      if (sideBarrier) {
        await sideBarrier.catch(() => undefined);
      }
      const activeList = Array.from(this.active.get(sessionKey) ?? []);
      if (activeList.length > 0) {
        await awaitList(activeList);
      } else {
        const tail = this.chains.get(sessionKey);
        if (tail) {
          await awaitList([tail]);
        }
      }
    }
    return options.onDrained ? options.onDrained() : (undefined as T);
  }

  /**
   * Wait until all currently active and newly arriving config updates across
   * every session have settled (used during shutdown/persistence drain).
   */
  async waitForAllSettled(): Promise<void> {
    while (this.active.size > 0) {
      const pending: Promise<unknown>[] = [];
      for (const updates of this.active.values()) {
        pending.push(...updates);
      }
      if (pending.length === 0) {
        break;
      }
      await Promise.allSettled(pending);
    }
  }
}
