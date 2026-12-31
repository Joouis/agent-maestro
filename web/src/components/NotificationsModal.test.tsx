import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  NotificationsConfigResponse,
  PushSubscriptionPublicView,
} from "../types";
import { DEFAULT_NOTIFICATION_PREFERENCES } from "../utils/notifications";
import { NotificationsModal } from "./NotificationsModal";

const mockApi = vi.hoisted(() => ({
  fetchNotificationsConfig: vi.fn(),
  ensureVapidKey: vi.fn(),
  lookupPushSubscription: vi.fn(),
  upsertPushSubscription: vi.fn(),
  updatePushSubscription: vi.fn(),
  deletePushSubscription: vi.fn(),
  clearAllPushSubscriptions: vi.fn(),
  testPushSubscription: vi.fn(),
  isAuthOrOriginError: vi.fn(() => false),
}));

vi.mock("../api", () => mockApi);

const SAMPLE_VAPID_KEY =
  "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";

function makeSub(
  overrides: Partial<PushSubscriptionPublicView> = {},
): PushSubscriptionPublicView {
  return {
    id: "sub123456789",
    label: "Chrome on Linux",
    endpointHost: "fcm.googleapis.com",
    registeredOrigin: window.location.origin,
    preferences: { ...DEFAULT_NOTIFICATION_PREFERENCES },
    reauthRequired: false,
    createdAt: "2026-12-12T00:00:00.000Z",
    updatedAt: "2026-12-12T00:00:00.000Z",
    consecutiveFailures: 0,
    ...overrides,
  };
}

function makeConfig(
  overrides: Partial<NotificationsConfigResponse> = {},
): NotificationsConfigResponse {
  return {
    notificationsAllowed: true,
    vapidPublicKey: SAMPLE_VAPID_KEY,
    vapidReady: true,
    authRequired: true,
    subscriptions: [],
    ...overrides,
  };
}

function makeFakeBrowserSubscription(
  endpoint: string,
  appServerKeyBytes?: Uint8Array,
): PushSubscription {
  const p256dh = new Uint8Array(65);
  p256dh[0] = 4;
  p256dh.fill(7, 1);
  const auth = new Uint8Array(16).fill(9);
  return {
    endpoint,
    expirationTime: null,
    options: {
      userVisibleOnly: true,
      applicationServerKey: appServerKeyBytes ? appServerKeyBytes.buffer : null,
    },
    getKey(name: PushEncryptionKeyName) {
      if (name === "p256dh") {
        return p256dh.buffer;
      }
      if (name === "auth") {
        return auth.buffer;
      }
      return null;
    },
    unsubscribe: vi.fn().mockResolvedValue(true),
    toJSON: () => ({ endpoint }),
  } as unknown as PushSubscription;
}

