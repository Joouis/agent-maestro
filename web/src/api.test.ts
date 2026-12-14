import { describe, expect, it, vi } from "vitest";

import { ApiError, generateClientRequestId, isAuthOrOriginError } from "./api";

describe("api error and idempotency helpers", () => {
  it("distinguishes 403 workspace_forbidden from auth/origin rejections", () => {
    expect(isAuthOrOriginError(new ApiError(401, "Unauthorized"))).toBe(true);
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
});
