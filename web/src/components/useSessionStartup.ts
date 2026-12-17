import { useEffect, useState } from "react";

const STARTUP_TIMEOUT_MS = 15_000;
export type StartupPhase = "opening" | "retrying" | "stalled";

/** A quiet turn after a successful initial replay is not a stalled opening. */
export function useSessionStartup({
  sessionId,
  ready,
  paused,
  lastSeq,
  refresh,
}: {
  sessionId: string | null;
  ready: boolean;
  paused: boolean;
  lastSeq: number;
  refresh: () => void;
}) {
  const [phase, setPhase] = useState<StartupPhase | "ready">("opening");
  useEffect(() => setPhase("opening"), [sessionId]);

  useEffect(() => {
    if (!sessionId || paused || phase === "ready") return;
    if (ready) {
      setPhase("ready");
      return;
    }
    if (phase === "stalled") return;

    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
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
    const timer = window.setTimeout(expire, STARTUP_TIMEOUT_MS);
    document.addEventListener("visibilitychange", resume);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [sessionId, phase, ready, paused, lastSeq, refresh]);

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
