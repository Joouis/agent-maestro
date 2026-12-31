/**
 * Sanitized protocol and disk-storage fixtures captured during Phase 0a live-CLI
 * validation (2026-12-31) across Codex CLI (0.180.0), Claude Code (2.1.358),
 * GitHub Copilot CLI (1.0.129), and Antigravity CLI (agy 1.6.7).
 *
 * All workspace paths, home directories, user IDs, session IDs, and tokens have
 * been normalized to deterministic placeholders (`/workspace/demo`, `/home/user`,
 * `/tmp/claude-1000/-workspace-demo/...`). Independent probe scenarios within a
 * driver (e.g., stopped vs. completed tasks, or separate approval runs) use
 * distinct IDs so fixtures can be replayed together without identity collisions.
 */

export const PHASE0A_FIXTURE_METADATA = {
  capturedDate: "2026-12-31",
  platform: "linux",
  workspace: "/workspace/demo",
  cliVersions: {
    codex: "0.180.0",
    claude: "2.1.358",
    copilot: "1.0.129",
    antigravity: "1.6.7",
  },
} as const;

export const CODEX_BACKGROUND_TASK_FIXTURES = {
  parentThreadId: "019a0000-0000-7000-8000-000000000001",
  childThreadId: "019a0000-0000-7000-8000-000000000002",
  approvalChildThreadId: "019a0000-0000-7000-8000-000000000003",
  parentTurnId: "019a0000-0000-7000-8000-000000000101",
  childTurn1Id: "019a0000-0000-7000-8000-000000000201",
  childTurn2Id: "019a0000-0000-7000-8000-000000000202",
  approvalChildTurnId: "019a0000-0000-7000-8000-000000000301",

  /** `thread/backgroundTerminals/list` response uses `data[]` (not `terminals[]`). */
  backgroundTerminalsListBefore: {
    data: [
      {
        itemId: "exec-11111111-1111-4111-8111-111111111111",
        processId: "45964",
        command: "sleep 90 && echo A",
        cwd: "/workspace/demo",
        osPid: null,
        cpuPercent: null,
        rssKb: null,
      },
      {
        itemId: "exec-22222222-2222-4222-8222-222222222222",
        processId: "97497",
        command: "sleep 95 && echo B",
        cwd: "/workspace/demo",
        osPid: null,
        cpuPercent: null,
        rssKb: null,
      },
    ],
    nextCursor: null,
  },

  backgroundTerminalsTerminateRequest: {
    method: "thread/backgroundTerminals/terminate",
    params: {
      threadId: "019a0000-0000-7000-8000-000000000001",
      processId: "45964",
    },
  },

  backgroundTerminalsTerminateResponse: {
    terminated: true,
  },

  backgroundTerminalsListAfterTerminate: {
    data: [
      {
        itemId: "exec-22222222-2222-4222-8222-222222222222",
        processId: "97497",
        command: "sleep 95 && echo B",
        cwd: "/workspace/demo",
        osPid: null,
        cpuPercent: null,
        rssKb: null,
      },
    ],
    nextCursor: null,
  },

  /**
   * Child-thread approval request delivered over parent app-server stdio
   * (captured in a dedicated approval probe child thread).
   */
  childCommandApprovalRequest: {
    id: 0,
    method: "item/commandExecution/requestApproval",
    params: {
      kind: "command",
      threadId: "019a0000-0000-7000-8000-000000000003",
      turnId: "019a0000-0000-7000-8000-000000000301",
      itemId: "exec-33333333-3333-4333-8333-333333333333",
      startedAtMs: 1798715708869,
      environmentId: "local",
      reason: "Write marker file from subagent",
      command:
        "/usr/bin/bash -lc 'echo CHILD_APPROVED > /workspace/demo/child-approved.txt'",
      cwd: "/workspace/demo",
      commandActions: [
        {
          type: "unknown",
          command: "echo CHILD_APPROVED > /workspace/demo/child-approved.txt",
        },
      ],
      availableDecisions: ["accept", "cancel"],
    },
  },

  /**
   * Child `turn/interrupt` interrupts only the active turn (`status: "interrupted"`),
   * keeping the child thread reusable for a second turn (`status: "completed"`).
   */
  childTurnNotifications: [
    {
      method: "turn/started",
      params: {
        threadId: "019a0000-0000-7000-8000-000000000002",
        turn: {
          id: "019a0000-0000-7000-8000-000000000201",
          clientTurnId: null,
          rootTurnId: "019a0000-0000-7000-8000-000000000101",
          items: [],
          itemsView: "notLoaded",
          status: "inProgress",
          error: null,
          startedAt: 1798715616,
          completedAt: null,
          durationMs: null,
        },
      },
    },
    {
      method: "turn/completed",
      params: {
        threadId: "019a0000-0000-7000-8000-000000000002",
        turn: {
          id: "019a0000-0000-7000-8000-000000000201",
          clientTurnId: null,
          rootTurnId: "019a0000-0000-7000-8000-000000000101",
          items: [],
          itemsView: "summary",
          status: "interrupted",
          error: null,
          startedAt: 1798715616,
          completedAt: 1798715620,
          durationMs: 4000,
        },
      },
    },
    {
      method: "turn/started",
      params: {
        threadId: "019a0000-0000-7000-8000-000000000002",
        turn: {
          id: "019a0000-0000-7000-8000-000000000202",
          clientTurnId: null,
          rootTurnId: "019a0000-0000-7000-8000-000000000102",
          items: [],
          itemsView: "notLoaded",
          status: "inProgress",
          error: null,
          startedAt: 1798715632,
          completedAt: null,
          durationMs: null,
        },
      },
    },
    {
      method: "turn/completed",
      params: {
        threadId: "019a0000-0000-7000-8000-000000000002",
        turn: {
          id: "019a0000-0000-7000-8000-000000000202",
          clientTurnId: null,
          rootTurnId: "019a0000-0000-7000-8000-000000000102",
          items: [],
          itemsView: "summary",
          status: "completed",
          error: null,
          startedAt: 1798715632,
          completedAt: 1798715634,
          durationMs: 2000,
        },
      },
    },
  ],

  /** Parent rollout JSONL records covering spawn, wait, agent_message, and background exec completion. */
  parentRolloutRecords: [
    {
      timestamp: "2026-12-31T11:13:36.503Z",
      ordinal: 30,
      type: "response_item",
      payload: {
        type: "function_call",
        status: "completed",
        id: "fc_demo_spawn_1",
        name: "spawn_agent",
        namespace: "collaboration",
        arguments: JSON.stringify({
          task_name: "run_shell",
          message: "Run ls /workspace/demo and report output.",
        }),
        call_id: "call_codex_spawn_01",
      },
    },
    {
      timestamp: "2026-12-31T11:13:36.550Z",
      ordinal: 32,
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: "019a0000-0000-7000-8000-000000000001",
        turn_id: "019a0000-0000-7000-8000-000000000101",
        item: {
          type: "SubAgentActivity",
          model: "gpt-6.1-sol",
          reasoning_effort: "low",
          id: "call_codex_spawn_01",
          kind: "started",
          agent_thread_id: "019a0000-0000-7000-8000-000000000002",
          agent_path: "/root/run_shell",
        },
        started_at_ms: 1798715616550,
        completed_at_ms: 1798715616550,
      },
    },
    {
      timestamp: "2026-12-31T11:13:36.553Z",
      ordinal: 33,
      type: "response_item",
      payload: {
        type: "function_call_output",
        id: "fco_demo_spawn_1",
        call_id: "call_codex_spawn_01",
        output: JSON.stringify({ task_name: "/root/run_shell" }),
      },
    },
    {
      timestamp: "2026-12-31T11:13:54.430Z",
      ordinal: 50,
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: "019a0000-0000-7000-8000-000000000001",
        turn_id: "019a0000-0000-7000-8000-000000000102",
        item: {
          type: "SubAgentActivity",
          model: null,
          reasoning_effort: null,
          id: "subagent-completed-019a0000-0000-7000-8000-000000000202",
          kind: "completed",
          agent_thread_id: "019a0000-0000-7000-8000-000000000002",
          agent_path: "/root/run_shell",
        },
        started_at_ms: 1798715634430,
        completed_at_ms: 1798715634430,
      },
    },
    {
      timestamp: "2026-12-31T11:13:54.735Z",
      ordinal: 51,
      type: "response_item",
      payload: {
        type: "function_call",
        status: "completed",
        id: "fc_demo_wait_1",
        name: "wait_agent",
        namespace: "collaboration",
        arguments: JSON.stringify({ timeout_ms: 10000 }),
        call_id: "call_codex_wait_01",
      },
    },
    {
      timestamp: "2026-12-31T11:13:54.743Z",
      ordinal: 53,
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: "019a0000-0000-7000-8000-000000000001",
        turn_id: "019a0000-0000-7000-8000-000000000102",
        item: {
          type: "CollabAgentToolCall",
          id: "call_codex_wait_01",
          tool: "wait",
          status: "completed",
          sender_thread_id: "019a0000-0000-7000-8000-000000000001",
          receiver_thread_ids: [],
          receiver_agents: [],
          agents_states: {},
        },
        started_at_ms: 1798715634743,
        completed_at_ms: 1798715634743,
      },
    },
    {
      timestamp: "2026-12-31T11:13:54.755Z",
      ordinal: 57,
      type: "response_item",
      payload: {
        type: "agent_message",
        id: "amsg_demo_01",
        author: "/root/run_shell",
        recipient: "/root",
        content: [
          {
            type: "input_text",
            text: "Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/run_shell\nPayload:\nSECOND_TURN_OK",
          },
        ],
      },
    },
    {
      timestamp: "2026-12-31T11:14:02.581Z",
      ordinal: 78,
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: "019a0000-0000-7000-8000-000000000001",
        turn_id: "019a0000-0000-7000-8000-000000000103",
        item: {
          type: "CommandExecution",
          id: "exec-44444444-4444-4444-8444-444444444444",
          process_id: "63416",
          command: ["/usr/bin/bash", "-lc", "sleep 60"],
          cwd: "file:///workspace/demo",
          source: "unified_exec_startup",
          status: "failed",
          aggregated_output: "",
          exit_code: -1,
          duration: { secs: 3, nanos: 647717556 },
        },
        started_at_ms: 1798715638933,
        completed_at_ms: 1798715642581,
      },
    },
  ],

  /** Child rollout `session_meta` carrying both `forked_from_id` and `source.subagent`. */
  childSessionMetaRecord: {
    timestamp: "2026-12-31T11:13:36.524Z",
    ordinal: 0,
    type: "session_meta",
    payload: {
      account_scoped: true,
      session_id: "019a0000-0000-7000-8000-000000000001",
      id: "019a0000-0000-7000-8000-000000000002",
      forked_from_id: "019a0000-0000-7000-8000-000000000001",
      parent_thread_id: "019a0000-0000-7000-8000-000000000001",
      timestamp: "2026-12-31T11:13:36.524Z",
      cwd: "/workspace/demo",
      cli_version: "0.180.0",
      source: {
        subagent: {
          thread_spawn: {
            parent_thread_id: "019a0000-0000-7000-8000-000000000001",
            depth: 1,
            agent_path: "/root/run_shell",
            agent_nickname: "Confucius",
            agent_role: null,
          },
        },
      },
      thread_source: "subagent",
      agent_nickname: "Confucius",
      agent_path: "/root/run_shell",
      subagent_history_start_ordinal: 26,
      multi_agent_version: "v2",
    },
  },

  /** Minimal child `session_meta` linking `approvalChildThreadId` back to `parentThreadId` for Phase 0b parent-routing tests. */
  approvalChildSessionMetaRecord: {
    timestamp: "2026-12-31T11:14:40.000Z",
    ordinal: 0,
    type: "session_meta",
    payload: {
      account_scoped: true,
      session_id: "019a0000-0000-7000-8000-000000000001",
      id: "019a0000-0000-7000-8000-000000000003",
      forked_from_id: "019a0000-0000-7000-8000-000000000001",
      parent_thread_id: "019a0000-0000-7000-8000-000000000001",
      timestamp: "2026-12-31T11:14:40.000Z",
      cwd: "/workspace/demo",
      cli_version: "0.180.0",
      source: {
        subagent: {
          thread_spawn: {
            parent_thread_id: "019a0000-0000-7000-8000-000000000001",
            depth: 1,
            agent_path: "/root/write_file",
            agent_nickname: "Hypatia",
            agent_role: null,
          },
        },
      },
      thread_source: "subagent",
      agent_nickname: "Hypatia",
      agent_path: "/root/write_file",
      subagent_history_start_ordinal: 26,
      multi_agent_version: "v2",
    },
  },
} as const;

