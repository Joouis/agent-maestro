import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { ApiError, fetchEarlierTaskTurns, fetchEarlierTurns } from "../api";
import type { TurnOutcome, UnifiedEvent } from "../types";

type PageState = "ready" | "loading" | "error" | "end";

export interface EarlierTurns {
  state: Exclude<PageState, "end">;
  load: () => Promise<void>;
}

export interface EarlierTaskTarget {
  ownerSessionId: string;
  taskId: string;
}

export function useEarlierTurns(
  sessionId: string | null,
  beforeSeq: number | undefined,
  setEvents: Dispatch<SetStateAction<UnifiedEvent[]>>,
  onError?: (sessionId: string, error: unknown) => void,
  generation?: string,
  onPage?: (facts: TurnOutcome[], first: number) => void,
  onReset?: () => void,
  taskTarget?: EarlierTaskTarget | null,
): EarlierTurns | undefined {
  const pending = useRef<AbortController | null>(null);
  const [state, setState] = useState<PageState>("ready");
  const ownerSessionId = taskTarget?.ownerSessionId ?? null;
  const taskId = taskTarget?.taskId ?? null;

  useLayoutEffect(() => {
    setState("ready");
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [sessionId, ownerSessionId, taskId, beforeSeq, generation]);

  const load = useCallback(async () => {
    if (!sessionId || !beforeSeq || beforeSeq <= 1 || pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setState("loading");
    try {
      const page =
        ownerSessionId && taskId
          ? await fetchEarlierTaskTurns(
              ownerSessionId,
              taskId,
              beforeSeq,
              request.signal,
              generation,
            )
          : await fetchEarlierTurns(
              sessionId,
              beforeSeq,
              request.signal,
              generation,
            );
      if (request.signal.aborted) return;
      if (
        Array.isArray(page)
          ? !!generation
          : !generation || page.generation !== generation
      ) {
        onReset?.();
        return;
      }
      const older = (Array.isArray(page) ? page : page.events).filter(
        (e) => e.seq < beforeSeq,
      );
      if (!older.length) {
        setState("end");
        return;
      }
      // Live appends can land during the fetch. Only prepend to the matching
      // head, and leave the SSE high-water mark untouched.
      onPage?.(Array.isArray(page) ? [] : page.outcomes, older[0].seq);
      setEvents((current) =>
        !request.signal.aborted && current[0]?.seq === beforeSeq
          ? [...older, ...current]
          : current,
      );
    } catch (error) {
      if (!request.signal.aborted) {
        if (
          error instanceof ApiError &&
          (error.code === "transcript_reset" ||
            (generation && error.status === 409))
        ) {
          onReset?.();
          return;
        }
        setState("error");
        onError?.(sessionId, error);
      }
    } finally {
      if (pending.current === request) pending.current = null;
    }
  }, [
    sessionId,
    ownerSessionId,
    taskId,
    beforeSeq,
    setEvents,
    onError,
    generation,
    onPage,
    onReset,
  ]);

  // All four normalizers number the first event 1. Older peers that ignore
  // turnLimit return the full transcript, so no paging control is needed.
  if (!sessionId || !beforeSeq || beforeSeq <= 1 || state === "end") return;
  return { state, load };
}
