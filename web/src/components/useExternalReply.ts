import { useCallback, useEffect, useState } from "react";

import { needsExternalReplyProbe } from "../agentMeta";
import { ApiError, fetchSession, isAuthOrOriginError } from "../api";
import type { UnifiedSession } from "../types";

interface ProbeContext {
  enabled: boolean;
  connection: number;
  primary?: string;
  peer?: string;
  onError: (sessionId: string, error: unknown) => void;
  readSessionRow: (id: string) => UnifiedSession | undefined;
}

/** Reply offers belong to the current connection and must never enter the sidebar list. */
export function useExternalReply(
  row: UnifiedSession | null,
  { enabled, connection, primary, peer, onError, readSessionRow }: ProbeContext,
) {
  const [offer, setOffer] = useState<{
    key: string;
    detail?: UnifiedSession;
  }>();
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((n) => n + 1), []);
  const needsProbe = !!row && needsExternalReplyProbe(row);
  const id = row?.id;
  const key =
    enabled && needsProbe
      ? JSON.stringify([
          id,
          primary,
          peer,
          connection,
          row.status,
          row.observedRequestId ?? row.updatedAt,
          row.lockState,
          row.pendingInteractions?.length ?? 0,
          row.config,
          revision,
        ])
      : undefined;

  useEffect(() => {
    setOffer(undefined);
    if (!id || !key) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    const probe = async () => {
      if (signal.aborted) return;
      if (document.visibilityState !== "hidden") {
        const startRow = readSessionRow(id);
        try {
          const detail = await fetchSession(id, true, signal);
          if (!signal.aborted)
            setOffer(detail.id === id ? { key, detail } : { key });
        } catch (error) {
          if (signal.aborted) return;
          setOffer({ key });
          // Another snapshot may have just confirmed this conversation, even
          // when the offer key did not change. Let the next probe settle it.
          if (
            isAuthOrOriginError(error) ||
            (error instanceof ApiError &&
              error.status === 404 &&
              readSessionRow(id) === startRow)
          )
            onError(id, error);
        }
      }
      if (!signal.aborted) timer = window.setTimeout(probe, 15_000);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", onVisibility);
    void probe();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [id, key, refresh, onError, readSessionRow]);

  // Renames update the list immediately and do not invalidate a verified delivery path.
  const current = offer?.key === key ? offer : undefined;
  const detail = current?.detail;
  return {
    session: row && detail ? { ...detail, title: row.title } : row,
    ready: enabled && !!row && (!needsProbe || !!detail),
    refresh,
    retry: current && !detail ? refresh : undefined,
  };
}
