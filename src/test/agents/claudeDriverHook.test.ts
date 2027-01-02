import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import {
  ClaudeDriver,
  type ClaudeExternalPermissionHookPayload,
} from "../../agents/drivers/claudeDriver";
import {
  ClaudeStreamClient,
  type ClaudeStreamClientOptions,
  type ClaudeStreamTransport,
} from "../../agents/drivers/claudeStreamClient";
import { SessionHub } from "../../agents/sessionHub";
import {
  AgentControlError,
  type PendingInteraction,
  type SessionDelta,
  type SessionStreamEvent,
} from "../../agents/types";

class StubTransport implements ClaudeStreamTransport {
  readonly pid = 424242;
  closed = false;
  private lineHandler?: (line: string) => void;
  private closeHandler?: (reason?: string) => void;

  send(line: string): void {
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === "control_request") {
      const reqId = String(msg.request_id);
      queueMicrotask(() => {
        if (!this.closed) {
          this.lineHandler?.(
            JSON.stringify({
              type: "control_response",
              response: {
                subtype: "success",
                request_id: reqId,
                response: { pid: this.pid },
              },
            }),
          );
        }
      });
    }
  }

  close(): void {
    this.closed = true;
    this.closeHandler?.("closed");
  }

  onLine(handler: (line: string) => void): void {
    this.lineHandler = handler;
  }

  onClose(handler: (reason?: string) => void): void {
    this.closeHandler = handler;
  }
}

async function writeSessionJsonl(
  claudeHome: string,
  sessionId: string,
  cwd: string,
  lines: Array<Record<string, unknown>>,
): Promise<string> {
  const projDir = path.join(claudeHome, "projects", "-tmp-proj");
  await fs.mkdir(projDir, { recursive: true });
  const filePath = path.join(projDir, `${sessionId}.jsonl`);
  const content =
    lines.map((l) => JSON.stringify({ cwd, sessionId, ...l })).join("\n") +
    "\n";
  await fs.writeFile(filePath, content, "utf8");
  return filePath;
}

async function appendJsonlLines(
  filePath: string,
  lines: Array<Record<string, unknown>>,
): Promise<void> {
  const content = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
  await fs.appendFile(filePath, content, "utf8");
}

function makeBashHookPayload(
  sessionId: string,
  cwd: string,
  command = "rm -rf build",
  extra: Partial<ClaudeExternalPermissionHookPayload> = {},
): ClaudeExternalPermissionHookPayload {
  return {
    session_id: sessionId,
    cwd,
    hook_event_name: "PermissionRequest",
    tool_name: "Bash",
    tool_input: { command, description: "Clean build dir" },
    permission_suggestions: [
      { type: "setMode", mode: "acceptEdits", destination: "session" },
      {
        type: "addRules",
        rules: [{ toolName: "Bash", ruleContent: command }],
        behavior: "allow",
        destination: "userSettings",
      },
    ],
    ...extra,
  };
}

