import { useEffect, useState } from "react";

const STARTUP_TIMEOUT_MS = 15_000;
export type StartupPhase = "opening" | "retrying" | "stalled";

/** A quiet turn after a successful initial replay is not a stalled opening. */
export function useSessionStartup({
  sessionId,
  replayEpoch = 0,
  ready,
  paused,
  progress,
  refresh,
}: {
  sessionId: string | null;
  replayEpoch?: number;
  ready: boolean;
  paused: boolean;
  progress: React.RefObject<(() => void) | null>;
  refresh: () => void;
}) {
  const [phase, setPhase] = useState<StartupPhase | "ready">("opening");
  useEffect(() => setPhase("opening"), [sessionId, replayEpoch]);

  useEffect(() => {
    if (!sessionId || paused || phase === "ready") return;
    if (ready) {
      setPhase("ready");
      return;
    }
    if (phase === "stalled") return;

    let deadline: number;
    let timer: number;
    let fired = false;
    const expire = () => {
      if (fired || document.visibilityState === "hidden") return;
      fired = true;
      if (phase === "opening") {
        setPhase("retrying");
        refresh();
      } else {
        setPhase("stalled");
      }
    };
    // Timers may be suspended while a mobile browser is in the background.
    const resume = () => {
      if (Date.now() >= deadline) expire();
    };
    // Receipt advances the deadline even while a history batch is off screen.
    progress.current = () => {
      window.clearTimeout(timer);
      deadline = Date.now() + STARTUP_TIMEOUT_MS;
      timer = window.setTimeout(expire, STARTUP_TIMEOUT_MS);
    };
    progress.current();
    document.addEventListener("visibilitychange", resume);
    return () => {
      progress.current = null;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [sessionId, phase, ready, paused, progress, refresh]);

  return {
    complete: phase === "ready",
    phase:
      sessionId && !paused && !ready && phase !== "ready" ? phase : undefined,
    retry() {
      setPhase("retrying");
      refresh();
    },
  };
}
