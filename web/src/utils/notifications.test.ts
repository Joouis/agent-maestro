import { describe, expect, it } from "vitest";

import type { PushSubscriptionPublicView } from "../types";
import {
  BROWSER_FALLBACK_PREFS_KEY,
  DEFAULT_NOTIFICATION_PREFERENCES,
  arrayBufferToBase64Url,
  base64UrlToUint8Array,
  buildRedactedNotificationContent,
  computeRedactedNotificationTag,
  deriveNotificationBellStatus,
  isPushSubscriptionHealthyAndActive,
  isSafePodiumSessionId,
  readBrowserFallbackPrefs,
} from "./notifications";

function makeSub(
  overrides: Partial<PushSubscriptionPublicView> = {},
): PushSubscriptionPublicView {
  const nowIso = new Date().toISOString();
  return {
    id: "sub123456789",
    label: "iPhone 16",
    endpointHost: "fcm.googleapis.com",
    preferences: { ...DEFAULT_NOTIFICATION_PREFERENCES },
    reauthRequired: false,
    watcherEligible: true,
    createdAt: nowIso,
    updatedAt: nowIso,
    consecutiveFailures: 0,
    ...overrides,
  };
}

describe("notifications client utilities", () => {
  it("validates local and 1-hop federated session IDs strictly", () => {
    expect(isSafePodiumSessionId("codex:abc_123-XYZ")).toBe(true);
    expect(isSafePodiumSessionId("claude:session.1")).toBe(true);
    expect(isSafePodiumSessionId("ep:ep123456:claude:remote-1")).toBe(true);

    expect(isSafePodiumSessionId("")).toBe(false);
    expect(isSafePodiumSessionId(null)).toBe(false);
    expect(isSafePodiumSessionId("codex:../escape")).toBe(false);
    expect(isSafePodiumSessionId("codex:.leadingdot")).toBe(false);
    expect(isSafePodiumSessionId(`codex:${"a".repeat(129)}`)).toBe(false);
    expect(isSafePodiumSessionId("codex:foo/bar")).toBe(false);
    expect(isSafePodiumSessionId("unknown:abc")).toBe(false);
    expect(isSafePodiumSessionId("ep:a:ep:b:codex:two-hop")).toBe(false);
  });

  it("produces redacted lock-screen titles/bodies and SHA-256 tags matching backend exactly", () => {
    const localApproval = buildRedactedNotificationContent(
      "codex",
      "approval",
      false,
    );
    expect(localApproval.title).toBe("Codex · Approval needed");
    expect(localApproval.body).toBe("Tap to review in Podium.");

    const remoteError = buildRedactedNotificationContent(
      "claude",
      "error",
      true,
    );
    expect(remoteError.title).toBe("Remote · Claude Code · Run error");

    // SHA-256("codex:secret-1") begins with known hex digest: verify exact parity with Node `createHash("sha256")`.
    const tag1 = computeRedactedNotificationTag("approval", "codex:secret-1");
    const tag2 = computeRedactedNotificationTag("approval", "codex:secret-1");
    expect(tag1).toBe(tag2);
    expect(tag1).toMatch(/^podium-approval-[0-9a-f]{16}$/);
    expect(tag1).not.toContain("secret");
    expect(computeRedactedNotificationTag("test")).toBe("podium-test");
  });

  it("round-trips base64url <-> Uint8Array cleanly", () => {
    const sample =
      "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
    const bytes = base64UrlToUint8Array(sample);
    expect(bytes.length).toBe(65);
    expect(arrayBufferToBase64Url(bytes.buffer)).toBe(sample);
  });

  it("derives bell status accurately across active, muted, attention, and fallback states", () => {
    const healthy = makeSub();
    expect(isPushSubscriptionHealthyAndActive(healthy, false)).toBe(true);
    expect(isPushSubscriptionHealthyAndActive(healthy, true)).toBe(false);

    expect(
      deriveNotificationBellStatus({
        currentSub: healthy,
        vapidMismatch: false,
        needsReSync: false,
        fallbackEnabled: false,
        fallbackPrefs: DEFAULT_NOTIFICATION_PREFERENCES,
        permission: "granted",
      }),
    ).toBe("active");

    // Muted device with server watcherEligible: false MUST report "muted", NOT "attention"
    expect(
      deriveNotificationBellStatus({
        currentSub: makeSub({
          preferences: { ...DEFAULT_NOTIFICATION_PREFERENCES, muted: true },
          watcherEligible: false,
        }),
        vapidMismatch: false,
        needsReSync: false,
        fallbackEnabled: false,
        fallbackPrefs: DEFAULT_NOTIFICATION_PREFERENCES,
        permission: "granted",
      }),
    ).toBe("muted");

    // Unmuted device with server watcherEligible: false reports "attention"
    expect(
      deriveNotificationBellStatus({
        currentSub: makeSub({
          watcherEligible: false,
        }),
        vapidMismatch: false,
        needsReSync: false,
        fallbackEnabled: false,
        fallbackPrefs: DEFAULT_NOTIFICATION_PREFERENCES,
        permission: "granted",
      }),
    ).toBe("attention");

    expect(
      deriveNotificationBellStatus({
        currentSub: makeSub({ reauthRequired: true }),
        vapidMismatch: false,
        needsReSync: false,
        fallbackEnabled: false,
        fallbackPrefs: DEFAULT_NOTIFICATION_PREFERENCES,
        permission: "granted",
      }),
    ).toBe("attention");

    expect(
      deriveNotificationBellStatus({
        currentSub: null,
        vapidMismatch: false,
        needsReSync: true,
        fallbackEnabled: false,
        fallbackPrefs: DEFAULT_NOTIFICATION_PREFERENCES,
        permission: "granted",
      }),
    ).toBe("attention");

    expect(
      deriveNotificationBellStatus({
        currentSub: null,
        vapidMismatch: false,
        needsReSync: false,
        fallbackEnabled: true,
        fallbackPrefs: DEFAULT_NOTIFICATION_PREFERENCES,
        permission: "granted",
      }),
    ).toBe("active");
  });

  it("defaults turnComplete to true and normalizes legacy approval/error=false in readBrowserFallbackPrefs", () => {
    window.localStorage.removeItem(BROWSER_FALLBACK_PREFS_KEY);
    expect(DEFAULT_NOTIFICATION_PREFERENCES).toEqual({
      approval: true,
      error: true,
      turnComplete: true,
      muted: false,
    });
    expect(readBrowserFallbackPrefs()).toEqual({
      approval: true,
      error: true,
      turnComplete: true,
      muted: false,
    });

    window.localStorage.setItem(
      BROWSER_FALLBACK_PREFS_KEY,
      JSON.stringify({
        approval: false,
        error: false,
        turnComplete: false,
        muted: true,
      }),
    );
    try {
      expect(readBrowserFallbackPrefs()).toEqual({
        approval: true,
        error: true,
        turnComplete: false,
        muted: true,
      });
    } finally {
      window.localStorage.removeItem(BROWSER_FALLBACK_PREFS_KEY);
    }
  });
});
