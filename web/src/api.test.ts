import { describe, expect, it, vi } from "vitest";

import {
  ApiError,
  clearSessionQueue,
  deleteSession,
  deleteSessionQueueItem,
  forkSession,
  generateClientRequestId,
  isAuthOrOriginError,
  isDeliveryUncertain,
  probeTaskTranscript,
  reorderSessionQueue,
  resumeSessionQueue,
  updateWorkspaceAccess,
} from "./api";

it("patches only workspace access and verifies both the owner and the result", async () => {
  const request = vi.spyOn(globalThis, "fetch");
  try {
    const state = { ownerNodeId: "host", allowOutsideWorkspaceAccess: false };
    request.mockResolvedValueOnce(Response.json(state));
    await updateWorkspaceAccess("host", false, "local");
    expect(request).toHaveBeenCalledWith(
      "/api/v1/podium/settings/workspace-access",
      expect.objectContaining({
        method: "PATCH",
        credentials: "same-origin",
        redirect: "error",
        body: JSON.stringify(state),
      }),
    );
    request.mockResolvedValueOnce(
      Response.json({ ...state, ownerNodeId: "other" }),
    );
    await expect(
      updateWorkspaceAccess("host", false, "remote"),
    ).rejects.toThrow(/confirm/);
    expect(JSON.parse(request.mock.calls[1][1]?.body as string)).toEqual({
      ...state,
      endpointId: "remote",
    });
    request.mockResolvedValueOnce(Response.json(state));
    await expect(updateWorkspaceAccess("host", true)).rejects.toThrow(
      /confirm/,
    );
  } finally {
    request.mockRestore();
  }
});

