import { OpenAPIHono } from "@hono/zod-openapi";
import * as assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { mock } from "node:test";
import * as vscode from "vscode";

import {
  DEFAULT_BACKGROUND_IDLE_MAX_MS,
  ManagedBackgroundTaskTracker,
  activitySummariesEqual,
} from "../../agents/backgroundTasks";
import type { AgentDriver } from "../../agents/driver";
import { notificationRequests } from "../../agents/interactionSignals";
import { SessionHub } from "../../agents/sessionHub";
import {
  isPassiveAgentNotice,
  isTurnOpener,
} from "../../agents/sessionSemantics";
import { TurnJournal } from "../../agents/turnJournal";
import {
  AgentControlError,
  type DeleteSessionOptions,
  type PendingInteraction,
  type SessionDelta,
  type TurnFinishedEvent,
  type TurnOutcome,
  type UnifiedEvent,
  type UnifiedSession,
} from "../../agents/types";
import { ProxyServer } from "../../server/ProxyServer";
import {
  BACKGROUND_TASKS_V1_FEATURE,
  EndpointManager,
  LOCAL_PODIUM_NODE_FEATURES,
  federateSession,
} from "../../server/endpoints/endpointManager";
import * as transport from "../../server/endpoints/safePeerTransport";
import { normalizeAndValidateEndpointUrl } from "../../server/endpoints/urlSafety";
import type { ApiKeys } from "../../server/middleware/authMiddleware";
import {
  NotificationManager,
  type PodiumPushPayload,
} from "../../server/notifications/notificationManager";
import { registerPodiumRoutes } from "../../server/routes/podiumRoutes";
import {
  DeleteSessionQuerySchema,
  UnifiedEventSchema,
  UnifiedSessionSchema,
} from "../../server/schemas/podium";
import { transcriptWindow } from "../../server/utils/transcriptWindow";
import { PODIUM_ENDPOINTS_STATE_KEY } from "../../utils/constant";
import { localRequest } from "../server/localRequest";
import { decryptWebPushPayload } from "../server/webPushCrypto.test";

const TS = "2026-12-31T10:00:00.000Z";

function makeSession(overrides: Partial<UnifiedSession> = {}): UnifiedSession {
  return {
    id: "codex:demo",
    agentId: "codex",
    nativeId: "demo",
    title: "Background tasks demo",
    cwd: "/workspace/demo",
    source: "cli",
    controlMode: "managed",
    status: "idle",
    capabilities: {
      discoverSessions: true,
      liveTail: true,
      sendMessage: true,
      queueMessage: true,
      steerTurn: true,
      approveInteraction: true,
      interruptTurn: true,
      forkSession: false,
      renameSession: true,
      deleteSession: true,
      configureSession: true,
      createSession: true,
    },
    createdAt: TS,
    updatedAt: TS,
    ...overrides,
  };
}

function makeInteraction(
  overrides: Partial<PendingInteraction> = {},
): PendingInteraction {
  return {
    requestId: "req-1",
    sessionId: "codex:demo",
    ts: TS,
    kind: "command_approval",
    title: "Run command",
    command: "echo ok",
    actions: ["accept", "decline", "cancel"],
    ...overrides,
  };
}

function makeSseText(res: Response, maxChunks = 64): Promise<string> {
  return (async () => {
    const reader = res.body?.getReader();
    assert.ok(reader, "SSE response should have a readable body");
    const decoder = new TextDecoder();
    let text = "";
    for (let i = 0; i < maxChunks; i++) {
      const { value, done } = await reader.read();
      if (value) {
        text += decoder.decode(value, { stream: true });
      }
      if (done || text.includes("event: replay_complete")) {
        break;
      }
    }
    void reader.cancel().catch(() => undefined);
    return text;
  })();
}

