import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import {
  AgyDriver,
  normalizeAgyTranscriptLine,
  parseAgyAnnotationTitle,
  unwrapAgyUserRequest,
} from "../../agents/drivers/agyDriver";
import type { SessionStreamEvent } from "../../agents/types";

async function seedAgySession(
  agyHome: string,
  sessionId: string,
  options: {
    transcript?: unknown[];
    annotationTitle?: string;
    createConversationPb?: boolean;
    createPresenceLock?: boolean;
  } = {},
): Promise<string> {
  const logsDir = path.join(
    agyHome,
    "brain",
    sessionId,
    ".system_generated",
    "logs",
  );
  await fs.mkdir(logsDir, { recursive: true });
  const transcriptPath = path.join(logsDir, "transcript.jsonl");
  if (options.transcript !== undefined) {
    await fs.writeFile(
      transcriptPath,
      `${options.transcript.map((r) => JSON.stringify(r)).join("\n")}\n`,
      "utf8",
    );
  }
  if (options.annotationTitle !== undefined) {
    const annDir = path.join(agyHome, "annotations");
    await fs.mkdir(annDir, { recursive: true });
    await fs.writeFile(
      path.join(annDir, `${sessionId}.pbtxt`),
      `title: "${options.annotationTitle}"\n`,
      "utf8",
    );
  }
  if (options.createConversationPb !== false) {
    const convDir = path.join(agyHome, "conversations");
    await fs.mkdir(convDir, { recursive: true });
    await fs.writeFile(path.join(convDir, `${sessionId}.db`), "db", "utf8");
  }
  if (options.createPresenceLock) {
    const presDir = path.join(agyHome, "presence");
    await fs.mkdir(presDir, { recursive: true });
    await fs.writeFile(path.join(presDir, `${sessionId}.lock`), "", "utf8");
  }
  return transcriptPath;
}

