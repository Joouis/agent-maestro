import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import {
  ClaudeDriver,
  ClaudeTranscriptNormalizer,
  inferDiscoveredClaudeStatus,
  isCrossOsClaudeMount,
  isForeignPidDomain,
} from "../../agents/drivers/claudeDriver";
import type { SessionDelta, SessionStreamEvent } from "../../agents/types";

async function writeClaudeSessionFile(
  claudeHome: string,
  projectDirName: string,
  sessionId: string,
  records: unknown[],
): Promise<string> {
  const dir = path.join(claudeHome, "projects", projectDirName);
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  await fs.writeFile(
    filePath,
    `${records.map((r) => JSON.stringify(r)).join("\n")}\n`,
    "utf8",
  );
  return filePath;
}

async function writePidRegistryFile(
  claudeHome: string,
  pid: number,
  record: Record<string, unknown>,
): Promise<string> {
  const dir = path.join(claudeHome, "sessions");
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${pid}.json`);
  await fs.writeFile(filePath, JSON.stringify(record), "utf8");
  return filePath;
}

suite("ClaudeDriver Discovery, Normalizer & Live Tail Test Suite", () => {
  let tmpDir: string;

  setup(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-claude-driver-"));
  });

  teardown(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("normalizes multi-line assistant message.id, thinking, semantic tools, tool_results, filters metadata, and handles interrupt markers", () => {
    const normalizer = new ClaudeTranscriptNormalizer(
      "sess-1",
      "2026-12-10T00:00:00.000Z",
    );

    const records = [
      // Non-conversation boilerplate / metadata records that must be filtered
      {
        type: "queue-operation",
        timestamp: "2026-12-10T00:00:00.000Z",
        sessionId: "sess-1",
      },
      {
        type: "api-request",
        timestamp: "2026-12-10T00:00:00.500Z",
        sessionId: "sess-1",
      },
      {
        type: "user",
        isMeta: true,
        timestamp: "2026-12-10T00:00:01.000Z",
        message: { role: "user", content: "meta system prompt" },
      },
      {
        type: "user",
        isCompactSummary: true,
        timestamp: "2026-12-10T00:00:01.100Z",
        message: { role: "user", content: "compacted summary" },
      },
      {
        type: "user",
        isSidechain: true,
        timestamp: "2026-12-10T00:00:01.200Z",
        message: { role: "user", content: "subagent sidechain prompt" },
      },
      {
        type: "user",
        timestamp: "2026-12-10T00:00:01.300Z",
        message: {
          role: "user",
          content:
            "<local-command-caveat>local boilerplate</local-command-caveat>",
        },
      },
      // Real user message
      {
        type: "user",
        uuid: "u-1",
        timestamp: "2026-12-10T00:00:02.000Z",
        message: { role: "user", content: "Inspect README and run tests" },
      },
      // Multi-line assistant message sharing same message.id with stop_reason: null on intermediate lines
      {
        type: "assistant",
        uuid: "a-1",
        timestamp: "2026-12-10T00:00:03.000Z",
        message: {
          id: "msg_01",
          role: "assistant",
          stop_reason: null,
          content: [
            { type: "thinking", thinking: "Need to inspect README first" },
          ],
        },
      },
      {
        type: "assistant",
        uuid: "a-2",
        timestamp: "2026-12-10T00:00:03.100Z",
        message: {
          id: "msg_01",
          role: "assistant",
          stop_reason: null,
          content: [{ type: "text", text: "Let me inspect the repository." }],
        },
      },
      {
        type: "assistant",
        uuid: "a-3",
        timestamp: "2026-12-10T00:00:03.200Z",
        message: {
          id: "msg_01",
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "toolu_read",
              name: "Read",
              input: { file_path: "/workspace/demo/README.md" },
            },
            {
              type: "tool_use",
              id: "toolu_bash",
              name: "Bash",
              input: { command: "pnpm test", description: "Run unit tests" },
            },
            {
              type: "tool_use",
              id: "toolu_edit",
              name: "Edit",
              input: { file_path: "/workspace/demo/src/app.ts" },
            },
            {
              type: "tool_use",
              id: "toolu_grep",
              name: "Grep",
              input: { pattern: "ClaudeDriver" },
            },
            {
              type: "tool_use",
              id: "toolu_web",
              name: "WebFetch",
              input: { url: "https://example.com" },
            },
            {
              type: "tool_use",
              id: "toolu_mcp",
              name: "mcp__github__list_prs",
              input: {},
            },
            {
              type: "tool_use",
              id: "toolu_agent",
              name: "Agent",
              input: { description: "Explore codebase" },
            },
          ],
        },
      },
      // Tool results (wrapped inside a user record)
      {
        type: "user",
        uuid: "u-tr",
        timestamp: "2026-12-10T00:00:04.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_read",
              content: "# Demo Repo",
            },
            {
              type: "tool_result",
              tool_use_id: "toolu_bash",
              is_error: true,
              content: [{ type: "text", text: "1 test failed" }],
            },
          ],
        },
      },
      // Final assistant message
      {
        type: "assistant",
        uuid: "a-4",
        timestamp: "2026-12-10T00:00:05.000Z",
        message: {
          id: "msg_02",
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Done checking everything." }],
        },
      },
      // System turn_duration marker -> idle
      {
        type: "system",
        subtype: "turn_duration",
        timestamp: "2026-12-10T00:00:05.500Z",
      },
      // Second turn interrupted by user
      {
        type: "user",
        uuid: "u-2",
        timestamp: "2026-12-10T00:00:06.000Z",
        message: { role: "user", content: "Run long command" },
      },
      {
        type: "user",
        uuid: "u-int",
        timestamp: "2026-12-10T00:00:07.000Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "[Request interrupted by user]" }],
        },
      },
    ];

    const events = records.flatMap((r) =>
      normalizer.feedLine(JSON.stringify(r)),
    );

    const userMsgs = events.filter((e) => e.type === "user_message");
    assert.strictEqual(userMsgs.length, 2);
    assert.strictEqual(userMsgs[0].text, "Inspect README and run tests");
    assert.strictEqual(userMsgs[1].text, "Run long command");

    const thinking = events.filter((e) => e.type === "assistant_thinking");
    assert.strictEqual(thinking.length, 1);
    assert.strictEqual(thinking[0].text, "Need to inspect README first");

    const texts = events.filter((e) => e.type === "assistant_text");
    assert.strictEqual(texts.length, 2);
    assert.strictEqual(
      texts[0].phase,
      undefined,
      "stop_reason: null intermediate text should leave phase undefined",
    );
    assert.strictEqual(texts[1].phase, "final");

    const toolCalls = events.filter((e) => e.type === "tool_call");
    const kindByCall = Object.fromEntries(
      toolCalls.map((t) => [t.callId, t.kind]),
    );
    assert.deepStrictEqual(kindByCall, {
      toolu_read: "file_read",
      toolu_bash: "command",
      toolu_edit: "file_edit",
      toolu_grep: "search",
      toolu_web: "web",
      toolu_mcp: "mcp",
      toolu_agent: "subagent",
    });

    const toolResults = events.filter((e) => e.type === "tool_result");
    assert.strictEqual(toolResults.length, 2);
    assert.strictEqual(toolResults[0].output, "# Demo Repo");
    assert.strictEqual(toolResults[1].isError, true);
    assert.strictEqual(toolResults[1].output, "1 test failed");

    const statuses = events.filter((e) => e.type === "turn_status");
    assert.strictEqual(statuses.length, 2);
    assert.strictEqual(statuses[0].status, "idle");
    assert.strictEqual(statuses[1].status, "idle");
    assert.strictEqual(normalizer.turnSignal, "idle");
  });

  test("reads a linked AskUserQuestion and explicit user decisions without treating config as approval", async () => {
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-000000000013";
    const questions = [
      {
        header: "Color",
        question: "Choose?",
        options: [{ label: "Blue", description: "Sky" }],
        multiSelect: false,
      },
    ];
    const assistant = (call: string, name: string) => ({
      type: "assistant",
      uuid: call,
      sessionId: id,
      message: {
        role: "assistant",
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id: call, name, input: { questions } }],
      },
    });
    const file = await writeClaudeSessionFile(tmpDir, "-workspace-live", id, [
      {
        type: "user",
        uuid: "u",
        sessionId: id,
        cwd: "/workspace/live",
        message: { role: "user", content: "Start" },
      },
      assistant("ask", "AskUserQuestion"),
      assistant("other", "Read"),
    ]);
    await writePidRegistryFile(tmpDir, 4242, {
      pid: 4242,
      sessionId: id,
      cwd: "/workspace/live",
      status: "busy",
      startedAt: Date.now(),
    });
    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => pid === 4242,
    });
    try {
      const session = (await driver.listSessions(10))[0];
      assert.strictEqual(session.status, "waiting_question");
      assert.strictEqual(session.observedRequestId, "ask");
      await driver.getEvents(id, 0);
      assert.strictEqual(
        (await driver.getSession(id))?.status,
        "waiting_question",
      );
      const result = (call: string, source: string) => ({
        type: "user",
        sessionId: id,
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: call,
              content: "native result",
            },
          ],
        },
        permissionDecision: { source, decision: "accept" },
      });
      await fs.appendFile(
        file,
        [
          assistant("parallel", "Read"),
          {
            ...result("ask", "user_temporary"),
            toolUseResult: {
              questions,
              answers: { "Choose?": "Blue" },
              annotations: {},
            },
          },
          assistant("file", "Edit"),
          result("file", "user_temporary"),
          assistant("auto", "Read"),
          result("auto", "config"),
        ]
          .map((v) => JSON.stringify(v) + "\n")
          .join(""),
      );
      const events = await driver.getEvents(id, 0);
      const results = events.filter((e) => e.type === "tool_result");
      assert.deepStrictEqual(results[0].questionAnswers, { "Choose?": "Blue" });
      assert.deepStrictEqual(
        results.filter((e) => e.approval).map((e) => e.callId),
        ["file"],
      );
      assert.strictEqual(
        (await driver.getSession(id))?.observedRequestId,
        undefined,
      );
      // Exercise a background poll without a competing file watcher forcing a full broadcast.
      const seen: string[] = [];
      (
        driver as unknown as { onSessionCb: (d: SessionDelta) => void }
      ).onSessionCb = ({ session }) => {
        if (session?.observedRequestId) {
          seen.push(session.observedRequestId);
        }
      };
      for (const call of ["second", "third"]) {
        await fs.appendFile(
          file,
          JSON.stringify(assistant(call, "AskUserQuestion")) + "\n",
        );
        await driver.getEvents(id, 0);
      }
      assert.deepStrictEqual(seen, ["second", "third"]);
    } finally {
      driver.dispose();
    }
  });

  test("scans metadata past >64KB head boilerplate, prefers latest custom-title in tail, and resolves deep-link sessions outside top-N", async () => {
    const bigSessionId = "11111111-1111-4111-8111-111111111111";
    // Build > 72 KB of leading non-user boilerplate lines before the real user prompt
    const boilerplate: unknown[] = [];
    for (let i = 0; i < 80; i++) {
      boilerplate.push({
        type: "file-history-snapshot",
        sessionId: bigSessionId,
        cwd: "/workspace/big-repo",
        entrypoint: "cli",
        timestamp: "2026-12-10T01:00:00.000Z",
        payload: "x".repeat(1024),
      });
    }
    boilerplate.push({
      type: "user",
      uuid: "u1",
      timestamp: "2026-12-10T01:00:05.000Z",
      message: { role: "user", content: "Original prompt beyond 64KB" },
    });
    boilerplate.push({
      type: "custom-title",
      customTitle: "First custom title",
      timestamp: "2026-12-10T01:00:06.000Z",
    });
    // Add padding so tail scan starts mid-file and discards the leading partial line
    for (let i = 0; i < 70; i++) {
      boilerplate.push({
        type: "api-request",
        timestamp: "2026-12-10T01:00:10.000Z",
        blob: "y".repeat(1024),
      });
    }
    boilerplate.push({
      type: "custom-title",
      customTitle: "Renamed Latest Title",
      timestamp: "2026-12-10T01:00:20.000Z",
    });
    boilerplate.push({
      type: "assistant",
      uuid: "a1",
      timestamp: "2026-12-10T01:00:21.000Z",
      message: {
        id: "msg_final",
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "All done" }],
      },
    });

    const bigFile = await writeClaudeSessionFile(
      tmpDir,
      "-workspace-big-repo",
      bigSessionId,
      boilerplate,
    );

    // Older deep-link session in a different project directory
    const oldSessionId = "22222222-2222-4222-8222-222222222222";
    const oldFile = await writeClaudeSessionFile(
      tmpDir,
      "-workspace-old-repo",
      oldSessionId,
      [
        {
          type: "user",
          sessionId: oldSessionId,
          cwd: "/workspace/old-repo",
          entrypoint: "vscode",
          timestamp: "2026-12-09T01:00:00.000Z",
          message: { role: "user", content: "Old deep-linked session" },
        },
        {
          type: "system",
          subtype: "turn_duration",
          timestamp: "2026-12-09T01:00:05.000Z",
        },
      ],
    );
    const past = new Date("2026-12-09T01:00:05.000Z");
    await fs.utimes(oldFile, past, past);
    const recent = new Date("2026-12-10T01:00:21.000Z");
    await fs.utimes(bigFile, recent, recent);

    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
    });

    try {
      // Request only limit=1 so oldSessionId is outside top-N
      const listed = await driver.listSessions(1);
      assert.strictEqual(listed.length, 1);
      assert.strictEqual(listed[0].nativeId, bigSessionId);
      assert.strictEqual(listed[0].title, "Renamed Latest Title");
      assert.strictEqual(listed[0].cwd, "/workspace/big-repo");
      assert.strictEqual(listed[0].status, "idle");

      // Deep-link lookup must still find oldSessionId across project dirs
      const deepLinked = await driver.getSession(oldSessionId);
      assert.ok(deepLinked, "expected deep-link getSession to succeed");
      assert.strictEqual(deepLinked.title, "Old deep-linked session");
      assert.strictEqual(deepLinked.source, "vscode");
      assert.strictEqual(deepLinked.cwd, "/workspace/old-repo");
    } finally {
      driver.dispose();
    }
  });

  test("inferDiscoveredClaudeStatus handles busy/idle/unknown PID records, cross-OS mounts, and stale mtimes", () => {
    const nowMs = 1_700_000_000_000;

    assert.strictEqual(
      inferDiscoveredClaudeStatus(
        { pid: 100, status: "busy", crossOs: false },
        undefined,
        nowMs - 60_000,
        nowMs,
      ),
      "running",
    );

    assert.strictEqual(
      inferDiscoveredClaudeStatus(
        { pid: 100, status: "idle", crossOs: false },
        "running",
        nowMs - 500,
        nowMs,
      ),
      "idle",
    );

    // Unknown external status falls back to mtime + lastTurnSignal
    assert.strictEqual(
      inferDiscoveredClaudeStatus(
        { pid: 100, status: undefined, crossOs: false },
        "running",
        nowMs - 5_000,
        nowMs,
      ),
      "running",
    );
    assert.strictEqual(
      inferDiscoveredClaudeStatus(
        { pid: 100, status: undefined, crossOs: false },
        "idle",
        nowMs - 5_000,
        nowMs,
      ),
      "idle",
    );

    // Cross-OS owner uses 2-minute recency heuristic instead of trusting potentially stale status
    assert.strictEqual(
      inferDiscoveredClaudeStatus(
        { pid: 100, status: "busy", crossOs: true },
        "running",
        nowMs - 5_000,
        nowMs,
      ),
      "running",
    );
    assert.strictEqual(
      inferDiscoveredClaudeStatus(
        { pid: 100, status: "busy", crossOs: true },
        "running",
        nowMs - 150_000,
        nowMs,
      ),
      "idle",
    );
    assert.strictEqual(
      inferDiscoveredClaudeStatus(
        { pid: 100, status: "busy", crossOs: true },
        "idle",
        nowMs - 5_000,
        nowMs,
      ),
      "idle",
    );

    // No live owner is idle even if file was touched 2s ago
    assert.strictEqual(
      inferDiscoveredClaudeStatus(undefined, "running", nowMs - 2_000, nowMs),
      "idle",
    );
  });

  test("cross-OS mount and foreign pidDomain helpers detect Linux/WSL and Windows UNC paths", () => {
    assert.strictEqual(
      isCrossOsClaudeMount("/mnt/c/Users/dev/.claude", "linux"),
      true,
    );
    assert.strictEqual(
      isCrossOsClaudeMount("/home/dev/.claude", "linux"),
      false,
    );
    assert.strictEqual(
      isCrossOsClaudeMount("\\\\wsl$\\Ubuntu\\home\\dev\\.claude", "win32"),
      true,
    );
    assert.strictEqual(
      isCrossOsClaudeMount(
        "\\\\wsl.localhost\\Ubuntu\\home\\dev\\.claude",
        "win32",
      ),
      true,
    );
    assert.strictEqual(
      isCrossOsClaudeMount("C:\\Users\\dev\\.claude", "win32"),
      false,
    );

    assert.strictEqual(isForeignPidDomain("linux:abc:pid:1", "linux"), false);
    assert.strictEqual(isForeignPidDomain("win32:abc:pid:1", "linux"), true);
    assert.strictEqual(isForeignPidDomain("windows:abc:pid:1", "linux"), true);
    assert.strictEqual(isForeignPidDomain("windows:abc:pid:1", "win32"), false);
    assert.strictEqual(isForeignPidDomain("darwin:abc:pid:1", "darwin"), false);
    assert.strictEqual(isForeignPidDomain("macos:abc:pid:1", "darwin"), false);
    assert.strictEqual(isForeignPidDomain("linux:abc:pid:1", "darwin"), true);
    assert.strictEqual(isForeignPidDomain(undefined, "linux"), false);
  });

  test("live tails appended JSONL lines and emits incremental session deltas and events", async () => {
    const sessionId = "33333333-3333-4333-8333-333333333333";
    const filePath = await writeClaudeSessionFile(
      tmpDir,
      "-workspace-live",
      sessionId,
      [
        {
          type: "user",
          uuid: "u1",
          sessionId,
          cwd: "/workspace/live",
          entrypoint: "cli",
          timestamp: "2026-12-10T02:00:00.000Z",
          message: { role: "user", content: "Start watching" },
        },
      ],
    );
    await writePidRegistryFile(tmpDir, 4242, {
      pid: 4242,
      sessionId,
      cwd: "/workspace/live",
      status: "busy",
      startedAt: Date.now(),
    });

    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: (pid) => pid === 4242,
      watchDebounceMs: 25,
      fallbackPollMs: 50,
    });

    const deltas: SessionDelta[] = [];
    const streamed: SessionStreamEvent[] = [];

    driver.startWatching(
      (delta) => deltas.push(delta),
      (nativeId, ev) => {
        if (nativeId === sessionId) {
          streamed.push(ev);
        }
      },
    );

    try {
      // Register the same subscription as the SSE route before an initial
      // scan or fallback poll can consume an append without a listener.
      driver.watchSession(sessionId);
      const initial = await driver.getEvents(sessionId, 0);
      assert.strictEqual(initial.length, 1);
      assert.strictEqual(initial[0].type, "user_message");

      const sessionBefore = await driver.getSession(sessionId);
      assert.strictEqual(sessionBefore?.status, "running");
      assert.strictEqual(sessionBefore?.lockState, "busy");
      assert.strictEqual(sessionBefore?.capabilities.interruptTurn, false);

      // Append an assistant reply and turn_duration
      const appended = [
        {
          type: "assistant",
          uuid: "a1",
          timestamp: "2026-12-10T02:00:01.000Z",
          message: {
            id: "msg_live_1",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Streamed answer" }],
          },
        },
        {
          type: "system",
          subtype: "turn_duration",
          timestamp: "2026-12-10T02:00:01.500Z",
        },
      ];
      await fs.appendFile(
        filePath,
        `${appended.map((r) => JSON.stringify(r)).join("\n")}\n`,
        "utf8",
      );

      // Wait for watch/poll to pick up appended lines
      const deadline = Date.now() + 2000;
      while (
        !streamed.some(
          (e) =>
            e.kind === "event" &&
            e.event.type === "assistant_text" &&
            e.event.text === "Streamed answer",
        ) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }

      assert.ok(
        streamed.some(
          (e) =>
            e.kind === "event" &&
            e.event.type === "assistant_text" &&
            e.event.text === "Streamed answer",
        ),
        "expected live-tailed assistant_text event",
      );
      assert.ok(deltas.length > 0, "expected session_upsert delta");
    } finally {
      driver.dispose();
    }
  });

  test("rejects path-traversal nativeId values and preserves emitEvents on overlapping tail polls", async () => {
    // Write a .jsonl file OUTSIDE `<claudeHome>/projects`
    const outsideFile = path.join(tmpDir, "secret-outside.jsonl");
    await fs.writeFile(
      outsideFile,
      `${JSON.stringify({
        type: "user",
        sessionId: "secret-outside",
        cwd: tmpDir,
        timestamp: "2026-12-10T02:00:00.000Z",
        message: { role: "user", content: "Top secret outside projects" },
      })}\n`,
      "utf8",
    );

    const sessId = "44444444-4444-4444-8444-444444444444";
    const filePath = await writeClaudeSessionFile(
      tmpDir,
      "-workspace-overlap",
      sessId,
      [
        {
          type: "user",
          uuid: "u1",
          sessionId: sessId,
          cwd: "/workspace/overlap",
          timestamp: "2026-12-10T02:00:00.000Z",
          message: { role: "user", content: "Initial line" },
        },
      ],
    );

    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
    });

    const streamed: SessionStreamEvent[] = [];
    driver.startWatching(
      () => undefined,
      (id, ev) => {
        if (id === sessId) {
          streamed.push(ev);
        }
      },
    );

    try {
      // Traversal nativeIds and symlinks pointing outside projects/ must never be read
      const symlinkId = "99999999-9999-4999-8999-999999999999";
      const symlinkPath = path.join(
        tmpDir,
        "projects",
        "-workspace-overlap",
        `${symlinkId}.jsonl`,
      );
      await fs.symlink(outsideFile, symlinkPath);
      assert.strictEqual(await driver.getSession(symlinkId), undefined);
      assert.deepStrictEqual(await driver.getEvents(symlinkId, 0), []);
      await fs.rm(symlinkPath, { force: true });

      assert.strictEqual(
        await driver.getSession("../../secret-outside"),
        undefined,
      );
      assert.deepStrictEqual(
        await driver.getEvents("../../secret-outside", 0),
        [],
      );
      assert.strictEqual(
        await driver.getSession("..\\..\\secret-outside"),
        undefined,
      );

      // Prime active tail, register active viewer, and verify SEQUENTIAL getSession()
      // after an append still emits the newly consumed event to SSE subscribers.
      await driver.getEvents(sessId, 0);
      driver.watchSession(sessId);
      await fs.appendFile(
        filePath,
        `${JSON.stringify({
          type: "assistant",
          uuid: "a-seq-watch",
          timestamp: "2026-12-10T02:00:02.000Z",
          message: {
            id: "msg_seq_watch",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Sequential watch event" }],
          },
        })}\n`,
        "utf8",
      );
      await driver.getSession(sessId);
      assert.ok(
        streamed.some(
          (e) =>
            e.kind === "event" &&
            e.event.type === "assistant_text" &&
            e.event.text === "Sequential watch event",
        ),
        "sequential getSession() on a watched session must broadcast newly consumed events",
      );
      driver.unwatchSession(sessId);
      const active = (
        driver as unknown as {
          activeTails: Map<string, unknown>;
          pollActiveTail: (s: unknown, emit: boolean) => Promise<void>;
        }
      ).activeTails.get(sessId);
      assert.ok(active);

      await fs.appendFile(
        filePath,
        `${JSON.stringify({
          type: "assistant",
          uuid: "a-overlap",
          timestamp: "2026-12-10T02:00:05.000Z",
          message: {
            id: "msg_ov",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Must not be dropped" }],
          },
        })}\n`,
        "utf8",
      );

      // Kick off non-emitting poll first, immediately followed by emitting poll while first is in flight
      const p1 = (
        driver as unknown as {
          pollActiveTail: (s: unknown, emit: boolean) => Promise<void>;
        }
      ).pollActiveTail(active, false);
      const p2 = (
        driver as unknown as {
          pollActiveTail: (s: unknown, emit: boolean) => Promise<void>;
        }
      ).pollActiveTail(active, true);
      await Promise.all([p1, p2]);

      // Append one more line after overlap and ensure sticky pendingEmit was consumed cleanly
      await fs.appendFile(
        filePath,
        `${JSON.stringify({
          type: "assistant",
          uuid: "a-overlap-2",
          timestamp: "2026-12-10T02:00:06.000Z",
          message: {
            id: "msg_ov_2",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Second overlapped line" }],
          },
        })}\n`,
        "utf8",
      );
      // Overlap again: emit=false starts reading line 2 while emit=true arrives mid-read
      const tailState = active as {
        tailer: { readNewLines: () => Promise<unknown> };
      };
      const origRead = tailState.tailer.readNewLines.bind(tailState.tailer);
      let firstCall = true;
      let triggerSecond: (() => void) | undefined;
      let signalEnteredFirstRead: (() => void) | undefined;
      const enteredFirstRead = new Promise<void>((resolve) => {
        signalEnteredFirstRead = resolve;
      });
      tailState.tailer.readNewLines = async () => {
        if (firstCall) {
          firstCall = false;
          // Hold first read briefly so second (emit=true) queues behind it,
          // then write line 3 before the queued second read runs.
          const waitForTrigger = new Promise<void>((resolve) => {
            triggerSecond = resolve;
          });
          signalEnteredFirstRead?.();
          await waitForTrigger;
          await fs.appendFile(
            filePath,
            `${JSON.stringify({
              type: "assistant",
              uuid: "a-overlap-3",
              timestamp: "2026-12-10T02:00:07.000Z",
              message: {
                id: "msg_ov_3",
                role: "assistant",
                stop_reason: "end_turn",
                content: [{ type: "text", text: "Queued emitting line" }],
              },
            })}\n`,
            "utf8",
          );
        }
        return origRead();
      };

      const pollA = (
        driver as unknown as {
          pollActiveTail: (s: unknown, emit: boolean) => Promise<void>;
        }
      ).pollActiveTail(active, false);
      await enteredFirstRead;
      const pollB = (
        driver as unknown as {
          pollActiveTail: (s: unknown, emit: boolean) => Promise<void>;
        }
      ).pollActiveTail(active, true);
      triggerSecond?.();
      await Promise.all([pollA, pollB]);

      assert.ok(
        streamed.some(
          (e) =>
            e.kind === "event" &&
            e.event.type === "assistant_text" &&
            e.event.text === "Queued emitting line",
        ),
        "events read during queued emitting poll must not be dropped",
      );
    } finally {
      driver.dispose();
    }
  });

  test("preserves first non-empty entrypoint source across blank preludes and subsequent sdk-cli lines in both normalizer and metadata scan", async () => {
    for (const [firstEntrypoint, expectedSource] of [
      ["cli", "cli"],
      ["podium", "podium"],
    ] as const) {
      const sid = `33333333-3333-4333-8333-${firstEntrypoint === "cli" ? "000000000001" : "000000000002"}`;
      const records = [
        {
          type: "file-history-snapshot",
          sessionId: sid,
          entrypoint: "   ",
          timestamp: "2026-12-10T02:59:59.000Z",
        },
        {
          type: "user",
          sessionId: sid,
          cwd: "/workspace/source-test",
          entrypoint: firstEntrypoint,
          uuid: "u1",
          timestamp: "2026-12-10T03:00:00.000Z",
          message: { role: "user", content: "Initial turn" },
        },
        {
          type: "assistant",
          sessionId: sid,
          cwd: "/workspace/source-test",
          entrypoint: firstEntrypoint,
          uuid: "a1",
          timestamp: "2026-12-10T03:00:02.000Z",
          message: {
            id: "msg_1",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "First reply" }],
          },
        },
        {
          type: "user",
          sessionId: sid,
          cwd: "/workspace/source-test",
          entrypoint: "sdk-cli",
          uuid: "u2",
          timestamp: "2026-12-10T03:01:00.000Z",
          message: { role: "user", content: "Resumed from Podium" },
        },
      ];

      // 1. Live tail normalizer must lock onto the first entrypoint (including "cli").
      const normalizer = new ClaudeTranscriptNormalizer(
        sid,
        "2026-12-10T03:00:00.000Z",
      );
      for (const rec of records) {
        normalizer.feedLine(JSON.stringify(rec));
      }
      const nowMs = Date.parse("2026-12-10T03:02:00.000Z");
      assert.strictEqual(
        normalizer.buildSession(nowMs, nowMs).source,
        expectedSource,
      );

      // 2. Metadata head scan and active tail must agree.
      await writeClaudeSessionFile(
        tmpDir,
        "-workspace-source-test",
        sid,
        records,
      );
      const driver = new ClaudeDriver({
        getClaudeHome: () => tmpDir,
        checkCliAvailable: async () => true,
        isPidAlive: () => false,
      });
      try {
        const listed = await driver.listSessions(20);
        const found = listed.find((s) => s.nativeId === sid);
        assert.ok(found, `expected ${sid} to be listed`);
        assert.strictEqual(found.source, expectedSource);

        await driver.getEvents(sid, 0);
        const tailed = await driver.getSession(sid);
        assert.ok(tailed, `expected ${sid} to tail`);
        assert.strictEqual(tailed.source, expectedSource);
      } finally {
        driver.dispose();
      }
    }
  });
});
