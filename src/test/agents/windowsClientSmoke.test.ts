import * as assert from "assert";
import { execFile, spawn, spawnSync } from "child_process";
import { once } from "events";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { promisify } from "util";
import * as vscode from "vscode";

import { AgyDriver } from "../../agents/drivers/agyDriver";
import { ClaudeDriver } from "../../agents/drivers/claudeDriver";
import { CodexDriver } from "../../agents/drivers/codexDriver";
import { CopilotDriver } from "../../agents/drivers/copilotDriver";
import { resolveLocalRealpath } from "../../agents/drivers/cwdValidation";
import { isCrossOsMount, isPidAlive } from "../../agents/drivers/pathSafety";
import {
  AGENT_IDS,
  type AgentInfo,
  type UnifiedSession,
} from "../../agents/types";
import { buildCliSpawnSpec, terminateChildProcess } from "../../utils/cliSpawn";

const id = "aaaaaaaa-aaaa-4aaa-8aaa-111111111111";
const timestamp = "2026-12-18T12:00:00.000Z";

async function seedSessions(home: string) {
  async function write(file: string, ...records: object[]) {
    const target = path.join(home, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(
      target,
      records.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
  }
  const cwd = path.join(home, "Sample project");
  await fs.mkdir(cwd, { recursive: true });
  await write(
    ".codex/sessions/2026/12/18/rollout-2026-12-18T12-00-00-" + id + ".jsonl",
    { type: "session_meta", timestamp, payload: { id, cwd, source: "cli" } },
    {
      type: "event_msg",
      timestamp,
      payload: { type: "user_message", message: "Hello" },
    },
  );
  await write(".claude/projects/sample/" + id + ".jsonl", {
    type: "user",
    sessionId: id,
    timestamp,
    cwd,
    message: { role: "user", content: "Hello" },
  });
  await write(
    ".copilot/session-state/" + id + "/events.jsonl",
    { type: "session.start", timestamp, id: "s0", data: { context: { cwd } } },
    { type: "user.message", timestamp, id: "u1", data: { content: "Hello" } },
  );
  await write(
    ".gemini/antigravity-cli/brain/" +
      id +
      "/.system_generated/logs/transcript.jsonl",
    {
      step_index: 0,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      status: "DONE",
      created_at: timestamp,
      content: "Hello",
    },
  );
}

async function report(line: string) {
  if (process.env.GITHUB_STEP_SUMMARY) {
    await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, "- " + line + "\n");
  }
}

suite("Windows client smoke", () => {
  const home = process.env.AM_SMOKE_HOME;
  if (!home) {
    return;
  }

  test("Podium discovers all four client versions and fixture sessions", async () => {
    assert.strictEqual(os.homedir(), home);
    await seedSessions(home);
    const extension = vscode.extensions.getExtension("Joouis.agent-maestro");
    assert.ok(extension);
    await extension.activate();
    const api =
      "http://127.0.0.1:" + process.env.AGENT_MAESTRO_PROXY_PORT + "/api/v1/";
    const probes = await fetch(api + "agents?refresh=1");
    assert.strictEqual(probes.status, 200);
    const agents = (await probes.json()) as AgentInfo[];
    const list = await fetch(api + "sessions");
    assert.strictEqual(list.status, 200);
    const sessions = (await list.json()) as UnifiedSession[];
    await report(
      "VS Code " +
        vscode.version +
        " on " +
        process.platform +
        " " +
        process.arch,
    );
    for (const key of AGENT_IDS) {
      const agent = agents.find((a) => a.id === key);
      assert.ok(
        agent?.installed && agent.cliAvailable,
        key + " CLI unavailable",
      );
      assert.ok(agent.cliVersion, key + " version missing");
      assert.ok(
        agent.storageReadable && agent.capabilities.createSession,
        key + " home unavailable",
      );
      assert.ok(
        sessions.some((s) => s.agentId === key && s.nativeId === id),
        key + " session missing",
      );
      await report(
        agent.displayName +
          " " +
          agent.cliVersion +
          " and fixture session discovered",
      );
    }
  });

  if (process.platform !== "win32") {
    return;
  }
  const node = process.env.AM_NODE!;
  const cwd = path.join(home, "Project 测试");
  const shim = path.join(cwd, "node.cmd");
  suiteSetup(async () => {
    await fs.mkdir(cwd);
    await fs.writeFile(shim, '@echo off\r\n@"%AM_NODE%" %*\r\n');
  });

  test("resolves a local drive and rejects UNC and drive-relative working directories", async () => {
    assert.strictEqual(await resolveLocalRealpath(cwd), await fs.realpath(cwd));
    for (const invalid of [
      "C:relative",
      "\\\\server\\share\\project",
      "\\\\wsl$\\Ubuntu\\tmp",
    ]) {
      await assert.rejects(resolveLocalRealpath(invalid), {
        code: "invalid_cwd",
      });
    }
  });

  test("prefers .exe over an earlier .cmd and preserves arguments through each", async () => {
    const script = path.join(cwd, "echo args.cjs");
    await fs.writeFile(
      script,
      "process.stdout.write(JSON.stringify([process.cwd(), ...process.argv.slice(2)]))",
    );
    const args = [
      "two words",
      "中文",
      'say "hello"',
      "a & b",
      "trailing slash\\",
      "",
    ];
    for (const useShim of [false, true]) {
      const spec = buildCliSpawnSpec("node", [script, ...args], {
        cwd,
        setEnv: { PATH: useShim ? cwd : cwd + ";" + path.dirname(node) },
      });
      assert.strictEqual(Boolean(spec.usesWindowsCmdWrapper), useShim);
      if (!useShim) {
        assert.strictEqual(spec.command, node);
      }
      const { stdout } = await promisify(execFile)(spec.command, spec.args, {
        cwd,
        env: spec.env,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        timeout: 10000,
      });
      assert.deepStrictEqual(JSON.parse(stdout), [cwd, ...args]);
    }
  });

  test("terminates both the .cmd process and the wrapped CLI", async () => {
    const script = path.join(cwd, "wait.cjs");
    await fs.writeFile(
      script,
      "process.stdout.write(String(process.pid)); setTimeout(()=>{}, 20000)",
    );
    const spec = buildCliSpawnSpec(shim, [script], { cwd });
    const child = spawn(spec.command, spec.args, {
      cwd,
      env: spec.env,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
    const closed = once(child, "close");
    const [chunk] = await once(child.stdout, "data");
    const pid = Number(chunk);
    assert.ok(isPidAlive(pid));
    terminateChildProcess(child, {
      usesWindowsCmdWrapper: spec.usesWindowsCmdWrapper,
      graceMs: 0,
    });
    const [code] = await closed;
    assert.notStrictEqual(code, 0);
    assert.ok(!isPidAlive(child.pid!) && !isPidAlive(pid));
  });

  test("all four drivers offer watch-only access for WSL homes", async () => {
    const list = spawnSync("wsl.exe", ["--list", "--quiet"], {
      timeout: 5000,
      windowsHide: true,
    });
    const distro =
      list.status === 0
        ? list.stdout.toString("utf16le").trim().split(/\r?\n/)[0]
        : undefined;
    const root = distro
      ? await fs.mkdtemp("\\\\wsl.localhost\\" + distro + "\\tmp\\am-smoke-")
      : "\\\\wsl.localhost\\AM-Smoke\\tmp";
    assert.ok(isCrossOsMount("\\\\wsl$\\Ubuntu\\tmp"));
    assert.ok(isCrossOsMount(root));
    const drivers = [
      new CodexDriver({ getCodexHome: () => path.join(root, ".codex") }),
      new ClaudeDriver({ getClaudeHome: () => path.join(root, ".claude") }),
      new CopilotDriver({ getCopilotHome: () => path.join(root, ".copilot") }),
      new AgyDriver({
        getAgyHome: () => path.join(root, ".gemini", "antigravity-cli"),
      }),
    ];
    try {
      if (distro) {
        await seedSessions(root);
      }
      for (const driver of drivers) {
        const info = await driver.probe();
        assert.ok(info.cliAvailable && info.capabilities.liveTail, driver.id);
        assert.ok(
          !info.capabilities.createSession && !info.capabilities.sendMessage,
          driver.id,
        );
        assert.ok(
          info.warnings.some((w) => w.includes("cross-OS")),
          driver.id,
        );
        if (distro) {
          assert.ok(
            (await driver.listSessions()).some((s) => s.nativeId === id),
            driver.id,
          );
        }
      }
      await report(
        distro
          ? "WSL mounted sessions discovered, watch-only for all four drivers"
          : "No WSL distribution available. Watch-only checked with WSL UNC paths only.",
      );
    } finally {
      for (const driver of drivers) {
        driver.dispose();
      }
      if (distro) {
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  });
});
