import * as assert from "assert";

import {
  ANTIGRAVITY_BACKGROUND_TASK_FIXTURES,
  CLAUDE_BACKGROUND_TASK_FIXTURES,
  CODEX_BACKGROUND_TASK_FIXTURES,
  COPILOT_BACKGROUND_TASK_FIXTURES,
  PHASE0A_FIXTURE_METADATA,
} from "./backgroundTasks.fixtures";

suite("Phase 0a background task fixtures", () => {
  test("fixtures contain no unsanitized local host paths or credentials", () => {
    const serialized = JSON.stringify({
      PHASE0A_FIXTURE_METADATA,
      CODEX_BACKGROUND_TASK_FIXTURES,
      CLAUDE_BACKGROUND_TASK_FIXTURES,
      COPILOT_BACKGROUND_TASK_FIXTURES,
      ANTIGRAVITY_BACKGROUND_TASK_FIXTURES,
    });
    const forbiddenPatterns: Array<[string, RegExp]> = [
      [
        "non-placeholder Linux home path",
        /\/home\/(?!user(?:\/|"|\\|$))[^/"\\\s]+/,
      ],
      [
        "encoded non-placeholder home path",
        /-home-(?!user(?:-|"|\\|$))[a-zA-Z0-9._-]+/,
      ],
      ["macOS or Windows user home path", /\/Users\/|[A-Za-z]:\\\\Users\\\\/],
      [
        "non-placeholder /tmp path",
        /\/tmp\/(?!claude-1000\/-workspace-demo\/)/,
      ],
      ["encoded probe workspace path", /-tmp-podium-phase0a/i],
      [
        "credential or bearer token",
        /\b(?:ghp_|github_pat_|sk-ant-|sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._-]+)/,
      ],
    ];
    for (const [label, pattern] of forbiddenPatterns) {
      assert.strictEqual(
        pattern.test(serialized),
        false,
        `fixtures must not contain ${label}`,
      );
    }
  });

  test("Codex fixtures capture data[] list shape, targeted terminate, child approval, and reusable child turns", () => {
    const before =
      CODEX_BACKGROUND_TASK_FIXTURES.backgroundTerminalsListBefore.data;
    const after =
      CODEX_BACKGROUND_TASK_FIXTURES.backgroundTerminalsListAfterTerminate.data;
    const targetPid =
      CODEX_BACKGROUND_TASK_FIXTURES.backgroundTerminalsTerminateRequest.params
        .processId;

    assert.strictEqual(before.length, 2);
    assert.strictEqual(before[0].processId, targetPid);
    assert.strictEqual(before[0].osPid, null);
    assert.strictEqual(after.length, 1);
    assert.strictEqual(after[0].itemId, before[1].itemId);
    assert.strictEqual(after[0].processId, before[1].processId);
    assert.notStrictEqual(after[0].processId, targetPid);

    assert.strictEqual(
      CODEX_BACKGROUND_TASK_FIXTURES.childCommandApprovalRequest.params
        .threadId,
      CODEX_BACKGROUND_TASK_FIXTURES.approvalChildThreadId,
    );
    assert.strictEqual(
      CODEX_BACKGROUND_TASK_FIXTURES.approvalChildSessionMetaRecord.payload.id,
      CODEX_BACKGROUND_TASK_FIXTURES.approvalChildThreadId,
    );
    assert.strictEqual(
      CODEX_BACKGROUND_TASK_FIXTURES.approvalChildSessionMetaRecord.payload
        .parent_thread_id,
      CODEX_BACKGROUND_TASK_FIXTURES.parentThreadId,
    );
    assert.strictEqual(
      CODEX_BACKGROUND_TASK_FIXTURES.childCommandApprovalRequest.params.turnId,
      CODEX_BACKGROUND_TASK_FIXTURES.approvalChildTurnId,
    );

    const statuses = CODEX_BACKGROUND_TASK_FIXTURES.childTurnNotifications
      .filter((n) => n.method === "turn/completed")
      .map((n) => n.params.turn.status);
    assert.deepStrictEqual(statuses, ["interrupted", "completed"]);

    assert.strictEqual(
      CODEX_BACKGROUND_TASK_FIXTURES.childSessionMetaRecord.payload
        .forked_from_id,
      CODEX_BACKGROUND_TASK_FIXTURES.parentThreadId,
    );
    assert.strictEqual(
      CODEX_BACKGROUND_TASK_FIXTURES.childSessionMetaRecord.payload
        .thread_source,
      "subagent",
    );
  });

  test("Claude fixtures capture system task frames, stop_task, subagent tags, autonomous wakeup, and disk layout", () => {
    const subtypes = new Set(
      CLAUDE_BACKGROUND_TASK_FIXTURES.streamSystemTaskFrames.map(
        (f) => f.subtype,
      ),
    );
    assert.ok(subtypes.has("background_tasks_changed"));
    assert.ok(subtypes.has("task_started"));
    assert.ok(subtypes.has("task_progress"));
    assert.ok(subtypes.has("task_updated"));
    assert.ok(subtypes.has("task_notification"));

    const bgChangedTaskTypes = new Set(
      CLAUDE_BACKGROUND_TASK_FIXTURES.streamSystemTaskFrames
        .filter((f) => f.subtype === "background_tasks_changed")
        .flatMap((f) => ("tasks" in f ? f.tasks.map((t) => t.task_type) : [])),
    );
    assert.ok(bgChangedTaskTypes.has("local_bash"));
    assert.ok(bgChangedTaskTypes.has("local_agent"));

    for (const frame of CLAUDE_BACKGROUND_TASK_FIXTURES.subagentTaggedStdoutFrames) {
      assert.strictEqual(
        frame.parent_tool_use_id,
        CLAUDE_BACKGROUND_TASK_FIXTURES.permAgentToolUseId,
      );
      assert.strictEqual(
        frame.agent_id,
        CLAUDE_BACKGROUND_TASK_FIXTURES.permAgentTaskId,
      );
    }

    assert.strictEqual(
      CLAUDE_BACKGROUND_TASK_FIXTURES.stopTaskControlRequest.request.subtype,
      "stop_task",
    );
    assert.strictEqual(
      CLAUDE_BACKGROUND_TASK_FIXTURES.stopTaskControlRequest.request.task_id,
      CLAUDE_BACKGROUND_TASK_FIXTURES.stoppedBashTaskId,
    );
    assert.strictEqual(
      "agent_id" in
        CLAUDE_BACKGROUND_TASK_FIXTURES.parentCanUseToolRequest.request,
      false,
    );
    assert.strictEqual(
      CLAUDE_BACKGROUND_TASK_FIXTURES.subagentCanUseToolRequest.request
        .agent_id,
      CLAUDE_BACKGROUND_TASK_FIXTURES.permAgentTaskId,
    );

    const wakeupOrder =
      CLAUDE_BACKGROUND_TASK_FIXTURES.autonomousWakeupStdoutSequence.map((f) =>
        "subtype" in f ? `${f.type}/${f.subtype}` : f.type,
      );
    assert.deepStrictEqual(wakeupOrder, [
      "system/task_updated",
      "system/task_notification",
      "system/background_tasks_changed",
      "system/init",
      "assistant",
      "result/success",
    ]);
    const wakeupResult =
      CLAUDE_BACKGROUND_TASK_FIXTURES.autonomousWakeupStdoutSequence[5];
    assert.strictEqual(wakeupResult.origin.kind, "task-notification");
    assert.strictEqual("user_message_uuids" in wakeupResult, false);
    assert.strictEqual(wakeupResult.stop_reason, "end_turn");
    assert.strictEqual(wakeupResult.terminal_reason, "completed");

    const diskRecords = CLAUDE_BACKGROUND_TASK_FIXTURES.parentDiskJsonlRecords;
    assert.strictEqual(diskRecords[2].type, "queue-operation");
    assert.strictEqual(diskRecords[2].operation, "enqueue");
    assert.strictEqual(diskRecords[3].type, "queue-operation");
    assert.strictEqual(diskRecords[3].operation, "dequeue");
    assert.strictEqual(diskRecords[4].origin.kind, "task-notification");
    assert.strictEqual(diskRecords[4].origin.runId, wakeupResult.origin.runId);
    assert.strictEqual(diskRecords[4].turnOrigin, "task_notification");

    const agentTmp = CLAUDE_BACKGROUND_TASK_FIXTURES.tmpTasksDirEntries.find(
      (e) => e.name.startsWith("a"),
    );
    const bashTmp = CLAUDE_BACKGROUND_TASK_FIXTURES.tmpTasksDirEntries.find(
      (e) => e.name.startsWith("b"),
    );
    assert.strictEqual(agentTmp?.isSymlink, true);
    assert.strictEqual(agentTmp?.isFile, false);
    assert.strictEqual(bashTmp?.isSymlink, false);
    assert.strictEqual(bashTmp?.isFile, true);
  });

  test("Copilot fixtures capture ACP vendor events, chronological child isolation, agent_idle, and permission correlation", () => {
    const vendorTypes = new Set(
      COPILOT_BACKGROUND_TASK_FIXTURES.acpVendorNotifications.map(
        (n) => n.params.type,
      ),
    );
    assert.ok(vendorTypes.has("session.background_tasks_changed"));
    assert.ok(vendorTypes.has("tool.shell_output"));
    assert.ok(vendorTypes.has("assistant.idle"));
    assert.ok(vendorTypes.has("session.idle"));
    assert.ok(vendorTypes.has("subagent.started"));
    assert.ok(vendorTypes.has("subagent.completed"));
    assert.ok(vendorTypes.has("system.notification"));

    const timestamps = COPILOT_BACKGROUND_TASK_FIXTURES.diskEventsRecords.map(
      (r) => r.timestamp,
    );
    for (let i = 1; i < timestamps.length; i++) {
      assert.ok(
        timestamps[i] >= timestamps[i - 1],
        `diskEventsRecords must be monotonically ordered at index ${i}`,
      );
    }

    const childRecords =
      COPILOT_BACKGROUND_TASK_FIXTURES.diskEventsRecords.filter(
        (r) =>
          "agentId" in r &&
          r.agentId === COPILOT_BACKGROUND_TASK_FIXTURES.agentId,
      );
    const childTypes = new Set(childRecords.map((r) => r.type));
    assert.ok(childTypes.has("assistant.message"));
    assert.ok(childTypes.has("tool.execution_start"));
    assert.ok(childTypes.has("tool.execution_complete"));

    const agentIdleNotice =
      COPILOT_BACKGROUND_TASK_FIXTURES.diskEventsRecords.find(
        (
          r,
        ): r is Extract<
          (typeof COPILOT_BACKGROUND_TASK_FIXTURES.diskEventsRecords)[number],
          { type: "system.notification" }
        > =>
          r.type === "system.notification" && r.data.kind.type === "agent_idle",
      );
    assert.ok(agentIdleNotice);
    assert.strictEqual(
      agentIdleNotice.data.kind.type === "agent_idle"
        ? agentIdleNotice.data.kind.agentId
        : undefined,
      COPILOT_BACKGROUND_TASK_FIXTURES.agentId,
    );

    const acpParams =
      COPILOT_BACKGROUND_TASK_FIXTURES.subagentPermissionRequestAcp.params;
    assert.strictEqual("_meta" in acpParams, false);
    assert.strictEqual("agentId" in acpParams, false);
    const acpToolCallId = acpParams.toolCall.toolCallId;

    const diskToolStart =
      COPILOT_BACKGROUND_TASK_FIXTURES.subagentPermissionDiskRecords.find(
        (r) =>
          r.type === "tool.execution_start" &&
          r.data.toolCallId === acpToolCallId,
      );
    const diskPermReq =
      COPILOT_BACKGROUND_TASK_FIXTURES.subagentPermissionDiskRecords.find(
        (r) =>
          r.type === "permission.requested" &&
          r.data.permissionRequest.toolCallId === acpToolCallId,
      );
    assert.strictEqual(
      diskToolStart?.agentId,
      COPILOT_BACKGROUND_TASK_FIXTURES.permAgentId,
    );
    assert.strictEqual(
      diskPermReq?.agentId,
      COPILOT_BACKGROUND_TASK_FIXTURES.permAgentId,
    );
  });

  test("Antigravity fixtures capture parent-routed childConvId:callId permissions, summaries, stale descriptor, and SYSTEM_MESSAGE", () => {
    const permParams =
      ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.subagentPermissionRequestAcp.params;
    assert.strictEqual(
      permParams.sessionId,
      ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.parentConversationId,
    );
    const [prefix, rawCallId] = permParams.toolCall.toolCallId.split(":");
    assert.strictEqual(
      prefix,
      ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.childConversationId,
    );
    assert.ok(rawCallId && rawCallId.length > 0);

    assert.strictEqual(
      ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.conversationSummaryWaitingPermission
        .has_waiting_steps,
      1,
    );
    assert.strictEqual(
      ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.conversationSummaryIdle
        .has_waiting_steps,
      0,
    );
    assert.strictEqual(
      ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.childConversationSummaryIdle
        .parent_conversation_id,
      ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.parentConversationId,
    );
    assert.strictEqual(
      ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.childConversationSummaryIdle
        .nesting_depth,
      1,
    );
    assert.strictEqual(
      ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.subagentDescriptor.state,
      "SUBAGENT_STATE_ALIVE",
    );

    const sysMessages =
      ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.transcriptRecords.filter(
        (r) => r.type === "SYSTEM_MESSAGE",
      );
    assert.strictEqual(sysMessages.length, 2);
    assert.ok(
      sysMessages[0].content.includes(
        `sender=${ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.parentConversationId}/task-2`,
      ),
    );
    assert.ok(
      sysMessages[1].content.includes(
        `sender=${ANTIGRAVITY_BACKGROUND_TASK_FIXTURES.childConversationId}`,
      ),
    );
  });
});