describe("NotificationsModal", () => {
  let rootEl: HTMLDivElement;

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();

    // Ensure #root exists so modal inert toggling is exercised
    rootEl = document.createElement("div");
    rootEl.id = "root";
    document.body.appendChild(rootEl);

    Object.defineProperty(window, "isSecureContext", {
      value: true,
      configurable: true,
    });
    Object.defineProperty(window, "PushManager", {
      value: function PushManager() {},
      configurable: true,
    });
    Object.defineProperty(window, "Notification", {
      value: Object.assign(vi.fn(), {
        permission: "default" as NotificationPermission,
        requestPermission: vi.fn().mockResolvedValue("granted"),
      }),
      configurable: true,
    });
  });

  afterEach(() => {
    cleanup();
    rootEl.remove();
  });

  function stubServiceWorker(opts: {
    existingSub?: PushSubscription | null;
    subscribeResult?: PushSubscription;
  }) {
    const pushManager = {
      getSubscription: vi.fn().mockResolvedValue(opts.existingSub ?? null),
      subscribe: vi
        .fn()
        .mockResolvedValue(
          opts.subscribeResult ??
            makeFakeBrowserSubscription(
              "https://fcm.googleapis.com/fcm/send/1",
            ),
        ),
    };
    const registration = {
      scope: `${window.location.origin}/podium`,
      pushManager,
    } as unknown as ServiceWorkerRegistration;

    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        register: vi.fn().mockResolvedValue(registration),
        getRegistration: vi.fn().mockResolvedValue(registration),
        ready: Promise.resolve(registration),
      },
      configurable: true,
    });
    return { pushManager, registration };
  }

  it("sets #root inert while open, closes on Escape, and restores focus", async () => {
    stubServiceWorker({});
    mockApi.fetchNotificationsConfig.mockResolvedValue(makeConfig());

    const trigger = document.createElement("button");
    trigger.textContent = "Trigger";
    rootEl.appendChild(trigger);
    trigger.focus();

    const onClose = vi.fn();
    const { rerender } = render(
      <NotificationsModal
        open={true}
        onClose={onClose}
        fallbackEnabled={false}
        fallbackPrefs={DEFAULT_NOTIFICATION_PREFERENCES}
        onUpdateFallback={vi.fn()}
        onSyncComplete={vi.fn()}
        onAuthError={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("notifications-modal")).toBeTruthy();
    });
    expect(rootEl.inert).toBe(true);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <NotificationsModal
        open={false}
        onClose={onClose}
        fallbackEnabled={false}
        fallbackPrefs={DEFAULT_NOTIFICATION_PREFERENCES}
        onUpdateFallback={vi.fn()}
        onSyncComplete={vi.fn()}
        onAuthError={vi.fn()}
      />,
    );
    expect(rootEl.inert).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });

  it("shows Admin API Key warning banner when notifications_admin_key_required is returned", async () => {
    stubServiceWorker({});
    mockApi.fetchNotificationsConfig.mockResolvedValue(
      makeConfig({
        notificationsAllowed: false,
        vapidPublicKey: null,
        vapidReady: false,
      }),
    );

    render(
      <NotificationsModal
        open={true}
        onClose={vi.fn()}
        fallbackEnabled={false}
        fallbackPrefs={DEFAULT_NOTIFICATION_PREFERENCES}
        onUpdateFallback={vi.fn()}
        onSyncComplete={vi.fn()}
        onAuthError={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("notifications-admin-key-required"),
      ).toBeTruthy();
    });
    expect(mockApi.ensureVapidKey).not.toHaveBeenCalled();
  });

  it("calls Notification.requestPermission() BEFORE ensureVapidKey(), unsubscribes mismatched VAPID key, and enrolls", async () => {
    const callOrder: string[] = [];
    const oldSub = makeFakeBrowserSubscription(
      "https://fcm.googleapis.com/fcm/send/old",
      new Uint8Array(65).fill(3), // mismatches SAMPLE_VAPID_KEY
    );
    const newSub = makeFakeBrowserSubscription(
      "https://fcm.googleapis.com/fcm/send/new",
    );
    const { pushManager } = stubServiceWorker({
      existingSub: oldSub,
      subscribeResult: newSub,
    });

    (
      window.Notification.requestPermission as ReturnType<typeof vi.fn>
    ).mockImplementation(async () => {
      callOrder.push("requestPermission");
      return "granted";
    });
    mockApi.fetchNotificationsConfig.mockResolvedValue(
      makeConfig({ vapidPublicKey: null, vapidReady: false }),
    );
    mockApi.lookupPushSubscription.mockResolvedValue({ subscription: null });
    mockApi.ensureVapidKey.mockImplementation(async () => {
      callOrder.push("ensureVapidKey");
      return { vapidPublicKey: SAMPLE_VAPID_KEY };
    });
    const enrolledSub = makeSub({ id: "subnew123456" });
    mockApi.upsertPushSubscription.mockImplementation(async () => {
      callOrder.push("upsertPushSubscription");
      return enrolledSub;
    });

    render(
      <NotificationsModal
        open={true}
        onClose={vi.fn()}
        fallbackEnabled={false}
        fallbackPrefs={{
          ...DEFAULT_NOTIFICATION_PREFERENCES,
          turnComplete: true,
        }}
        onUpdateFallback={vi.fn()}
        onSyncComplete={vi.fn()}
        onAuthError={vi.fn()}
      />,
    );

    const enableBtn = await screen.findByTestId("enable-push-button");
    fireEvent.click(enableBtn);

    await waitFor(() => {
      expect(mockApi.upsertPushSubscription).toHaveBeenCalledTimes(1);
    });

    expect(callOrder[0]).toBe("requestPermission");
    expect(callOrder.indexOf("ensureVapidKey")).toBeGreaterThan(
      callOrder.indexOf("requestPermission"),
    );
    expect(oldSub.unsubscribe).toHaveBeenCalledTimes(1);
    expect(pushManager.subscribe).toHaveBeenCalledTimes(1);
    expect(mockApi.upsertPushSubscription).toHaveBeenCalledWith(
      expect.objectContaining({
        preferences: expect.objectContaining({ turnComplete: true }),
      }),
    );
    expect(window.localStorage.getItem("podium.pushSubscriptionId")).toBe(
      "subnew123456",
    );
  });

  it("renders origin-mismatch badge, exercises Send test + pref toggle + failed test refresh + Revoke all with real API shapes", async () => {
    const existingSub = makeFakeBrowserSubscription(
      "https://fcm.googleapis.com/fcm/send/active",
    );
    stubServiceWorker({ existingSub });

    const sub = makeSub({
      id: "subactive123",
      label: "iPhone 16",
      registeredOrigin: "https://old-tunnel.devtunnels.ms",
      reauthRequired: false,
    });
    const updatedSub = makeSub({
      ...sub,
      preferences: { ...sub.preferences, turnComplete: true },
    });
    mockApi.fetchNotificationsConfig.mockResolvedValue(
      makeConfig({ subscriptions: [sub] }),
    );
    mockApi.lookupPushSubscription.mockResolvedValue({ subscription: sub });
    mockApi.updatePushSubscription.mockResolvedValue(updatedSub);
    mockApi.testPushSubscription.mockResolvedValue({
      ok: false,
      code: "vapid_mismatch",
      message: "Push gateway rejected VAPID authentication.",
    });
    mockApi.clearAllPushSubscriptions.mockResolvedValue({ deletedCount: 1 });

    render(
      <NotificationsModal
        open={true}
        onClose={vi.fn()}
        fallbackEnabled={false}
        fallbackPrefs={DEFAULT_NOTIFICATION_PREFERENCES}
        onUpdateFallback={vi.fn()}
        onSyncComplete={vi.fn()}
        onAuthError={vi.fn()}
      />,
    );

    await waitFor(() => {
      const badge = screen.getByTestId("origin-mismatch-badge");
      expect(badge.getAttribute("title")).toContain("old-tunnel.devtunnels.ms");
    });

    // Toggle Reply finished preference (uses direct PushSubscriptionPublicView return shape)
    const turnCompleteToggle = screen.getByTestId("pref-turnComplete");
    fireEvent.click(turnCompleteToggle);
    await waitFor(() => {
      expect(mockApi.updatePushSubscription).toHaveBeenCalledWith(
        "subactive123",
        { preferences: { turnComplete: true } },
      );
    });

    // Click Send test returning non-removed failure (vapid_mismatch) -> MUST still refresh config!
    const callsBeforeTest = mockApi.fetchNotificationsConfig.mock.calls.length;
    const sendTestBtn = screen.getByTestId("send-test-push-button");
    fireEvent.click(sendTestBtn);
    await waitFor(() => {
      expect(mockApi.testPushSubscription).toHaveBeenCalledWith("subactive123");
      expect(
        mockApi.fetchNotificationsConfig.mock.calls.length,
      ).toBeGreaterThan(callsBeforeTest);
    });

    // Revoke all devices button requires inline confirmation
    const revokeBtn = screen.getByTestId("revoke-all-push-button");
    fireEvent.click(revokeBtn);
    expect(mockApi.clearAllPushSubscriptions).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("confirm-revoke-all-push-button"));
    await waitFor(() => {
      expect(mockApi.clearAllPushSubscriptions).toHaveBeenCalledTimes(1);
    });
  });

  it("sends previousEndpoint when replacing a lost browser subscription and exposes Send test on 5-failure degraded state", async () => {
    window.localStorage.setItem(
      "podium.pushLastSyncedEndpoint",
      "https://fcm.googleapis.com/fcm/send/old-lost-sub",
    );
    const newSub = makeFakeBrowserSubscription(
      "https://fcm.googleapis.com/fcm/send/new-recovered-sub",
    );
    stubServiceWorker({ existingSub: null, subscribeResult: newSub });
    mockApi.fetchNotificationsConfig.mockResolvedValue(makeConfig());
    const replaced = makeSub({
      id: "submuted1234",
      label: "Quiet Phone",
      preferences: {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        muted: true,
      },
      consecutiveFailures: 5,
      watcherEligible: false,
    });
    mockApi.upsertPushSubscription.mockResolvedValue(replaced);

    render(
      <NotificationsModal
        open={true}
        onClose={vi.fn()}
        fallbackEnabled={false}
        fallbackPrefs={{ ...DEFAULT_NOTIFICATION_PREFERENCES, muted: false }}
        onUpdateFallback={vi.fn()}
        onSyncComplete={vi.fn()}
        onAuthError={vi.fn()}
      />,
    );

    const enableBtn = await screen.findByTestId("enable-push-button");
    fireEvent.click(enableBtn);
    await waitFor(() => {
      expect(mockApi.upsertPushSubscription).toHaveBeenCalledTimes(1);
    });
    const payload = mockApi.upsertPushSubscription.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(payload.previousEndpoint).toBe(
      "https://fcm.googleapis.com/fcm/send/old-lost-sub",
    );

    // Now render a degraded device (consecutiveFailures: 5) and confirm both Re-enable and Send test exist
    cleanup();
    const degradedBrowserSub = makeFakeBrowserSubscription(
      "https://fcm.googleapis.com/fcm/send/degraded-sub",
    );
    stubServiceWorker({ existingSub: degradedBrowserSub });
    mockApi.fetchNotificationsConfig.mockResolvedValue(
      makeConfig({ subscriptions: [replaced] }),
    );
    mockApi.lookupPushSubscription.mockResolvedValue({
      subscription: replaced,
    });
    render(
      <NotificationsModal
        open={true}
        onClose={vi.fn()}
        fallbackEnabled={false}
        fallbackPrefs={DEFAULT_NOTIFICATION_PREFERENCES}
        onUpdateFallback={vi.fn()}
        onSyncComplete={vi.fn()}
        onAuthError={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("enable-push-button")).toBeTruthy();
      expect(screen.getByTestId("send-test-push-button")).toBeTruthy();
      expect(screen.getByTestId("push-muted-paused-hint")).toBeTruthy();
      expect(
        (screen.getByTestId("pref-approval") as HTMLInputElement).disabled,
      ).toBe(true);
      expect(
        (screen.getByTestId("pref-approval") as HTMLInputElement).checked,
      ).toBe(true);
      expect(
        (screen.getByTestId("pref-error") as HTMLInputElement).disabled,
      ).toBe(true);
      expect(
        (screen.getByTestId("pref-turnComplete") as HTMLInputElement).disabled,
      ).toBe(true);
      expect(
        (screen.getByTestId("pref-muted") as HTMLInputElement).disabled,
      ).toBe(false);
    });
  });

  it("toggles Mute on/off while disabling triggers and preserving mixed preferences for both Web Push and Foreground Fallback", async () => {
    const subUnmuted: PushSubscriptionPublicView = makeSub({
      id: "sub-mute-toggle",
      preferences: {
        approval: true,
        error: false,
        turnComplete: true,
        muted: false,
      },
    });
    const subMuted: PushSubscriptionPublicView = {
      ...subUnmuted,
      preferences: { ...subUnmuted.preferences, muted: true },
    };

    const browserSub = makeFakeBrowserSubscription(
      "https://fcm.googleapis.com/fcm/send/mute-toggle",
    );
    stubServiceWorker({ existingSub: browserSub });
    mockApi.fetchNotificationsConfig.mockResolvedValue(
      makeConfig({ subscriptions: [subUnmuted] }),
    );
    mockApi.lookupPushSubscription.mockResolvedValue({
      subscription: subUnmuted,
    });
    mockApi.updatePushSubscription
      .mockResolvedValueOnce(subMuted)
      .mockResolvedValueOnce(subUnmuted);

    render(
      <NotificationsModal
        open={true}
        onClose={vi.fn()}
        fallbackEnabled={false}
        fallbackPrefs={DEFAULT_NOTIFICATION_PREFERENCES}
        onUpdateFallback={vi.fn()}
        onSyncComplete={vi.fn()}
        onAuthError={vi.fn()}
      />,
    );

    const muteBox = (await screen.findByTestId(
      "pref-muted",
    )) as HTMLInputElement;
    expect(muteBox.checked).toBe(false);
    expect(
      (screen.getByTestId("pref-approval") as HTMLInputElement).disabled,
    ).toBe(false);
    expect((screen.getByTestId("pref-error") as HTMLInputElement).checked).toBe(
      false,
    );
    expect(
      (screen.getByTestId("pref-turnComplete") as HTMLInputElement).checked,
    ).toBe(true);

    // Toggle Mute ON -> PATCHes only { muted: true }, dims/disables all 3 triggers, preserves mixed checked values
    fireEvent.click(muteBox);
    await waitFor(() => {
      expect(mockApi.updatePushSubscription).toHaveBeenCalledWith(
        "sub-mute-toggle",
        { preferences: { muted: true } },
      );
      expect(screen.getByTestId("push-muted-paused-hint")).toBeTruthy();
      expect(
        (screen.getByTestId("pref-approval") as HTMLInputElement).disabled,
      ).toBe(true);
      expect(
        (screen.getByTestId("pref-approval") as HTMLInputElement).checked,
      ).toBe(true);
      expect(
        (screen.getByTestId("pref-error") as HTMLInputElement).disabled,
      ).toBe(true);
      expect(
        (screen.getByTestId("pref-error") as HTMLInputElement).checked,
      ).toBe(false);
      expect(
        (screen.getByTestId("pref-turnComplete") as HTMLInputElement).disabled,
      ).toBe(true);
      expect(
        (screen.getByTestId("pref-turnComplete") as HTMLInputElement).checked,
      ).toBe(true);
      expect(
        screen.getByTestId("pref-approval").getAttribute("aria-describedby"),
      ).toBe("push-muted-paused-hint");
    });

    // Toggle Mute OFF -> re-enables triggers with original mixed preferences intact
    fireEvent.click(screen.getByTestId("pref-muted"));
    await waitFor(() => {
      expect(mockApi.updatePushSubscription).toHaveBeenCalledWith(
        "sub-mute-toggle",
        { preferences: { muted: false } },
      );
      expect(screen.queryByTestId("push-muted-paused-hint")).toBeNull();
      expect(
        (screen.getByTestId("pref-approval") as HTMLInputElement).disabled,
      ).toBe(false);
      expect(
        (screen.getByTestId("pref-error") as HTMLInputElement).checked,
      ).toBe(false);
      expect(
        (screen.getByTestId("pref-turnComplete") as HTMLInputElement).checked,
      ).toBe(true);
    });

    // Foreground Browser Fallback Mute toggle (no active Web Push subscription)
    cleanup();
    stubServiceWorker({ existingSub: null });
    mockApi.fetchNotificationsConfig.mockResolvedValue(
      makeConfig({ subscriptions: [] }),
    );
    const onUpdateFallback = vi.fn();
    const initialFallbackPrefs = {
      approval: true,
      error: false,
      turnComplete: true,
      muted: false,
    };
    const { rerender } = render(
      <NotificationsModal
        open={true}
        onClose={vi.fn()}
        fallbackEnabled={true}
        fallbackPrefs={initialFallbackPrefs}
        onUpdateFallback={onUpdateFallback}
        onSyncComplete={vi.fn()}
        onAuthError={vi.fn()}
      />,
    );

    const fbMute = (await screen.findByTestId(
      "fallback-pref-muted",
    )) as HTMLInputElement;
    fireEvent.click(fbMute);
    expect(onUpdateFallback).toHaveBeenCalledWith(true, {
      ...initialFallbackPrefs,
      muted: true,
    });

    rerender(
      <NotificationsModal
        open={true}
        onClose={vi.fn()}
        fallbackEnabled={true}
        fallbackPrefs={{ ...initialFallbackPrefs, muted: true }}
        onUpdateFallback={onUpdateFallback}
        onSyncComplete={vi.fn()}
        onAuthError={vi.fn()}
      />,
    );
    expect(screen.getByTestId("fallback-muted-paused-hint")).toBeTruthy();
    expect(
      (screen.getByTestId("fallback-pref-approval") as HTMLInputElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByTestId("fallback-pref-error") as HTMLInputElement).checked,
    ).toBe(false);
    expect(
      (screen.getByTestId("fallback-pref-turnComplete") as HTMLInputElement)
        .checked,
    ).toBe(true);

    // Toggle Mute OFF -> triggers re-enable with their original mixed values intact
    onUpdateFallback.mockClear();
    fireEvent.click(screen.getByTestId("fallback-pref-muted"));
    expect(onUpdateFallback).toHaveBeenCalledWith(true, {
      ...initialFallbackPrefs,
      muted: false,
    });

    rerender(
      <NotificationsModal
        open={true}
        onClose={vi.fn()}
        fallbackEnabled={true}
        fallbackPrefs={{ ...initialFallbackPrefs, muted: false }}
        onUpdateFallback={onUpdateFallback}
        onSyncComplete={vi.fn()}
        onAuthError={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("fallback-muted-paused-hint")).toBeNull();
    expect(
      (screen.getByTestId("fallback-pref-approval") as HTMLInputElement)
        .disabled,
    ).toBe(false);
    expect(
      (screen.getByTestId("fallback-pref-approval") as HTMLInputElement)
        .checked,
    ).toBe(true);
    expect(
      (screen.getByTestId("fallback-pref-error") as HTMLInputElement).disabled,
    ).toBe(false);
    expect(
      (screen.getByTestId("fallback-pref-error") as HTMLInputElement).checked,
    ).toBe(false);
    expect(
      (screen.getByTestId("fallback-pref-turnComplete") as HTMLInputElement)
        .disabled,
    ).toBe(false);
    expect(
      (screen.getByTestId("fallback-pref-turnComplete") as HTMLInputElement)
        .checked,
    ).toBe(true);
  });

  it("keeps Advanced & privacy details open across re-renders and resets inline remove confirmation on close", async () => {
    stubServiceWorker({});
    mockApi.fetchNotificationsConfig.mockResolvedValue(
      makeConfig({
        subscriptions: [
          {
            id: "sub-other",
            label: "Phone",
            endpointHost: "fcm.googleapis.com",
            registeredOrigin: window.location.origin,
            preferences: DEFAULT_NOTIFICATION_PREFERENCES,
            createdAt: "2026-12-10T00:00:00.000Z",
            updatedAt: "2026-12-10T00:00:00.000Z",
            consecutiveFailures: 0,
            reauthRequired: false,
            watcherEligible: true,
          },
        ],
      }),
    );

    const { rerender } = render(
      <NotificationsModal
        open={true}
        onClose={vi.fn()}
        fallbackEnabled={false}
        fallbackPrefs={DEFAULT_NOTIFICATION_PREFERENCES}
        onUpdateFallback={vi.fn()}
        onSyncComplete={vi.fn()}
        onAuthError={vi.fn()}
      />,
    );

    const details = (
      await screen.findByText("Advanced & privacy details")
    ).closest("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    details.open = true;
    fireEvent(details, new Event("toggle"));
    expect(details.open).toBe(true);

    // Triggering state changes inside the modal must not snap <details> shut.
    fireEvent.click(screen.getByTitle("Remove device"));
    expect(screen.getByRole("button", { name: "Remove" })).toBeTruthy();
    expect(details.open).toBe(true);

    // Closing and reopening clears stale confirmingRemove state.
    rerender(
      <NotificationsModal
        open={false}
        onClose={vi.fn()}
        fallbackEnabled={false}
        fallbackPrefs={DEFAULT_NOTIFICATION_PREFERENCES}
        onUpdateFallback={vi.fn()}
        onSyncComplete={vi.fn()}
        onAuthError={vi.fn()}
      />,
    );
    rerender(
      <NotificationsModal
        open={true}
        onClose={vi.fn()}
        fallbackEnabled={false}
        fallbackPrefs={DEFAULT_NOTIFICATION_PREFERENCES}
        onUpdateFallback={vi.fn()}
        onSyncComplete={vi.fn()}
        onAuthError={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTitle("Remove device")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  });

  it("excludes controls inside collapsed Advanced details from Tab and Shift+Tab focus trapping with zero devices", async () => {
    stubServiceWorker({});
    mockApi.fetchNotificationsConfig.mockResolvedValue(
      makeConfig({ subscriptions: [] }),
    );

    render(
      <NotificationsModal
        open={true}
        onClose={vi.fn()}
        fallbackEnabled={false}
        fallbackPrefs={DEFAULT_NOTIFICATION_PREFERENCES}
        onUpdateFallback={vi.fn()}
        onSyncComplete={vi.fn()}
        onAuthError={vi.fn()}
      />,
    );

    const summary = (
      await screen.findByText("Advanced & privacy details")
    ).closest("summary") as HTMLElement;
    const closeBtn = screen.getByRole("button", {
      name: /Close notifications settings/i,
    });

    // Shift+Tab from Close (first focusable) must wrap to <summary>, not the hidden fallback switch.
    closeBtn.focus();
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(summary);

    // Tab from <summary> (last visible focusable) must wrap back to Close.
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(closeBtn);
  });
});