export const CLAUDE_BACKGROUND_TASK_FIXTURES = {
  /** Session A (natural completion & autonomous wake-up capture). */
  sessionId: "11111111-2222-4333-8444-555555555555",
  completedBashTaskId: "b5ijwduy9",
  completedBashToolUseId: "toolu_01DemoBashDone000000001",
  completedAgentTaskId: "a396abf9aa182fd72",
  completedAgentToolUseId: "toolu_01DemoAgentDone00000001",
  completedSubagentBashToolUseId: "toolu_01DemoSubLs000000000001",

  /** Session B (`stop_task` + subagent `can_use_tool` capture). */
  stopSessionId: "11111111-2222-4333-8444-666666666666",
  stoppedBashTaskId: "bdavvrx0y",
  stoppedBashToolUseId: "toolu_01DemoBashStop000000001",
  permAgentTaskId: "a1d379c2ebddfb338",
  permAgentToolUseId: "toolu_01DemoAgentPerm00000001",
  permSubagentBashToolUseId: "toolu_01DemoSubPerm0000000001",

  /**
   * Structured `stream-json` task frames from Session B (emitted without
   * `--forward-subagent-text`), including `local_bash` stop via `stop_task`
   * and `local_agent` in `background_tasks_changed` (tagged child frames live
   * in `subagentTaggedStdoutFrames` below).
   */
  streamSystemTaskFrames: [
    {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [
        {
          task_id: "bdavvrx0y",
          run_id: "0mybgx24g-b00ed744",
          task_type: "local_bash",
          description: "Sleep 90 seconds in background",
          start_time: 1798715753728,
        },
      ],
      uuid: "813d77c6-140e-45bb-af29-35a3d6dbf124",
      session_id: "11111111-2222-4333-8444-666666666666",
      written_at: "2026-12-31T11:15:53.729Z",
    },
    {
      type: "system",
      subtype: "task_started",
      task_id: "bdavvrx0y",
      run_id: "0mybgx24g-b00ed744",
      tool_use_id: "toolu_01DemoBashStop000000001",
      description: "Sleep 90 seconds in background",
      is_backgrounded: true,
      task_type: "local_bash",
      uuid: "75c1f882-c71b-4f4f-9536-9089e1ed70f1",
      session_id: "11111111-2222-4333-8444-666666666666",
      written_at: "2026-12-31T11:15:53.729Z",
    },
    {
      type: "system",
      subtype: "task_updated",
      task_id: "bdavvrx0y",
      run_id: "0mybgx24g-b00ed744",
      patch: { status: "killed", end_time: 1798715755516 },
      uuid: "fe54ba0a-8bc4-42de-b164-5c76b223077a",
      session_id: "11111111-2222-4333-8444-666666666666",
      written_at: "2026-12-31T11:15:55.516Z",
    },
    {
      type: "system",
      subtype: "task_notification",
      task_id: "bdavvrx0y",
      run_id: "0mybgx24g-b00ed744",
      tool_use_id: "toolu_01DemoBashStop000000001",
      status: "stopped",
      output_file:
        "/tmp/claude-1000/-workspace-demo/11111111-2222-4333-8444-666666666666/tasks/bdavvrx0y.output",
      summary: "Sleep 90 seconds in background",
      duration_ms: 1787,
      uuid: "f719c4d0-bf93-4764-bbe7-250a6ea53361",
      session_id: "11111111-2222-4333-8444-666666666666",
      written_at: "2026-12-31T11:15:55.517Z",
    },
    {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [],
      uuid: "55b0f799-3d07-4580-956c-d4c850d48656",
      session_id: "11111111-2222-4333-8444-666666666666",
      written_at: "2026-12-31T11:15:55.517Z",
    },
    {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [
        {
          task_id: "a1d379c2ebddfb338",
          run_id: "0mybgx72c-25ec1f79",
          task_type: "local_agent",
          subagent_type: "general-purpose",
          description: "Write sub-permission marker file",
          start_time: 1798715760131,
        },
      ],
      uuid: "3d09c508-2a2a-4905-81d4-5edc128bbbe7",
      session_id: "11111111-2222-4333-8444-666666666666",
      written_at: "2026-12-31T11:16:00.132Z",
    },
    {
      type: "system",
      subtype: "task_started",
      task_id: "a1d379c2ebddfb338",
      run_id: "0mybgx72c-25ec1f79",
      tool_use_id: "toolu_01DemoAgentPerm00000001",
      description: "Write sub-permission marker file",
      subagent_type: "general-purpose",
      is_backgrounded: true,
      spawn_depth: 1,
      task_type: "local_agent",
      prompt:
        "Write SUB_PERM_OK to /workspace/demo/sub-perm.txt and reply SUB_DONE",
      uuid: "fb0485a2-705f-4608-bf22-ba171360d648",
      session_id: "11111111-2222-4333-8444-666666666666",
      written_at: "2026-12-31T11:16:00.133Z",
    },
    {
      type: "system",
      subtype: "task_progress",
      task_id: "a1d379c2ebddfb338",
      run_id: "0mybgx72c-25ec1f79",
      tool_use_id: "toolu_01DemoAgentPerm00000001",
      description: "Running Write permission test marker file",
      subagent_type: "general-purpose",
      usage: { total_tokens: 32, tool_uses: 1, duration_ms: 1085 },
      last_tool_name: "Bash",
      uuid: "962c3fce-aff0-4ab4-a898-d28d3c5ed0ef",
      session_id: "11111111-2222-4333-8444-666666666666",
      written_at: "2026-12-31T11:16:01.215Z",
    },
    {
      type: "system",
      subtype: "task_updated",
      task_id: "a1d379c2ebddfb338",
      run_id: "0mybgx72c-25ec1f79",
      patch: { status: "completed", end_time: 1798715763901 },
      uuid: "63c471f7-e376-4777-a9c2-2661a369d1bf",
      session_id: "11111111-2222-4333-8444-666666666666",
      written_at: "2026-12-31T11:16:03.902Z",
    },
    {
      type: "system",
      subtype: "task_notification",
      task_id: "a1d379c2ebddfb338",
      run_id: "0mybgx72c-25ec1f79",
      tool_use_id: "toolu_01DemoAgentPerm00000001",
      status: "completed",
      output_file:
        "/tmp/claude-1000/-workspace-demo/11111111-2222-4333-8444-666666666666/tasks/a1d379c2ebddfb338.output",
      summary: "SUB_DONE",
      summary_is_report: true,
      report_message_uuids: ["477917d9-bc46-4d71-a6ff-86b97738fe5b"],
      usage: { total_tokens: 11455, tool_uses: 1, duration_ms: 3772 },
      uuid: "7c8c523b-76a3-4670-8fba-39cd6a445dc7",
      session_id: "11111111-2222-4333-8444-666666666666",
      written_at: "2026-12-31T11:16:03.902Z",
    },
    {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [],
      uuid: "52ff65f3-7be7-4aee-900c-6abfbf9669e5",
      session_id: "11111111-2222-4333-8444-666666666666",
      written_at: "2026-12-31T11:16:03.902Z",
    },
  ],

  /**
   * Subagent `user` / `assistant` stdout frames emitted on parent `stream-json`
   * without `--forward-subagent-text`, tagged with `parent_tool_use_id` and `agent_id`.
   */
  subagentTaggedStdoutFrames: [
    {
      type: "user",
      parent_tool_use_id: "toolu_01DemoAgentPerm00000001",
      agent_id: "a1d379c2ebddfb338",
      subagent_type: "general-purpose",
      task_description: "Write sub-permission marker file",
      session_id: "11111111-2222-4333-8444-666666666666",
      uuid: "16b7aa7c-4cf6-47d6-83d7-2a0d5be1625d",
      timestamp: "2026-12-31T11:16:01.240Z",
      message: {
        role: "user",
        content: [
          {
            tool_use_id: "toolu_01DemoSubPerm0000000001",
            type: "tool_result",
            content: "(Bash completed with no output)",
            is_error: false,
          },
        ],
      },
    },
    {
      type: "assistant",
      parent_tool_use_id: "toolu_01DemoAgentPerm00000001",
      agent_id: "a1d379c2ebddfb338",
      session_id: "11111111-2222-4333-8444-666666666666",
      uuid: "477917d9-bc46-4d71-a6ff-86b97738fe5b",
      message: {
        id: "msg_demo_sub_perm_2",
        type: "message",
        role: "assistant",
        // Note: Claude Code 2.1.358 reports dot-separated model IDs on API message objects.
        model: "claude-haiku-5.5",
        content: [{ type: "text", text: "SUB_DONE" }],
      },
    },
  ],

  /** Deterministic `stop_task` control request and success response confirmed on 2.1.358 for `local_bash`. */
  stopTaskControlRequest: {
    type: "control_request",
    request_id: "req_stop_1",
    request: {
      subtype: "stop_task",
      task_id: "bdavvrx0y",
    },
  },

  stopTaskControlResponse: {
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "req_stop_1",
      response: {},
    },
  },

  /** Parent vs. subagent `can_use_tool` (Session B): subagent requests carry `request.agent_id`. */
  parentCanUseToolRequest: {
    type: "control_request",
    request_id: "req_perm_parent_1",
    request: {
      subtype: "can_use_tool",
      tool_name: "Bash",
      display_name: "Bash",
      input: {
        command: "sleep 90",
        description: "Sleep 90 seconds in background",
        run_in_background: true,
      },
      description: "Sleep 90 seconds in background",
      permission_suggestions: [],
      tool_use_id: "toolu_01DemoBashStop000000001",
    },
  },

  subagentCanUseToolRequest: {
    type: "control_request",
    request_id: "req_perm_sub_1",
    request: {
      subtype: "can_use_tool",
      tool_name: "Bash",
      display_name: "Bash",
      input: {
        command: "echo SUB_PERM_OK > /workspace/demo/sub-perm.txt",
        description: "Write permission test marker file",
      },
      description: "Write permission test marker file",
      permission_suggestions: [],
      blocked_path: "/workspace/demo/sub-perm.txt",
      tool_use_id: "toolu_01DemoSubPerm0000000001",
      agent_id: "a1d379c2ebddfb338",
    },
  },

  /**
   * Autonomous wake-up stdout sequence (Session A) after background Bash `b5ijwduy9`
   * completes while the parent session is idle.
   *
   * Note: Claude Code 2.1.358 includes `origin: { kind: "task-notification", producer: "session-task", runId }`,
   * `stop_reason`, and `terminal_reason` on the autonomous `result` frame (and omits `user_message_uuids`).
   */
  autonomousWakeupStdoutSequence: [
    {
      type: "system",
      subtype: "task_updated",
      task_id: "b5ijwduy9",
      run_id: "0mybgtyjf-ce3d7ff7",
      patch: { status: "completed", end_time: 1798715615128 },
      session_id: "11111111-2222-4333-8444-555555555555",
      written_at: "2026-12-31T11:13:35.129Z",
    },
    {
      type: "system",
      subtype: "task_notification",
      task_id: "b5ijwduy9",
      run_id: "0mybgtyjf-ce3d7ff7",
      tool_use_id: "toolu_01DemoBashDone000000001",
      status: "completed",
      output_file:
        "/tmp/claude-1000/-workspace-demo/11111111-2222-4333-8444-555555555555/tasks/b5ijwduy9.output",
      summary:
        'Background command "Sleep briefly, then write done marker file" completed (exit code 0)',
      duration_ms: 6010,
      session_id: "11111111-2222-4333-8444-555555555555",
      written_at: "2026-12-31T11:13:35.129Z",
    },
    {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [],
      session_id: "11111111-2222-4333-8444-555555555555",
      written_at: "2026-12-31T11:13:35.129Z",
    },
    {
      type: "system",
      subtype: "init",
      cwd: "/workspace/demo",
      session_id: "11111111-2222-4333-8444-555555555555",
      model: "claude-haiku-5-5",
      permissionMode: "default",
      written_at: "2026-12-31T11:13:35.138Z",
    },
    {
      type: "assistant",
      parent_tool_use_id: null,
      uuid: "a6f0ada0-645f-4566-8771-454f548199ff",
      session_id: "11111111-2222-4333-8444-555555555555",
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "The background command finished with exit code 0.",
          },
        ],
      },
    },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 1,
      stop_reason: "end_turn",
      terminal_reason: "completed",
      origin: {
        kind: "task-notification",
        producer: "session-task",
        runId: "0mybgtyjf-ce3d7ff7",
      },
      result_index: 2,
      queued_turn_count: 0,
      result: "The background command finished with exit code 0.",
      session_id: "11111111-2222-4333-8444-555555555555",
      uuid: "36c408c3-c9b9-405c-b646-c81be1a2057e",
      written_at: "2026-12-31T11:13:36.961Z",
    },
  ],

  /**
   * Parent disk JSONL records (Session A) for background Bash launch, async Agent
   * launch, `queue-operation`, and `<task-notification>` autonomous wake-up.
   */
  parentDiskJsonlRecords: [
    {
      parentUuid: "ca456d9e-d440-45dd-a747-9ac4762755ff",
      isSidechain: false,
      type: "user",
      message: {
        role: "user",
        content: [
          {
            tool_use_id: "toolu_01DemoBashDone000000001",
            type: "tool_result",
            content:
              "Command running in background with ID: b5ijwduy9. Output is being written to: /tmp/claude-1000/-workspace-demo/11111111-2222-4333-8444-555555555555/tasks/b5ijwduy9.output.",
            is_error: false,
          },
        ],
      },
      uuid: "664f4473-1d0c-4813-8c1c-d40c9cf3aeee",
      timestamp: "2026-12-31T11:13:29.118Z",
      toolUseResult: {
        stdout: "",
        stderr: "",
        interrupted: false,
        isImage: false,
        noOutputExpected: false,
        backgroundTaskId: "b5ijwduy9",
        backgroundOutputPath:
          "/tmp/claude-1000/-workspace-demo/11111111-2222-4333-8444-555555555555/tasks/b5ijwduy9.output",
      },
      cwd: "/workspace/demo",
      sessionId: "11111111-2222-4333-8444-555555555555",
      version: "2.1.358",
    },
    {
      parentUuid: "84fbe4ea-b33b-436d-8d47-a392b5f01217",
      isSidechain: false,
      type: "user",
      message: {
        role: "user",
        content: [
          {
            tool_use_id: "toolu_01DemoAgentDone00000001",
            type: "tool_result",
            content: [
              {
                type: "text",
                text: "Async agent launched successfully.\nagentId: a396abf9aa182fd72\noutput_file: /tmp/claude-1000/-workspace-demo/11111111-2222-4333-8444-555555555555/tasks/a396abf9aa182fd72.output",
              },
            ],
          },
        ],
      },
      uuid: "c010909f-af04-47fd-9816-a7290eb8f7fb",
      timestamp: "2026-12-31T11:13:29.125Z",
      toolUseResult: {
        isAsync: true,
        status: "async_launched",
        agentId: "a396abf9aa182fd72",
        description: "List workspace directory",
        resolvedModel: "claude-haiku-5-5",
        prompt: "List /workspace/demo and report files.",
        outputFile:
          "/tmp/claude-1000/-workspace-demo/11111111-2222-4333-8444-555555555555/tasks/a396abf9aa182fd72.output",
        canReadOutputFile: true,
        canContinueAgent: true,
      },
      cwd: "/workspace/demo",
      sessionId: "11111111-2222-4333-8444-555555555555",
      version: "2.1.358",
    },
    {
      type: "queue-operation",
      operation: "enqueue",
      timestamp: "2026-12-31T11:13:35.128Z",
      sessionId: "11111111-2222-4333-8444-555555555555",
    },
    {
      type: "queue-operation",
      operation: "dequeue",
      timestamp: "2026-12-31T11:13:35.134Z",
      sessionId: "11111111-2222-4333-8444-555555555555",
    },
    {
      parentUuid: "6e0d9daf-3582-4719-9968-c17e67ea60f0",
      isSidechain: false,
      type: "user",
      message: {
        role: "user",
        content:
          '<task-notification>\n<task-id>b5ijwduy9</task-id>\n<tool-use-id>toolu_01DemoBashDone000000001</tool-use-id>\n<output-file>/tmp/claude-1000/-workspace-demo/11111111-2222-4333-8444-555555555555/tasks/b5ijwduy9.output</output-file>\n<status>completed</status>\n<summary>Background command "Sleep briefly, then write done marker file" completed (exit code 0)</summary>\n</task-notification>',
      },
      uuid: "a15f6e81-4d66-484f-afd4-2cc48a7285c9",
      timestamp: "2026-12-31T11:13:35.135Z",
      origin: {
        kind: "task-notification",
        producer: "session-task",
        runId: "0mybgtyjf-ce3d7ff7",
      },
      promptSource: "system",
      turnOrigin: "task_notification",
      cwd: "/workspace/demo",
      sessionId: "11111111-2222-4333-8444-555555555555",
      version: "2.1.358",
    },
  ],

  /** `<proj>/<sid>/subagents/agent-<agentId>.meta.json` and `.jsonl` (`isSidechain: true`, Session A). */
  subagentMeta: {
    agentType: "general-purpose",
    isBuiltIn: true,
    launchedWithDefaults: true,
    description: "List workspace directory",
    toolUseId: "toolu_01DemoAgentDone00000001",
    spawnDepth: 1,
    requestShape: "background",
    requestNonInteractive: true,
    model: "claude-haiku-5-5",
    finished: true,
  },

  subagentDiskJsonlRecords: [
    {
      parentUuid: null,
      isSidechain: true,
      agentId: "a396abf9aa182fd72",
      type: "user",
      message: {
        role: "user",
        content: "List /workspace/demo and report files.",
      },
      uuid: "0c8601ea-d4eb-4ddb-889c-68c29c6d72b0",
      timestamp: "2026-12-31T11:13:29.122Z",
      cwd: "/workspace/demo",
      sessionId: "11111111-2222-4333-8444-555555555555",
      version: "2.1.358",
    },
    {
      parentUuid: "0c8601ea-d4eb-4ddb-889c-68c29c6d72b0",
      isSidechain: true,
      agentId: "a396abf9aa182fd72",
      type: "assistant",
      message: {
        id: "msg_demo_sub_1",
        type: "message",
        role: "assistant",
        // Captured verbatim: Claude Code writes dot-separated API model IDs inside `message.model`.
        model: "claude-haiku-5.5",
        content: [
          {
            type: "tool_use",
            id: "toolu_01DemoSubLs000000000001",
            name: "Bash",
            input: {
              command: "ls /workspace/demo",
              description: "List workspace directory contents",
            },
          },
        ],
      },
      uuid: "956d4a21-534a-4678-b970-741d8a478667",
      timestamp: "2026-12-31T11:13:29.930Z",
      cwd: "/workspace/demo",
      sessionId: "11111111-2222-4333-8444-555555555555",
      version: "2.1.358",
    },
    {
      parentUuid: "956d4a21-534a-4678-b970-741d8a478667",
      isSidechain: true,
      agentId: "a396abf9aa182fd72",
      type: "user",
      message: {
        role: "user",
        content: [
          {
            tool_use_id: "toolu_01DemoSubLs000000000001",
            type: "tool_result",
            content: "README.txt",
            is_error: false,
          },
        ],
      },
      uuid: "1ffb3e62-762d-402c-b62a-1e35276ccb45",
      timestamp: "2026-12-31T11:13:29.962Z",
      cwd: "/workspace/demo",
      sessionId: "11111111-2222-4333-8444-555555555555",
      version: "2.1.358",
    },
    {
      parentUuid: "1ffb3e62-762d-402c-b62a-1e35276ccb45",
      isSidechain: true,
      agentId: "a396abf9aa182fd72",
      type: "assistant",
      message: {
        id: "msg_demo_sub_2",
        type: "message",
        role: "assistant",
        model: "claude-haiku-5.5",
        content: [{ type: "text", text: "SUBAGENT_OK\nREADME.txt" }],
      },
      uuid: "9b7045be-cfce-485a-a8cb-9ae9741780f4",
      timestamp: "2026-12-31T11:13:32.419Z",
      cwd: "/workspace/demo",
      sessionId: "11111111-2222-4333-8444-555555555555",
      version: "2.1.358",
    },
  ],

  /** `/tmp/claude-1000/.../tasks/` layout (Session A): shell tasks are regular files, agent entries are symlinks. */
  tmpTasksDirEntries: [
    {
      name: "a396abf9aa182fd72.output",
      isSymlink: true,
      isFile: false,
      target:
        "/home/user/.claude/projects/-workspace-demo/11111111-2222-4333-8444-555555555555/subagents/agent-a396abf9aa182fd72.jsonl",
    },
    {
      name: "b5ijwduy9.output",
      isSymlink: false,
      isFile: true,
      target: null,
    },
  ],
} as const;