async function waitFor<T>(
  predicate: () => T | undefined | false,
  timeoutMs = 2_000,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = predicate();
    if (val) {
      return val;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

suite("ClaudeDriver external PermissionRequest hooks", () => {
  let tmpDir: string;
  let claudeHome: string;
  let workspaceDir: string;

  setup(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-claude-hook-drv-"));
    claudeHome = path.join(tmpDir, "claude-home");
    workspaceDir = path.join(tmpDir, "workspace");
    await fs.mkdir(path.join(claudeHome, "projects"), { recursive: true });
    await fs.mkdir(workspaceDir, { recursive: true });
  });

  teardown(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("passes through immediately when Away Mode is OFF, managed header is set, ExitPlanMode, or AskUserQuestion has no questions", async () => {
    let awayActive = false;
    const driver = new ClaudeDriver({
      getClaudeHome: () => claudeHome,
      checkCliAvailable: async () => true,
      isAwayModeActive: () => awayActive,
      getHookSecretGeneration: () => 1,
      hookFollowUpPollDelayMs: 0,
    });

    const sid = "sess-passthrough-1";
    await writeSessionJsonl(claudeHome, sid, workspaceDir, [
      {
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-10T00:00:00.000Z",
        message: { role: "user", content: "hi" },
      },
    ]);

    const ac = new AbortController();
    // Away Mode OFF -> null (200 {})
    assert.strictEqual(
      await driver.handleExternalPermissionHook(
        makeBashHookPayload(sid, workspaceDir),
        1,
        ac.signal,
      ),
      null,
    );

    awayActive = true;

    // Cross-window managed header -> null
    assert.strictEqual(
      await driver.handleExternalPermissionHook(
        makeBashHookPayload(sid, workspaceDir, "echo hi", {
          isManagedByAgentMaestro: true,
        }),
        1,
        ac.signal,
      ),
      null,
    );

    // ExitPlanMode -> null (deferred to local review)
    assert.strictEqual(
      await driver.handleExternalPermissionHook(
        {
          session_id: sid,
          cwd: workspaceDir,
          hook_event_name: "PermissionRequest",
          tool_name: "ExitPlanMode",
          tool_input: { plan: "Full multi-step plan" },
        },
        1,
        ac.signal,
      ),
      null,
    );

    // Empty AskUserQuestion -> null
    assert.strictEqual(
      await driver.handleExternalPermissionHook(
        {
          session_id: sid,
          cwd: workspaceDir,
          hook_event_name: "PermissionRequest",
          tool_name: "AskUserQuestion",
          tool_input: { questions: [] },
        },
        1,
        ac.signal,
      ),
      null,
    );

    assert.strictEqual(driver.getPendingInteractions(sid).length, 0);
    driver.dispose();
  });

  test("handles accept, accept_session (session-only + summary), decline, cancel, and AskUserQuestion validation", async () => {
    const driver = new ClaudeDriver({
      getClaudeHome: () => claudeHome,
      checkCliAvailable: async () => true,
      isAwayModeActive: () => true,
      getHookSecretGeneration: () => 5,
      hookFollowUpPollDelayMs: 0,
    });

    const sid = "sess-replies-1";
    await writeSessionJsonl(claudeHome, sid, workspaceDir, [
      {
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-10T00:00:00.000Z",
        message: { role: "user", content: "run commands" },
      },
    ]);

    const deltas: SessionDelta[] = [];
    const streamEvents: SessionStreamEvent[] = [];
    driver.startWatching(
      (d) => deltas.push(d),
      (_id, ev) => streamEvents.push(ev),
    );

    // 1. accept_session: filters out userSettings, attaches sessionScopeSummary, sets attached + busy
    const ac1 = new AbortController();
    const p1 = driver.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "npm test"),
      5,
      ac1.signal,
    );
    const pending1 = await waitFor(() => driver.getPendingInteractions(sid)[0]);
    assert.ok(pending1.requestId.startsWith(`${sid}:hook:`));
    assert.strictEqual(pending1.sessionScopeSummary, "setMode acceptEdits");
    assert.deepStrictEqual(pending1.sessionScopeRules, ["setMode acceptEdits"]);
    assert.deepStrictEqual(pending1.actions, [
      "accept",
      "accept_session",
      "decline",
      "cancel",
    ]);

    const sessionSnap = await driver.getSession(sid);
    assert.strictEqual(sessionSnap?.controlMode, "attached");
    assert.strictEqual(sessionSnap?.lockState, "busy");
    assert.strictEqual(sessionSnap?.capabilities.approveInteraction, true);
    assert.strictEqual(sessionSnap?.capabilities.sendMessage, false);

    // Competing sendMessage is blocked with 409 session_busy even with no PID file!
    await assert.rejects(
      () => driver.sendMessage(sid, { text: "competing" }),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "session_busy",
    );

    await driver.respondInteraction(sid, pending1.requestId, {
      kind: "approval",
      decision: "accept_session",
    });
    const res1 = await p1;
    assert.deepStrictEqual(res1, {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "allow",
          updatedPermissions: [
            { type: "setMode", mode: "acceptEdits", destination: "session" },
          ],
        },
      },
    });

    // 2. accept (without session suggestions -> omits accept_session)
    const p2 = driver.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "ls", {
        permission_suggestions: [],
      }),
      5,
      ac1.signal,
    );
    const pending2 = await waitFor(() => driver.getPendingInteractions(sid)[0]);
    assert.deepStrictEqual(pending2.actions, ["accept", "decline", "cancel"]);
    await assert.rejects(
      () =>
        driver.respondInteraction(sid, pending2.requestId, {
          kind: "approval",
          decision: "accept_session",
        }),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "unsupported",
    );
    await driver.respondInteraction(sid, pending2.requestId, {
      kind: "approval",
      decision: "accept",
    });
    assert.deepStrictEqual(await p2, {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "allow" },
      },
    });

    // 3. decline (interrupt: false) and cancel (interrupt: true)
    const p3 = driver.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "rm foo"),
      5,
      ac1.signal,
    );
    const pending3 = await waitFor(() => driver.getPendingInteractions(sid)[0]);
    await driver.respondInteraction(sid, pending3.requestId, {
      kind: "approval",
      decision: "decline",
    });
    assert.deepStrictEqual(await p3, {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "deny",
          message: "Declined via Agent Maestro Podium",
          interrupt: false,
        },
      },
    });

    const p4 = driver.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "rm bar"),
      5,
      ac1.signal,
    );
    const pending4 = await waitFor(() => driver.getPendingInteractions(sid)[0]);
    await driver.respondInteraction(sid, pending4.requestId, {
      kind: "cancel",
    });
    assert.deepStrictEqual(await p4, {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "deny",
          message: "Cancelled via Agent Maestro Podium",
          interrupt: true,
        },
      },
    });

    // 4. AskUserQuestion: required-answer + single-select cardinality + multi-select join
    const askInput = {
      questions: [
        {
          question: "Framework?",
          header: "Stack",
          options: [
            { label: "React", description: "UI" },
            { label: "Vue", description: "UI" },
          ],
          multiSelect: false,
        },
        {
          question: "Features?",
          header: "Features",
          options: [
            { label: "Auth", description: "Login" },
            { label: "SSE", description: "Live" },
          ],
          multiSelect: true,
        },
      ],
    };
    const p5 = driver.handleExternalPermissionHook(
      {
        session_id: sid,
        cwd: workspaceDir,
        hook_event_name: "PermissionRequest",
        tool_name: "AskUserQuestion",
        tool_input: askInput,
      },
      5,
      ac1.signal,
    );
    const pending5 = await waitFor(() => driver.getPendingInteractions(sid)[0]);
    // Missing second question -> 400 unsupported
    await assert.rejects(
      () =>
        driver.respondInteraction(sid, pending5.requestId, {
          kind: "user_input",
          answers: { "0": ["React"] },
        }),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "unsupported",
    );
    // Single-select given 2 answers -> 400 unsupported
    await assert.rejects(
      () =>
        driver.respondInteraction(sid, pending5.requestId, {
          kind: "user_input",
          answers: { "0": ["React", "Vue"], "1": ["Auth"] },
        }),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "unsupported",
    );
    // Valid reply succeeds
    await driver.respondInteraction(sid, pending5.requestId, {
      kind: "user_input",
      answers: { "0": ["React"], "1": ["Auth", "SSE"] },
    });
    assert.deepStrictEqual(await p5, {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "allow",
          updatedInput: {
            ...askInput,
            answers: {
              "Framework?": "React",
              "Features?": "Auth, SSE",
            },
          },
        },
      },
    });

    // Random requestIds across prompts never collide
    assert.notStrictEqual(pending1.requestId, pending2.requestId);
    assert.ok(deltas.some((d) => d.session?.controlMode === "attached"));
    assert.ok(streamEvents.some((e) => e.kind === "interaction_resolved"));
    driver.dispose();
  });

  test("correlated resolved_elsewhere handles parallel Read+Bash, reversed completions, staggered identical calls, queued user_message, cached unread idle, and truncation rebase", async () => {
    const driver = new ClaudeDriver({
      getClaudeHome: () => claudeHome,
      checkCliAvailable: async () => true,
      isAwayModeActive: () => true,
      getHookSecretGeneration: () => 1,
      fallbackPollMs: 50,
      watchDebounceMs: 25,
      hookFollowUpPollDelayMs: 0,
    });

    const sid = "sess-correlate-1";
    const filePath = await writeSessionJsonl(claudeHome, sid, workspaceDir, [
      {
        type: "user",
        uuid: "turn-1",
        timestamp: "2026-12-10T00:00:00.000Z",
        message: { role: "user", content: "first turn" },
      },
    ]);

    const resolvedOutcomes: Array<{ requestId: string; outcome: string }> = [];
    driver.startWatching(
      () => undefined,
      (_id, ev) => {
        if (ev.kind === "interaction_resolved") {
          resolvedOutcomes.push({
            requestId: ev.resolution.requestId,
            outcome: ev.resolution.outcome,
          });
        }
      },
    );

    // Pre-open cached tail, then write an unread turn_duration (idle) from turn-1
    await driver.getEvents(sid);
    await appendJsonlLines(filePath, [
      {
        type: "system",
        subtype: "turn_duration",
        timestamp: "2026-12-10T00:00:02.000Z",
        durationMs: 1000,
      },
      {
        type: "user",
        uuid: "turn-2",
        timestamp: "2026-12-10T00:00:03.000Z",
        message: { role: "user", content: "second turn" },
      },
    ]);

    // Admit Bash prompt -> cached tail MUST be polled current BEFORE capturing baseline,
    // so turn-1's unread turn_duration does NOT immediately dismiss turn-2's prompt!
    const ac = new AbortController();
    const pBash = driver.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "echo alpha"),
      1,
      ac.signal,
    );
    const bashCard = await waitFor(() => driver.getPendingInteractions(sid)[0]);

    // Append parallel Read (auto-approved) + its tool_result, plus Bash tool_use,
    // plus a queued user_message -> Bash card MUST stay pending!
    await appendJsonlLines(filePath, [
      {
        type: "assistant",
        uuid: "a1",
        timestamp: "2026-12-10T00:00:04.000Z",
        message: {
          id: "m1",
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "call_read_1",
              name: "Read",
              input: { file_path: "a.ts" },
            },
            {
              type: "tool_use",
              id: "call_bash_1",
              name: "Bash",
              input: { command: "echo alpha", description: "Clean build dir" },
            },
          ],
        },
      },
      {
        type: "user",
        uuid: "tr_read",
        timestamp: "2026-12-10T00:00:05.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call_read_1",
              content: "file content",
            },
          ],
        },
      },
      {
        type: "user",
        uuid: "queued_u",
        timestamp: "2026-12-10T00:00:06.000Z",
        message: { role: "user", content: "queued follow-up while waiting" },
      },
    ]);
    await driver.getEvents(sid);
    assert.strictEqual(driver.getPendingInteractions(sid).length, 1);

    // Add a second distinct Bash prompt (echo beta) and complete them in REVERSED order
    const pBeta = driver.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "echo beta"),
      1,
      ac.signal,
    );
    await waitFor(() => driver.getPendingInteractions(sid).length === 2);
    const betaCard = driver
      .getPendingInteractions(sid)
      .find((p) => p.requestId !== bashCard.requestId)!;

    await appendJsonlLines(filePath, [
      {
        type: "assistant",
        uuid: "a2",
        timestamp: "2026-12-10T00:00:07.000Z",
        message: {
          id: "m2",
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "call_bash_2",
              name: "Bash",
              input: { command: "echo beta", description: "Clean build dir" },
            },
          ],
        },
      },
      {
        type: "user",
        uuid: "tr_beta",
        timestamp: "2026-12-10T00:00:08.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call_bash_2",
              content: "beta",
            },
          ],
        },
      },
    ]);
    await driver.getEvents(sid);

    // Only betaCard cleared; bashCard MUST still be pending!
    assert.strictEqual(await pBeta, null);
    assert.deepStrictEqual(
      driver.getPendingInteractions(sid).map((p) => p.requestId),
      [bashCard.requestId],
    );
    assert.ok(
      resolvedOutcomes.some(
        (r) =>
          r.requestId === betaCard.requestId &&
          r.outcome === "resolved_elsewhere",
      ),
    );

    // Truncate file (rewriting with an older historical turn_duration) -> bashCard MUST survive!
    await writeSessionJsonl(claudeHome, sid, workspaceDir, [
      {
        type: "user",
        uuid: "u_old",
        timestamp: "2026-12-10T00:00:00.000Z",
        message: { role: "user", content: "compacted" },
      },
      {
        type: "system",
        subtype: "turn_duration",
        timestamp: "2026-12-10T00:00:01.000Z",
        durationMs: 10,
      },
    ]);
    await driver.getEvents(sid);
    assert.strictEqual(driver.getPendingInteractions(sid).length, 1);

    // Now post-truncation idle clears bashCard
    await appendJsonlLines(filePath, [
      {
        type: "system",
        subtype: "turn_duration",
        timestamp: "2026-12-10T00:00:09.000Z",
        durationMs: 50,
      },
    ]);
    await driver.getEvents(sid);
    assert.strictEqual(await pBash, null);
    assert.strictEqual(driver.getPendingInteractions(sid).length, 0);

    // Staggered identical calls: tentative binding is reconsidered when 2nd arrives,
    // so the 1st tool_result leaves BOTH pending until both resolve.
    const pDup1 = driver.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "echo same"),
      1,
      ac.signal,
    );
    await waitFor(() => driver.getPendingInteractions(sid).length === 1);
    await appendJsonlLines(filePath, [
      {
        type: "assistant",
        uuid: "a_dup1",
        timestamp: "2026-12-10T00:00:10.000Z",
        message: {
          id: "m_dup1",
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "call_same_1",
              name: "Bash",
              input: { command: "echo same", description: "Clean build dir" },
            },
          ],
        },
      },
    ]);
    await driver.getEvents(sid);

    const pDup2 = driver.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "echo same"),
      1,
      ac.signal,
    );
    await waitFor(() => driver.getPendingInteractions(sid).length === 2);

    await appendJsonlLines(filePath, [
      {
        type: "assistant",
        uuid: "a_dup2",
        timestamp: "2026-12-10T00:00:11.000Z",
        message: {
          id: "m_dup2",
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "call_same_2",
              name: "Bash",
              input: { command: "echo same", description: "Clean build dir" },
            },
          ],
        },
      },
      {
        type: "user",
        uuid: "tr_same_1",
        timestamp: "2026-12-10T00:00:12.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call_same_1",
              content: "same1",
            },
          ],
        },
      },
    ]);
    await driver.getEvents(sid);
    // Both cards MUST still be pending after only 1 of 2 identical calls finished!
    assert.strictEqual(driver.getPendingInteractions(sid).length, 2);

    await appendJsonlLines(filePath, [
      {
        type: "user",
        uuid: "tr_same_2",
        timestamp: "2026-12-10T00:00:13.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call_same_2",
              content: "same2",
            },
          ],
        },
      },
    ]);
    await driver.getEvents(sid);
    assert.strictEqual(await pDup1, null);
    assert.strictEqual(await pDup2, null);
    assert.strictEqual(driver.getPendingInteractions(sid).length, 0);

    driver.dispose();
  });

  test("transient brand-new session works across list/get/events/respond, emits first batch on late file creation, and emits session_removed when settling fileless", async () => {
    const driver = new ClaudeDriver({
      getClaudeHome: () => claudeHome,
      checkCliAvailable: async () => true,
      isAwayModeActive: () => true,
      getHookSecretGeneration: () => 1,
      fallbackPollMs: 40,
      watchDebounceMs: 20,
      hookFollowUpPollDelayMs: 0,
    });
    const hub = new SessionHub([driver], { idleGraceMs: 0 });
    driver.setOnPendingInteractionsChanged(() =>
      hub.notifyPendingInteractionsChanged(),
    );

    const deltas: SessionDelta[] = [];
    const offGlobal = hub.subscribeGlobal((d) => deltas.push(d));

    // Case A: Fileless transient session -> reply succeeds before file exists, then emits session_removed
    const sidA = "sess-transient-a";
    const ac = new AbortController();
    const pA = driver.handleExternalPermissionHook(
      makeBashHookPayload(sidA, workspaceDir, "echo transient"),
      1,
      ac.signal,
    );
    const cardA = await waitFor(() => driver.getPendingInteractions(sidA)[0]);
    const listedA = await hub.listSessions();
    assert.ok(listedA.some((s) => s.id === `claude:${sidA}`));
    const eventsBeforeA = await hub.getEvents(`claude:${sidA}`);
    assert.deepStrictEqual(eventsBeforeA, []);

    await hub.respondInteraction(`claude:${sidA}`, cardA.requestId, {
      kind: "approval",
      decision: "accept",
    });
    assert.ok(await pA);
    assert.ok(
      deltas.some(
        (d) => d.type === "session_removed" && d.sessionId === `claude:${sidA}`,
      ),
    );
    assert.strictEqual(await hub.getSession(`claude:${sidA}`), undefined);

    // Case B: Transient session with open viewer SSE receives initial JSONL batch once file appears
    const sidB = "sess-transient-b";
    const pB = driver.handleExternalPermissionHook(
      makeBashHookPayload(sidB, workspaceDir, "echo late"),
      1,
      ac.signal,
    );
    const cardB = await waitFor(() => driver.getPendingInteractions(sidB)[0]);

    const viewerEvents: SessionStreamEvent[] = [];
    const offSession = hub.subscribeSession(`claude:${sidB}`, (ev) =>
      viewerEvents.push(ev),
    );
    assert.ok(offSession);

    // Now write the JSONL file after viewer already subscribed
    await writeSessionJsonl(claudeHome, sidB, workspaceDir, [
      {
        type: "user",
        uuid: "u_late",
        timestamp: "2026-12-10T00:00:00.000Z",
        message: { role: "user", content: "first prompt on disk" },
      },
    ]);

    const firstEvent = await waitFor(() =>
      viewerEvents.find(
        (e) => e.kind === "event" && e.event.type === "user_message",
      ),
    );
    assert.ok(firstEvent);

    // Sidebar list must have exactly ONE row for sidB (merged, not duplicated)
    const listedB = await hub.listSessions();
    assert.strictEqual(
      listedB.filter((s) => s.id === `claude:${sidB}`).length,
      1,
    );

    await hub.respondInteraction(`claude:${sidB}`, cardB.requestId, {
      kind: "approval",
      decision: "accept",
    });
    await pB;

    offSession();
    offGlobal();
    hub.dispose();
  });

  test("secret generation revocation, capacity cap, abort, timeout, and dispose settle cleanly", async () => {
    let secretGen = 1;
    let notifyCount = 0;
    const driver = new ClaudeDriver({
      getClaudeHome: () => claudeHome,
      checkCliAvailable: async () => true,
      isAwayModeActive: () => true,
      getHookSecretGeneration: () => secretGen,
      onPendingInteractionsChanged: () => {
        notifyCount++;
      },
      maxPendingHookInteractions: 2,
      hookHoldTimeoutMs: 120,
      hookFollowUpPollDelayMs: 0,
    });

    const sid = "sess-cap-1";
    await writeSessionJsonl(claudeHome, sid, workspaceDir, [
      {
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-10T00:00:00.000Z",
        message: { role: "user", content: "cap test" },
      },
    ]);

    // Fill capacity (2) -> 3rd immediately passes through with null
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = driver.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "echo 1"),
      1,
      ac1.signal,
    );
    const p2 = driver.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "echo 2"),
      1,
      ac2.signal,
    );
    const p3 = driver.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "echo 3"),
      1,
      new AbortController().signal,
    );
    assert.strictEqual(await p3, null);
    await waitFor(() => driver.getPendingInteractions(sid).length === 2);

    // Abort p1 -> expires cleanly
    ac1.abort();
    assert.strictEqual(await p1, null);
    assert.strictEqual(driver.getPendingInteractions(sid).length, 1);

    // Secret generation bump expires p2
    secretGen = 2;
    driver.releasePendingHookInteractions({ olderThanGeneration: secretGen });
    assert.strictEqual(await p2, null);
    assert.strictEqual(driver.getPendingInteractions(sid).length, 0);

    // Deadline timer expires held hook automatically
    const pTimeout = driver.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "echo timeout"),
      2,
      new AbortController().signal,
    );
    assert.strictEqual(await pTimeout, null);

    // Dispose drains any held hook immediately
    const driver2 = new ClaudeDriver({
      getClaudeHome: () => claudeHome,
      checkCliAvailable: async () => true,
      isAwayModeActive: () => true,
      getHookSecretGeneration: () => 1,
      hookHoldTimeoutMs: 60_000,
      hookFollowUpPollDelayMs: 0,
    });
    const pDispose = driver2.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "echo dispose"),
      1,
      new AbortController().signal,
    );
    await waitFor(() => driver2.getPendingInteractions(sid).length === 1);
    driver2.dispose();
    assert.strictEqual(await pDispose, null);
    assert.ok(notifyCount > 0);
    driver.dispose();
  });

  test("managed runtime deduplicates local hooks and SessionHub keeps watchers alive until final hook settles", async () => {
    const driver = new ClaudeDriver({
      getClaudeHome: () => claudeHome,
      checkCliAvailable: async () => true,
      isAwayModeActive: () => true,
      getHookSecretGeneration: () => 1,
      hookFollowUpPollDelayMs: 0,
      createStreamClient: (opts: ClaudeStreamClientOptions) =>
        new ClaudeStreamClient({ ...opts, transport: new StubTransport() }),
    });
    const hub = new SessionHub([driver], { idleGraceMs: 0 });
    driver.setOnPendingInteractionsChanged(() =>
      hub.notifyPendingInteractionsChanged(),
    );

    const sidManaged = "sess-managed-dedup";
    await writeSessionJsonl(claudeHome, sidManaged, workspaceDir, [
      {
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-10T00:00:00.000Z",
        message: { role: "user", content: "hello" },
      },
    ]);
    await driver.sendMessage(sidManaged, { text: "continue" });

    // Local managed runtime owns `sidManaged` -> HTTP hook passes through immediately
    assert.strictEqual(
      await driver.handleExternalPermissionHook(
        makeBashHookPayload(sidManaged, workspaceDir, "echo dup"),
        1,
        new AbortController().signal,
      ),
      null,
    );

    // Watchers stay alive while a hook is pending even after the last subscriber disconnects
    const sidExt = "sess-ext-watch";
    await writeSessionJsonl(claudeHome, sidExt, workspaceDir, [
      {
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-10T00:00:00.000Z",
        message: { role: "user", content: "ext" },
      },
    ]);
    const off = hub.subscribeGlobal(() => undefined);
    assert.strictEqual(hub.isWatching, true);

    const pExt = driver.handleExternalPermissionHook(
      makeBashHookPayload(sidExt, workspaceDir, "echo keepalive"),
      1,
      new AbortController().signal,
    );
    const card: PendingInteraction = await waitFor(
      () => driver.getPendingInteractions(sidExt)[0],
    );

    // Last subscriber leaves, but idleGraceMs: 0 MUST NOT stop watchers while hook is pending
    off();
    assert.strictEqual(hub.isWatching, true);

    // Once the final hook settles, notifyPendingInteractionsChanged stops watchers
    await hub.respondInteraction(`claude:${sidExt}`, card.requestId, {
      kind: "approval",
      decision: "accept",
    });
    await pExt;
    assert.strictEqual(hub.isWatching, false);
    // Unviewed hook-only tail is also evicted after its final hook settles.
    const activeTails = (
      driver as unknown as { activeTails: Map<string, unknown> }
    ).activeTails;
    assert.strictEqual(activeTails.has(sidExt), false);

    hub.dispose();
  });

  test("stale requestId after driver recreation returns 409 on surviving session and 404 on vanished transient without affecting new prompt", async () => {
    const sid = "sess-restart-replay";
    await writeSessionJsonl(claudeHome, sid, workspaceDir, [
      {
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-10T00:00:00.000Z",
        message: { role: "user", content: "restart test" },
      },
    ]);

    const d1 = new ClaudeDriver({
      getClaudeHome: () => claudeHome,
      checkCliAvailable: async () => true,
      isAwayModeActive: () => true,
      getHookSecretGeneration: () => 1,
      hookFollowUpPollDelayMs: 0,
    });
    const h1 = new SessionHub([d1], { idleGraceMs: 0 });
    const p1 = d1.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "echo first"),
      1,
      new AbortController().signal,
    );
    const oldCard = await waitFor(() => d1.getPendingInteractions(sid)[0]);

    const pTransient = d1.handleExternalPermissionHook(
      makeBashHookPayload("sess-vanished-transient", workspaceDir, "echo gone"),
      1,
      new AbortController().signal,
    );
    const oldTransientCard = await waitFor(
      () => d1.getPendingInteractions("sess-vanished-transient")[0],
    );

    h1.dispose();
    assert.strictEqual(await p1, null);
    assert.strictEqual(await pTransient, null);

    // Fresh hub & driver after restart
    const d2 = new ClaudeDriver({
      getClaudeHome: () => claudeHome,
      checkCliAvailable: async () => true,
      isAwayModeActive: () => true,
      getHookSecretGeneration: () => 1,
      hookFollowUpPollDelayMs: 0,
    });
    const h2 = new SessionHub([d2], { idleGraceMs: 0 });
    const p2 = d2.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "echo second"),
      1,
      new AbortController().signal,
    );
    const newCard = await waitFor(() => d2.getPendingInteractions(sid)[0]);
    assert.notStrictEqual(oldCard.requestId, newCard.requestId);

    // Stale click on surviving session -> 409 interaction_not_found, new prompt stays pending
    await assert.rejects(
      () =>
        h2.respondInteraction(`claude:${sid}`, oldCard.requestId, {
          kind: "approval",
          decision: "accept",
        }),
      (err: unknown) =>
        err instanceof AgentControlError &&
        err.code === "interaction_not_found",
    );
    assert.strictEqual(d2.getPendingInteractions(sid).length, 1);

    // Stale click on vanished transient session -> 404 session_not_found
    await assert.rejects(
      () =>
        h2.respondInteraction(
          "claude:sess-vanished-transient",
          oldTransientCard.requestId,
          { kind: "approval", decision: "accept" },
        ),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "session_not_found",
    );

    await h2.respondInteraction(`claude:${sid}`, newCard.requestId, {
      kind: "approval",
      decision: "accept",
    });
    assert.ok(await p2);
    h2.dispose();
  });

  test("session-level reservation blocks competing sendMessage mid-discovery and allows immediate revocation cancellation", async () => {
    let secretGen = 1;
    const sid = "sess-mid-discovery";
    await writeSessionJsonl(claudeHome, sid, workspaceDir, [
      {
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-10T00:00:00.000Z",
        message: { role: "user", content: "mid discovery" },
      },
    ]);

    const driver = new ClaudeDriver({
      getClaudeHome: () => claudeHome,
      checkCliAvailable: async () => true,
      isAwayModeActive: () => true,
      getHookSecretGeneration: () => secretGen,
      hookFollowUpPollDelayMs: 0,
      createStreamClient: (opts: ClaudeStreamClientOptions) =>
        new ClaudeStreamClient({ ...opts, transport: new StubTransport() }),
    });

    // Delay resolveFilePath so the hook stays inside discovery while we test
    // competing sendMessage and immediate cancellation.
    let releaseDiscovery!: () => void;
    const discoveryStarted = new Promise<void>((resolve) => {
      const origResolve = (
        driver as unknown as {
          resolveFilePath: (id: string) => Promise<string | undefined>;
        }
      ).resolveFilePath.bind(driver);
      (
        driver as unknown as {
          resolveFilePath: (id: string) => Promise<string | undefined>;
        }
      ).resolveFilePath = async (id: string) => {
        if (id === sid) {
          resolve();
          await new Promise<void>((r) => {
            releaseDiscovery = r;
          });
        }
        return origResolve(id);
      };
    });

    const pHook = driver.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "echo slow"),
      1,
      new AbortController().signal,
    );
    await discoveryStarted;

    // Competing sendMessage MUST be rejected with 409 session_busy while hook is mid-discovery
    await assert.rejects(
      () => driver.sendMessage(sid, { text: "race send" }),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "session_busy",
    );

    // Revoking secret mid-discovery settles the outer hook Promise immediately
    // BEFORE discovery even finishes!
    secretGen = 2;
    driver.releasePendingHookInteractions({ olderThanGeneration: secretGen });
    assert.strictEqual(await pHook, null);

    // Let discovery finish — must NOT publish any card afterwards
    releaseDiscovery();
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(driver.getPendingInteractions(sid).length, 0);
    driver.dispose();
  });

  test("staggered identical hooks: approving first in Podium does not falsely resolve second, and follow-up poll + >12-file hook-pinned tail work", async () => {
    const sid = "sess-staggered-dup";
    const jsonlPath = await writeSessionJsonl(claudeHome, sid, workspaceDir, [
      {
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-10T00:00:00.000Z",
        message: { role: "user", content: "run two identical bash calls" },
      },
      {
        type: "assistant",
        uuid: "a1",
        timestamp: "2026-12-10T00:00:01.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "call_dup_1",
              name: "Bash",
              input: { command: "echo hi", description: "Clean build dir" },
            },
          ],
        },
      },
    ]);

    // Also create 15 newer sessions so `sid` falls outside the top-12 recent scan!
    for (let i = 0; i < 15; i++) {
      const otherPath = await writeSessionJsonl(
        claudeHome,
        `sess-newer-${i}`,
        workspaceDir,
        [
          {
            type: "user",
            uuid: `u-${i}`,
            timestamp: "2026-12-10T00:05:00.000Z",
            message: { role: "user", content: `newer ${i}` },
          },
        ],
      );
      const newerTime = new Date(Date.now() + (i + 1) * 1000);
      await fs.utimes(otherPath, newerTime, newerTime);
    }

    const driver = new ClaudeDriver({
      getClaudeHome: () => claudeHome,
      checkCliAvailable: async () => true,
      isAwayModeActive: () => true,
      getHookSecretGeneration: () => 1,
      fallbackPollMs: 40,
      watchDebounceMs: 15,
      hookFollowUpPollDelayMs: 25,
    });
    const hub = new SessionHub([driver], { idleGraceMs: 0 });
    const offGlobal = hub.subscribeGlobal(() => undefined);

    // Hook 1 arrives when `call_dup_1` is already flushed -> binds matchedCallId = call_dup_1
    const p1 = driver.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "echo hi"),
      1,
      new AbortController().signal,
    );
    const card1 = await waitFor(() => driver.getPendingInteractions(sid)[0]);

    // Let follow-up poll bind card1 -> call_dup_1
    await new Promise((r) => setTimeout(r, 60));

    // Hook 2 (identical command) arrives BEFORE `call_dup_2`'s tool_use flushes to JSONL
    const p2 = driver.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "echo hi"),
      1,
      new AbortController().signal,
    );
    await waitFor(() => driver.getPendingInteractions(sid).length === 2);

    // User accepts Card 1 in Podium -> Claude writes tool_result for call_dup_1
    await hub.respondInteraction(`claude:${sid}`, card1.requestId, {
      kind: "approval",
      decision: "accept",
    });
    assert.ok(await p1);

    await appendJsonlLines(jsonlPath, [
      {
        type: "user",
        uuid: "u2",
        timestamp: "2026-12-10T00:00:02.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call_dup_1",
              content: "hi",
            },
          ],
        },
      },
    ]);

    // Wait past several fallback poll cycles: Card 2 MUST remain pending
    // (NOT falsely resolved by Card 1's tool_result even though call_dup_2 hasn't flushed yet!)
    await new Promise((r) => setTimeout(r, 120));
    const remaining = driver.getPendingInteractions(sid);
    assert.strictEqual(remaining.length, 1);

    // Now Claude flushes call_dup_2 AND resolves it locally (on a session outside top-12!)
    await appendJsonlLines(jsonlPath, [
      {
        type: "assistant",
        uuid: "a2",
        timestamp: "2026-12-10T00:00:03.000Z",
        message: {
          id: "m_dup_2",
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "call_dup_2",
              name: "Bash",
              input: { command: "echo hi", description: "Clean build dir" },
            },
          ],
        },
      },
      {
        type: "user",
        uuid: "u3",
        timestamp: "2026-12-10T00:00:04.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call_dup_2",
              content: "hi",
            },
          ],
        },
      },
    ]);

    // Hook-pinned unviewed tail (outside top-12!) polls and auto-resolves Card 2
    assert.strictEqual(await p2, null);
    assert.strictEqual(driver.getPendingInteractions(sid).length, 0);

    offGlobal();
    hub.dispose();
  });

  test("out-of-order approval of parallel identical hooks does not falsely dismiss remaining card", async () => {
    const driver = new ClaudeDriver({
      getClaudeHome: () => claudeHome,
      checkCliAvailable: async () => true,
      isAwayModeActive: () => true,
      getHookSecretGeneration: () => 1,
      hookFollowUpPollDelayMs: 0,
    });
    const hub = new SessionHub([driver], { idleGraceMs: 0 });
    const offGlobal = hub.subscribeGlobal(() => undefined);

    const sidOob = "sess-identical-oob";
    const oobPath = await writeSessionJsonl(claudeHome, sidOob, workspaceDir, [
      {
        type: "user",
        uuid: "u_oob",
        timestamp: "2026-12-10T00:10:00.000Z",
        message: { role: "user", content: "two identical parallel calls" },
      },
      {
        type: "assistant",
        uuid: "a_oob",
        timestamp: "2026-12-10T00:10:01.000Z",
        message: {
          id: "m_oob",
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "call_oob_1",
              name: "Bash",
              input: { command: "echo dup", description: "Clean build dir" },
            },
            {
              type: "tool_use",
              id: "call_oob_2",
              name: "Bash",
              input: { command: "echo dup", description: "Clean build dir" },
            },
          ],
        },
      },
    ]);
    const pOob1 = driver.handleExternalPermissionHook(
      makeBashHookPayload(sidOob, workspaceDir, "echo dup"),
      1,
      new AbortController().signal,
    );
    const pOob2 = driver.handleExternalPermissionHook(
      makeBashHookPayload(sidOob, workspaceDir, "echo dup"),
      1,
      new AbortController().signal,
    );
    await waitFor(() => driver.getPendingInteractions(sidOob).length === 2);
    const [oobCard1, oobCard2] = driver.getPendingInteractions(sidOob);

    // Track which parallel hook promise settles when the 2nd displayed card is approved,
    // because concurrent discovery can promote pOob1 and pOob2 in either order.
    const approved = await (async () => {
      const winner = Promise.race([
        pOob1.then((res) => ({ which: 1 as const, res })),
        pOob2.then((res) => ({ which: 2 as const, res })),
      ]);
      await hub.respondInteraction(`claude:${sidOob}`, oobCard2.requestId, {
        kind: "approval",
        decision: "accept",
      });
      return winner;
    })();
    assert.ok(approved.res);
    const remainingHook = approved.which === 1 ? pOob2 : pOob1;

    await appendJsonlLines(oobPath, [
      {
        type: "user",
        uuid: "tr_oob_2",
        timestamp: "2026-12-10T00:10:02.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call_oob_2",
              content: "dup2",
            },
          ],
        },
      },
    ]);
    await driver.getEvents(sidOob);

    // Card 1 MUST still be pending while call_oob_1 has no tool_result!
    assert.deepStrictEqual(
      driver.getPendingInteractions(sidOob).map((c) => c.requestId),
      [oobCard1.requestId],
    );

    // Once call_oob_1 also completes locally, Card 1 auto-clears
    await appendJsonlLines(oobPath, [
      {
        type: "user",
        uuid: "tr_oob_1",
        timestamp: "2026-12-10T00:10:03.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call_oob_1",
              content: "dup1",
            },
          ],
        },
      },
    ]);
    await driver.getEvents(sidOob);
    assert.strictEqual(await remainingHook, null);
    assert.strictEqual(driver.getPendingInteractions(sidOob).length, 0);

    // Mid-discovery sibling settlement: Hook A is approved while identical Hook B
    // is still inside async discovery -> Hook B MUST inherit settledSiblingCount=1
    // so Hook A's tool_result does not falsely dismiss Hook B before B's tool_use flushes.
    const sidMid = "sess-identical-mid-discovery";
    const midPath = await writeSessionJsonl(claudeHome, sidMid, workspaceDir, [
      {
        type: "user",
        uuid: "u_mid",
        timestamp: "2026-12-10T00:11:00.000Z",
        message: { role: "user", content: "mid-discovery sibling" },
      },
      {
        type: "assistant",
        uuid: "a_mid",
        timestamp: "2026-12-10T00:11:01.000Z",
        message: {
          id: "m_mid",
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "call_mid_1",
              name: "Bash",
              input: { command: "echo mid", description: "Clean build dir" },
            },
          ],
        },
      },
    ]);
    const pMid1 = driver.handleExternalPermissionHook(
      makeBashHookPayload(sidMid, workspaceDir, "echo mid"),
      1,
      new AbortController().signal,
    );
    const midCard1 = await waitFor(
      () => driver.getPendingInteractions(sidMid)[0],
    );

    // Pause Hook B inside discovery while approving Hook A
    let releaseMidDiscovery!: () => void;
    const origResolve = (
      driver as unknown as {
        resolveFilePath: (id: string) => Promise<string | undefined>;
      }
    ).resolveFilePath.bind(driver);
    const midDiscoveryStarted = new Promise<void>((resolve) => {
      (
        driver as unknown as {
          resolveFilePath: (id: string) => Promise<string | undefined>;
        }
      ).resolveFilePath = async (id: string) => {
        if (id === sidMid) {
          (
            driver as unknown as {
              resolveFilePath: (id: string) => Promise<string | undefined>;
            }
          ).resolveFilePath = origResolve;
          resolve();
          await new Promise<void>((r) => {
            releaseMidDiscovery = r;
          });
        }
        return origResolve(id);
      };
    });

    const pMid2 = driver.handleExternalPermissionHook(
      makeBashHookPayload(sidMid, workspaceDir, "echo mid"),
      1,
      new AbortController().signal,
    );
    await midDiscoveryStarted;

    // Approve Hook A while Hook B is still mid-discovery
    await hub.respondInteraction(`claude:${sidMid}`, midCard1.requestId, {
      kind: "approval",
      decision: "accept",
    });
    assert.ok(await pMid1);

    // Let Hook B finish discovery and promote to pendingInteractions
    releaseMidDiscovery();
    const midCard2 = await waitFor(
      () => driver.getPendingInteractions(sidMid)[0],
    );

    // Now Hook A's tool_result arrives before Hook B's tool_use flushes:
    // Hook B MUST remain pending!
    await appendJsonlLines(midPath, [
      {
        type: "user",
        uuid: "tr_mid_1",
        timestamp: "2026-12-10T00:11:02.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call_mid_1",
              content: "mid1",
            },
          ],
        },
      },
    ]);
    await driver.getEvents(sidMid);
    assert.deepStrictEqual(
      driver.getPendingInteractions(sidMid).map((c) => c.requestId),
      [midCard2.requestId],
    );

    // Cleanly settle Hook B
    await hub.respondInteraction(`claude:${sidMid}`, midCard2.requestId, {
      kind: "approval",
      decision: "accept",
    });
    assert.ok(await pMid2);

    offGlobal();
    hub.dispose();
  });

  test("rejects traversal/mismatched transcript_path, deduplicates during spawningRuntimes, and evicts tail on post-await TOCTOU abort", async () => {
    const sid = "sess-toctou-tail";
    await writeSessionJsonl(claudeHome, sid, workspaceDir, [
      {
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-10T00:00:00.000Z",
        message: { role: "user", content: "toctou" },
      },
    ]);

    // Outside file pretending to be transcript_path
    const outsideFile = path.join(tmpDir, `${sid}.jsonl`);
    await fs.writeFile(outsideFile, '{"type":"user"}\n', "utf8");

    let awayActive = true;
    const driver = new ClaudeDriver({
      getClaudeHome: () => claudeHome,
      checkCliAvailable: async () => true,
      isAwayModeActive: () => awayActive,
      getHookSecretGeneration: () => 1,
      hookFollowUpPollDelayMs: 0,
    });

    // 1. Traversal transcript_path for nonexistent session must not be cached in idToPath
    const ghostId = "sess-ghost-traversal";
    const ghostOutside = path.join(tmpDir, `${ghostId}.jsonl`);
    await fs.writeFile(ghostOutside, '{"type":"user"}\n', "utf8");
    const acGhost = new AbortController();
    const pGhost = driver.handleExternalPermissionHook(
      {
        ...makeBashHookPayload(ghostId, workspaceDir, "echo ghost"),
        transcript_path: ghostOutside,
      },
      1,
      acGhost.signal,
    );
    await waitFor(() => driver.getPendingInteractions(ghostId).length === 1);
    const idToPath = (driver as unknown as { idToPath: Map<string, string> })
      .idToPath;
    assert.strictEqual(idToPath.has(ghostId), false);
    acGhost.abort();
    assert.strictEqual(await pGhost, null);

    // 2. spawningRuntimes dedup passes hook through immediately
    const spawningRuntimes = (
      driver as unknown as { spawningRuntimes: Set<string> }
    ).spawningRuntimes;
    spawningRuntimes.add(sid);
    assert.strictEqual(
      await driver.handleExternalPermissionHook(
        makeBashHookPayload(sid, workspaceDir, "echo spawn"),
        1,
        new AbortController().signal,
      ),
      null,
    );
    spawningRuntimes.delete(sid);

    // 3. Post-await TOCTOU: Away Mode turns OFF right after ensureActiveTail
    // opens a brand-new unviewed tail -> hook passes through AND tail is evicted.
    const origEnsure = (
      driver as unknown as {
        ensureActiveTail: (id: string) => Promise<unknown>;
      }
    ).ensureActiveTail.bind(driver);
    (
      driver as unknown as {
        ensureActiveTail: (id: string) => Promise<unknown>;
      }
    ).ensureActiveTail = async (id: string) => {
      const res = await origEnsure(id);
      if (id === sid) {
        awayActive = false;
      }
      return res;
    };

    const pToctou = driver.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "echo toctou"),
      1,
      new AbortController().signal,
    );
    assert.strictEqual(await pToctou, null);
    const activeTails = (
      driver as unknown as { activeTails: Map<string, unknown> }
    ).activeTails;
    assert.strictEqual(activeTails.has(sid), false);
    driver.dispose();
  });

  test("preserves full sessionScopeRules when sessionScopeSummary truncates at 140 chars", async () => {
    const sid = "77777777-7777-4777-8777-777777777777";
    await writeSessionJsonl(claudeHome, sid, workspaceDir, [
      {
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-10T00:00:00.000Z",
        message: { role: "user", content: "run checks" },
      },
    ]);

    const driver = new ClaudeDriver({
      getClaudeHome: () => claudeHome,
      checkCliAvailable: async () => true,
      isAwayModeActive: () => true,
      getHookSecretGeneration: () => 5,
      hookFollowUpPollDelayMs: 0,
    });
    const ac = new AbortController();
    const pendingPromise = driver.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "pnpm test", {
        permission_suggestions: [
          {
            type: "addRules",
            destination: "session",
            rules: [
              {
                toolName: "Bash",
                ruleContent: "pnpm run test --filter=@agent-maestro/core:*",
              },
              {
                toolName: "Bash",
                ruleContent: "git status --porcelain --untracked-files=all",
              },
              {
                toolName: "Edit",
                ruleContent:
                  "/workspace/packages/extremely-long-module-name/**",
              },
            ],
          },
          {
            type: "addDirectories",
            destination: "session",
            directories: ["/workspace/shared/extra-tooling"],
          },
        ],
      }),
      5,
      ac.signal,
    );

    const pending = await waitFor(() => driver.getPendingInteractions(sid)[0]);
    assert.ok(pending.sessionScopeSummary?.endsWith("…"));
    assert.strictEqual(pending.sessionScopeSummary?.length, 140);
    assert.deepStrictEqual(pending.sessionScopeRules, [
      "allow Bash(pnpm run test --filter=@agent-maestro/core:*)",
      "allow Bash(git status --porcelain --untracked-files=all)",
      "allow Edit(/workspace/packages/extremely-long-module-name/**)",
      "allow dir /workspace/shared/extra-tooling",
    ]);

    await driver.respondInteraction(sid, pending.requestId, {
      kind: "approval",
      decision: "decline",
    });
    await pendingPromise;
    driver.dispose();
  });

  test("accurately formats replaceRules(deny), removeRules, removeDirectories, and unknown updates in sessionScopeRules", async () => {
    const sid = "88888888-8888-4888-8888-888888888888";
    await writeSessionJsonl(claudeHome, sid, workspaceDir, [
      {
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-10T00:00:00.000Z",
        message: { role: "user", content: "check rules" },
      },
    ]);

    const driver = new ClaudeDriver({
      getClaudeHome: () => claudeHome,
      checkCliAvailable: async () => true,
      isAwayModeActive: () => true,
      getHookSecretGeneration: () => 5,
      hookFollowUpPollDelayMs: 0,
    });
    const ac = new AbortController();
    const pendingPromise = driver.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "cat notes.txt", {
        permission_suggestions: [
          {
            type: "replaceRules",
            behavior: "deny",
            destination: "session",
            rules: [{ toolName: "Read", ruleContent: "notes/**" }],
          },
          {
            type: "removeRules",
            behavior: "allow",
            destination: "session",
            rules: [{ toolName: "Bash", ruleContent: "rm *" }],
          },
          {
            type: "removeDirectories",
            destination: "session",
            directories: ["/tmp/scratch"],
          },
          {
            type: "customUpdate",
            destination: "session",
            scope: "strict",
          },
        ],
      }),
      5,
      ac.signal,
    );

    const pending = await waitFor(() => driver.getPendingInteractions(sid)[0]);
    assert.deepStrictEqual(pending.sessionScopeRules, [
      "replace with deny Read(notes/**)",
      "remove allow Bash(rm *)",
      "remove dir /tmp/scratch",
      'customUpdate {"scope":"strict"}',
    ]);

    await driver.respondInteraction(sid, pending.requestId, {
      kind: "approval",
      decision: "decline",
    });
    await pendingPromise;
    driver.dispose();
  });

  test("passes through Away Mode permission hooks for programmatic (sdk-cli / exec), fileless registry, and late-flushed sessions without holding", async () => {
    const sidSdkCli = "99999999-9999-4999-8999-999999999999";
    await writeSessionJsonl(claudeHome, sidSdkCli, workspaceDir, [
      {
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-10T00:00:00.000Z",
        entrypoint: "sdk-cli",
        message: { role: "user", content: "automated check" },
      },
    ]);
    const sidExec = "99999999-9999-4999-8999-999999999998";
    await writeSessionJsonl(claudeHome, sidExec, workspaceDir, [
      {
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-10T00:00:00.000Z",
        entrypoint: "exec",
        message: { role: "user", content: "exec check" },
      },
    ]);
    // Fileless session whose `<claudeHome>/sessions/<pid>.json` declares `entrypoint: "sdk-cli"`
    const sidFilelessRegistry = "99999999-9999-4999-8999-999999999997";
    // Empty/unclassified JSONL transcript (no entrypoint in JSONL yet) paired with
    // a live registry entry declaring `entrypoint: "sdk-cli"` must still pass through.
    const sidEmptyJsonlRegistry = "99999999-9999-4999-8999-999999999995";
    await writeSessionJsonl(claudeHome, sidEmptyJsonlRegistry, workspaceDir, [
      {
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-10T00:00:00.000Z",
        message: { role: "user", content: "missing entrypoint in transcript" },
      },
    ]);
    // Oversized / failed-read transcript (`JsonlTailLimitError` via `maxUnreadBytes`)
    // WITHOUT a registry entry must still fall back to bounded metadata scan (`indexFileMetadata`).
    const sidOversizedHeader = "99999999-9999-4999-8999-999999999994";
    await writeSessionJsonl(claudeHome, sidOversizedHeader, workspaceDir, [
      {
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-10T00:00:00.000Z",
        entrypoint: "sdk-cli",
        message: { role: "user", content: "x".repeat(2048) },
      },
    ]);

    await fs.mkdir(path.join(claudeHome, "sessions"), { recursive: true });
    for (const [idx, sid] of [
      sidFilelessRegistry,
      sidEmptyJsonlRegistry,
    ].entries()) {
      await fs.writeFile(
        path.join(claudeHome, "sessions", `${process.pid + idx}.json`),
        JSON.stringify({
          pid: process.pid + idx,
          sessionId: sid,
          cwd: workspaceDir,
          startedAt: Date.now(),
          entrypoint: "sdk-cli",
        }),
        "utf8",
      );
    }

    const driver = new ClaudeDriver({
      getClaudeHome: () => claudeHome,
      checkCliAvailable: async () => true,
      isAwayModeActive: () => true,
      getHookSecretGeneration: () => 5,
      hookFollowUpPollDelayMs: 40,
      tailerOptions: { maxUnreadBytes: 512 },
      isPidAlive: (pid) => pid >= process.pid && pid <= process.pid + 2,
    });

    for (const sid of [
      sidSdkCli,
      sidExec,
      sidFilelessRegistry,
      sidEmptyJsonlRegistry,
      sidOversizedHeader,
    ]) {
      const decision = await driver.handleExternalPermissionHook(
        makeBashHookPayload(sid, workspaceDir, "echo automated"),
        5,
        new AbortController().signal,
      );
      assert.strictEqual(decision, null);
      assert.strictEqual(driver.getPendingInteractions(sid).length, 0);
      const activeTails = (
        driver as unknown as { activeTails: Map<string, unknown> }
      ).activeTails;
      assert.strictEqual(activeTails.has(sid), false);
    }

    // Owner-registry `entrypoint: "sdk-cli"` on an unclassified transcript must
    // propagate into public session rows and stay retained after the owner exits.
    const emptyJsonlRow = await driver.getSession(sidEmptyJsonlRegistry);
    assert.strictEqual(emptyJsonlRow?.source, "sdk");
    await fs.unlink(
      path.join(claudeHome, "sessions", `${process.pid + 1}.json`),
    );
    const emptyJsonlAfterExit = await driver.getSession(sidEmptyJsonlRegistry);
    assert.strictEqual(emptyJsonlAfterExit?.source, "sdk");

    // Pre-cached unclassified transcript (`cli`) that later flushes `entrypoint: "sdk-cli"`
    // and grows past `maxUnreadBytes` must still re-index via `indexFileMetadata()` and pass through.
    const sidCachedThenOversized = "99999999-9999-4999-8999-999999999993";
    const cachedOversizedPath = await writeSessionJsonl(
      claudeHome,
      sidCachedThenOversized,
      workspaceDir,
      [
        {
          type: "user",
          uuid: "u0",
          timestamp: "2026-12-10T00:00:00.000Z",
          message: { role: "user", content: "initial unclassified line" },
        },
      ],
    );
    const cachedInitial = await driver.getSession(sidCachedThenOversized);
    assert.strictEqual(cachedInitial?.source, "cli");
    await appendJsonlLines(cachedOversizedPath, [
      {
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-10T00:00:01.000Z",
        entrypoint: "sdk-cli",
        message: { role: "user", content: "y".repeat(2048) },
      },
    ]);
    const cachedOversizedDecision = await driver.handleExternalPermissionHook(
      makeBashHookPayload(
        sidCachedThenOversized,
        workspaceDir,
        "echo cached-oversized",
      ),
      5,
      new AbortController().signal,
    );
    assert.strictEqual(cachedOversizedDecision, null);
    assert.strictEqual(
      driver.getPendingInteractions(sidCachedThenOversized).length,
      0,
    );

    // Late-file discovery: hook arrives before JSONL or registry exists, then
    // transcript flushes with `entrypoint: "sdk-cli"`; follow-up poll must
    // immediately release the held hook with `null` instead of stalling 290s.
    const sidLateFile = "99999999-9999-4999-8999-999999999996";
    const latePromise = driver.handleExternalPermissionHook(
      makeBashHookPayload(sidLateFile, workspaceDir, "echo late-sdk"),
      5,
      new AbortController().signal,
    );
    await waitFor(
      () => driver.getPendingInteractions(sidLateFile).length === 1,
    );
    await writeSessionJsonl(claudeHome, sidLateFile, workspaceDir, [
      {
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-10T00:00:00.000Z",
        entrypoint: "sdk-cli",
        message: { role: "user", content: "late flush" },
      },
    ]);
    // Trigger a follow-up poll (deterministic even if initial 40ms timer fired before write)
    await (
      driver as unknown as { pollHookSessionNow: (id: string) => Promise<void> }
    ).pollHookSessionNow(sidLateFile);
    assert.strictEqual(await latePromise, null);
    assert.strictEqual(driver.getPendingInteractions(sidLateFile).length, 0);

    // Late owner-registry discovery (transcript still absent): follow-up poll
    // must recheck `<claudeHome>/sessions/*.json` and release the held hook.
    const sidLateRegistry = "99999999-9999-4999-8999-999999999992";
    const lateRegistryPromise = driver.handleExternalPermissionHook(
      makeBashHookPayload(sidLateRegistry, workspaceDir, "echo late-registry"),
      5,
      new AbortController().signal,
    );
    await waitFor(
      () => driver.getPendingInteractions(sidLateRegistry).length === 1,
    );
    await fs.writeFile(
      path.join(claudeHome, "sessions", `${process.pid + 2}.json`),
      JSON.stringify({
        pid: process.pid + 2,
        sessionId: sidLateRegistry,
        cwd: workspaceDir,
        startedAt: Date.now(),
        entrypoint: "sdk-cli",
      }),
      "utf8",
    );
    await (
      driver as unknown as { pollHookSessionNow: (id: string) => Promise<void> }
    ).pollHookSessionNow(sidLateRegistry);
    assert.strictEqual(await lateRegistryPromise, null);
    assert.strictEqual(
      driver.getPendingInteractions(sidLateRegistry).length,
      0,
    );
    driver.dispose();
  });

  test("keeps discovered session running briefly after settling an external hook held >2m after last JSONL write", async () => {
    const sid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const filePath = await writeSessionJsonl(claudeHome, sid, workspaceDir, [
      {
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-10T00:00:00.000Z",
        message: { role: "user", content: "long prompt wait" },
      },
    ]);
    // Set transcript mtime 5 minutes in the past (past RUNNING_RECENCY_MS = 2m).
    const oldMs = Date.now() - 5 * 60 * 1000;
    await fs.utimes(filePath, oldMs / 1000, oldMs / 1000);
    await fs.mkdir(path.join(claudeHome, "sessions"), { recursive: true });
    await fs.writeFile(
      path.join(claudeHome, "sessions", `${process.pid}.json`),
      JSON.stringify({
        pid: process.pid,
        sessionId: sid,
        cwd: workspaceDir,
        startedAt: oldMs,
      }),
      "utf8",
    );

    const emitted: SessionDelta[] = [];
    const driver = new ClaudeDriver({
      getClaudeHome: () => claudeHome,
      checkCliAvailable: async () => true,
      isAwayModeActive: () => true,
      getHookSecretGeneration: () => 5,
      hookFollowUpPollDelayMs: 0,
      isPidAlive: (pid) => pid === process.pid,
    });
    driver.startWatching(
      (delta) => emitted.push(delta),
      () => undefined,
    );

    const hookPromise = driver.handleExternalPermissionHook(
      makeBashHookPayload(sid, workspaceDir, "echo slow-approve"),
      5,
      new AbortController().signal,
    );
    const pending = await waitFor(() => driver.getPendingInteractions(sid)[0]);
    await waitFor(() =>
      emitted.some(
        (d) =>
          d.type === "session_upsert" &&
          d.sessionId === `claude:${sid}` &&
          d.session?.status === "waiting_approval",
      ),
    );
    emitted.length = 0;

    await driver.respondInteraction(sid, pending.requestId, {
      kind: "approval",
      decision: "accept",
    });
    assert.ok((await hookPromise) !== null);

    // Wait for the post-settle session upsert; status must transition directly to
    // `running` (never flashing `idle` and risking a false Reply finished alert).
    const afterSettle = await waitFor(() => {
      const upserts = emitted.filter(
        (d) =>
          d.type === "session_upsert" &&
          d.sessionId === `claude:${sid}` &&
          d.session !== undefined &&
          (d.session.pendingInteractions?.length ?? 0) === 0,
      );
      return upserts.at(-1)?.session;
    });
    assert.strictEqual(afterSettle.status, "running");
    assert.strictEqual(
      emitted.some(
        (d) =>
          d.type === "session_upsert" &&
          d.sessionId === `claude:${sid}` &&
          d.session?.status === "idle",
      ),
      false,
    );

    // Once the turn genuinely finishes on disk (`turn_duration`), status must
    // still transition to `idle` immediately without waiting for recency expiry.
    await appendJsonlLines(filePath, [
      {
        cwd: workspaceDir,
        sessionId: sid,
        type: "system",
        subtype: "turn_duration",
        durationMs: 1200,
        timestamp: new Date().toISOString(),
      },
    ]);
    const idleAfterTurn = await waitFor(
      () =>
        emitted.find(
          (d) =>
            d.type === "session_upsert" &&
            d.sessionId === `claude:${sid}` &&
            d.session?.status === "idle",
        )?.session,
    );
    assert.strictEqual(idleAfterTurn.status, "idle");

    // Answering an AskUserQuestion hook held >2m after the assistant flushed
    // `AskUserQuestion` to JSONL must transition cleanly to `running` without
    // re-exposing the already-answered transcript `observedRequestId`.
    const sidQ = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const qFilePath = await writeSessionJsonl(claudeHome, sidQ, workspaceDir, [
      {
        type: "user",
        uuid: "u1",
        timestamp: "2026-12-10T00:00:00.000Z",
        message: { role: "user", content: "ask me a question" },
      },
      {
        type: "assistant",
        uuid: "a1",
        timestamp: "2026-12-10T00:00:01.000Z",
        message: {
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "toolu_ask_1",
              name: "AskUserQuestion",
              input: {
                questions: [
                  {
                    question: "Pick a target?",
                    header: "Target",
                    options: [
                      { label: "Staging", description: "Deploy to staging" },
                      { label: "Prod", description: "Deploy to prod" },
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
    ]);
    await fs.utimes(qFilePath, oldMs / 1000, oldMs / 1000);
    await fs.writeFile(
      path.join(claudeHome, "sessions", `${process.pid + 1}.json`),
      JSON.stringify({
        pid: process.pid + 1,
        sessionId: sidQ,
        cwd: workspaceDir,
        startedAt: oldMs,
      }),
      "utf8",
    );
    const driverQ = new ClaudeDriver({
      getClaudeHome: () => claudeHome,
      checkCliAvailable: async () => true,
      isAwayModeActive: () => true,
      getHookSecretGeneration: () => 5,
      hookFollowUpPollDelayMs: 0,
      isPidAlive: (pid) => pid === process.pid + 1,
    });
    const emittedQ: SessionDelta[] = [];
    driverQ.startWatching(
      (delta) => emittedQ.push(delta),
      () => undefined,
    );
    const qHookPromise = driverQ.handleExternalPermissionHook(
      {
        session_id: sidQ,
        cwd: workspaceDir,
        hook_event_name: "PermissionRequest",
        tool_name: "AskUserQuestion",
        tool_input: {
          questions: [
            {
              question: "Pick a target?",
              header: "Target",
              options: [
                { label: "Staging", description: "Deploy to staging" },
                { label: "Prod", description: "Deploy to prod" },
              ],
            },
          ],
        },
      },
      5,
      new AbortController().signal,
    );
    const qPending = await waitFor(
      () => driverQ.getPendingInteractions(sidQ)[0],
    );
    await waitFor(() =>
      emittedQ.some(
        (d) =>
          d.type === "session_upsert" &&
          d.sessionId === `claude:${sidQ}` &&
          d.session?.status === "waiting_question",
      ),
    );
    // Bind `matchedCallId` before answering so the exact-callId suppression path is exercised.
    await (
      driverQ as unknown as {
        pollHookSessionNow: (id: string) => Promise<void>;
      }
    ).pollHookSessionNow(sidQ);
    emittedQ.length = 0;

    await driverQ.respondInteraction(sidQ, qPending.requestId, {
      kind: "user_input",
      answers: { [qPending.questions![0].id]: ["Staging"] },
    });
    assert.ok((await qHookPromise) !== null);

    const afterAnswer = await waitFor(() => {
      const upserts = emittedQ.filter(
        (d) =>
          d.type === "session_upsert" &&
          d.sessionId === `claude:${sidQ}` &&
          d.session !== undefined &&
          (d.session.pendingInteractions?.length ?? 0) === 0,
      );
      return upserts.at(-1)?.session;
    });
    assert.strictEqual(afterAnswer.status, "running");
    assert.strictEqual(afterAnswer.observedRequestId, undefined);

    // A passive attachment write before `tool_result` advances mtime but must NOT
    // re-expose the already-answered `toolu_ask_1`.
    emittedQ.length = 0;
    await appendJsonlLines(qFilePath, [
      {
        cwd: workspaceDir,
        sessionId: sidQ,
        type: "attachment",
        attachment: { type: "memory" },
        timestamp: new Date().toISOString(),
      },
    ]);
    await driverQ.getSession(sidQ);
    const refreshedAfterAttachment = await driverQ.getSession(sidQ);
    assert.strictEqual(refreshedAfterAttachment?.status, "running");
    assert.strictEqual(refreshedAfterAttachment?.observedRequestId, undefined);

    // A genuinely new `AskUserQuestion` callId MUST still surface immediately.
    await appendJsonlLines(qFilePath, [
      {
        cwd: workspaceDir,
        sessionId: sidQ,
        type: "assistant",
        uuid: "a2",
        timestamp: new Date().toISOString(),
        message: {
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "toolu_ask_2",
              name: "AskUserQuestion",
              input: {
                questions: [
                  {
                    question: "Confirm rollout?",
                    header: "Confirm",
                    options: [
                      { label: "Yes", description: "Proceed" },
                      { label: "No", description: "Abort" },
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
    ]);
    const nextQuestion = await waitFor(
      () =>
        emittedQ.find(
          (d) =>
            d.type === "session_upsert" &&
            d.sessionId === `claude:${sidQ}` &&
            d.session?.observedRequestId === "toolu_ask_2",
        )?.session,
    );
    assert.strictEqual(nextQuestion.status, "waiting_question");
    assert.strictEqual(nextQuestion.observedRequestId, "toolu_ask_2");

    // Unbound AskUserQuestion answered BEFORE its `tool_use` flushes to JSONL:
    // the suppression record must survive the initial post-settle upsert (where
    // `observedRequestId` is still undefined), bind to the late-flushed callId,
    // keep it suppressed, and still surface a subsequent new question callId.
    const sidLateQ = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const lateQFilePath = await writeSessionJsonl(
      claudeHome,
      sidLateQ,
      workspaceDir,
      [
        {
          type: "user",
          uuid: "u1",
          timestamp: "2026-12-10T00:00:00.000Z",
          message: { role: "user", content: "late ask question" },
        },
      ],
    );
    await fs.utimes(lateQFilePath, oldMs / 1000, oldMs / 1000);
    await fs.writeFile(
      path.join(claudeHome, "sessions", `${process.pid + 2}.json`),
      JSON.stringify({
        pid: process.pid + 2,
        sessionId: sidLateQ,
        cwd: workspaceDir,
        startedAt: oldMs,
      }),
      "utf8",
    );
    const driverLateQ = new ClaudeDriver({
      getClaudeHome: () => claudeHome,
      checkCliAvailable: async () => true,
      isAwayModeActive: () => true,
      getHookSecretGeneration: () => 5,
      hookFollowUpPollDelayMs: 0,
      isPidAlive: (pid) => pid === process.pid + 2,
    });
    const emittedLateQ: SessionDelta[] = [];
    driverLateQ.startWatching(
      (delta) => emittedLateQ.push(delta),
      () => undefined,
    );
    const lateQHookPromise = driverLateQ.handleExternalPermissionHook(
      {
        session_id: sidLateQ,
        cwd: workspaceDir,
        hook_event_name: "PermissionRequest",
        tool_name: "AskUserQuestion",
        tool_input: {
          questions: [
            {
              question: "Pick env?",
              header: "Env",
              options: [
                { label: "Dev", description: "Dev env" },
                { label: "Prod", description: "Prod env" },
              ],
            },
          ],
        },
      },
      5,
      new AbortController().signal,
    );
    const lateQPending = await waitFor(
      () => driverLateQ.getPendingInteractions(sidLateQ)[0],
    );
    await waitFor(() =>
      emittedLateQ.some(
        (d) =>
          d.type === "session_upsert" &&
          d.sessionId === `claude:${sidLateQ}` &&
          d.session?.status === "waiting_question",
      ),
    );
    emittedLateQ.length = 0;

    // Answer BEFORE the `AskUserQuestion` `tool_use` flushes to disk (`matchedCallId` is undefined).
    await driverLateQ.respondInteraction(sidLateQ, lateQPending.requestId, {
      kind: "user_input",
      answers: { [lateQPending.questions![0].id]: ["Dev"] },
    });
    assert.ok((await lateQHookPromise) !== null);
    const afterUnboundAnswer = await waitFor(() => {
      const upserts = emittedLateQ.filter(
        (d) =>
          d.type === "session_upsert" &&
          d.sessionId === `claude:${sidLateQ}` &&
          d.session !== undefined &&
          (d.session.pendingInteractions?.length ?? 0) === 0,
      );
      return upserts.at(-1)?.session;
    });
    assert.strictEqual(afterUnboundAnswer.status, "running");

    // Now the answered `AskUserQuestion` `tool_use` flushes late to JSONL:
    // suppression must bind to `toolu_late_1` and keep status `running` (no duplicate question).
    await appendJsonlLines(lateQFilePath, [
      {
        cwd: workspaceDir,
        sessionId: sidLateQ,
        type: "assistant",
        uuid: "a1",
        timestamp: new Date().toISOString(),
        message: {
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "toolu_late_1",
              name: "AskUserQuestion",
              input: {
                questions: [
                  {
                    question: "Pick env?",
                    header: "Env",
                    options: [
                      { label: "Dev", description: "Dev env" },
                      { label: "Prod", description: "Prod env" },
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
    ]);
    const afterLateFlush = await driverLateQ.getSession(sidLateQ);
    assert.strictEqual(afterLateFlush?.status, "running");
    assert.strictEqual(afterLateFlush?.observedRequestId, undefined);

    // A genuinely new second question (`toolu_late_2`) must still surface immediately.
    await appendJsonlLines(lateQFilePath, [
      {
        cwd: workspaceDir,
        sessionId: sidLateQ,
        type: "assistant",
        uuid: "a2",
        timestamp: new Date().toISOString(),
        message: {
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "toolu_late_2",
              name: "AskUserQuestion",
              input: {
                questions: [
                  {
                    question: "Proceed?",
                    header: "Proceed",
                    options: [
                      { label: "Yes", description: "Yes" },
                      { label: "No", description: "No" },
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
    ]);
    const afterSecondQ = await driverLateQ.getSession(sidLateQ);
    assert.strictEqual(afterSecondQ?.status, "waiting_question");
    assert.strictEqual(afterSecondQ?.observedRequestId, "toolu_late_2");

    // Combined-flush case: unbound AskUserQuestion is answered before JSONL
    // flushes, then its `tool_use` + `tool_result` flush together (leaving
    // `observedRequestId` undefined while `lastTurnSignal` stays `running`).
    // The suppression record must retire so the next genuinely unanswered
    // question (even with identical wording) surfaces immediately.
    const sidCombinedQ = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaad";
    const combinedQFilePath = await writeSessionJsonl(
      claudeHome,
      sidCombinedQ,
      workspaceDir,
      [
        {
          type: "user",
          uuid: "u1",
          timestamp: "2026-12-10T00:00:00.000Z",
          message: { role: "user", content: "combined flush question" },
        },
      ],
    );
    await fs.utimes(combinedQFilePath, oldMs / 1000, oldMs / 1000);
    await fs.writeFile(
      path.join(claudeHome, "sessions", `${process.pid + 3}.json`),
      JSON.stringify({
        pid: process.pid + 3,
        sessionId: sidCombinedQ,
        cwd: workspaceDir,
        startedAt: oldMs,
      }),
      "utf8",
    );
    const driverCombinedQ = new ClaudeDriver({
      getClaudeHome: () => claudeHome,
      checkCliAvailable: async () => true,
      isAwayModeActive: () => true,
      getHookSecretGeneration: () => 5,
      hookFollowUpPollDelayMs: 0,
      isPidAlive: (pid) => pid === process.pid + 3,
    });
    const combinedInput = {
      questions: [
        {
          question: "Continue?",
          header: "Confirm",
          options: [
            { label: "Yes", description: "Proceed" },
            { label: "No", description: "Stop" },
          ],
        },
      ],
    };
    const combinedHookPromise = driverCombinedQ.handleExternalPermissionHook(
      {
        session_id: sidCombinedQ,
        cwd: workspaceDir,
        hook_event_name: "PermissionRequest",
        tool_name: "AskUserQuestion",
        tool_input: combinedInput,
      },
      5,
      new AbortController().signal,
    );
    const combinedPending = await waitFor(
      () => driverCombinedQ.getPendingInteractions(sidCombinedQ)[0],
    );
    await driverCombinedQ.respondInteraction(
      sidCombinedQ,
      combinedPending.requestId,
      {
        kind: "user_input",
        answers: { [combinedPending.questions![0].id]: ["Yes"] },
      },
    );
    assert.ok((await combinedHookPromise) !== null);

    // Flush both `tool_use` and `tool_result` for the answered question together.
    await appendJsonlLines(combinedQFilePath, [
      {
        cwd: workspaceDir,
        sessionId: sidCombinedQ,
        type: "assistant",
        uuid: "ca1",
        timestamp: new Date().toISOString(),
        message: {
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "toolu_comb_1",
              name: "AskUserQuestion",
              input: combinedInput,
            },
          ],
        },
      },
      {
        cwd: workspaceDir,
        sessionId: sidCombinedQ,
        type: "user",
        uuid: "cu1",
        timestamp: new Date().toISOString(),
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_comb_1",
              content: "Yes",
            },
          ],
        },
      },
    ]);
    const afterCombinedFlush = await driverCombinedQ.getSession(sidCombinedQ);
    assert.strictEqual(afterCombinedFlush?.status, "running");
    assert.strictEqual(afterCombinedFlush?.observedRequestId, undefined);

    // A follow-up genuinely unanswered question (even with identical input) must surface.
    await appendJsonlLines(combinedQFilePath, [
      {
        cwd: workspaceDir,
        sessionId: sidCombinedQ,
        type: "assistant",
        uuid: "ca2",
        timestamp: new Date().toISOString(),
        message: {
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "toolu_comb_2",
              name: "AskUserQuestion",
              input: combinedInput,
            },
          ],
        },
      },
    ]);
    const afterNextCombinedQ = await driverCombinedQ.getSession(sidCombinedQ);
    assert.strictEqual(afterNextCombinedQ?.status, "waiting_question");
    assert.strictEqual(afterNextCombinedQ?.observedRequestId, "toolu_comb_2");

    driverCombinedQ.dispose();
    driverLateQ.dispose();
    driverQ.dispose();
    driver.dispose();
  });
});