suite("Phase 0b shared background-task core", () => {
  suite("ManagedBackgroundTaskTracker", () => {
    test("tracks shell and subagent tasks, computes activity summary, and signals becameEmpty", () => {
      let nowMs = 1_000;
      const tracker = new ManagedBackgroundTaskTracker({
        now: () => nowMs,
      });

      assert.equal(tracker.hasActiveWork(), false);
      assert.equal(tracker.toActivitySummary(), undefined);

      assert.equal(
        tracker.upsertTask({ id: "shell-1", kind: "shell", label: "npm dev" }),
        true,
      );
      assert.equal(
        tracker.upsertTask({ id: "sub-1", kind: "subagent", label: "Hubble" }),
        true,
      );
      assert.equal(
        tracker.upsertTask({ id: "sub-1", kind: "subagent", label: "Hubble" }),
        false,
      );
      assert.equal(tracker.hasActiveWork(), true);
      assert.deepEqual(tracker.toActivitySummary(), {
        backgroundRunning: 1,
        subagentsRunning: 1,
        unknown: 0,
        evidence: "runtime",
      });

      const firstDone = tracker.completeTask("shell-1");
      assert.deepEqual(firstDone, { removed: true, becameEmpty: false });
      assert.deepEqual(tracker.toActivitySummary(), {
        backgroundRunning: 0,
        subagentsRunning: 1,
        unknown: 0,
        evidence: "runtime",
      });

      const lastDone = tracker.completeTask("sub-1");
      assert.deepEqual(lastDone, { removed: true, becameEmpty: true });
      assert.equal(tracker.hasActiveWork(), false);
      assert.equal(tracker.toActivitySummary(), undefined);
      assert.equal(
        activitySummariesEqual(
          {
            backgroundRunning: 1,
            subagentsRunning: 0,
            unknown: 0,
            evidence: "runtime",
          },
          {
            backgroundRunning: 1,
            subagentsRunning: 0,
            unknown: 0,
            evidence: "runtime",
          },
        ),
        true,
      );
      assert.equal(
        activitySummariesEqual(
          {
            backgroundRunning: 1,
            subagentsRunning: 0,
            unknown: 0,
            evidence: "runtime",
          },
          {
            backgroundRunning: 2,
            subagentsRunning: 0,
            unknown: 0,
            evidence: "runtime",
          },
        ),
        false,
      );
    });

    test("reconcileTasks respects scopeKinds, updates labels, and does not reset inactivity clock for unchanged entries", async () => {
      let nowMs = 0;
      const tracker = new ManagedBackgroundTaskTracker({
        now: () => nowMs,
        maxInactivityMs: 10_000,
      });
      tracker.upsertTask({ id: "shell-1", kind: "shell", label: "Initial" });
      tracker.upsertTask({ id: "sub-1", kind: "subagent", label: "Hubble" });

      // Periodic reconciliation with an unchanged snapshot must NOT reset inactivity clock.
      nowMs = 6_000;
      const unchanged = tracker.reconcileTasks([
        { id: "shell-1", kind: "shell", label: "Initial" },
        { id: "sub-1", kind: "subagent", label: "Hubble" },
      ]);
      assert.deepEqual(unchanged, { changed: false, becameEmpty: false });

      nowMs = 10_000;
      assert.equal(await tracker.isInactivityCeilingExceeded(), true);

      // Metadata-only label update reports changed=true and updates stored label.
      const renamed = tracker.upsertTask({
        id: "shell-1",
        kind: "shell",
        label: "Renamed server",
      });
      assert.equal(renamed, true);
      // Confirming the new label does not report a second change.
      assert.equal(
        tracker.upsertTask({
          id: "shell-1",
          kind: "shell",
          label: "Renamed server",
        }),
        false,
      );

      const shellOnly = tracker.reconcileTasks([], new Set(["shell"] as const));
      assert.deepEqual(shellOnly, { changed: true, becameEmpty: false });
      assert.equal(tracker.size, 1);

      const allDone = tracker.reconcileTasks([]);
      assert.deepEqual(allDone, { changed: true, becameEmpty: true });
      assert.equal(tracker.size, 0);
    });

    test("inactivity ceiling resets on known task log growth and never expires during autonomous turns", async () => {
      let nowMs = 0;
      let logStats: { size: number; mtimeMs: number } | undefined = {
        size: 100,
        mtimeMs: 1_000,
      };
      const tracker = new ManagedBackgroundTaskTracker({
        now: () => nowMs,
        maxInactivityMs: DEFAULT_BACKGROUND_IDLE_MAX_MS,
        probeLogActivity: async () => logStats,
      });

      tracker.upsertTask({
        id: "shell-1",
        kind: "shell",
        logPath: "/tmp/task-1.log",
      });
      // Initial baseline probe records size=100.
      nowMs = 60_000;
      assert.equal(await tracker.isInactivityCeilingExceeded(), false);

      // 25 minutes later, log grows -> resets inactivity clock.
      nowMs = 25 * 60_000;
      logStats = { size: 512, mtimeMs: 25 * 60_000 };
      assert.equal(await tracker.isInactivityCeilingExceeded(), false);

      // 20 minutes after growth (45 min total) -> still below 30 min since growth.
      nowMs = 45 * 60_000;
      assert.equal(await tracker.isInactivityCeilingExceeded(), false);

      // 30 minutes after growth -> ceiling exceeded unless autonomous turn active.
      nowMs = 55 * 60_000;
      tracker.setAutonomousTurnActive(true);
      assert.equal(await tracker.isInactivityCeilingExceeded(), false);
      tracker.setAutonomousTurnActive(false);
      // Clearing autonomous turn touched activity; advance 30 min again.
      nowMs += DEFAULT_BACKGROUND_IDLE_MAX_MS;
      assert.equal(await tracker.isInactivityCeilingExceeded(), true);

      // Changing logPath clears old size/mtime baseline and ignores an in-flight probe from the old path.
      let pathNowMs = 1_000;
      let resolveOldProbe!: (
        v: { size: number; mtimeMs: number } | undefined,
      ) => void;
      const oldProbePromise = new Promise<
        { size: number; mtimeMs: number } | undefined
      >((resolve) => {
        resolveOldProbe = resolve;
      });
      let probeCalls = 0;
      const pathTracker = new ManagedBackgroundTaskTracker({
        now: () => pathNowMs,
        maxInactivityMs: DEFAULT_BACKGROUND_IDLE_MAX_MS,
        probeLogActivity: async (p) => {
          probeCalls++;
          if (p === "/tmp/old.log" && probeCalls === 2) {
            return oldProbePromise;
          }
          return { size: p === "/tmp/old.log" ? 50 : 10, mtimeMs: 1_000 };
        },
      });
      pathTracker.upsertTask({
        id: "shell-rotate",
        kind: "shell",
        logPath: "/tmp/old.log",
      });
      // Establish baseline (size=50) on /tmp/old.log
      assert.equal(await pathTracker.isInactivityCeilingExceeded(), false);
      // Start a second probe on /tmp/old.log, then rotate logPath while it's in flight.
      pathNowMs = 2_000;
      const pendingProbe = pathTracker.isInactivityCeilingExceeded();
      pathTracker.upsertTask({
        id: "shell-rotate",
        kind: "shell",
        logPath: "/tmp/new.log",
      });
      // Resolve the stale /tmp/old.log probe with a huge size — must be ignored!
      resolveOldProbe({ size: 99_999, mtimeMs: 99_999 });
      assert.equal(await pendingProbe, false);
      // Next probe on /tmp/new.log starts fresh baseline (size=10, NOT growth vs 50 or 99_999).
      pathNowMs = 2_000 + DEFAULT_BACKGROUND_IDLE_MAX_MS;
      assert.equal(await pathTracker.isInactivityCeilingExceeded(), true);
    });
  });

  suite("isTurnOpener, TurnJournal & transcriptWindow", () => {
    test("TurnJournal skips passive untagged notices and slices human batch before autonomous wake-up", () => {
      const outcomes: TurnOutcome[] = [];
      const journal = new TurnJournal((o) => outcomes.push(o));
      const events: UnifiedEvent[] = [];

      journal.begin(events, "Run background build");
      events.push(
        {
          seq: 1,
          ts: TS,
          turnId: "copilot-interaction:1",
          type: "user_message",
          id: "u1",
          text: "Run background build",
        },
        {
          seq: 2,
          ts: TS,
          // Deliberately untagged (Copilot system.notification shape)
          type: "agent_notice",
          id: "n-passive",
          origin: "background_task",
          taskId: "shell-1",
          status: "completed",
          text: "Background build finished",
        },
        {
          seq: 3,
          ts: TS,
          turnId: "copilot-interaction:1",
          type: "assistant_text",
          id: "a1",
          phase: "final",
          text: "Started the build in the background.",
        },
        {
          seq: 4,
          ts: TS,
          turnId: "copilot-interaction:1",
          type: "turn_status",
          status: "idle",
        },
        // Autonomous turn emits turn_status: running immediately before its notice opener.
        {
          seq: 5,
          ts: TS,
          turnId: "copilot-interaction:2",
          type: "turn_status",
          status: "running",
        },
        {
          seq: 6,
          ts: TS,
          turnId: "copilot-interaction:2",
          type: "agent_notice",
          id: "n-auto",
          origin: "background_task",
          taskId: "shell-1",
          status: "completed",
          text: "Background build finished",
          opensTurn: true,
        },
        {
          seq: 7,
          ts: TS,
          turnId: "copilot-interaction:2",
          type: "assistant_text",
          id: "a2",
          phase: "final",
          text: "Build succeeded with zero warnings.",
        },
      );

      assert.equal(isPassiveAgentNotice(events[1]), true);
      assert.equal(isTurnOpener(events[1]), false);
      assert.equal(isTurnOpener(events[5]), true);

      journal.message("a1");
      journal.finish("completed");
      journal.reconcile("copilot", events, false);

      assert.equal(outcomes.length, 1);
      assert.deepEqual(outcomes[0].opener, { seq: 1, id: "u1" });
      assert.deepEqual(outcomes[0].content, { seq: 3, id: "a1" });
      assert.equal(outcomes[0].phase, "confirmed");
      assert.equal(outcomes[0].completion.outcome, "completed");
    });

    test("transcriptWindow counts autonomous agent_notice openers toward turnLimit and resolves notice anchors", () => {
      const events: UnifiedEvent[] = [
        { seq: 1, ts: TS, type: "user_message", id: "u1", text: "First" },
        { seq: 2, ts: TS, type: "assistant_text", id: "a1", text: "Reply 1" },
        {
          seq: 3,
          ts: TS,
          type: "agent_notice",
          id: "n-passive",
          origin: "background_task",
          text: "Passive status update",
        },
        {
          seq: 4,
          ts: TS,
          type: "agent_notice",
          id: "n-auto",
          origin: "background_task",
          text: "Build finished",
          opensTurn: true,
        },
        {
          seq: 5,
          ts: TS,
          type: "assistant_text",
          id: "a2",
          text: "Auto reply",
        },
        { seq: 6, ts: TS, type: "user_message", id: "u2", text: "Second" },
        { seq: 7, ts: TS, type: "assistant_text", id: "a3", text: "Reply 2" },
      ];

      // turnLimit=2 should keep autonomous turn (seq 4-5) + second human turn (seq 6-7)
      const latestTwo = transcriptWindow(events, { turnLimit: 2 });
      assert.deepEqual(
        latestTwo.map((e) => e.seq),
        [4, 5, 6, 7],
      );

      // Anchor on autonomous notice activity/files/notice prefix resolves seq 4
      const withNoticeAnchor = transcriptWindow(events, {
        turnLimit: 1,
        includeSeq: 999,
        anchorKey: "activity:n-auto",
      });
      assert.deepEqual(
        withNoticeAnchor.map((e) => e.seq),
        [4, 5, 6, 7],
      );

      const withDirectNoticeAnchor = transcriptWindow(events, {
        turnLimit: 1,
        includeSeq: 999,
        anchorKey: "notice:n-auto",
      });
      assert.deepEqual(
        withDirectNoticeAnchor.map((e) => e.seq),
        [4, 5, 6, 7],
      );
    });
  });

  suite(
    "Child-origin PendingInteraction signals, notifications & federation",
    () => {
      test("notificationRequests preserves foreground observedRequestId alongside child-origin interactions", () => {
        const childReq = makeInteraction({
          requestId: "child-req-1",
          origin: {
            taskId: "sub-1",
            childSessionId: "codex:child-1",
            label: "Hubble",
          },
        });
        const requests = notificationRequests({
          status: "waiting_question",
          observedRequestId: "async-q-1",
          pendingInteractions: [childReq],
        });
        assert.equal(requests.length, 2);
        assert.equal(requests[0].requestId, "child-req-1");
        assert.deepEqual(requests[0].origin, childReq.origin);
        assert.equal(
          requests[1].requestId,
          "observed:waiting_question:async-q-1",
        );
        assert.equal(requests[1].kind, "user_input");
        assert.equal(requests[1].origin, undefined);
      });

      test("NotificationManager sends push for child approval and does not let child approval suppress parent turn_complete", async () => {
        const tmpDir = await fs.mkdtemp(
          path.join(os.tmpdir(), "am-notif-bg-core-"),
        );
        const sent: PodiumPushPayload[] = [];
        let emitSessionCb: ((delta: SessionDelta) => void) | undefined;
        const store = new Map<string, unknown>();
        const secretMap = new Map<string, string>();
        const fakeContext = {
          extensionPath: process.cwd(),
          globalStorageUri: vscode.Uri.file(tmpDir),
          secrets: {
            get: async (k: string) => secretMap.get(k),
            store: async (k: string, v: string) => {
              secretMap.set(k, v);
            },
            delete: async (k: string) => {
              secretMap.delete(k);
            },
            keys: async () => [...secretMap.keys()],
            onDidChange: () => ({ dispose: () => undefined }),
          },
          globalState: {
            keys: () => [...store.keys()],
            get: <T>(k: string, d?: T) =>
              store.has(k) ? (store.get(k) as T) : d,
            update: async (k: string, v: unknown) => {
              store.set(k, v);
            },
            setKeysForSync: () => undefined,
          },
        } as unknown as vscode.ExtensionContext;

        const driver: AgentDriver = {
          id: "codex",
          async probe() {
            return {
              id: "codex",
              displayName: "Codex",
              installed: true,
              storageReadable: true,
              sessionCount: 0,
              capabilities: makeSession().capabilities,
              warnings: [],
            };
          },
          async listSessions() {
            return [];
          },
          async getSession() {
            return undefined;
          },
          async getEvents() {
            return [];
          },
          startWatching(onSession) {
            emitSessionCb = onSession;
          },
          stopWatching() {
            emitSessionCb = undefined;
          },
        };
        const hub = new SessionHub([driver], { idleGraceMs: 0 });
        const keys: ApiKeys = {
          admin: { status: "set", value: "admin-secret-0123456789" },
          llm: { status: "unset" },
        };

        const ecdh = createECDH("prime256v1");
        ecdh.generateKeys();
        const clientPriv = ecdh.getPrivateKey();
        const clientPub = ecdh.getPublicKey(undefined, "uncompressed");
        const clientAuth = randomBytes(16);
        const fakeEndpointManager = {
          subscribeFederatedEvents() {
            return () => undefined;
          },
        } as unknown as EndpointManager;

        const manager = new NotificationManager({
          context: fakeContext,
          port: 34099,
          storageDir: tmpDir,
          endpointManager: fakeEndpointManager,
          getApiKeys: () => keys,
          sendPushFn: async (req) => {
            const decrypted = decryptWebPushPayload(
              req.body,
              clientPriv,
              clientAuth,
            );
            sent.push(
              JSON.parse(decrypted.toString("utf8")) as PodiumPushPayload,
            );
            return { status: 201, headers: {} };
          },
        });
        await manager.start(hub);
        await manager.upsertSubscription(
          {
            endpoint: "https://fcm.googleapis.com/fcm/send/sub-bg-1",
            keys: {
              p256dh: clientPub.toString("base64url"),
              auth: clientAuth.toString("base64url"),
            },
            label: "Phone",
            preferences: {
              approval: true,
              error: true,
              turnComplete: true,
              muted: false,
            },
          },
          manager.authGeneration,
        );

        const childApproval = makeInteraction({
          requestId: "child-appr-1",
          origin: { taskId: "sub-1", label: "Hubble" },
        });

        try {
          // Parent starts running with a concurrent child approval.
          emitSessionCb?.({
            type: "session_upsert",
            sessionId: "codex:demo",
            session: makeSession({
              status: "running",
              pendingInteractions: [childApproval],
            }),
          });
          await new Promise((r) => setTimeout(r, 80));
          assert.equal(
            sent.some((p) => p.kind === "approval"),
            true,
            "child approval must trigger approval push",
          );

          // Parent foreground turn completes (running -> idle) while child approval is still pending.
          emitSessionCb?.({
            type: "session_upsert",
            sessionId: "codex:demo",
            session: makeSession({
              status: "idle",
              pendingInteractions: [childApproval],
            }),
          });
          await new Promise((r) => setTimeout(r, 80));
          assert.equal(
            sent.some((p) => p.kind === "turn_complete"),
            true,
            "child-origin pending approval must not suppress parent turn_complete push",
          );
        } finally {
          manager.stop();
          hub.dispose();
          await fs.rm(tmpDir, { recursive: true, force: true });
        }
      });

      test("federateSession rewrites origin.childSessionId and drops invalid/nested ep: childSessionId", () => {
        assert.equal(
          LOCAL_PODIUM_NODE_FEATURES.includes(BACKGROUND_TASKS_V1_FEATURE),
          true,
        );

        const raw = makeSession({
          id: "codex:parent-1",
          pendingInteractions: [
            makeInteraction({
              requestId: "r-valid",
              sessionId: "codex:parent-1",
              origin: {
                taskId: "sub-1",
                childSessionId: "codex:child-1",
                label: "Hubble",
              },
            }),
            makeInteraction({
              requestId: "r-nested",
              sessionId: "codex:parent-1",
              origin: {
                taskId: "sub-2",
                childSessionId: "ep:other:codex:child-2",
                label: "Nested",
              },
            }),
          ],
        });

        const federated = federateSession(
          { id: "peer1234", name: "Workstation" },
          raw,
        );
        assert.ok(federated);
        assert.equal(federated.id, "ep:peer1234:codex:parent-1");
        assert.equal(federated.pendingInteractions?.length, 2);
        assert.deepEqual(federated.pendingInteractions?.[0].origin, {
          taskId: "sub-1",
          childSessionId: "ep:peer1234:codex:child-1",
          label: "Hubble",
        });
        assert.deepEqual(federated.pendingInteractions?.[1].origin, {
          taskId: "sub-2",
          label: "Nested",
        });
      });

      test("schemas leniently drop unknown activity shapes, preserve child origin objects, coerce unknown notice origins, and validate Delete confirmBackgroundStop", () => {
        const parsed = UnifiedSessionSchema.safeParse({
          ...makeSession({
            pendingInteractions: [
              {
                ...makeInteraction({ requestId: "child-future" }),
                origin: {
                  taskId: "x".repeat(300), // oversized -> dropped, NOT 502
                  childSessionId: "", // invalid -> dropped, NOT 502
                  label: "L".repeat(220), // oversized -> truncated to 160 chars
                  futureField: true,
                },
              } as unknown as PendingInteraction,
              {
                ...makeInteraction({ requestId: "child-empty-origin" }),
                origin: { futureOnly: 123 },
              } as unknown as PendingInteraction,
            ],
          }),
          activity: { futureShape: true },
        });
        assert.equal(parsed.success, true);
        if (parsed.success) {
          assert.equal(parsed.data.activity, undefined);
          // Object origin is always preserved (never downgraded to foreground).
          assert.deepEqual(parsed.data.pendingInteractions?.[0].origin, {
            label: "L".repeat(160),
          });
          assert.deepEqual(parsed.data.pendingInteractions?.[1].origin, {});
        }

        const validNotice = UnifiedEventSchema.safeParse({
          seq: 2,
          ts: TS,
          type: "agent_notice",
          id: "n1",
          origin: "background_task",
          text: "Done",
          opensTurn: true,
        });
        assert.equal(validNotice.success, true);

        // Unknown future agent_notice.origin coerces leniently to "system".
        const futureNotice = UnifiedEventSchema.safeParse({
          seq: 3,
          ts: TS,
          type: "agent_notice",
          id: "n2",
          origin: "future_hook_v2",
          text: "Future notification",
        });
        assert.equal(futureNotice.success, true);
        if (futureNotice.success && futureNotice.data.type === "agent_notice") {
          assert.equal(futureNotice.data.origin, "system");
        }

        assert.equal(
          DeleteSessionQuerySchema.safeParse({
            ownerNodeId: "node-1",
            confirmBackgroundStop: "1",
          }).success,
          true,
        );
        assert.equal(
          DeleteSessionQuerySchema.safeParse({
            ownerNodeId: "node-1",
            confirmBackgroundStop: "true",
          }).success,
          false,
        );
      });
    },
  );

  suite("Mixed-version route negotiation & Delete-with-warning", () => {
    let webDir: string;

    setup(async () => {
      webDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-bg-core-routes-"));
      await fs.writeFile(
        path.join(webDir, "index.html"),
        "<!doctype html><html><body>Podium</body></html>",
        "utf8",
      );
    });

    teardown(async () => {
      await fs.rm(webDir, { recursive: true, force: true });
    });

    test("strips agent_notice, autonomous outcomes, and child-origin interactions unless opted in; enforces confirmBackgroundStop", async () => {
      const deleteCalls: Array<{
        nativeId: string;
        options?: DeleteSessionOptions;
      }> = [];
      let hasBackgroundWork = true;

      const fgInteraction = makeInteraction({
        requestId: "fg-1",
        title: "Foreground command",
      });
      const childInteraction = makeInteraction({
        requestId: "child-1",
        title: "Subagent command",
        origin: {
          taskId: "sub-1",
          childSessionId: "codex:child-1",
          label: "Hubble",
        },
      });
      const events: UnifiedEvent[] = [
        { seq: 1, ts: TS, type: "user_message", id: "u1", text: "Start" },
        {
          seq: 2,
          ts: TS,
          type: "assistant_text",
          id: "a1",
          phase: "final",
          text: "Running",
        },
        {
          seq: 3,
          ts: TS,
          type: "agent_notice",
          id: "n-auto",
          origin: "background_task",
          taskId: "shell-1",
          status: "completed",
          text: "Build finished",
          opensTurn: true,
        },
        {
          seq: 4,
          ts: TS,
          type: "assistant_text",
          id: "a2",
          phase: "final",
          text: "Autonomous summary",
        },
      ];
      const journal = new TurnJournal(() => undefined);
      journal.interrupt({ seq: 1, id: "u1" });
      journal.interrupt({ seq: 3, id: "n-auto" });

      const baseSession = makeSession({
        activity: {
          backgroundRunning: 1,
          subagentsRunning: 0,
          unknown: 0,
          evidence: "runtime",
        },
        pendingInteractions: [fgInteraction, childInteraction],
      });

      const driver: AgentDriver = {
        id: "codex",
        async probe() {
          return {
            id: "codex",
            displayName: "Codex",
            installed: true,
            storageReadable: true,
            sessionCount: 1,
            capabilities: baseSession.capabilities,
            warnings: [],
          };
        },
        async listSessions() {
          return [baseSession];
        },
        async getSession(nativeId) {
          return nativeId === "demo" ? baseSession : undefined;
        },
        async getEvents(nativeId, afterSeq = 0) {
          return nativeId === "demo"
            ? events.filter((e) => e.seq > afterSeq)
            : [];
        },
        getPendingInteractions(nativeId) {
          return nativeId === "demo" ? [fgInteraction, childInteraction] : [];
        },
        getTurnJournal(nativeId) {
          return nativeId === "demo" ? journal : undefined;
        },
        async deleteSession(nativeId, options) {
          deleteCalls.push({ nativeId, options });
          if (hasBackgroundWork && !options?.confirmBackgroundStop) {
            throw new AgentControlError(
              "background_tasks_running",
              "This session has active background work.",
            );
          }
          hasBackgroundWork = false;
        },
        async renameSession(nativeId, title) {
          return { ...baseSession, nativeId, title };
        },
        async updateSessionConfig(nativeId, patch) {
          return {
            ...baseSession,
            nativeId,
            config: { ...baseSession.config, ...patch },
          };
        },
        startWatching() {},
        stopWatching() {},
        dispose() {},
      };

      const hub = new SessionHub([driver], { idleGraceMs: 0 });
      const proxy = new ProxyServer(
        23333,
        { extensionPath: process.cwd() } as vscode.ExtensionContext,
        { webDistDir: webDir, sessionHub: hub },
      );
      const app = (proxy as unknown as { app: OpenAPIHono }).app;

      try {
        // 1. GET /sessions without opt-in strips child-origin interactions.
        const listLegacy = await localRequest(app, "/api/v1/sessions");
        assert.equal(listLegacy.status, 200);
        const listLegacyBody = (await listLegacy.json()) as UnifiedSession[];
        assert.deepEqual(
          listLegacyBody[0].pendingInteractions?.map((p) => p.requestId),
          ["fg-1"],
        );

        // 2. GET /sessions?includeSubagentInteractions=1 includes child-origin interactions.
        const listOptIn = await localRequest(
          app,
          "/api/v1/sessions?includeSubagentInteractions=1",
        );
        assert.equal(listOptIn.status, 200);
        const listOptInBody = (await listOptIn.json()) as UnifiedSession[];
        assert.deepEqual(
          listOptInBody[0].pendingInteractions?.map((p) => p.requestId),
          ["fg-1", "child-1"],
        );

        // 3. GET /sessions/{id} respects includeSubagentInteractions.
        const detailLegacy = (await (
          await localRequest(app, "/api/v1/sessions/codex%3Ademo")
        ).json()) as UnifiedSession;
        assert.deepEqual(
          detailLegacy.pendingInteractions?.map((p) => p.requestId),
          ["fg-1"],
        );
        const detailOptIn = (await (
          await localRequest(
            app,
            "/api/v1/sessions/codex%3Ademo?includeSubagentInteractions=1",
          )
        ).json()) as UnifiedSession;
        assert.deepEqual(
          detailOptIn.pendingInteractions?.map((p) => p.requestId),
          ["fg-1", "child-1"],
        );

        // 4. JSON events without includeNotices=1 omits agent_notice AND autonomous TurnOutcome.
        const pageLegacyRes = await localRequest(
          app,
          `/api/v1/sessions/codex%3Ademo/events?turnLimit=10&includeOutcomes=1&generation=${encodeURIComponent(journal.generation)}`,
        );
        assert.equal(pageLegacyRes.status, 200);
        const pageLegacy = (await pageLegacyRes.json()) as {
          events: UnifiedEvent[];
          outcomes: TurnOutcome[];
        };
        assert.equal(
          pageLegacy.events.some((e) => e.type === "agent_notice"),
          false,
        );
        assert.deepEqual(
          pageLegacy.outcomes.map((o) => o.opener.id),
          ["u1"],
        );

        // 5. JSON events with includeNotices=1 preserves agent_notice AND autonomous TurnOutcome.
        const pageOptInRes = await localRequest(
          app,
          `/api/v1/sessions/codex%3Ademo/events?turnLimit=10&includeOutcomes=1&includeNotices=1&generation=${encodeURIComponent(journal.generation)}`,
        );
        assert.equal(pageOptInRes.status, 200);
        const pageOptIn = (await pageOptInRes.json()) as {
          events: UnifiedEvent[];
          outcomes: TurnOutcome[];
        };
        assert.equal(
          pageOptIn.events.some((e) => e.type === "agent_notice"),
          true,
        );
        assert.deepEqual(
          pageOptIn.outcomes.map((o) => o.opener.id),
          ["u1", "n-auto"],
        );

        // 6. SSE without opt-in strips agent_notice, autonomous outcome, and child interaction.
        const sseLegacyRes = await localRequest(
          app,
          "/api/v1/sessions/codex%3Ademo/events?stream=1&afterSeq=0",
        );
        assert.equal(sseLegacyRes.status, 200);
        const sseLegacyText = await makeSseText(sseLegacyRes);
        assert.equal(sseLegacyText.includes('"agent_notice"'), false);
        assert.equal(sseLegacyText.includes('"n-auto"'), false);
        assert.equal(sseLegacyText.includes('"child-1"'), false);
        assert.equal(sseLegacyText.includes('"fg-1"'), true);

        // 6b. Legacy SSE reconnect resuming past seq 3 (afterSeq=4&outcomeFrom=1)
        // must STILL suppress autonomous turn_outcome referencing earlier opener seq 3.
        const sseReconnectRes = await localRequest(
          app,
          "/api/v1/sessions/codex%3Ademo/events?stream=1&afterSeq=4&outcomeFrom=1",
        );
        assert.equal(sseReconnectRes.status, 200);
        const sseReconnectText = await makeSseText(sseReconnectRes);
        assert.equal(sseReconnectText.includes('"n-auto"'), false);
        assert.equal(sseReconnectText.includes('"u1"'), true);

        // 6c. Legacy JSON turnLimit=1 computes window BEFORE stripping agent_notice
        // (keeps autonomous turn seq 4, excludes earlier human turn seq 1-2), and
        // subsequent beforeSeq=4&turnLimit=1 skips trailing suppressed notice seq 3
        // to return older human turn [1, 2] instead of terminating early with [].
        const pageBoundedLegacyRes = await localRequest(
          app,
          "/api/v1/sessions/codex%3Ademo/events?turnLimit=1",
        );
        assert.equal(pageBoundedLegacyRes.status, 200);
        const pageBoundedLegacy =
          (await pageBoundedLegacyRes.json()) as UnifiedEvent[];
        assert.deepEqual(
          pageBoundedLegacy.map((e) => e.seq),
          [4],
        );
        const pageEarlierLegacyRes = await localRequest(
          app,
          "/api/v1/sessions/codex%3Ademo/events?turnLimit=1&beforeSeq=4",
        );
        assert.equal(pageEarlierLegacyRes.status, 200);
        const pageEarlierLegacy =
          (await pageEarlierLegacyRes.json()) as UnifiedEvent[];
        assert.deepEqual(
          pageEarlierLegacy.map((e) => e.seq),
          [1, 2],
        );

        // 6d. PATCH rename and PATCH config strip child-origin interactions from responses.
        const renameRes = await localRequest(
          app,
          "/api/v1/sessions/codex%3Ademo",
          {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: "Renamed" }),
          },
        );
        assert.equal(renameRes.status, 200);
        const renamedBody = (await renameRes.json()) as UnifiedSession;
        assert.deepEqual(
          renamedBody.pendingInteractions?.map((p) => p.requestId),
          ["fg-1"],
        );

        const cfgRes = await localRequest(
          app,
          "/api/v1/sessions/codex%3Ademo/config",
          {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "gpt-5.4" }),
          },
        );
        assert.equal(cfgRes.status, 200);
        const cfgBody = (await cfgRes.json()) as UnifiedSession;
        assert.deepEqual(
          cfgBody.pendingInteractions?.map((p) => p.requestId),
          ["fg-1"],
        );

        // 7. SSE with opt-ins includes agent_notice, autonomous outcome, and child interaction.
        const sseOptInRes = await localRequest(
          app,
          "/api/v1/sessions/codex%3Ademo/events?stream=1&afterSeq=0&includeNotices=1&includeSubagentInteractions=1",
        );
        assert.equal(sseOptInRes.status, 200);
        const sseOptInText = await makeSseText(sseOptInRes);
        assert.equal(sseOptInText.includes('"agent_notice"'), true);
        assert.equal(sseOptInText.includes('"n-auto"'), true);
        assert.equal(sseOptInText.includes('"child-1"'), true);

        // 8. DELETE without confirmBackgroundStop returns 409 background_tasks_running; with =1 succeeds.
        const delUnconfirmed = await localRequest(
          app,
          "/api/v1/sessions/codex%3Ademo",
          { method: "DELETE" },
        );
        assert.equal(delUnconfirmed.status, 409);
        const delErr = (await delUnconfirmed.json()) as { code?: string };
        assert.equal(delErr.code, "background_tasks_running");

        const delConfirmed = await localRequest(
          app,
          "/api/v1/sessions/codex%3Ademo?confirmBackgroundStop=1",
          { method: "DELETE" },
        );
        assert.equal(delConfirmed.status, 200);
        assert.deepEqual(deleteCalls, [
          { nativeId: "demo", options: undefined },
          { nativeId: "demo", options: { confirmBackgroundStop: true } },
        ]);
      } finally {
        await proxy.stop();
      }
    });

    test("SessionHub filters child-origin pending interactions from SessionQueueManager so parent queue drains cleanly", async () => {
      const queueHome = await fs.mkdtemp(
        path.join(os.tmpdir(), "am-bg-core-queue-"),
      );
      const sentMessages: string[] = [];
      let turnActive = true;
      let onTurnFinished: ((ev: TurnFinishedEvent) => void) | undefined;
      const childOnly = makeInteraction({
        requestId: "child-q-1",
        origin: { taskId: "sub-1", label: "Hubble" },
      });
      const session = makeSession({
        id: "claude:q1",
        agentId: "claude",
        nativeId: "q1",
        status: "running",
        pendingInteractions: [childOnly],
      });

      const driver: AgentDriver = {
        id: "claude",
        async probe() {
          return {
            id: "claude",
            displayName: "Claude",
            installed: true,
            storageReadable: true,
            sessionCount: 1,
            capabilities: session.capabilities,
            warnings: [],
          };
        },
        async listSessions() {
          return [session];
        },
        async getSession(nativeId) {
          return nativeId === "q1"
            ? { ...session, status: turnActive ? "running" : "idle" }
            : undefined;
        },
        async getEvents() {
          return [];
        },
        getPendingInteractions(nativeId) {
          return nativeId === "q1" ? [childOnly] : [];
        },
        hasActiveManagedTurn(nativeId) {
          return nativeId === "q1" && turnActive;
        },
        setOnTurnFinished(cb) {
          onTurnFinished = cb;
        },
        async sendMessage(_nativeId, input) {
          sentMessages.push(input.text);
          turnActive = true;
          return { action: "started", turnId: "turn-next" };
        },
        startWatching() {},
        stopWatching() {},
        dispose() {},
      };

      const hub = new SessionHub([driver], {
        idleGraceMs: 0,
        queueHome,
      });
      try {
        await hub.armQueueManager(34111);
        await hub.enqueueSessionMessage("claude:q1", {
          text: "Next human message",
        });
        turnActive = false;
        onTurnFinished?.({ nativeId: "q1", outcome: "completed" });
        await hub.waitForHostQueueIdle();
        assert.deepEqual(sentMessages, ["Next human message"]);
      } finally {
        hub.disarmQueueManager();
        await hub.waitForIdleQueueMutations();
        hub.dispose();
        await fs.rm(queueHome, { recursive: true, force: true });
      }
    });

    test("EndpointManager negotiates background_tasks_v1 feature flags across modern and legacy peers", async () => {
      const peerNodeId = "22222222-2222-4222-8222-222222222222";
      const makeCtx = () => {
        const globalStore = new Map<string, unknown>([
          [
            "agent-maestro.podiumNodeId",
            "11111111-1111-4111-8111-111111111111",
          ],
          [
            PODIUM_ENDPOINTS_STATE_KEY,
            [
              {
                id: "peer1234",
                name: "Workstation",
                baseUrl: "http://127.0.0.1:33991",
                nodeId: peerNodeId,
                enabled: true,
                hasApiKey: true,
                secretRef: "sec1",
              },
            ],
          ],
        ]);
        const secretStore = new Map<string, string>([
          [
            "agent-maestro.endpointApiKey.peer1234.sec1",
            JSON.stringify({
              v: 1,
              baseUrl: "http://127.0.0.1:33991",
              apiKey: "peer-admin-secret-0123456789",
            }),
          ],
        ]);
        return {
          extensionPath: process.cwd(),
          extension: { packageJSON: { version: "3.0.0-test" } },
          subscriptions: [],
          globalState: {
            get: <T>(k: string, d?: T) =>
              globalStore.has(k) ? (globalStore.get(k) as T) : d,
            update: async (k: string, v: unknown) => {
              globalStore.set(k, v);
            },
            keys: () => [...globalStore.keys()],
          },
          secrets: {
            get: async (k: string) => secretStore.get(k),
            store: async (k: string, v: string) => {
              secretStore.set(k, v);
            },
            delete: async (k: string) => {
              secretStore.delete(k);
            },
            onDidChange: () => ({ dispose: () => undefined }),
          },
        } as unknown as vscode.ExtensionContext;
      };

      const peerSession = makeSession({
        id: "codex:demo",
        pendingInteractions: [
          makeInteraction({ requestId: "fg-1" }),
          makeInteraction({
            requestId: "child-1",
            origin: {
              taskId: "sub-1",
              childSessionId: "codex:child-1",
              label: "Hubble",
            },
          }),
        ],
      });
      const peerEvents: UnifiedEvent[] = [
        { seq: 1, ts: TS, type: "user_message", id: "u1", text: "Hi" },
        {
          seq: 2,
          ts: TS,
          type: "agent_notice",
          id: "n-1",
          origin: "background_task",
          text: "Done",
          opensTurn: true,
        },
        { seq: 3, ts: TS, type: "assistant_text", id: "a1", text: "Summary" },
      ];

      // Case A: legacy peer (no background_tasks_v1 feature)
      let peerFeatures: string[] = [];
      const requestedPaths: string[] = [];
      const jsonMock = mock.method(
        transport,
        "safePeerJsonRequest",
        async (input: transport.PeerJsonRequestInput) => {
          requestedPaths.push(`${input.method} ${input.path}`);
          const target = normalizeAndValidateEndpointUrl(input.baseUrl);
          if (input.path === "/health") {
            return {
              target,
              status: 200,
              headers: { "content-type": "application/json" },
              bodyText: JSON.stringify({ name: "Agent Maestro" }),
            };
          }
          if (input.path === "/api/v1/podium/node") {
            return {
              target,
              status: 200,
              headers: { "content-type": "application/json" },
              bodyText: JSON.stringify({
                nodeId: peerNodeId,
                hostname: "workstation",
                version: "3.0.0",
                platform: "linux",
                pathSeparator: "/",
                protocolVersion: 1,
                authRequired: true,
                features: peerFeatures,
              }),
            };
          }
          if (
            input.method === "GET" &&
            input.path.startsWith("/api/v1/sessions/codex%3Ademo/events")
          ) {
            return {
              target,
              status: 200,
              headers: { "content-type": "application/json" },
              bodyText: JSON.stringify(peerEvents),
            };
          }
          if (
            input.method === "GET" &&
            input.path.startsWith("/api/v1/sessions/codex%3Ademo")
          ) {
            return {
              target,
              status: 200,
              headers: { "content-type": "application/json" },
              bodyText: JSON.stringify(peerSession),
            };
          }
          if (
            input.method === "DELETE" &&
            input.path.startsWith("/api/v1/sessions/codex%3Ademo")
          ) {
            return {
              target,
              status: 200,
              headers: { "content-type": "application/json" },
              bodyText: JSON.stringify({
                deleted: true,
                sessionId: "codex:demo",
                ownerNodeId: peerNodeId,
              }),
            };
          }
          throw new Error(
            `Unexpected peer request: ${input.method} ${input.path}`,
          );
        },
      );

      const legacyMgr = new EndpointManager({
        context: makeCtx(),
        getAuthRequired: () => true,
      });
      legacyMgr.resume();
      try {
        // Legacy peer must NOT receive includeSubagentInteractions, includeNotices, or confirmBackgroundStop.
        const legacySess = await legacyMgr.proxyGetSession(
          "peer1234",
          "codex:demo",
          false,
          { includeSubagentInteractions: true },
        );
        assert.equal(
          legacySess.pendingInteractions?.[1].origin?.childSessionId,
          "ep:peer1234:codex:child-1",
        );

        const legacySessStripped = await legacyMgr.proxyGetSession(
          "peer1234",
          "codex:demo",
          false,
          { includeSubagentInteractions: false },
        );
        assert.deepEqual(
          legacySessStripped.pendingInteractions?.map((p) => p.requestId),
          ["fg-1"],
        );

        const legacyEventsHidden =
          (await legacyMgr.proxyGetSessionEventsSnapshot(
            "peer1234",
            "codex:demo",
            0,
            undefined,
            { includeNotices: false },
          )) as UnifiedEvent[];
        assert.equal(
          legacyEventsHidden.some((e) => e.type === "agent_notice"),
          false,
        );

        await legacyMgr.proxyDeleteSession(
          "peer1234",
          "codex:demo",
          peerNodeId,
          {
            confirmBackgroundStop: true,
          },
        );

        assert.equal(
          requestedPaths.some((p) =>
            p.includes("includeSubagentInteractions=1"),
          ),
          false,
          "must not send includeSubagentInteractions=1 to legacy peer",
        );
        assert.equal(
          requestedPaths.some((p) => p.includes("includeNotices=1")),
          false,
          "must not send includeNotices=1 to legacy peer",
        );
        assert.equal(
          requestedPaths.some((p) => p.includes("confirmBackgroundStop=1")),
          false,
          "must not send confirmBackgroundStop=1 to legacy peer",
        );
      } finally {
        await legacyMgr.stop();
      }

      // Case B: modern peer (advertises background_tasks_v1) + remote session SSE stream checks
      peerFeatures = [BACKGROUND_TASKS_V1_FEATURE];
      requestedPaths.length = 0;
      const streamPaths: string[] = [];
      const streamMock = mock.method(
        transport,
        "safePeerSseRequest",
        async (input: transport.PeerSseRequestInput) => {
          streamPaths.push(input.path);
          const emit = (event: string, data: unknown, id?: string) => {
            input.onFrame({
              event,
              data: JSON.stringify(data),
              ...(id ? { id } : {}),
            });
          };
          emit(
            "event",
            { seq: 1, ts: TS, type: "user_message", id: "u1", text: "Hi" },
            "1",
          );
          emit(
            "event",
            {
              seq: 2,
              ts: TS,
              type: "agent_notice",
              id: "n-auto",
              origin: "background_task",
              text: "Done",
              opensTurn: true,
            },
            "2",
          );
          emit("turn_outcome", {
            generation: "gen-1",
            opener: { seq: 1, id: "u1" },
            content: { seq: 1, id: "u1" },
            completion: { outcome: "completed" },
            phase: "confirmed",
          });
          emit("turn_outcome", {
            generation: "gen-1",
            opener: { seq: 2, id: "n-auto" },
            completion: { outcome: "interrupted" },
            phase: "confirmed",
          });
          emit(
            "interaction_request",
            makeInteraction({
              requestId: "child-stream-1",
              sessionId: "codex:demo",
              origin: {
                taskId: "sub-1",
                childSessionId: "codex:child-9",
                label: "Hubble",
              },
            }),
          );
          emit("reset", { sessionId: "codex:demo" });
          // After reset, seq 2 is now a normal user_message — its turn_outcome MUST NOT be suppressed.
          emit(
            "event",
            {
              seq: 2,
              ts: TS,
              type: "user_message",
              id: "n-auto",
              text: "Reused seq after reset",
            },
            "2",
          );
          emit("turn_outcome", {
            generation: "gen-1",
            opener: { seq: 2, id: "n-auto" },
            content: { seq: 2, id: "n-auto" },
            completion: { outcome: "completed" },
            phase: "confirmed",
          });
          emit("replay_complete", { sessionId: "codex:demo", headSeq: 2 });
        },
      );

      const modernMgr = new EndpointManager({
        context: makeCtx(),
        getAuthRequired: () => true,
      });
      modernMgr.resume();
      try {
        await modernMgr.proxyGetSession("peer1234", "codex:demo", false, {
          includeSubagentInteractions: true,
        });
        await modernMgr.proxyGetSessionEventsSnapshot(
          "peer1234",
          "codex:demo",
          0,
          undefined,
          { includeNotices: true },
        );
        await modernMgr.proxyDeleteSession(
          "peer1234",
          "codex:demo",
          peerNodeId,
          {
            confirmBackgroundStop: true,
          },
        );
        assert.equal(
          requestedPaths.some((p) =>
            p.includes("includeSubagentInteractions=1"),
          ),
          true,
          "must send includeSubagentInteractions=1 to modern peer",
        );
        assert.equal(
          requestedPaths.some((p) => p.includes("includeNotices=1")),
          true,
          "must send includeNotices=1 to modern peer",
        );
        assert.equal(
          requestedPaths.some((p) => p.includes("confirmBackgroundStop=1")),
          true,
          "must send confirmBackgroundStop=1 to modern peer",
        );

        // Remote SSE stream with opt-ins rewrites origin.childSessionId and passes notice + outcome.
        const optInPrepared = await modernMgr.prepareRemoteSessionStream(
          "peer1234",
          "codex:demo",
        );
        const optInFrames: Array<{ event: string; data: unknown }> = [];
        await modernMgr.runRemoteSessionStream({
          prepared: optInPrepared,
          remoteSessionId: "codex:demo",
          afterSeq: 0,
          includeNotices: true,
          includeSubagentInteractions: true,
          signal: new AbortController().signal,
          emitFrame: (event, data) => optInFrames.push({ event, data }),
        });
        assert.equal(
          streamPaths[0].includes("includeNotices=1") &&
            streamPaths[0].includes("includeSubagentInteractions=1"),
          true,
        );
        const childReqFrame = optInFrames.find(
          (f) => f.event === "interaction_request",
        );
        assert.ok(childReqFrame);
        assert.equal(
          (childReqFrame.data as PendingInteraction).origin?.childSessionId,
          "ep:peer1234:codex:child-9",
        );
        assert.equal(
          optInFrames.filter((f) => f.event === "turn_outcome").length,
          3,
        );

        // Remote SSE stream WITHOUT opt-ins drops agent_notice, suppresses pre-reset
        // autonomous turn_outcome, drops child interaction, and clears suppression on reset.
        const legacyPrepared = await modernMgr.prepareRemoteSessionStream(
          "peer1234",
          "codex:demo",
        );
        const legacyFrames: Array<{ event: string; data: unknown }> = [];
        await modernMgr.runRemoteSessionStream({
          prepared: legacyPrepared,
          remoteSessionId: "codex:demo",
          afterSeq: 0,
          includeNotices: false,
          includeSubagentInteractions: false,
          signal: new AbortController().signal,
          emitFrame: (event, data) => legacyFrames.push({ event, data }),
        });
        assert.equal(
          legacyFrames.some(
            (f) =>
              f.event === "event" &&
              (f.data as UnifiedEvent).type === "agent_notice",
          ),
          false,
        );
        assert.equal(
          legacyFrames.some((f) => f.event === "interaction_request"),
          false,
        );
        const legacyOutcomes = legacyFrames
          .filter((f) => f.event === "turn_outcome")
          .map((f) => f.data as TurnOutcome);
        assert.equal(legacyOutcomes.length, 2);
        assert.equal(legacyOutcomes[0].opener.id, "u1");
        assert.equal(legacyOutcomes[1].opener.id, "n-auto");
        assert.equal(legacyOutcomes[1].completion.outcome, "completed");
      } finally {
        await modernMgr.stop();
        streamMock.mock.restore();
        jsonMock.mock.restore();
      }
    });

    test("legacy SSE reconnect emits reset and replays replacement events if transcript truncates during resume read", async () => {
      let currentEvents: UnifiedEvent[] = [
        { seq: 1, ts: TS, type: "user_message", id: "u-old", text: "Old" },
        {
          seq: 2,
          ts: TS,
          type: "assistant_text",
          id: "a-old",
          text: "Old reply",
        },
      ];
      const replacementEvents: UnifiedEvent[] = [
        {
          seq: 1,
          ts: TS,
          type: "user_message",
          id: "u-new",
          text: "After reset",
        },
        {
          seq: 2,
          ts: TS,
          type: "assistant_text",
          id: "a-new",
          text: "New reply",
        },
      ];
      let emitSessionEvent:
        ((nativeId: string, ev: { kind: "reset" }) => void) | undefined;
      let getEventsCalls = 0;

      const sess = makeSession({
        id: "codex:reset-demo",
        nativeId: "reset-demo",
      });
      const driver: AgentDriver = {
        id: "codex",
        async probe() {
          return {
            id: "codex",
            displayName: "Codex",
            installed: true,
            storageReadable: true,
            sessionCount: 1,
            capabilities: sess.capabilities,
            warnings: [],
          };
        },
        async listSessions() {
          return [sess];
        },
        async getSession(nativeId) {
          return nativeId === "reset-demo" ? sess : undefined;
        },
        async getEvents(nativeId, afterSeq = 0) {
          if (nativeId !== "reset-demo") {
            return [];
          }
          getEventsCalls++;
          // Simulate a truncation reset firing DURING the legacy resume read!
          if (getEventsCalls === 1) {
            currentEvents = replacementEvents;
            emitSessionEvent?.("reset-demo", { kind: "reset" });
          }
          return currentEvents.filter((e) => e.seq > afterSeq);
        },
        startWatching(_onSession, onEvent) {
          emitSessionEvent = (id, ev) => onEvent(id, ev);
        },
        stopWatching() {
          emitSessionEvent = undefined;
        },
      };

      const hub = new SessionHub([driver], { idleGraceMs: 0 });
      const app = new OpenAPIHono();
      registerPodiumRoutes(app, { hub });
      try {
        const res = await localRequest(
          app,
          "/sessions/codex%3Areset-demo/events?stream=1&afterSeq=2",
        );
        assert.equal(res.status, 200);
        const text = await makeSseText(res);
        assert.equal(text.includes("event: reset"), true);
        assert.equal(text.includes('"u-new"'), true);
        assert.equal(text.includes('"a-new"'), true);
        assert.equal(text.includes('"u-old"'), false);
      } finally {
        hub.dispose();
      }
    });

    test("globalEventsRoute filters child-origin interactions and liveRequestKeys per subscriber opt-in", async () => {
      const fgInteraction = makeInteraction({
        requestId: "fg-glob-1",
        sessionId: "ep:peer1234:codex:demo",
      });
      const childInteraction = makeInteraction({
        requestId: "child-glob-1",
        sessionId: "ep:peer1234:codex:demo",
        origin: {
          taskId: "sub-1",
          childSessionId: "ep:peer1234:codex:child-1",
          label: "Hubble",
        },
      });
      const remoteSession = makeSession({
        id: "ep:peer1234:codex:demo",
        endpointId: "peer1234",
        endpointName: "Workstation",
        pendingInteractions: [fgInteraction, childInteraction],
      });
      const localSession = makeSession({
        id: "codex:local-1",
        nativeId: "local-1",
        pendingInteractions: [
          makeInteraction({
            requestId: "fg-local-1",
            sessionId: "codex:local-1",
          }),
          makeInteraction({
            requestId: "child-local-1",
            sessionId: "codex:local-1",
            origin: { taskId: "sub-local", label: "Explorer" },
          }),
        ],
      });

      let emitLocalDelta: ((d: SessionDelta) => void) | undefined;
      const driver: AgentDriver = {
        id: "codex",
        async probe() {
          return {
            id: "codex",
            displayName: "Codex",
            installed: true,
            storageReadable: true,
            sessionCount: 1,
            capabilities: localSession.capabilities,
            warnings: [],
          };
        },
        async listSessions() {
          return [localSession];
        },
        async getSession() {
          return localSession;
        },
        async getEvents() {
          return [];
        },
        startWatching(onSession) {
          emitLocalDelta = onSession;
        },
        stopWatching() {
          emitLocalDelta = undefined;
        },
      };

      const fakeEndpointManager = {
        multiEndpointEnabled: true,
        subscribeFederatedEvents(
          listener: (frame: { event: string; data: unknown }) => void,
        ) {
          listener({
            event: "endpoint_sessions_sync",
            data: {
              endpointId: "peer1234",
              sessions: [remoteSession],
              liveRequestKeys: [
                "ep:peer1234:codex:demo:fg-glob-1",
                "ep:peer1234:codex:demo:child-glob-1",
              ],
              isCachedReplay: false,
              upstreamActive: true,
            },
          });
          return () => undefined;
        },
        listPublicEndpoints() {
          return [];
        },
      } as unknown as EndpointManager;

      const hub = new SessionHub([driver], { idleGraceMs: 0 });
      const app = new OpenAPIHono();
      registerPodiumRoutes(app, {
        hub,
        endpointManager: fakeEndpointManager,
      });

      const readUntil = async (
        res: Response,
        needle: string,
        maxChunks = 24,
      ): Promise<string> => {
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let out = "";
        for (let i = 0; i < maxChunks; i++) {
          const { value, done } = await reader.read();
          if (value) {
            out += decoder.decode(value, { stream: true });
          }
          if (done || out.includes(needle)) {
            break;
          }
        }
        void reader.cancel().catch(() => undefined);
        return out;
      };

      try {
        const legacyRes = await localRequest(app, "/events");
        const optInRes = await localRequest(
          app,
          "/events?includeSubagentInteractions=1",
        );
        assert.equal(legacyRes.status, 200);
        assert.equal(optInRes.status, 200);

        // Emit a live local session_upsert delta containing both foreground and child interactions.
        setTimeout(() => {
          emitLocalDelta?.({
            type: "session_upsert",
            sessionId: "codex:local-1",
            session: localSession,
          });
        }, 20);

        const [legacyText, optInText] = await Promise.all([
          readUntil(legacyRes, "fg-local-1"),
          readUntil(optInRes, "child-local-1"),
        ]);

        // Legacy subscriber sees foreground requests only (both sync liveRequestKeys & live upsert).
        assert.equal(legacyText.includes("fg-glob-1"), true);
        assert.equal(legacyText.includes("child-glob-1"), false);
        assert.equal(legacyText.includes("fg-local-1"), true);
        assert.equal(legacyText.includes("child-local-1"), false);

        // Opted-in subscriber sees both foreground and child requests.
        assert.equal(optInText.includes("fg-glob-1"), true);
        assert.equal(optInText.includes("child-glob-1"), true);
        assert.equal(optInText.includes("fg-local-1"), true);
        assert.equal(optInText.includes("child-local-1"), true);
      } finally {
        hub.dispose();
      }
    });
  });
});