export const COPILOT_BACKGROUND_TASK_FIXTURES = {
  /** Session 1 (attached async shell + background explore subagent capture). */
  sessionId: "22222222-3333-4444-8555-666666666666",
  agentId: "b41689e0-2d21-4a24-9819-b980eaa1d493",
  parentTaskToolCallId: "call_copilot_task_01",
  shellToolCallId: "call_copilot_shell_01",
  subagentViewToolCallId: "call_copilot_sub_view_01",

  /** Session 2 (subagent permission correlation capture). */
  permSessionId: "22222222-3333-4444-8555-777777777777",
  permAgentId: "9b77dd8d-21d2-4764-889e-dd020d6b9a6f",
  permSubagentBashToolCallId: "toolu_01CopSubBash0000000001",

  /**
   * ACP `_meta["github.com/copilot"].events` vendor notifications (`github.com/copilot/sessionEvent`),
   * including `assistant.idle` and `session.idle` boundary events.
   */
  acpVendorNotifications: [
    {
      method: "github.com/copilot/sessionEvent",
      params: {
        sessionId: "22222222-3333-4444-8555-666666666666",
        type: "session.background_tasks_changed",
        timestamp: "2026-12-31T11:13:32.742Z",
        data: {},
      },
    },
    {
      method: "github.com/copilot/sessionEvent",
      params: {
        sessionId: "22222222-3333-4444-8555-666666666666",
        type: "tool.shell_output",
        timestamp: "2026-12-31T11:13:32.744Z",
        data: {
          toolCallId: "call_copilot_shell_01",
          stream: "stdout",
          text: "TICK1\n",
          sequence: 0,
        },
      },
    },
    {
      method: "github.com/copilot/sessionEvent",
      params: {
        sessionId: "22222222-3333-4444-8555-666666666666",
        type: "assistant.idle",
        timestamp: "2026-12-31T11:13:34.168Z",
        data: {},
      },
    },
    {
      method: "github.com/copilot/sessionEvent",
      params: {
        sessionId: "22222222-3333-4444-8555-666666666666",
        type: "system.notification",
        timestamp: "2026-12-31T11:13:48.483Z",
        data: {
          content:
            '<system_notification>\nShell command "Start attached tick command" (shellId: 0) has completed successfully.\n</system_notification>',
          kind: {
            type: "shell_completed",
            shellId: "0",
            exitCode: 0,
            description: "Start attached tick command",
            startedAt: 1798715612740,
          },
        },
      },
    },
    {
      method: "github.com/copilot/sessionEvent",
      params: {
        sessionId: "22222222-3333-4444-8555-666666666666",
        type: "session.idle",
        timestamp: "2026-12-31T11:13:49.749Z",
        data: { mode: "interactive" },
      },
    },
    {
      method: "github.com/copilot/sessionEvent",
      params: {
        sessionId: "22222222-3333-4444-8555-666666666666",
        type: "subagent.started",
        timestamp: "2026-12-31T11:13:52.183Z",
        data: {
          toolCallId: "call_copilot_task_01",
          agentName: "explore",
          agentDisplayName: "read-readme",
          agentDescription: "Read workspace README text",
          model: "gpt-6-luna",
          resumable: true,
          agentType: "explore",
          executionMode: "background",
        },
      },
    },
    {
      method: "github.com/copilot/sessionEvent",
      params: {
        sessionId: "22222222-3333-4444-8555-666666666666",
        type: "subagent.completed",
        timestamp: "2026-12-31T11:13:54.363Z",
        data: {
          toolCallId: "call_copilot_task_01",
          agentName: "explore",
          agentDisplayName: "read-readme",
          model: "gpt-6-luna",
          totalToolCalls: 1,
          totalTokens: 9257,
          durationMs: 2180,
        },
      },
    },
    {
      method: "github.com/copilot/sessionEvent",
      params: {
        sessionId: "22222222-3333-4444-8555-666666666666",
        type: "system.notification",
        timestamp: "2026-12-31T11:13:54.426Z",
        data: {
          content:
            '<system_notification>\nAgent "read-readme" (explore) has finished processing and is now idle.\n</system_notification>',
          kind: {
            type: "agent_idle",
            agentId: "b41689e0-2d21-4a24-9819-b980eaa1d493",
            agentType: "explore",
            displayName: "read-readme",
            description: "Read workspace README text",
          },
        },
      },
    },
    {
      method: "github.com/copilot/sessionEvent",
      params: {
        sessionId: "22222222-3333-4444-8555-666666666666",
        type: "session.idle",
        timestamp: "2026-12-31T11:13:55.972Z",
        data: { mode: "interactive" },
      },
    },
  ],

  /**
   * Subagent ACP `session/request_permission` (Session 2) carries NO `agentId`
   * or `_meta` attribution; correlation uses `toolCall.toolCallId` against disk
   * `events.jsonl` (`tool.execution_start` / `permission.requested`).
   */
  subagentPermissionRequestAcp: {
    id: 0,
    method: "session/request_permission",
    params: {
      sessionId: "22222222-3333-4444-8555-777777777777",
      toolCall: {
        toolCallId: "toolu_01CopSubBash0000000001",
        title: "echo COP_SUB_OK > /workspace/demo/copilot-sub-perm.txt",
        kind: "execute",
        status: "pending",
        rawInput: {
          command: "echo COP_SUB_OK > /workspace/demo/copilot-sub-perm.txt",
          commands: ["echo"],
        },
      },
      options: [
        { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
        { optionId: "reject_once", kind: "reject_once", name: "Deny" },
      ],
    },
  },

  /**
   * Chronological disk `events.jsonl` records (Session 1) including child
   * `assistant.message`, `tool.execution_start`, and `tool.execution_complete`
   * tagged with top-level `agentId` to test parent-transcript leakage isolation.
   */
  diskEventsRecords: [
    {
      type: "system.notification",
      id: "2702157d-2a94-4195-9758-cf6962f2f4e6",
      timestamp: "2026-12-31T11:13:48.483Z",
      data: {
        content:
          '<system_notification>\nShell command "Start attached tick command" (shellId: 0) has completed successfully.\n</system_notification>',
        kind: {
          type: "shell_completed",
          shellId: "0",
          exitCode: 0,
          description: "Start attached tick command",
          startedAt: 1798715612740,
        },
      },
    },
    {
      type: "subagent.started",
      agentId: "b41689e0-2d21-4a24-9819-b980eaa1d493",
      id: "8d4bfb1a-4ccd-44e2-aedc-733999f3bddb",
      timestamp: "2026-12-31T11:13:52.183Z",
      data: {
        toolCallId: "call_copilot_task_01",
        agentName: "explore",
        agentDisplayName: "read-readme",
        agentDescription: "Read workspace README text",
        model: "gpt-6-luna",
        executionMode: "background",
      },
    },
    {
      type: "user.message",
      agentId: "b41689e0-2d21-4a24-9819-b980eaa1d493",
      id: "0a9b4be3-2f28-4ba6-af52-506c6fe64605",
      timestamp: "2026-12-31T11:13:52.226Z",
      data: {
        content:
          "Read /workspace/demo/README.txt and report its text verbatim.",
        source: "agent-22222222-3333-4444-8555-666666666666",
        turnId: "0",
      },
    },
    {
      type: "assistant.turn_start",
      agentId: "b41689e0-2d21-4a24-9819-b980eaa1d493",
      id: "69057616-e210-4b81-be95-27afb33cad09",
      timestamp: "2026-12-31T11:13:52.227Z",
      data: {
        turnId: "0",
        agentMode: "interactive",
        parentToolCallId: "call_copilot_task_01",
      },
    },
    {
      type: "assistant.message",
      agentId: "b41689e0-2d21-4a24-9819-b980eaa1d493",
      id: "b85cfc7b-d2b9-479e-9df3-afb039aa384b",
      timestamp: "2026-12-31T11:13:53.827Z",
      data: {
        messageId: "b063c77f-02cd-49ed-bb46-d8ced79b64f9",
        model: "gpt-6-luna",
        content: "",
        toolRequests: [
          {
            toolCallId: "call_copilot_sub_view_01",
            name: "view",
            arguments: { path: "/workspace/demo/README.txt" },
            type: "function",
            toolTitle: "Viewing file",
          },
        ],
        turnId: "0",
      },
    },
    {
      type: "tool.execution_start",
      agentId: "b41689e0-2d21-4a24-9819-b980eaa1d493",
      id: "b6b872a9-5e26-488b-b8c7-8a5453bd731a",
      timestamp: "2026-12-31T11:13:53.828Z",
      data: {
        toolCallId: "call_copilot_sub_view_01",
        toolName: "view",
        arguments: { path: "/workspace/demo/README.txt" },
        turnId: "0",
      },
    },
    {
      type: "tool.execution_complete",
      agentId: "b41689e0-2d21-4a24-9819-b980eaa1d493",
      id: "5350c521-82b1-46c0-bd4d-a3150497219b",
      timestamp: "2026-12-31T11:13:53.833Z",
      data: {
        toolCallId: "call_copilot_sub_view_01",
        model: "gpt-6-luna",
        turnId: "0",
        success: true,
        result: { content: "hello phase0a\n" },
      },
    },
    {
      type: "assistant.turn_end",
      agentId: "b41689e0-2d21-4a24-9819-b980eaa1d493",
      id: "219390bc-7b60-4b40-9fd9-76192314369c",
      timestamp: "2026-12-31T11:13:53.834Z",
      data: {
        turnId: "0",
        parentToolCallId: "call_copilot_task_01",
      },
    },
    {
      type: "assistant.turn_start",
      agentId: "b41689e0-2d21-4a24-9819-b980eaa1d493",
      id: "93e6617e-1bd4-433c-aabc-7134bc97f3f6",
      timestamp: "2026-12-31T11:13:53.834Z",
      data: {
        turnId: "1",
        agentMode: "interactive",
        parentToolCallId: "call_copilot_task_01",
      },
    },
    {
      type: "assistant.message",
      agentId: "b41689e0-2d21-4a24-9819-b980eaa1d493",
      id: "ca33f9c1-0d37-4277-94cf-9189d941d968",
      timestamp: "2026-12-31T11:13:54.361Z",
      data: {
        messageId: "3fac3b9a-cefa-47af-8c45-d26599d98868",
        model: "gpt-6-luna",
        content: "hello phase0a",
        toolRequests: [],
        turnId: "1",
        phase: "final_answer",
      },
    },
    {
      type: "assistant.turn_end",
      agentId: "b41689e0-2d21-4a24-9819-b980eaa1d493",
      id: "727d53a0-e3da-44e3-907f-6faa4a16704d",
      timestamp: "2026-12-31T11:13:54.362Z",
      data: {
        turnId: "1",
        parentToolCallId: "call_copilot_task_01",
      },
    },
    {
      type: "subagent.completed",
      agentId: "b41689e0-2d21-4a24-9819-b980eaa1d493",
      id: "68e60d8a-dbb9-4117-ac0c-35eebcacf094",
      timestamp: "2026-12-31T11:13:54.363Z",
      data: {
        toolCallId: "call_copilot_task_01",
        agentName: "explore",
        agentDisplayName: "read-readme",
        model: "gpt-6-luna",
        totalToolCalls: 1,
        totalTokens: 9257,
        durationMs: 2180,
      },
    },
    {
      type: "system.notification",
      id: "ce309d8d-948b-41ea-a6ef-07b4cf1ff609",
      timestamp: "2026-12-31T11:13:54.426Z",
      data: {
        content:
          '<system_notification>\nAgent "read-readme" (explore) has finished processing and is now idle.\n</system_notification>',
        kind: {
          type: "agent_idle",
          agentId: "b41689e0-2d21-4a24-9819-b980eaa1d493",
          agentType: "explore",
          displayName: "read-readme",
          description: "Read workspace README text",
        },
      },
    },
  ],

  /** Disk `events.jsonl` correlation records for Session 2 subagent permission approval. */
  subagentPermissionDiskRecords: [
    {
      type: "tool.execution_start",
      agentId: "9b77dd8d-21d2-4764-889e-dd020d6b9a6f",
      id: "7e184356-0c5a-4522-aabe-c4ebf965e4fd",
      timestamp: "2026-12-31T11:17:54.722Z",
      data: {
        toolCallId: "toolu_01CopSubBash0000000001",
        toolName: "bash",
        arguments: {
          command: "echo COP_SUB_OK > /workspace/demo/copilot-sub-perm.txt",
          description: "Write permission test file",
        },
        turnId: "0",
      },
    },
    {
      type: "permission.requested",
      agentId: "9b77dd8d-21d2-4764-889e-dd020d6b9a6f",
      id: "7634d384-3c3d-4abe-af24-df6c38452118",
      timestamp: "2026-12-31T11:17:54.755Z",
      data: {
        requestId: "7634d384-3c3d-4abe-af24-df6c38452118",
        permissionRequest: {
          kind: "shell",
          toolCallId: "toolu_01CopSubBash0000000001",
          fullCommandText:
            "echo COP_SUB_OK > /workspace/demo/copilot-sub-perm.txt",
          shellType: "bash",
          intention: "Write permission test file",
        },
      },
    },
  ],
} as const;

export const ANTIGRAVITY_BACKGROUND_TASK_FIXTURES = {
  parentConversationId: "33333333-4444-4555-8666-777777777777",
  childConversationId: "44444444-5555-4666-8777-888888888888",

  /**
   * Subagent ACP permission request delivered on the parent session stream with
   * `toolCall.toolCallId = "<childConversationId>:<rawCallId>"`.
   */
  subagentPermissionRequestAcp: {
    id: "3",
    method: "session/request_permission",
    params: {
      sessionId: "33333333-4444-4555-8666-777777777777",
      toolCall: {
        sessionUpdate: "tool_call",
        toolCallId:
          "44444444-5555-4666-8777-888888888888:call_demo_subagent_01",
        name: "run_command",
        args: {
          CommandLine: "echo AGY_SUB_OK",
          WaitMsBeforeAsync: 5000,
          toolSummary: "Echo test string",
        },
        status: "pending",
        kind: "execute",
        title: "echo AGY_SUB_OK",
        rawInput: {
          CommandLine: "echo AGY_SUB_OK",
          WaitMsBeforeAsync: 5000,
          toolSummary: "Echo test string",
        },
      },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    },
  },

  /** `conversation_summaries.db` rows for parent waiting, parent idle, and nested child. */
  conversationSummaryWaitingPermission: {
    conversation_id: "33333333-4444-4555-8666-777777777777",
    status: "CASCADE_RUN_STATUS_RUNNING",
    has_waiting_steps: 1,
    not_fully_idle: 1,
    nesting_depth: 0,
    parent_conversation_id: "",
  },

  conversationSummaryIdle: {
    conversation_id: "33333333-4444-4555-8666-777777777777",
    status: "CASCADE_RUN_STATUS_IDLE",
    has_waiting_steps: 0,
    not_fully_idle: 0,
    nesting_depth: 0,
    parent_conversation_id: "",
  },

  childConversationSummaryIdle: {
    conversation_id: "44444444-5555-4666-8777-888888888888",
    status: "CASCADE_RUN_STATUS_IDLE",
    has_waiting_steps: 0,
    not_fully_idle: 0,
    nesting_depth: 1,
    parent_conversation_id: "33333333-4444-4555-8666-777777777777",
  },

  /** `.system_generated/subagents/<childId>.json` descriptor (note stale `SUBAGENT_STATE_ALIVE`). */
  subagentDescriptor: {
    conversationId: "44444444-5555-4666-8777-888888888888",
    subagentDescriptor: {
      typeName: "self",
      role: "Probe Helper",
    },
    state: "SUBAGENT_STATE_ALIVE",
    spawnStepIndex: 11,
    workspaceUris: ["file:///workspace/demo"],
  },

  /** `transcript_full.jsonl` records for background shell start, completion, subagent spawn, and reply. */
  transcriptRecords: [
    {
      step_index: 2,
      source: "MODEL",
      type: "GENERIC",
      status: "RUNNING",
      created_at: "2026-12-31T11:13:38Z",
      content:
        "Created At: 2026-12-31T11:13:38+00:00\nTool is running as a background task with task id: 33333333-4444-4555-8666-777777777777/task-2\nTask Description: sleep 60\nTask logs are available at: file:///home/user/.gemini/antigravity-cli/brain/33333333-4444-4555-8666-777777777777/.system_generated/tasks/task-2.log",
    },
    {
      step_index: 5,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: "2026-12-31T11:14:38Z",
      content:
        'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T11:14:38Z sender=33333333-4444-4555-8666-777777777777/task-2 priority=MESSAGE_PRIORITY_HIGH content=Task id "33333333-4444-4555-8666-777777777777/task-2" finished with result:\nDuration: 1m0s\nCommand exited with code 0.\n\nNo output from the command.\nLog: file:///home/user/.gemini/antigravity-cli/brain/33333333-4444-4555-8666-777777777777/.system_generated/tasks/task-2.log\n</SYSTEM_MESSAGE>',
    },
    {
      step_index: 11,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-12-31T11:14:55Z",
      content:
        'Created At: 2026-12-31T11:14:55+00:00\nCompleted At: 2026-12-31T11:14:55+00:00\nCreated the following subagent:\n{\n  "conversationId": "44444444-5555-4666-8777-888888888888",\n  "logAbsoluteUri": "file:///home/user/.gemini/antigravity-cli/brain/44444444-5555-4666-8777-888888888888/.system_generated/logs/transcript.jsonl",\n  "workspaceUris": [\n    "file:///workspace/demo"\n  ]\n}\nThe subagent will send you a message when it has completed its task or requires guidance. There is no need to poll for its response.',
    },
    {
      step_index: 13,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: "2026-12-31T11:15:09Z",
      content:
        "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T11:15:09Z sender=44444444-5555-4666-8777-888888888888 priority=MESSAGE_PRIORITY_HIGH content=AGY_SUB_OK\n</SYSTEM_MESSAGE>",
    },
  ],
} as const;
