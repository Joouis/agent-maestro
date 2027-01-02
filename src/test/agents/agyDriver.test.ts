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

function jsonl(...records: unknown[]): string {
  return records.map((row) => JSON.stringify(row)).join("\n") + "\n";
}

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
    await fs.writeFile(transcriptPath, jsonl(...options.transcript));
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
    await fs.writeFile(full, jsonl(prompt, reply));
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
      await fs.writeFile(
        compact,
        jsonl(prompt, {
          ...reply,
          content: "Before\n<truncated 30 bytes>\n| CLI | OK |",
          truncated_fields: ["content"],
        }),
      );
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

  suite("Full and compact transcripts", () => {
    const id = "primary";
    const prompt = { type: "USER_INPUT", step_index: 0, content: "Hello" };
    const reply = (content: string) => ({
      type: "PLANNER_RESPONSE",
      step_index: 1,
      content,
    });
    const history = (content: string) => jsonl(prompt, reply(content));
    let compact: string;
    let full: string;
    let driver: AgyDriver;

    setup(async () => {
      compact = await seedAgySession(tmpDir, id);
      full = path.join(path.dirname(compact), "transcript_full.jsonl");
      driver = new AgyDriver({
        getAgyHome: () => tmpDir,
        checkCliAvailable: async () => false,
        isPresenceLocked: async () => false,
        fetchAcpSessionList: async () => [],
        pollIntervalMs: 60_000,
      });
    });

    teardown(() => driver.dispose());

    async function replies(): Promise<string[]> {
      return (await driver.getEvents(id))
        .filter((e) => e.type === "assistant_text")
        .map((e) => e.text);
    }

    async function watch(): Promise<SessionStreamEvent[]> {
      const received: SessionStreamEvent[] = [];
      driver.watchSession(id);
      driver.startWatching(
        () => {},
        (_, event) => received.push(event),
      );
      await driver["triggerRescan"]();
      return received;
    }

    async function assertReplay(received: SessionStreamEvent[]) {
      const events = await driver.getEvents(id);
      assert.deepStrictEqual(received, [
        { kind: "reset" },
        ...events.map((event) => ({ kind: "event", event })),
      ]);
      assert.deepStrictEqual(
        events.map((e) => e.seq),
        [1, 2, 3],
      );
      return events;
    }

    test("opens compact history while the full log has no usable records", async () => {
      await fs.writeFile(compact, jsonl(prompt));
      await fs.writeFile(full, JSON.stringify(prompt));
      assert.strictEqual((await driver.getSession(id))?.title, prompt.content);
      await fs.writeFile(full, 'invalid\n{"type":"SYSTEM_MESSAGE"}\n');
      assert.strictEqual((await driver.getEvents(id)).length, 1);
      if (process.platform !== "win32") {
        await fs.unlink(full);
        await fs.symlink(compact, full);
        await driver.getEvents(id);
        assert.strictEqual(
          driver["activeTails"].get(id)?.tailer.filePath,
          compact,
        );
      }
    });

    test("recovers from a full log read error after the file passed access checks", async () => {
      const short = jsonl({ ...prompt, content: "Short" });
      await fs.writeFile(compact, short);
      await fs.writeFile(full, jsonl({ ...prompt, content: "Complete" }));
      const read = async () =>
        (await driver.getEvents(id)).find((e) => e.type === "user_message")
          ?.text;
      assert.strictEqual(await read(), "Complete");
      driver["activeTails"].get(id)!.tailer.readNewLines = async () => {
        throw Object.assign(new Error("read failed"), { code: "EIO" });
      };
      await fs.unlink(compact);
      assert.strictEqual(await read(), "Complete");
      // Persistent EIO failure without a readable fallback must be surfaced by probe().
      const ioProbe = await driver.probe();
      assert.ok(
        ioProbe.warnings.some((w) =>
          w.includes("1 Antigravity session could not be read"),
        ),
        `expected probe warning on EIO read error, got: ${JSON.stringify(ioProbe.warnings)}`,
      );
      await fs.writeFile(compact, short);
      assert.strictEqual(await read(), "Short");
      assert.strictEqual(
        driver["activeTails"].get(id)?.tailer.filePath,
        compact,
      );
      assert.strictEqual(
        driver["activeTails"].get(id)?.lastReadError,
        undefined,
        "falling back to a readable compact copy must clear lastReadError",
      );
      assert.strictEqual(await read(), "Complete");
      const recoveredProbe = await driver.probe();
      assert.ok(
        !recoveredProbe.warnings.some((w) => w.includes("could not be read")),
        `expected recovered probe without read error warning, got: ${JSON.stringify(recoveredProbe.warnings)}`,
      );
      await fs.writeFile(full, "{");
      assert.strictEqual(await read(), "Short");
    });

    test("preserves a displayed reply across a gap in the full log and retries after repair", async () => {
      const followUp = { ...prompt, step_index: 2, content: "Continue" };
      await fs.writeFile(compact, jsonl(prompt, reply("Short"), followUp));
      assert.deepStrictEqual(await replies(), ["Short"]);
      await fs.writeFile(full, jsonl(prompt) + "invalid\n" + jsonl(followUp));
      assert.deepStrictEqual(await replies(), ["Short"]);
      assert.deepStrictEqual(await replies(), ["Short"]);
      await fs.writeFile(
        full,
        jsonl(prompt, { ...reply(""), thinking: "Planning" }, followUp),
      );
      assert.deepStrictEqual(await replies(), ["Short"]);
      await fs.writeFile(full, jsonl(prompt, reply("Complete"), followUp));
      assert.deepStrictEqual(await replies(), ["Complete"]);
    });

    for (const change of [
      "empty",
      "truncate during read",
      "unlink",
      "unlink during read",
      "atomic replacement",
      "split rewrite",
    ]) {
      test(
        "replays a same-size full log once with a lagging compact copy after " +
          change,
        async () => {
          await fs.writeFile(compact, jsonl(prompt));
          await fs.writeFile(full, history("one"));
          assert.deepStrictEqual(await replies(), ["one"]);
          const received = await watch();
          if (change === "atomic replacement") {
            const next = full + ".next";
            await fs.writeFile(next, history("two"));
            await fs.rename(next, full);
          } else {
            if (
              change === "truncate during read" ||
              change === "unlink during read"
            ) {
              // Change the file after selection but before the reader checks its size.
              const reader = driver["activeTails"].get(id)!.tailer;
              const read = reader.readNewLines.bind(reader);
              reader.readNewLines = async () => {
                reader.readNewLines = read;
                if (change === "unlink during read") {
                  await fs.unlink(full);
                  return read();
                }
                const { mtimeMs } = await fs.stat(full);
                await fs.truncate(full);
                // A coarse timestamp can stay unchanged while the size shrinks.
                return { ...(await read()), mtimeMs };
              };
            } else if (change === "unlink") {
              await fs.unlink(full);
            } else {
              await fs.truncate(full);
            }
            assert.deepStrictEqual(await replies(), ["one"]);
            if (change === "truncate during read") {
              assert.strictEqual(
                driver["activeTails"].get(id)?.rejected.full,
                undefined,
              );
            }
            if (change === "split rewrite") {
              await fs.writeFile(full, jsonl(prompt));
              assert.deepStrictEqual(await replies(), ["one"]);
              assert.deepStrictEqual(await replies(), ["one"]);
              await fs.appendFile(full, jsonl(reply("two")));
            } else {
              await fs.writeFile(full, history("two"));
            }
          }
          assert.strictEqual(received.length, 0);
          assert.deepStrictEqual(await replies(), ["two"]);
          await assertReplay(received);
          await fs.truncate(compact);
          await fs.truncate(full);
          assert.deepStrictEqual(await replies(), []);
        },
      );
    }

    test("discards a replacement suffix read at the previous file's offset", async () => {
      await fs.writeFile(compact, jsonl(prompt));
      await fs.writeFile(full, history("one"));
      const visible = async () =>
        (await driver.getEvents(id)).flatMap((e) =>
          e.type === "user_message" || e.type === "assistant_text"
            ? [e.text]
            : [],
        );
      assert.deepStrictEqual(await visible(), ["Hello", "one"]);
      const next = full + ".next";
      await fs.writeFile(
        next,
        jsonl(prompt, reply("two"), {
          ...prompt,
          step_index: 2,
          content: "More",
        }),
      );
      const reader = driver["activeTails"].get(id)!.tailer;
      const read = reader.readNewLines.bind(reader);
      reader.readNewLines = async () => {
        reader.readNewLines = read;
        await fs.rename(next, full);
        return read();
      };
      assert.deepStrictEqual(await visible(), ["Hello", "one"]);
      assert.deepStrictEqual(await visible(), ["Hello", "two", "More"]);
    });

    test("keeps the displayed answer while compact inspection fails during a full rewrite", async function () {
      if (process.platform === "win32" || process.getuid?.() === 0) {
        this.skip();
      }
      await fs.writeFile(compact, history("Short"));
      await fs.writeFile(full, history("Complete"));
      assert.deepStrictEqual(await replies(), ["Complete"]);
      await fs.writeFile(full, jsonl(prompt));
      await fs.chmod(compact, 0o000);
      try {
        assert.deepStrictEqual(await replies(), ["Complete"]);
      } finally {
        await fs.chmod(compact, 0o600);
      }
      assert.deepStrictEqual(await replies(), ["Short"]);
    });

    test("replays a complete compact copy once and accepts a shorter history after the fallback is removed", async () => {
      await fs.writeFile(compact, history("Short"));
      await fs.writeFile(full, history("Complete"));
      assert.deepStrictEqual(await replies(), ["Complete"]);
      const received = await watch();
      await fs.writeFile(full, jsonl(prompt));
      assert.deepStrictEqual(await replies(), ["Short"]);
      await assertReplay(received);
      await fs.writeFile(full, history("Complete"));
      assert.deepStrictEqual(await replies(), ["Complete"]);
      await fs.writeFile(compact, jsonl(prompt));
      await fs.writeFile(full, jsonl(prompt));
      assert.deepStrictEqual(await replies(), ["Complete"]);
      await fs.unlink(compact);
      await driver["triggerRescan"]();
      assert.deepStrictEqual(await replies(), []);
    });

    test("ranks recent compact activity ahead of an older session while full is incomplete", async () => {
      const older = await seedAgySession(tmpDir, "older", {
        transcript: [prompt],
      });
      await fs.writeFile(compact, jsonl(prompt));
      await fs.writeFile(full, "{");
      await fs.utimes(full, 100, 100);
      await fs.utimes(older, 200, 200);
      await fs.utimes(compact, 300, 300);
      const [first] = await driver.listSessions(1);
      assert.strictEqual(first.id, "antigravity:" + id);
    });

    test("uses compact activity for snapshot ordering while retaining full replies", async () => {
      const older = await seedAgySession(tmpDir, "older", {
        transcript: [prompt],
      });
      await fs.writeFile(full, history("Complete"));
      await fs.writeFile(compact, history("Short"));
      await fs.utimes(compact, 90, 90);
      await fs.utimes(full, 100, 100);
      await fs.utimes(older, 200, 200);
      assert.strictEqual(
        (await driver.getSession(id))?.updatedAt,
        new Date(100_000).toISOString(),
      );

      await fs.appendFile(
        compact,
        jsonl({ ...prompt, step_index: 2, content: "Next" }),
      );
      await fs.utimes(compact, 300, 300);
      const sessions = await driver.listSessions(2);
      assert.deepStrictEqual(
        sessions.map((s) => s.id),
        ["antigravity:" + id, "antigravity:older"],
      );
      const latest = new Date(300_000).toISOString();
      assert.strictEqual(sessions[0].updatedAt, latest);
      assert.strictEqual((await driver.getSession(id))?.updatedAt, latest);
      assert.strictEqual((await replies())[0], "Complete");
    });

    test("preserves the full log creation time when a header arrives before the first prompt", async () => {
      const createdAt = "2026-12-01T01:00:00.000Z";
      await fs.writeFile(
        full,
        jsonl({ type: "SYSTEM_MESSAGE", step_index: 0, created_at: createdAt }),
      );
      assert.strictEqual((await driver.getEvents(id)).length, 0);
      await fs.appendFile(
        full,
        jsonl({
          ...prompt,
          step_index: 1,
          created_at: "2026-12-01T01:01:00.000Z",
        }),
      );
      assert.strictEqual((await driver.getSession(id))?.createdAt, createdAt);
    });

    test("replays once on a live transcript switch and tails only the selected log", async () => {
      await fs.writeFile(compact, jsonl(prompt));
      await fs.writeFile(full, "");
      assert.strictEqual((await driver.getEvents(id)).length, 1);
      const received = await watch();
      assert.strictEqual(received.length, 0);
      await fs.writeFile(
        full,
        JSON.stringify({ ...prompt, content: "Hello in full" }),
      );
      await driver["triggerRescan"]();
      assert.strictEqual(received.length, 0);
      assert.strictEqual((await driver.getEvents(id)).length, 1);
      await fs.appendFile(compact, jsonl(reply("Short")));
      await driver["triggerRescan"]();
      assert.deepStrictEqual(
        received.map((e) => e.kind),
        ["event", "event"],
      );
      received.length = 0;
      await fs.appendFile(full, "\n");
      await driver["triggerRescan"]();
      assert.deepStrictEqual(await replies(), ["Short"]);
      assert.strictEqual(received.length, 0);
      await fs.appendFile(full, jsonl(reply("Complete")));
      await driver["triggerRescan"]();
      const events = await assertReplay(received);
      assert.ok(
        events[0].type === "user_message" && events[0].text === "Hello in full",
      );
      assert.ok(
        events[1].type === "assistant_text" && events[1].text === "Complete",
      );
      received.length = 0;
      await fs.unlink(full);
      await driver["triggerRescan"]();
      const fallback = await assertReplay(received);
      assert.ok(
        fallback[1].type === "assistant_text" && fallback[1].text === "Short",
      );
    });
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

    // Fresh CLI install with missing brain/ reports storageMissing: true and zero warnings.
    const freshAgyHome = path.join(tmpDir, "fresh-agy-home");
    const freshAgyDriver = new AgyDriver({
      getAgyHome: () => freshAgyHome,
      getHomeDir: () => tmpDir,
      checkCliAvailable: async () => true,
      createTransport: () => {
        throw new Error("not used in probe");
      },
    });
    try {
      const freshProbe = await freshAgyDriver.probe();
      assert.strictEqual(freshProbe.installed, true);
      assert.strictEqual(freshProbe.storageReadable, false);
      assert.strictEqual(freshProbe.storageMissing, true);
      assert.deepStrictEqual(freshProbe.warnings, []);
    } finally {
      freshAgyDriver.dispose();
    }

    // Oversized Agy transcript hitting maxUnreadBytes is isolated and reported in probe() warnings
    // while healthy sessions still list and probe cleanly.
    const agyLimitHome = await fs.mkdtemp(
      path.join(os.tmpdir(), "am-agy-limit-"),
    );
    try {
      const goodAgyId = "55555555-5555-4555-8555-555555555551";
      const badAgyId = "55555555-5555-4555-8555-555555555552";
      await seedAgySession(agyLimitHome, goodAgyId, {
        createConversationPb: true,
        transcript: [
          {
            step_index: 0,
            type: "USER_INPUT",
            source: "USER_EXPLICIT",
            status: "DONE",
            created_at: "2026-12-10T06:00:00.000Z",
            content: "<USER_REQUEST>\nHealthy Agy\n</USER_REQUEST>",
          },
        ],
      });
      await seedAgySession(agyLimitHome, badAgyId, {
        createConversationPb: true,
        transcript: [
          {
            step_index: 0,
            type: "USER_INPUT",
            source: "USER_EXPLICIT",
            status: "DONE",
            created_at: "2026-12-10T06:01:00.000Z",
            content: `<USER_REQUEST>\n${"Y".repeat(1024)}\n</USER_REQUEST>`,
          },
        ],
      });
      const limitAgyDriver = new AgyDriver({
        getAgyHome: () => agyLimitHome,
        getHomeDir: () => tmpDir,
        checkCliAvailable: async () => true,
        createTransport: () => {
          throw new Error("not used in probe");
        },
        tailerOptions: { maxUnreadBytes: 512 },
      });
      try {
        const limitProbe = await limitAgyDriver.probe();
        assert.strictEqual(limitProbe.installed, true);
        assert.strictEqual(limitProbe.storageReadable, true);
        assert.strictEqual(limitProbe.sessionCount, 1);
        assert.ok(
          limitProbe.warnings.some((w) =>
            w.includes("1 Antigravity session could not be read"),
          ),
          `expected Agy oversized warning, got: ${JSON.stringify(limitProbe.warnings)}`,
        );
        const sessions = await limitAgyDriver.listSessions(10);
        assert.strictEqual(sessions.length, 1);
        assert.strictEqual(sessions[0]?.nativeId, goodAgyId);
      } finally {
        limitAgyDriver.dispose();
      }

      // D-02 driver-level check for Agy: historical oversized line before runtime
      // baseline preserves step-index floor tracking, while a post-baseline skipped
      // line flags postBaselineSkippedLines (fail-closed for Delete/restart).
      const skipAgyId = "55555555-5555-4555-8555-555555555553";
      const skipTranscriptPath = await seedAgySession(agyLimitHome, skipAgyId, {
        createConversationPb: true,
        transcript: [
          {
            step_index: 0,
            type: "USER_INPUT",
            source: "USER_EXPLICIT",
            status: "DONE",
            created_at: "2026-12-10T06:00:00.000Z",
            content: "<USER_REQUEST>\nStart\n</USER_REQUEST>",
          },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-10T06:00:01.000Z",
            content: "H".repeat(400),
          },
          {
            step_index: 2,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-10T06:00:02.000Z",
            content: "Short reply",
          },
        ],
      });
      const skipAgyDriver = new AgyDriver({
        getAgyHome: () => agyLimitHome,
        getHomeDir: () => tmpDir,
        checkCliAvailable: async () => true,
        createTransport: () => {
          throw new Error("not used");
        },
        tailerOptions: { maxLineBytes: 256 },
      });
      try {
        await (
          skipAgyDriver as unknown as {
            initBackgroundRuntimeTracker(
              id: string,
              isNew: boolean,
            ): Promise<void>;
          }
        ).initBackgroundRuntimeTracker(skipAgyId, false);
        const bgState = (
          skipAgyDriver as unknown as {
            backgroundTrackers: Map<
              string,
              {
                floorStepIndex: number;
                baselineUnverified: boolean;
                postBaselineSkippedLines: boolean;
              }
            >;
          }
        ).backgroundTrackers.get(skipAgyId)!;
        assert.strictEqual(bgState.baselineUnverified, false);
        assert.strictEqual(bgState.floorStepIndex, 2);
        assert.strictEqual(bgState.postBaselineSkippedLines, false);

        // Clean replacement transcript (0 oversized lines) after stopWatching()
        // cleared activeTails (rebuilding the tail without prior fileStat/events)
        // must STILL detect a same-path inode replacement via baselineSkipped's
        // saved dev/ino, rebase the count to 0, and flag a single later skip.
        skipAgyDriver.stopWatching();
        const replacementPath = `${skipTranscriptPath}.replacement`;
        await fs.writeFile(
          replacementPath,
          [
            JSON.stringify({
              step_index: 0,
              type: "USER_INPUT",
              source: "USER_EXPLICIT",
              status: "DONE",
              created_at: "2026-12-10T06:00:00.000Z",
              content: "<USER_REQUEST>\nStart\n</USER_REQUEST>",
            }),
            JSON.stringify({
              step_index: 1,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              created_at: "2026-12-10T06:00:01.000Z",
              content: "Compact replacement",
            }),
            JSON.stringify({
              step_index: 2,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              created_at: "2026-12-10T06:00:02.000Z",
              content: "Short reply",
            }),
          ].join("\n") + "\n",
          "utf8",
        );
        await fs.rename(replacementPath, skipTranscriptPath);
        const polledCleanReset = await (
          skipAgyDriver as unknown as {
            pollSessionTail(id: string, emit: boolean): Promise<boolean>;
          }
        ).pollSessionTail(skipAgyId, false);
        assert.strictEqual(polledCleanReset, true);
        assert.strictEqual(bgState.postBaselineSkippedLines, false);

        const tail = (
          skipAgyDriver as unknown as { activeTails: Map<string, unknown> }
        ).activeTails.get(skipAgyId)!;
        // Append ONE post-baseline oversized line to the clean replacement ->
        // total skipped lines is now 1 (equal to old historical count 1),
        // which must still flip postBaselineSkippedLines true.
        await fs.appendFile(
          skipTranscriptPath,
          `${JSON.stringify({
            step_index: 3,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-10T06:00:05.000Z",
            content: "Z".repeat(400),
          })}\n`,
          "utf8",
        );
        const polled = await (
          skipAgyDriver as unknown as {
            pollTail(t: unknown, emit: boolean): Promise<boolean>;
          }
        ).pollTail(tail, false);
        assert.strictEqual(polled, true);
        assert.strictEqual(bgState.postBaselineSkippedLines, true);

        // Idle release must ALSO defer while postBaselineSkippedLines is true
        // (within the inactivity ceiling) so untracked background tasks are not
        // killed by automatic idle shutdown.
        const idleDecision = await (
          skipAgyDriver as unknown as {
            evaluateIdleRelease(id: string): Promise<"defer" | "release">;
          }
        ).evaluateIdleRelease(skipAgyId);
        assert.strictEqual(idleDecision, "defer");

        // Also verify rejected full-log fallback due to skipped lines does NOT
        // falsely mark a lagging compact fallback as verified.
        const fullLogPath = path.join(
          path.dirname(skipTranscriptPath),
          "transcript_full.jsonl",
        );
        await fs.writeFile(
          fullLogPath,
          `${JSON.stringify({
            step_index: 0,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-10T06:00:10.000Z",
            content: "W".repeat(400),
          })}\n`,
          "utf8",
        );
        const polledFallback = await (
          skipAgyDriver as unknown as {
            pollTail(t: unknown, emit: boolean): Promise<boolean>;
          }
        ).pollTail(tail, false);
        assert.strictEqual(polledFallback, false);
        // Cached rejection on a subsequent poll must ALSO preserve unverified status.
        const polledFallbackCached = await (
          skipAgyDriver as unknown as {
            pollTail(t: unknown, emit: boolean): Promise<boolean>;
          }
        ).pollTail(tail, false);
        assert.strictEqual(polledFallbackCached, false);

        // When a rejected full log skipped oversized lines AND no usable compact
        // fallback exists (early no-update return), postBaselineSkippedLines must
        // still be recorded so idle release stays fail-closed even after 3 failed polls.
        bgState.postBaselineSkippedLines = false;
        await fs.unlink(skipTranscriptPath);
        const polledNoCompact = await (
          skipAgyDriver as unknown as {
            pollTail(t: unknown, emit: boolean): Promise<boolean>;
          }
        ).pollTail(tail, false);
        assert.strictEqual(polledNoCompact, false);
        assert.strictEqual(bgState.postBaselineSkippedLines, true);
        for (let i = 0; i < 4; i++) {
          const decisionAfterNoCompact = await (
            skipAgyDriver as unknown as {
              evaluateIdleRelease(id: string): Promise<"defer" | "release">;
            }
          ).evaluateIdleRelease(skipAgyId);
          assert.strictEqual(decisionAfterNoCompact, "defer");
        }
      } finally {
        skipAgyDriver.dispose();
      }

      // Permission failures during inspectTranscript() (before readNewLines() runs)
      // must be preserved and reported by probe() instead of cleared as absent.
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        const permAgyHome = await fs.mkdtemp(
          path.join(os.tmpdir(), "am-agy-perm-"),
        );
        const permId = "55555555-5555-4555-8555-555555555554";
        const permTranscriptPath = await seedAgySession(permAgyHome, permId, {
          createConversationPb: true,
          transcript: [
            {
              step_index: 0,
              type: "USER_INPUT",
              source: "USER_EXPLICIT",
              status: "DONE",
              created_at: "2026-12-10T06:00:00.000Z",
              content: "<USER_REQUEST>\nPermission test\n</USER_REQUEST>",
            },
          ],
        });
        const permDriver = new AgyDriver({
          getAgyHome: () => permAgyHome,
          getHomeDir: () => tmpDir,
          checkCliAvailable: async () => true,
          createTransport: () => {
            throw new Error("not used");
          },
        });
        try {
          // 1) Cold probe when transcript is unreadable before any tail exists.
          await fs.chmod(permTranscriptPath, 0o000);
          const coldPermProbe = await permDriver.probe();
          assert.ok(
            coldPermProbe.warnings.some((w) =>
              w.includes("1 Antigravity session could not be read"),
            ),
            `expected cold inspect permission warning, got: ${JSON.stringify(coldPermProbe.warnings)}`,
          );

          // 2) Restore permissions -> healthy probe clears the error.
          await fs.chmod(permTranscriptPath, 0o644);
          const healthyProbe = await permDriver.probe();
          assert.strictEqual(healthyProbe.sessionCount, 1);
          assert.ok(
            !healthyProbe.warnings.some((w) => w.includes("could not be read")),
            `expected cleared permission warning, got: ${JSON.stringify(healthyProbe.warnings)}`,
          );

          // 3) Revoke permissions after an active tail exists -> pollTail must NOT clear lastReadError.
          await fs.chmod(permTranscriptPath, 0o000);
          const hotPermProbe = await permDriver.probe();
          assert.ok(
            hotPermProbe.warnings.some((w) =>
              w.includes("1 Antigravity session could not be read"),
            ),
            `expected hot inspect permission warning, got: ${JSON.stringify(hotPermProbe.warnings)}`,
          );
        } finally {
          await fs.chmod(permTranscriptPath, 0o644).catch(() => undefined);
          permDriver.dispose();
          await fs.rm(permAgyHome, { recursive: true, force: true });
        }
      }
    } finally {
      await fs.rm(agyLimitHome, { recursive: true, force: true });
    }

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

  test("classifies Antigravity print-mode sessions as exec and excludes nested subagents via conversation_summaries.db", async function () {
    const sqlite = (
      process as unknown as {
        getBuiltinModule?: (id: string) => {
          DatabaseSync?: new (location: string) => {
            exec: (sql: string) => void;
            prepare: (sql: string) => {
              run: (...args: unknown[]) => unknown;
            };
            close: () => void;
          };
        };
      }
    ).getBuiltinModule?.("node:sqlite");
    if (typeof sqlite?.DatabaseSync !== "function") {
      this.skip();
      return;
    }

    const interactiveId = "11111111-1111-4111-8111-111111111111";
    const printModeId = "22222222-2222-4222-8222-222222222222";
    const subagentId = "33333333-3333-4333-8333-333333333333";
    const forkWithParentId = "44444444-4444-4444-8444-444444444444";
    const userPrompt = (text: string) => [
      {
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        status: "DONE",
        created_at: "2026-12-30T06:00:00.000Z",
        content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
      },
    ];

    await seedAgySession(tmpDir, interactiveId, {
      annotationTitle: "Interactive chat",
      transcript: userPrompt("Interactive work"),
    });
    await seedAgySession(tmpDir, printModeId, {
      transcript: userPrompt("Read the review brief"),
    });
    // Even if a nested subagent had a USER_EXPLICIT step, nesting_depth > 0 /
    // parent_conversation_id must exclude it from discovery and direct snapshots.
    await seedAgySession(tmpDir, subagentId, {
      transcript: userPrompt("Internal subagent prompt"),
    });
    // A Podium-marked fork must stay visible as `cli` even if a future CLI links
    // its source conversation in `parent_conversation_id`.
    await seedAgySession(tmpDir, forkWithParentId, {
      transcript: userPrompt("Forked conversation"),
    });
    await fs.writeFile(
      path.join(tmpDir, "brain", forkWithParentId, ".podium-fork.json"),
      JSON.stringify({
        forkedFrom: `antigravity:${interactiveId}`,
        title: "Forked chat",
        cwd: tmpDir,
        safePermissionMode: "default",
        createdAt: "2026-12-30T06:05:00.000Z",
      }),
      "utf8",
    );

    const dbPath = path.join(tmpDir, "conversation_summaries.db");
    const db = new sqlite.DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          non_top_level NUMERIC NOT NULL DEFAULT 0,
          nesting_depth INTEGER NOT NULL DEFAULT 0,
          parent_conversation_id TEXT NOT NULL DEFAULT ''
        );
      `);
      const insert = db.prepare(
        "INSERT INTO conversation_summaries (conversation_id, non_top_level, nesting_depth, parent_conversation_id) VALUES (?, ?, ?, ?)",
      );
      insert.run(interactiveId, 0, 0, "");
      insert.run(printModeId, 1, 0, "");
      insert.run(subagentId, 1, 1, interactiveId);
      insert.run(forkWithParentId, 0, 0, interactiveId);
    } finally {
      db.close();
    }

    let currentAgyHome = tmpDir;
    const driver = new AgyDriver({
      getAgyHome: () => currentAgyHome,
      checkCliAvailable: async () => true,
      isPresenceLocked: async () => false,
      fetchAcpSessionList: async () => [],
      pollIntervalMs: 60_000,
    });
    try {
      const listed = await driver.listSessions(20);
      const byNative = new Map(listed.map((s) => [s.nativeId, s]));
      assert.strictEqual(byNative.get(interactiveId)?.source, "cli");
      assert.strictEqual(byNative.get(printModeId)?.source, "exec");
      assert.strictEqual(byNative.get(forkWithParentId)?.source, "cli");
      assert.strictEqual(byNative.has(subagentId), false);
      assert.strictEqual(await driver.getSession(subagentId), undefined);
      // Snapshot path must reject confirmed nested subagents before opening a tail.
      assert.strictEqual(
        (
          driver as unknown as { activeTails: Map<string, unknown> }
        ).activeTails.has(subagentId),
        false,
      );

      // Consecutive reads of an unchanged idle WAL DB must hit the cache and
      // return the exact same Map instance — including right after the very
      // first read-only open when SQLite creates an empty 0-byte `-wal` and
      // rebuilds `-shm` on every open.
      const readSummaries = () =>
        (
          driver as unknown as {
            readConversationSummaries(): Promise<Map<string, unknown>>;
          }
        ).readConversationSummaries();
      const firstMap = await readSummaries();
      const secondMap = await readSummaries();
      assert.strictEqual(secondMap, firstMap);

      // Fresh driver reading an idle WAL DB that currently has no `-wal` file
      // must still hit cache on the second read even if SQLite creates a 0-byte `-wal`.
      const freshDriver = new AgyDriver({
        getAgyHome: () => currentAgyHome,
        checkCliAvailable: async () => true,
        isPresenceLocked: async () => false,
        fetchAcpSessionList: async () => [],
        pollIntervalMs: 60_000,
      });
      try {
        await fs.rm(`${dbPath}-wal`, { force: true });
        await fs.rm(`${dbPath}-shm`, { force: true });
        const freshRead = () =>
          (
            freshDriver as unknown as {
              readConversationSummaries(): Promise<Map<string, unknown>>;
            }
          ).readConversationSummaries();
        const freshFirst = await freshRead();
        const freshSecond = await freshRead();
        assert.strictEqual(freshSecond, freshFirst);
      } finally {
        freshDriver.dispose();
      }

      // Keep a WAL writer open with auto-checkpoint disabled so inserts land
      // only in `-wal`/`-shm` (not the main `.db` file), proving WAL fingerprint
      // invalidation for both late `exec` reclassification and late subagent retraction.
      const lateExecId = "55555555-5555-4555-8555-555555555555";
      const lateSubagentId = "66666666-6666-4666-8666-666666666666";
      const coldSubagentId = "77777777-7777-4777-8777-777777777777";
      await seedAgySession(tmpDir, lateExecId, {
        transcript: userPrompt("Late-indexed print run"),
      });
      await seedAgySession(tmpDir, lateSubagentId, {
        transcript: userPrompt("Late-indexed subagent run"),
      });
      const coldTranscriptPath = await seedAgySession(tmpDir, coldSubagentId, {
        transcript: userPrompt("Cold late-indexed subagent"),
      });
      const upserts: Array<{ nativeId: string; source: string }> = [];
      const removed: Array<{ sessionId: string; deleted?: boolean }> = [];
      const emittedEventsByNative = new Map<string, number>();
      driver.startWatching(
        (delta) => {
          if (delta.type === "session_upsert" && delta.session) {
            upserts.push({
              nativeId: delta.session.nativeId,
              source: delta.session.source,
            });
          } else if (delta.type === "session_removed") {
            removed.push({
              sessionId: delta.sessionId,
              deleted: delta.deleted,
            });
          }
        },
        (nativeId) => {
          emittedEventsByNative.set(
            nativeId,
            (emittedEventsByNative.get(nativeId) ?? 0) + 1,
          );
        },
      );
      await (
        driver as unknown as { triggerRescan(): Promise<void> }
      ).triggerRescan();
      assert.strictEqual(
        upserts.filter((d) => d.nativeId === lateExecId).at(-1)?.source,
        "cli",
      );
      assert.strictEqual(
        upserts.filter((d) => d.nativeId === lateSubagentId).at(-1)?.source,
        "cli",
      );
      assert.strictEqual(
        upserts.filter((d) => d.nativeId === coldSubagentId).at(-1)?.source,
        "cli",
      );
      // Pre-confirmed nested subagent must never be tailed or replay events.
      const activeTails = (
        driver as unknown as { activeTails: Map<string, unknown> }
      ).activeTails;
      assert.strictEqual(activeTails.has(subagentId), false);
      assert.strictEqual(emittedEventsByNative.get(subagentId) ?? 0, 0);

      const writer = new sqlite.DatabaseSync(dbPath);
      try {
        writer.exec("PRAGMA wal_autocheckpoint = 0;");
        const dbStatBefore = await fs.lstat(dbPath);
        writer
          .prepare(
            "INSERT INTO conversation_summaries (conversation_id, non_top_level, nesting_depth, parent_conversation_id) VALUES (?, ?, ?, ?)",
          )
          .run(lateExecId, 1, 0, "");
        writer
          .prepare(
            "INSERT INTO conversation_summaries (conversation_id, non_top_level, nesting_depth, parent_conversation_id) VALUES (?, ?, ?, ?)",
          )
          .run(lateSubagentId, 1, 1, interactiveId);
        const dbStatAfter = await fs.lstat(dbPath);
        assert.strictEqual(dbStatAfter.size, dbStatBefore.size);
        assert.strictEqual(dbStatAfter.mtimeMs, dbStatBefore.mtimeMs);
        const walStat = await fs.lstat(`${dbPath}-wal`);
        assert.ok(walStat.size > 0);

        await (
          driver as unknown as { triggerRescan(): Promise<void> }
        ).triggerRescan();
        assert.strictEqual(
          upserts.filter((d) => d.nativeId === lateExecId).at(-1)?.source,
          "exec",
        );
        assert.deepStrictEqual(
          removed.filter(
            (r) => r.sessionId === `antigravity:${lateSubagentId}`,
          ),
          [{ sessionId: `antigravity:${lateSubagentId}`, deleted: undefined }],
        );
        // Subsequent rescans must neither duplicate session_removed nor recreate
        // tails / replay historical events for confirmed nested subagents.
        const lateSubagentEventsBefore =
          emittedEventsByNative.get(lateSubagentId) ?? 0;
        await (
          driver as unknown as { triggerRescan(): Promise<void> }
        ).triggerRescan();
        await (
          driver as unknown as { triggerRescan(): Promise<void> }
        ).triggerRescan();
        assert.strictEqual(
          removed.filter((r) => r.sessionId === `antigravity:${lateSubagentId}`)
            .length,
          1,
        );
        assert.strictEqual(activeTails.has(subagentId), false);
        assert.strictEqual(activeTails.has(lateSubagentId), false);
        assert.strictEqual(emittedEventsByNative.get(subagentId) ?? 0, 0);
        assert.strictEqual(
          emittedEventsByNative.get(lateSubagentId) ?? 0,
          lateSubagentEventsBefore,
        );

        // A previously emitted session that falls outside the top 12 hot-tail
        // window before being classified as a nested subagent must still be
        // retracted via `session_removed` on the next rescan.
        // Age `coldSubagentId`'s transcript behind 12 newer conversations
        // (13+ total) so it drops out of `hotIds` before the DB marks it nested.
        const oldTime = new Date("2025-01-01T00:00:00.000Z");
        await fs.utimes(coldTranscriptPath, oldTime, oldTime);
        const newerTime = new Date(Date.now() + 60_000);
        for (let i = 1; i <= 12; i++) {
          const fillerId = `88888888-8888-4888-8888-${String(i).padStart(12, "0")}`;
          const fillerTranscriptPath = await seedAgySession(tmpDir, fillerId, {
            transcript: userPrompt(`Newer conversation ${i}`),
          });
          await fs.utimes(fillerTranscriptPath, newerTime, newerTime);
        }

        // Flush any fs.watch rescan triggered while seeding the 12 fillers.
        await (
          driver as unknown as { triggerRescan(): Promise<void> }
        ).triggerRescan();

        // Confirm `coldSubagentId` is strictly outside the top 12 hot window.
        const discoveredAfterAging = await (
          driver as unknown as {
            discoverBrainSessions(): Promise<Array<{ nativeId: string }>>;
          }
        ).discoverBrainSessions();
        assert.strictEqual(
          discoveredAfterAging
            .slice(0, 12)
            .some((d) => d.nativeId === coldSubagentId),
          false,
        );

        writer
          .prepare(
            "INSERT INTO conversation_summaries (conversation_id, non_top_level, nesting_depth, parent_conversation_id) VALUES (?, ?, ?, ?)",
          )
          .run(coldSubagentId, 1, 1, interactiveId);

        const coldEventsBefore = emittedEventsByNative.get(coldSubagentId) ?? 0;
        await (
          driver as unknown as { triggerRescan(): Promise<void> }
        ).triggerRescan();
        assert.deepStrictEqual(
          removed.filter(
            (r) => r.sessionId === `antigravity:${coldSubagentId}`,
          ),
          [{ sessionId: `antigravity:${coldSubagentId}`, deleted: undefined }],
        );
        assert.strictEqual(activeTails.has(coldSubagentId), false);
        assert.strictEqual(
          emittedEventsByNative.get(coldSubagentId) ?? 0,
          coldEventsBefore,
        );
      } finally {
        writer.close();
      }
      driver.stopWatching();

      // Switching agyHome to a directory with a corrupt DB must not leak the
      // previous home's cached summaries on error.
      const otherHome = await fs.mkdtemp(
        path.join(os.tmpdir(), "am-agy-other-home-"),
      );
      try {
        await seedAgySession(otherHome, printModeId, {
          transcript: userPrompt("Same ID in another home"),
        });
        await fs.writeFile(
          path.join(otherHome, "conversation_summaries.db"),
          "not a sqlite database",
          "utf8",
        );
        currentAgyHome = otherHome;
        assert.strictEqual(
          (await driver.getSession(printModeId))?.source,
          "cli",
        );
      } finally {
        currentAgyHome = tmpDir;
        await fs.rm(otherHome, { recursive: true, force: true });
      }

      // Reject a symlinked `-wal` sidecar rather than letting SQLite follow it.
      if (process.platform !== "win32") {
        const symlinkHome = await fs.mkdtemp(
          path.join(os.tmpdir(), "am-agy-wal-symlink-"),
        );
        try {
          await seedAgySession(symlinkHome, printModeId, {
            transcript: userPrompt("Print run"),
          });
          await fs.copyFile(
            dbPath,
            path.join(symlinkHome, "conversation_summaries.db"),
          );
          const decoy = path.join(symlinkHome, "decoy.txt");
          await fs.writeFile(decoy, "", "utf8");
          await fs.symlink(
            decoy,
            path.join(symlinkHome, "conversation_summaries.db-wal"),
          );
          currentAgyHome = symlinkHome;
          assert.strictEqual(
            (await driver.getSession(printModeId))?.source,
            "cli",
          );
        } finally {
          currentAgyHome = tmpDir;
          await fs.rm(symlinkHome, { recursive: true, force: true });
        }
      }
    } finally {
      driver.dispose();
    }
  });
});