describe("api error and idempotency helpers", () => {
  it("distinguishes 403 workspace_forbidden from auth/origin rejections", () => {
    expect(isAuthOrOriginError(new ApiError(401, "Unauthorized"))).toBe(true);
    expect(
      isAuthOrOriginError(
        new ApiError(403, "Preview limited", "preview_outside_workspace"),
      ),
    ).toBe(false);
    expect(isAuthOrOriginError(new ApiError(403, "Forbidden origin"))).toBe(
      true,
    );
    expect(
      isAuthOrOriginError(
        new ApiError(403, "Outside workspace", "workspace_forbidden"),
      ),
    ).toBe(false);
    expect(
      isAuthOrOriginError(
        new ApiError(
          403,
          "Admin API Key required",
          "notifications_admin_key_required",
        ),
      ),
    ).toBe(false);
    expect(
      isAuthOrOriginError(
        new ApiError(409, "Conflict", "idempotency_conflict"),
      ),
    ).toBe(false);
    expect(isAuthOrOriginError(new Error("network"))).toBe(false);
  });

  it("does not classify 501 endpoint_feature_unsupported as uncertain delivery", () => {
    expect(
      isDeliveryUncertain(
        new ApiError(
          501,
          'Remote host "Peer" (v3.0.0) does not support this feature.',
          "endpoint_feature_unsupported",
        ),
      ),
    ).toBe(false);
    expect(isDeliveryUncertain(new ApiError(501, "Not Implemented"))).toBe(
      false,
    );
    expect(isDeliveryUncertain(new ApiError(502, "Bad Gateway"))).toBe(true);
    expect(isDeliveryUncertain(new ApiError(504, "Gateway Timeout"))).toBe(
      true,
    );
    expect(isDeliveryUncertain(new Error("offline"))).toBe(true);
  });

  it("generates a valid clientRequestId even when crypto.randomUUID is unavailable (plain-HTTP LAN)", () => {
    const origCrypto = globalThis.crypto;
    vi.stubGlobal("crypto", {
      getRandomValues: (arr: Uint8Array) => {
        for (let i = 0; i < arr.length; i += 1) {
          arr[i] = i + 1;
        }
        return arr;
      },
    });
    try {
      const token = generateClientRequestId();
      expect(token).toMatch(/^[A-Za-z0-9._-]{8,128}$/);
      expect(token.length).toBe(32);
    } finally {
      vi.stubGlobal("crypto", origCrypto);
    }
  });

  it("sends DELETE with ownerNodeId for deleteSession and reports session list on bounded timeout", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      fetchSpy.mockResolvedValueOnce(
        Response.json({ deleted: true, sessionId: "codex:abc" }),
      );
      const res = await deleteSession("codex:abc", "node-1");
      expect(res).toEqual({ deleted: true, sessionId: "codex:abc" });
      expect(fetchSpy).toHaveBeenCalledWith(
        "/api/v1/sessions/codex%3Aabc?ownerNodeId=node-1",
        expect.objectContaining({
          method: "DELETE",
          credentials: "same-origin",
        }),
      );

      // Timeout error on deleteSession and forkSession must point user to "session list".
      vi.useFakeTimers();
      try {
        fetchSpy.mockImplementationOnce(
          (_url, init) =>
            new Promise<Response>((_, reject) => {
              init?.signal?.addEventListener("abort", () => {
                reject(new DOMException("Aborted", "AbortError"));
              });
            }),
        );
        const deletePromise = deleteSession("codex:abc", "node-1");
        deletePromise.catch(() => {});
        await vi.advanceTimersByTimeAsync(90_000);
        await expect(deletePromise).rejects.toThrow(/check the session list/i);

        fetchSpy.mockImplementationOnce(
          (_url, init) =>
            new Promise<Response>((_, reject) => {
              init?.signal?.addEventListener("abort", () => {
                reject(new DOMException("Aborted", "AbortError"));
              });
            }),
        );
        const forkPromise = forkSession("codex:abc", {
          clientRequestId: "req-12345678",
          title: "Copy",
        });
        forkPromise.catch(() => {});
        await vi.advanceTimersByTimeAsync(90_000);
        await expect(forkPromise).rejects.toThrow(/check the session list/i);
      } finally {
        vi.useRealTimers();
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("unwraps { queue } from delete, reorder, resume, and clear session queue API helpers", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const snap = {
      sessionId: "claude:q1",
      backend: "host" as const,
      generation: "g1",
      revision: 2,
      items: [],
      paused: false,
      canResume: false,
      writable: true,
      canEnqueue: true,
    };
    try {
      fetchSpy.mockResolvedValueOnce(Response.json({ queue: snap }));
      expect(await deleteSessionQueueItem("claude:q1", "i1")).toEqual(snap);

      fetchSpy.mockResolvedValueOnce(Response.json({ queue: snap }));
      expect(await reorderSessionQueue("claude:q1", ["i2", "i1"])).toEqual(
        snap,
      );

      fetchSpy.mockResolvedValueOnce(Response.json({ queue: snap }));
      expect(await resumeSessionQueue("claude:q1")).toEqual(snap);

      fetchSpy.mockResolvedValueOnce(Response.json({ queue: snap }));
      expect(await clearSessionQueue("claude:q1")).toEqual(snap);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("probes child task transcripts with cache no-store, AbortSignal, and ApiError parsing", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const controller = new AbortController();
      fetchSpy.mockResolvedValueOnce(Response.json([]));
      await probeTaskTranscript(
        "ep:peer:codex:one",
        "sub-child-1",
        controller.signal,
      );
      expect(fetchSpy).toHaveBeenCalledWith(
        "/api/v1/sessions/ep%3Apeer%3Acodex%3Aone/tasks/sub-child-1/events?turnLimit=1&includeNotices=1",
        expect.objectContaining({
          credentials: "same-origin",
          cache: "no-store",
          signal: controller.signal,
        }),
      );

      fetchSpy.mockResolvedValueOnce(
        Response.json(
          { message: "Outside workspace", code: "workspace_forbidden" },
          { status: 403 },
        ),
      );
      await expect(
        probeTaskTranscript("codex:one", "sub-child-1"),
      ).rejects.toMatchObject({
        status: 403,
        code: "workspace_forbidden",
        message: "Outside workspace",
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