suite("AgyDriver Discovery, Normalizer & Live Tail Test Suite", () => {
  let tmpDir: string;

  setup(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-agy-driver-"));
  });

  teardown(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("unwraps <USER_REQUEST> and strips <ADDITIONAL_METADATA>, parses pbtxt titles, and normalizes FIFO PLANNER_RESPONSE + GENERIC lines including RUNNING & CANCELED", () => {
    assert.strictEqual(
      unwrapAgyUserRequest(
        "<USER_REQUEST>\nFix the login bug\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ncwd: /repo\n</ADDITIONAL_METADATA>",
      ),
      "Fix the login bug",
    );
    assert.strictEqual(
      parseAgyAnnotationTitle('title: "Debug \\"ACP\\" flow"\nother: 1\n'),
      'Debug "ACP" flow',
    );

    const state = {
      seq: 0,
      pendingToolCallIds: [] as Array<{ callId: string; name: string }>,
    };

    const records = [
      // Boilerplate filtered
      {
        step_index: 0,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-10T05:00:00.000Z",
        content: "system prompt",
      },
      {
        step_index: 1,
        type: "CHECKPOINT",
        status: "DONE",
        created_at: "2026-12-10T05:00:00.500Z",
      },
      // Real user prompt
      {
        step_index: 2,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        status: "DONE",
        created_at: "2026-12-10T05:00:01.000Z",
        content:
          "<USER_REQUEST>\nRun commands and check README\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>",
      },
      // Planner response with 3 tool calls: normal DONE, background RUNNING, and CANCELED
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-10T05:00:02.000Z",
        thinking: "Checking files and running commands.",
        content: "I will inspect README and run two tasks.",
        tool_calls: [
          {
            id: "tc-1",
            name: "read_file",
            args: { Path: '"/workspace/demo/README.md"' },
          },
          {
            id: "tc-2",
            name: "run_command",
            args: {
              CommandLine: '"pnpm build"',
              toolSummary: '"Build project"',
            },
          },
          {
            id: "tc-3",
            name: "run_command",
            args: { CommandLine: '"rm -rf /tmp/x"' },
          },
        ],
      },
      // GENERIC 1 -> DONE (pairs with tc-1)
      {
        step_index: 4,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-10T05:00:03.000Z",
        content:
          "Created At: 2026-12-10\nCompleted At: 2026-12-10\n# Demo Repo",
      },
      // GENERIC 2 -> RUNNING permanent background task line (MUST pop tc-2!)
      {
        step_index: 5,
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-10T05:00:03.500Z",
        content: "Tool is running as a background task",
      },
      // GENERIC 3 -> CANCELED (MUST pop tc-3 with isError: true!)
      {
        step_index: 6,
        type: "GENERIC",
        status: "CANCELED",
        created_at: "2026-12-10T05:00:04.000Z",
        content: "Permission denied by user",
      },
      // Final planner response with no tool_calls -> phase: final + turn_status idle
      {
        step_index: 7,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-10T05:00:05.000Z",
        content: "All done.",
        tool_calls: [],
      },
      // Error message record
      {
        step_index: 8,
        type: "ERROR_MESSAGE",
        status: "ERROR",
        created_at: "2026-12-10T05:00:06.000Z",
        content: "Rate limit exceeded",
      },
    ];

    const events = records.flatMap((r) =>
      normalizeAgyTranscriptLine(JSON.stringify(r), state),
    );

    const userMsgs = events.filter((e) => e.type === "user_message");
    assert.strictEqual(userMsgs.length, 1);
    assert.strictEqual(userMsgs[0].text, "Run commands and check README");

    const thinking = events.filter((e) => e.type === "assistant_thinking");
    assert.strictEqual(thinking.length, 1);
    assert.strictEqual(
      thinking[0].text,
      "Checking files and running commands.",
    );

    const assistantTexts = events.filter((e) => e.type === "assistant_text");
    assert.strictEqual(assistantTexts.length, 2);
    assert.strictEqual(assistantTexts[0].phase, "commentary");
    assert.strictEqual(
      assistantTexts[1].phase,
      undefined,
      "PLANNER_RESPONSE without tool_calls omits phase so TranscriptItem promotes pre-tool prose",
    );

    const toolCalls = events.filter((e) => e.type === "tool_call");
    assert.strictEqual(toolCalls.length, 3);
    assert.strictEqual(toolCalls[0].kind, "file_read");
    assert.strictEqual(toolCalls[0].summary, "/workspace/demo/README.md");
    assert.strictEqual(toolCalls[1].kind, "command");
    assert.strictEqual(toolCalls[1].summary, "Build project");

    const toolResults = events.filter((e) => e.type === "tool_result");
    assert.strictEqual(toolResults.length, 3);
    assert.strictEqual(toolResults[0].callId, "agy-step-3-0");
    assert.strictEqual(toolResults[0].output, "# Demo Repo");
    assert.strictEqual(toolResults[0].isError, false);
    assert.strictEqual(toolResults[1].callId, "agy-step-3-1");
    assert.strictEqual(toolResults[1].isError, false);
    assert.strictEqual(toolResults[2].callId, "agy-step-3-2");
    assert.strictEqual(toolResults[2].isError, true);
    assert.strictEqual(
      state.pendingToolCallIds.length,
      0,
      "FIFO queue must stay aligned across DONE, RUNNING, and CANCELED GENERIC lines",
    );

    const statuses = events.filter((e) => e.type === "turn_status");
    assert.ok(statuses.some((s) => s.status === "idle"));
    assert.ok(
      statuses.some(
        (s) => s.status === "error" && s.error === "Rate limit exceeded",
      ),
    );
  });

  test("observes native ask_question while its owner is present and settles the FIFO result", async () => {
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-000000000011";
    const transcript = await seedAgySession(tmpDir, id, {
      createPresenceLock: true,
      transcript: [
        {
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: "Choose",
        },
        {
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            {
              name: "ask_question",
              args: {
                questions: JSON.stringify([
                  {
                    question: "Pick",
                    options: ["Blue", "Green"],
                    is_multi_select: false,
                  },
                ]),
              },
            },
          ],
        },
      ],
    });
    let locked = true;
    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      isPresenceLocked: async () => locked,
      checkCliAvailable: async () => true,
      fetchAcpSessionList: async () => [],
    });
    try {
      const beforeWatch = new Date(Date.now() - 60_000);
      await fs.utimes(transcript, beforeWatch, beforeWatch);
      const session = (await driver.listSessions(10))[0];
      assert.strictEqual(session.status, "waiting_question");
      assert.strictEqual(session.observedRequestId, "agy-step-1-0");
      const observed: string[] = [];
      driver.startWatching(
        (delta) => {
          if (delta.session?.observedRequestId) {
            observed.push(delta.session.observedRequestId);
          }
        },
        () => {},
      );
      // Join the initial scan so a delayed first upsert cannot escape the assertion.
      await (
        driver as unknown as { triggerRescan(): Promise<void> }
      ).triggerRescan();
      assert.deepStrictEqual(observed, []);
      driver.stopWatching();
      assert.ok(!session.pendingInteractions?.length);
      locked = false;
      assert.strictEqual((await driver.getSession(id))?.status, "idle");
      locked = true;
      await fs.appendFile(
        transcript,
        JSON.stringify({
          step_index: 2,
          source: "MODEL",
          type: "GENERIC",
          status: "DONE",
          content:
            "Created At: 2026-12-16\nCompleted At: 2026-12-16\nDuration: 19s\nA1: Blue",
        }) + "\n",
      );
      assert.strictEqual(
        (await driver.getSession(id))?.observedRequestId,
        undefined,
      );
      const events = await driver.getEvents(id, 0);
      const call = events.find((e) => e.type === "tool_call");
      const answer = events.find((e) => e.type === "tool_result");
      assert.ok(call && answer && call.callId === answer.callId);
      assert.match(answer.output, /A1: Blue$/);
    } finally {
      driver.dispose();
    }
  });

  test("discovers full-only history and prefers complete Markdown even when the compact transcript is newer", async () => {
    const id = "full-only";
    const compact = await seedAgySession(tmpDir, id, {
      createConversationPb: false,
    });
    const full = path.join(path.dirname(compact), "transcript_full.jsonl");
    const prompt = { type: "USER_INPUT", step_index: 0, content: "Compare" };
    const reply = {
      type: "PLANNER_RESPONSE",
      step_index: 1,
      content: "Before\n\n| Agent | Status |\n| --- | --- |\n| CLI | OK |",
    };
    await fs.writeFile(
      full,
      [prompt, reply].map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      checkCliAvailable: async () => true,
      getCliVersion: async () => "1.6.3",
      isPresenceLocked: async () => false,
      fetchAcpSessionList: async () => [],
      createTransport: () => {
        throw new Error("Unexpected ACP launch");
      },
    });
    try {
      assert.strictEqual((await driver.probe()).sessionCount, 1);
      const [session] = await driver.listSessions();
      assert.strictEqual(session.title, prompt.content);
      assert.strictEqual(session.capabilities.forkSession, true);
      await seedAgySession(tmpDir, id, {
        createConversationPb: false,
        transcript: [
          prompt,
          {
            ...reply,
            content: "Before\n<truncated 30 bytes>\n| CLI | OK |",
            truncated_fields: ["content"],
          },
        ],
      });
      driver.stopWatching();
      const events = await driver.getEvents(id);
      assert.deepStrictEqual(
        events.filter((e) => e.type === "assistant_text").map((e) => e.text),
        [reply.content],
      );
    } finally {
      driver.dispose();
    }
  });

  test("replays once on a live transcript switch and tails only the selected log", async () => {
    const id = "switch-logs";
    const prompt = { type: "USER_INPUT", step_index: 0, content: "Hello" };
    const compact = await seedAgySession(tmpDir, id, { transcript: [prompt] });
    const full = path.join(path.dirname(compact), "transcript_full.jsonl");
    await fs.writeFile(full, "");
    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      checkCliAvailable: async () => false,
      isPresenceLocked: async () => false,
      pollIntervalMs: 60_000,
    });
    const received: SessionStreamEvent[] = [];
    try {
      assert.strictEqual((await driver.getEvents(id)).length, 1);
      driver.watchSession(id);
      driver.startWatching(
        () => {},
        (_, ev) => received.push(ev),
      );
      await driver["triggerRescan"]();
      assert.deepStrictEqual(received, []);

      await fs.writeFile(
        full,
        JSON.stringify({ ...prompt, content: "Hello in full" }),
      );
      await driver["triggerRescan"]();
      assert.deepStrictEqual(received, []);
      assert.strictEqual((await driver.getEvents(id)).length, 1);
      await fs.appendFile(full, "\n");
      await driver["triggerRescan"]();
      const reply = {
        type: "PLANNER_RESPONSE",
        step_index: 1,
        content: "Complete",
      };
      await fs.appendFile(full, JSON.stringify(reply) + "\n");
      await fs.appendFile(
        compact,
        JSON.stringify({ ...reply, content: "Short" }) + "\n",
      );
      await driver["triggerRescan"]();
      const events = await driver.getEvents(id);
      assert.deepStrictEqual(
        events.map((e) => e.seq),
        [1, 2, 3],
      );
      assert.ok(
        events[0].type === "user_message" && events[0].text === "Hello in full",
      );
      assert.ok(
        events[1].type === "assistant_text" && events[1].text === "Complete",
      );
      assert.deepStrictEqual(received, [
        { kind: "reset" },
        ...events.map((event) => ({ kind: "event", event })),
      ]);

      received.length = 0;
      await fs.unlink(full);
      await driver["triggerRescan"]();
      const fallback = await driver.getEvents(id);
      assert.ok(
        fallback[1].type === "assistant_text" && fallback[1].text === "Short",
      );
      assert.deepStrictEqual(received, [
        { kind: "reset" },
        ...fallback.map((event) => ({ kind: "event", event })),
      ]);
    } finally {
      driver.dispose();
    }
  });

  test("discovers main conversations only (excludes subagent brain dirs), hydrates titles & cwd via ACP session/list cache, detects presence lock, and tails live appends", async () => {
    const mainId = "11111111-1111-4111-8111-111111111111";
    const subagentNoDbId = "22222222-2222-4222-8222-222222222222";
    const subagentSystemOnlyId = "33333333-3333-4333-8333-333333333333";

    const mainTranscript = await seedAgySession(tmpDir, mainId, {
      annotationTitle: "Main Agy Session",
      createConversationPb: true,
      createPresenceLock: true,
      transcript: [
        {
          step_index: 0,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          status: "DONE",
          created_at: "2026-12-10T06:00:00.000Z",
          content: "<USER_REQUEST>\nHello Agy\n</USER_REQUEST>",
        },
      ],
    });
    // Subagent brain dir with NO conversations/<id>.db file -> excluded!
    await seedAgySession(tmpDir, subagentNoDbId, {
      createConversationPb: false,
      transcript: [
        {
          step_index: 0,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          status: "DONE",
          created_at: "2026-12-10T06:00:01.000Z",
          content: "<USER_REQUEST>\nSubagent prompt\n</USER_REQUEST>",
        },
      ],
    });
    // Internal subagent WITH conversations/<id>.db but only SYSTEM_MESSAGE (no USER_EXPLICIT) -> excluded!
    await seedAgySession(tmpDir, subagentSystemOnlyId, {
      createConversationPb: true,
      transcript: [
        {
          step_index: 0,
          type: "SYSTEM_MESSAGE",
          source: "SYSTEM",
          status: "DONE",
          created_at: "2026-12-10T06:00:02.000Z",
          content: "Internal subagent brief",
        },
      ],
    });

    let locked = true;
    let acpListCalls = 0;
    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      pollIntervalMs: 30,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => locked,
      fetchAcpSessionList: async () => {
        acpListCalls++;
        return [
          {
            sessionId: mainId,
            cwd: "/workspace/demo",
            title: "ACP Title Fallback",
          },
        ];
      },
      // Inject createTransport so custom tmpDir doesn't downgrade to watch-only.
      getCliVersion: async () => "1.5.28",
      createTransport: () => {
        throw new Error("should not spawn during discovery");
      },
    });

    try {
      const probe = await driver.probe();
      assert.strictEqual(probe.id, "antigravity");
      assert.strictEqual(probe.installed, true);
      assert.strictEqual(probe.cliAvailable, true);
      assert.strictEqual(probe.cliVersion, "1.5.28");
      assert.strictEqual(probe.sessionCount, 1);

      const sessions = await driver.listSessions(20);
      assert.strictEqual(sessions.length, 1);
      assert.strictEqual(sessions[0].id, `antigravity:${mainId}`);
      assert.strictEqual(sessions[0].title, "Main Agy Session");
      assert.strictEqual(sessions[0].cwd, "/workspace/demo");
      assert.strictEqual(sessions[0].lockState, "busy");
      assert.strictEqual(sessions[0].capabilities.sendMessage, false);
      assert.strictEqual(acpListCalls, 1);

      // Unlock presence lock -> session becomes available.
      locked = false;
      const unlocked = await driver.getSession(mainId);
      assert.strictEqual(unlocked?.lockState, "available");
      assert.strictEqual(unlocked?.capabilities.sendMessage, true);

      // Live tail append
      const received: SessionStreamEvent[] = [];
      driver.startWatching(
        () => {},
        (_id, ev) => received.push(ev),
      );
      driver.watchSession(mainId);

      await fs.appendFile(
        mainTranscript,
        `${JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-10T06:00:05.000Z",
          content: "Live agy response",
          tool_calls: [],
        })}\n`,
        "utf8",
      );
      await new Promise((r) => setTimeout(r, 120));
      assert.ok(
        received.some(
          (e) =>
            e.kind === "event" &&
            e.event.type === "assistant_text" &&
            e.event.text === "Live agy response",
        ),
      );
    } finally {
      driver.dispose();
    }
  });

  test("degrades gracefully to watch-only on cross-OS mounts and prefers latest history.jsonl display title", async () => {
    // Uninstalled Agy on a cross-OS path emits no warnings.
    const uninstalledCrossOs = new AgyDriver({
      getAgyHome: () => "/mnt/c/Users/dev/nonexistent-agy-home",
      platform: "linux",
      checkCliAvailable: async () => false,
    });
    const uninstalledProbe = await uninstalledCrossOs.probe();
    assert.strictEqual(uninstalledProbe.installed, false);
    assert.deepStrictEqual(uninstalledProbe.warnings, []);
    uninstalledCrossOs.dispose();

    // Unreadable / non-traversable brain directory (chmod 0400) reports storageReadable: false with warning (POSIX non-root).
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const restrictedHome = await fs.mkdtemp(
        path.join(os.tmpdir(), "am-agy-perm-"),
      );
      const restrictedBrain = path.join(restrictedHome, "brain");
      await fs.mkdir(restrictedBrain, { recursive: true });
      await fs.chmod(restrictedBrain, 0o400);
      try {
        const permDriver = new AgyDriver({
          getAgyHome: () => restrictedHome,
          checkCliAvailable: async () => true,
        });
        try {
          const permProbe = await permDriver.probe();
          assert.strictEqual(permProbe.installed, true);
          assert.strictEqual(permProbe.storageReadable, false);
          assert.ok(
            permProbe.warnings.some((w) =>
              w.includes("Unable to read Antigravity storage"),
            ),
          );
        } finally {
          permDriver.dispose();
        }
      } finally {
        await fs.chmod(restrictedBrain, 0o755);
        await fs.rm(restrictedHome, { recursive: true, force: true });
      }
    }

    // Regular file at brain path must emit not-a-directory warning.
    const fileAgyHome = await fs.mkdtemp(
      path.join(os.tmpdir(), "am-agy-file-"),
    );
    try {
      await fs.writeFile(path.join(fileAgyHome, "brain"), "not-a-dir");
      const fileDriver = new AgyDriver({
        getAgyHome: () => fileAgyHome,
        checkCliAvailable: async () => true,
      });
      try {
        const fileProbe = await fileDriver.probe();
        assert.strictEqual(fileProbe.storageReadable, false);
        assert.ok(
          fileProbe.warnings.some((w) => w.includes("not a directory")),
        );
      } finally {
        fileDriver.dispose();
      }
    } finally {
      await fs.rm(fileAgyHome, { recursive: true, force: true });
    }

    const crossOsLinux = new AgyDriver({
      getAgyHome: () => "/mnt/c/Users/dev/.gemini/antigravity-cli",
      platform: "linux",
      checkCliAvailable: async () => true,
    });
    const probeLinux = await crossOsLinux.probe();
    assert.strictEqual(probeLinux.capabilities.sendMessage, false);
    assert.ok(probeLinux.warnings.some((w) => w.includes("cross-OS")));
    crossOsLinux.dispose();

    const crossOsWin = new AgyDriver({
      getAgyHome: () => "\\\\wsl$\\Ubuntu\\home\\dev\\.gemini\\antigravity-cli",
      platform: "win32",
      checkCliAvailable: async () => true,
    });
    const probeWin = await crossOsWin.probe();
    assert.strictEqual(probeWin.capabilities.sendMessage, false);
    assert.ok(probeWin.warnings.some((w) => w.includes("cross-OS")));
    crossOsWin.dispose();

    // Verify latest `display` in history.jsonl wins over earlier entries when no annotation/ACP title exists.
    const sessId = "44444444-4444-4444-8444-444444444444";
    await seedAgySession(tmpDir, sessId, {
      createConversationPb: true,
      transcript: [
        {
          step_index: 0,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          status: "DONE",
          created_at: "2026-12-10T06:00:00.000Z",
          content: "<USER_REQUEST>\nFirst turn\n</USER_REQUEST>",
        },
      ],
    });
    await fs.writeFile(
      path.join(tmpDir, "history.jsonl"),
      [
        JSON.stringify({
          conversationId: sessId,
          workspace: "/workspace/demo",
          display: "Earlier title",
          timestamp: 1700000000000,
        }),
        JSON.stringify({
          conversationId: sessId,
          workspace: "/workspace/demo",
          display: "Latest history title",
          timestamp: 1700000005000,
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const driver = new AgyDriver({
      getAgyHome: () => tmpDir,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
    });
    try {
      const snap = await driver.getSession(sessId);
      assert.strictEqual(snap?.title, "Latest history title");
      assert.strictEqual(snap?.cwd, "/workspace/demo");
      assert.strictEqual(snap?.capabilities.renameSession, false);
    } finally {
      driver.dispose();
    }
  });
});
