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
import { openSafeRegularFile } from "../../agents/drivers/pathSafety";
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

  test("openSafeRegularFile mtimeMs matches fs.stat().mtimeMs for sub-millisecond timestamps", async () => {
    const filePath = path.join(tmpDir, "mtime-precision.jsonl");
    await fs.writeFile(filePath, '{"hello":"world"}\n', "utf8");
    // Exercise several sub-millisecond timestamps where naive Number(mtimeNs)/1e6
    // diverges from Node's Stats.mtimeMs due to 53-bit float rounding of ~1.7e18 ns.
    for (const sec of [
      1798898937.697852, 1798898937.123456, 1798898937.999744,
    ]) {
      await fs.utimes(filePath, sec, sec);
      const nodeStat = await fs.stat(filePath);
      const opened = await openSafeRegularFile(filePath, 1024);
      try {
        assert.strictEqual(
          opened.mtimeMs,
          nodeStat.mtimeMs,
          `expected openSafeRegularFile mtimeMs to match fs.stat().mtimeMs for ${sec}`,
        );
      } finally {
        await opened.fh.close();
      }
    }
  });

  test("main tail detects same-or-larger and equal-size/mtime inode replacements, preserves hooks across oversized recovery, and rotates tasks cleanly (D2)", async () => {
    const sid = "33333333-3333-4333-8333-000000000d20";
    const filePath = await writeClaudeSessionFile(
      tmpDir,
      "-workspace-inode-test",
      sid,
      [
        {
          type: "user",
          sessionId: sid,
          cwd: "/workspace/inode-test",
          uuid: "u1",
          timestamp: "2026-12-10T03:00:00.000Z",
          message: { role: "user", content: "Original prompt" },
        },
        {
          type: "assistant",
          sessionId: sid,
          uuid: "a1",
          timestamp: "2026-12-10T03:00:01.000Z",
          message: {
            id: "msg_orig",
            role: "assistant",
            stop_reason: "tool_use",
            content: [
              { type: "text", text: "Original reply" },
              {
                type: "tool_use",
                id: "call_main_bg_1",
                name: "Bash",
                input: { command: "sleep 60", run_in_background: true },
              },
            ],
          },
        },
        {
          type: "user",
          sessionId: sid,
          uuid: "u_tr_1",
          timestamp: "2026-12-10T03:00:02.000Z",
          toolUseResult: {
            backgroundTaskId: "main-bg-1",
            command: "sleep 60",
          },
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "call_main_bg_1",
                content: "started",
              },
            ],
          },
        },
      ],
    );

    const streamed: SessionStreamEvent[] = [];
    const driver = new ClaudeDriver({
      getClaudeHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPidAlive: () => false,
      isAwayModeActive: () => true,
      getHookSecretGeneration: () => 1,
      fallbackPollMs: 60_000,
      hookFollowUpPollDelayMs: 0,
      tailerOptions: { maxUnreadBytes: 1200 },
    });
    driver.setOnTaskStateChanged((nativeId, snapshot) => {
      if (nativeId === sid) {
        streamed.push({ kind: "task_state", snapshot });
      }
    });
    driver.startWatching(
      () => undefined,
      (nativeId, ev) => {
        if (nativeId === sid) {
          streamed.push(ev);
        }
      },
    );

    const ac = new AbortController();
    let hookPromise: Promise<unknown> | undefined;
    try {
      driver.watchSession(sid);
      const initial = await driver.getEvents(sid, 0);
      assert.ok(
        initial.some(
          (e) => e.type === "assistant_text" && e.text === "Original reply",
        ),
        "expected initial transcript event",
      );
      const initialSnap = driver.getCachedTaskSnapshot(sid);
      assert.ok(
        initialSnap?.tasks.some((t) => t.id === "shell-main-bg-1"),
        "expected initial cached main disk task",
      );

      // 1) Atomic rename replacement with a STRICTLY LARGER file (different inode)
      //    must trigger `reset` and replay from seq 1 instead of reading a stale offset suffix.
      const tmpReplace1 = `${filePath}.tmp1`;
      const replacement1 = [
        {
          type: "user",
          sessionId: sid,
          cwd: "/workspace/inode-test",
          uuid: "u-rep-1",
          timestamp: "2026-12-10T03:01:00.000Z",
          message: {
            role: "user",
            content:
              "Replaced prompt with extra padding so new inode exceeds prior size and carries a task.",
          },
        },
        {
          type: "assistant",
          sessionId: sid,
          uuid: "a-rep-1",
          timestamp: "2026-12-10T03:01:01.000Z",
          message: {
            id: "msg_rep_1",
            role: "assistant",
            stop_reason: "tool_use",
            content: [
              {
                type: "text",
                text: "Replaced reply after atomic rename with larger inode.",
              },
              {
                type: "tool_use",
                id: "call_main_bg_2",
                name: "Bash",
                input: { command: "sleep 90", run_in_background: true },
              },
            ],
          },
        },
        {
          type: "user",
          sessionId: sid,
          uuid: "u_tr_2",
          timestamp: "2026-12-10T03:01:02.000Z",
          toolUseResult: {
            backgroundTaskId: "main-bg-2",
            command: "sleep 90",
          },
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "call_main_bg_2",
                content: "started",
              },
            ],
          },
        },
      ];
      await fs.writeFile(
        tmpReplace1,
        replacement1.map((r) => JSON.stringify(r)).join("\n") + "\n",
        "utf8",
      );
      await fs.rename(tmpReplace1, filePath);

      const postReplace1 = await driver.getEvents(sid, 0);
      assert.strictEqual(postReplace1[0]?.seq, 1);
      assert.ok(
        postReplace1.some(
          (e) =>
            e.type === "assistant_text" &&
            e.text.includes("Replaced reply after atomic rename"),
        ),
        "expected replaced inode contents to be replayed from seq 1",
      );
      assert.strictEqual(
        postReplace1.some(
          (e) => e.type === "assistant_text" && e.text === "Original reply",
        ),
        false,
        "old inode events must be cleared after atomic replacement",
      );
      assert.strictEqual(
        streamed.filter((e) => e.kind === "reset").length,
        1,
        "expected reset event on larger-inode atomic replacement",
      );

      // 1b) Equal-size, equal-mtime atomic inode replacement must be detected by `runFallbackPoll`
      //     (without relying on `fs.watch` or an explicit `getEvents()` poll).
      const fixedSec = 1798898940;
      await fs.utimes(filePath, fixedSec, fixedSec);
      await driver.getEvents(sid, 0);
      const preEqStat = await fs.stat(filePath, { bigint: true });
      const eqContent = (await fs.readFile(filePath, "utf8")).replace(
        "Replaced reply after atomic rename with larger inode.",
        "Equal-sz reply after atomic rename with exact  bytes.",
      );
      assert.strictEqual(
        BigInt(Buffer.byteLength(eqContent, "utf8")),
        preEqStat.size,
        "equal-size test fixture must preserve exact byte size",
      );
      const driverInternal = driver as unknown as {
        dirWatchers: Map<string, { close(): void }>;
        debounceTimers: Map<string, NodeJS.Timeout>;
        runFallbackPoll(): Promise<void>;
      };
      for (const w of driverInternal.dirWatchers.values()) {
        w.close();
      }
      driverInternal.dirWatchers.clear();
      for (const t of driverInternal.debounceTimers.values()) {
        clearTimeout(t);
      }
      driverInternal.debounceTimers.clear();
      const tmpEq = `${filePath}.tmpeq`;
      await fs.writeFile(tmpEq, eqContent, "utf8");
      await fs.utimes(tmpEq, fixedSec, fixedSec);
      await fs.rename(tmpEq, filePath);
      const postEqStat = await fs.stat(filePath, { bigint: true });
      assert.strictEqual(postEqStat.size, preEqStat.size);
      assert.strictEqual(postEqStat.mtimeNs, preEqStat.mtimeNs);
      assert.notStrictEqual(postEqStat.ino, preEqStat.ino);

      const streamedBeforeEq = streamed.length;
      await driverInternal.runFallbackPoll();
      const eqStreamSlice = streamed.slice(streamedBeforeEq);
      assert.ok(
        eqStreamSlice.some((e) => e.kind === "reset"),
        "runFallbackPoll itself must emit reset on equal-size/equal-mtime inode replacement",
      );
      assert.ok(
        eqStreamSlice.some(
          (e) =>
            e.kind === "event" &&
            e.event.type === "assistant_text" &&
            e.event.text.includes("Equal-sz reply after atomic rename"),
        ),
        "runFallbackPoll itself must stream replaced events before any getEvents() call",
      );
      assert.strictEqual(
        streamed.filter((e) => e.kind === "reset").length,
        2,
        "expected reset event on equal-size/equal-mtime atomic replacement",
      );

      const preOversizedSnap = driver.getCachedTaskSnapshot(sid);
      assert.ok(
        preOversizedSnap?.tasks.some((t) => t.id === "shell-main-bg-2"),
        "expected cached main disk task before oversized replacement",
      );
      const preOversizedGen = preOversizedSnap!.generation;

      // Register a pending external hook interaction before oversized replacement.
      hookPromise = driver.handleExternalPermissionHook(
        {
          hook_event_name: "PermissionRequest",
          session_id: sid,
          cwd: "/workspace/inode-test",
          tool_name: "Bash",
          tool_input: { command: "echo stay-pending" },
        },
        1,
        ac.signal,
      );
      for (
        let i = 0;
        i < 40 && driver.getPendingInteractions(sid).length === 0;
        i++
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.strictEqual(
        driver.getPendingInteractions(sid).length,
        1,
        "expected pending hook interaction before oversized replacement",
      );

      // 2) Atomic rename replacement with an OVERSIZED file (> maxUnreadBytes)
      //    must invalidate obsolete cached events & task snapshot with a single `reset`
      //    (reset before cleared task_state) and stay silent on repeated/subsequent oversized polls.
      const eventsBeforeOversized = streamed.length;
      const tmpReplace2 = `${filePath}.tmp2`;
      await fs.writeFile(
        tmpReplace2,
        `${JSON.stringify({
          type: "assistant",
          sessionId: sid,
          uuid: "a-huge",
          timestamp: "2026-12-10T03:02:00.000Z",
          message: {
            id: "msg_huge",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "X".repeat(1600) }],
          },
        })}\n`,
        "utf8",
      );
      await fs.rename(tmpReplace2, filePath);

      const afterOversized = await driver.getEvents(sid, 0);
      assert.deepStrictEqual(
        afterOversized,
        [],
        "oversized inode replacement must clear obsolete main tail events",
      );
      assert.strictEqual(
        streamed.filter((e) => e.kind === "reset").length,
        3,
        "expected a single reset on oversized inode replacement",
      );
      const afterOversizedSnap = driver.getCachedTaskSnapshot(sid);
      assert.deepStrictEqual(
        afterOversizedSnap?.tasks,
        [],
        "oversized replacement must clear cached main tasks",
      );
      assert.notStrictEqual(
        afterOversizedSnap?.generation,
        preOversizedGen,
        "oversized replacement must rotate main task snapshot generation",
      );
      const oversizedSlice = streamed.slice(eventsBeforeOversized);
      const resetIdx = oversizedSlice.findIndex((e) => e.kind === "reset");
      const clearedSnapIdx = oversizedSlice.findIndex(
        (e) =>
          e.kind === "task_state" &&
          e.snapshot.tasks.length === 0 &&
          e.snapshot.generation !== preOversizedGen,
      );
      assert.ok(
        resetIdx !== -1 && clearedSnapIdx > resetIdx,
        "expected reset before cleared main task_state",
      );
      const invalidatedGen = afterOversizedSnap!.generation;

      // Repeated poll over the same oversized inode AND replacement with another
      // oversized inode must NOT emit another reset or rotate generation again.
      assert.deepStrictEqual(await driver.getEvents(sid, 0), []);
      const tmpReplace2b = `${filePath}.tmp2b`;
      await fs.writeFile(
        tmpReplace2b,
        `${JSON.stringify({
          type: "assistant",
          sessionId: sid,
          uuid: "a-huge-2",
          timestamp: "2026-12-10T03:02:10.000Z",
          message: {
            id: "msg_huge_2",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Y".repeat(1650) }],
          },
        })}\n`,
        "utf8",
      );
      await fs.rename(tmpReplace2b, filePath);
      assert.deepStrictEqual(await driver.getEvents(sid, 0), []);
      assert.strictEqual(
        streamed.filter((e) => e.kind === "reset").length,
        3,
        "repeated/subsequent oversized polls while invalidated must not re-emit reset",
      );
      assert.strictEqual(
        driver.getCachedTaskSnapshot(sid)?.generation,
        invalidatedGen,
        "repeated oversized polls must keep task snapshot generation stable",
      );

      // 3) In-place rewrite back below maxUnreadBytes containing a historical
      //    `turn_duration` must recover without emitting a duplicate reset AND
      //    must rebase (NOT dismiss) the pending external hook prompt!
      await fs.writeFile(
        filePath,
        [
          {
            type: "user",
            sessionId: sid,
            cwd: "/workspace/inode-test",
            uuid: "u-rec",
            timestamp: "2026-12-10T03:03:00.000Z",
            message: { role: "user", content: "Recovered prompt" },
          },
          {
            type: "assistant",
            sessionId: sid,
            uuid: "a-rec",
            timestamp: "2026-12-10T03:03:01.000Z",
            message: {
              id: "msg_rec",
              role: "assistant",
              stop_reason: "end_turn",
              content: [{ type: "text", text: "Recovered main transcript" }],
            },
          },
          {
            type: "system",
            subtype: "turn_duration",
            timestamp: "2026-12-10T03:03:02.000Z",
            durationMs: 25,
          },
        ]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n",
        "utf8",
      );
      const recovered = await driver.getEvents(sid, 0);
      assert.ok(
        recovered.some(
          (e) =>
            e.type === "assistant_text" &&
            e.text === "Recovered main transcript",
        ),
        "main tail must recover once file returns below maxUnreadBytes",
      );
      assert.strictEqual(
        streamed.filter((e) => e.kind === "reset").length,
        3,
        "in-place recovery after oversized invalidation must not emit a duplicate reset",
      );
      assert.strictEqual(
        driver.getCachedTaskSnapshot(sid)?.generation,
        invalidatedGen,
        "recovery after oversized invalidation must not rotate task generation again",
      );
      assert.strictEqual(
        driver.getPendingInteractions(sid).length,
        1,
        "historical turn_duration in recovered transcript must NOT dismiss pending hook interaction",
      );

      // 4) Subsequent oversized replacement -> atomic-rename recovery (different inode)
      //    must also recover without emitting a second reset or rotating the turn journal.
      const tmpReplace3 = `${filePath}.tmp3`;
      await fs.writeFile(
        tmpReplace3,
        `${JSON.stringify({
          type: "assistant",
          sessionId: sid,
          uuid: "a-huge-3",
          timestamp: "2026-12-10T03:04:00.000Z",
          message: {
            id: "msg_huge_3",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Z".repeat(1600) }],
          },
        })}\n`,
        "utf8",
      );
      await fs.rename(tmpReplace3, filePath);
      assert.deepStrictEqual(await driver.getEvents(sid, 0), []);
      assert.strictEqual(
        streamed.filter((e) => e.kind === "reset").length,
        4,
        "expected reset on second oversized replacement",
      );
      const invalidatedJournalGen = driver.getTurnJournal(sid)?.generation;
      assert.ok(
        invalidatedJournalGen,
        "expected turn journal generation after oversized invalidation",
      );
      const tmpRecoverAtomic = `${filePath}.tmpRec`;
      await fs.writeFile(
        tmpRecoverAtomic,
        `${JSON.stringify({
          type: "assistant",
          sessionId: sid,
          uuid: "a-rec-atomic",
          timestamp: "2026-12-10T03:04:05.000Z",
          message: {
            id: "msg_rec_atomic",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Atomic recovered transcript" }],
          },
        })}\n`,
        "utf8",
      );
      await fs.rename(tmpRecoverAtomic, filePath);
      const atomicRecovered = await driver.getEvents(sid, 0);
      assert.ok(
        atomicRecovered.some(
          (e) =>
            e.type === "assistant_text" &&
            e.text === "Atomic recovered transcript",
        ),
        "expected atomic-rename recovery after oversized invalidation",
      );
      assert.strictEqual(
        streamed.filter((e) => e.kind === "reset").length,
        4,
        "atomic-rename recovery after oversized invalidation must not emit a duplicate reset",
      );
      assert.strictEqual(
        driver.getTurnJournal(sid)?.generation,
        invalidatedJournalGen,
        "atomic-rename recovery must preserve turn journal generation without silent rotation",
      );

      // 5) Oversized replacement -> 0-byte empty recovery -> live append with `turn_duration`
      //    must NOT leave replay flags stuck: the fresh live `turn_duration` must resolve
      //    the pending external hook interaction, and no duplicate reset should be emitted.
      const tmpReplace4 = `${filePath}.tmp4`;
      await fs.writeFile(
        tmpReplace4,
        `${JSON.stringify({
          type: "assistant",
          sessionId: sid,
          uuid: "a-huge-4",
          timestamp: "2026-12-10T03:05:00.000Z",
          message: {
            id: "msg_huge_4",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "W".repeat(1600) }],
          },
        })}\n`,
        "utf8",
      );
      await fs.rename(tmpReplace4, filePath);
      assert.deepStrictEqual(await driver.getEvents(sid, 0), []);
      assert.strictEqual(
        streamed.filter((e) => e.kind === "reset").length,
        5,
        "expected reset on third oversized replacement",
      );
      assert.strictEqual(
        driver.getPendingInteractions(sid).length,
        1,
        "pending hook must survive oversized invalidation before empty recovery",
      );

      // Recover via a 0-byte empty file first, then append a live turn_duration.
      const emptyJournalGen = driver.getTurnJournal(sid)?.generation;
      await fs.writeFile(filePath, "", "utf8");
      assert.deepStrictEqual(await driver.getEvents(sid, 0), []);
      assert.strictEqual(
        streamed.filter((e) => e.kind === "reset").length,
        5,
        "0-byte recovery after oversized invalidation must not emit a duplicate reset",
      );
      assert.strictEqual(
        driver.getTurnJournal(sid)?.generation,
        emptyJournalGen,
        "0-byte recovery must preserve turn journal generation",
      );

      await fs.appendFile(
        filePath,
        `${JSON.stringify({
          type: "system",
          subtype: "turn_duration",
          timestamp: "2026-12-10T03:05:05.000Z",
          durationMs: 42,
        })}\n`,
        "utf8",
      );
      await driver.getEvents(sid, 0);
      assert.strictEqual(
        driver.getPendingInteractions(sid).length,
        0,
        "live turn_duration appended after 0-byte recovery must resolve pending hook interaction",
      );
      assert.strictEqual(
        streamed.filter((e) => e.kind === "reset").length,
        5,
        "live append after 0-byte recovery must not emit a duplicate reset",
      );
    } finally {
      ac.abort();
      await hookPromise?.catch(() => undefined);
      driver.unwatchSession(sid);
      driver.dispose();
    }
  });
});
