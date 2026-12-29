import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

import {
  clientLlmKey,
  confirmClientSettings,
} from "../commands/clientCredentials";
import { registerConfiguratorCommands } from "../commands/configuratorCommands";
import type { ProxyServer } from "../server/ProxyServer";
import type { ApiKeys } from "../server/middleware/authMiddleware";
import { chatModelsCache } from "../utils/chatModels";

suite("Client credential confirmation", () => {
  const original = vscode.window.showWarningMessage;
  const unset = { status: "unset" } as const;
  const llm = { status: "set", value: "example-llm-key" } as const;
  const admin = { status: "set", value: "example-admin-key" } as const;
  let keys: ApiKeys;
  const proxy = { getApiKeys: () => keys };
  const stored = new Map<string, string>();
  const secrets = {
    async get(key: string) {
      return stored.get(key);
    },
    async store(key: string, value: string) {
      stored.set(key, value);
    },
    async delete(key: string) {
      stored.delete(key);
    },
  };
  const target = {
    client: "Codex",
    file: "/example/config.toml",
    exists: false,
    existingKey: undefined,
  };
  const details: string[] = [];
  setup(() => {
    keys = { llm, admin };
    stored.clear();
    details.length = 0;
    vscode.window.showWarningMessage = (async (
      message: string,
      options: vscode.MessageOptions,
      button: string,
    ) => {
      assert.strictEqual(options.modal, true);
      details.push(message + " " + options.detail);
      return button;
    }) as typeof vscode.window.showWarningMessage;
  });
  teardown(() => {
    vscode.window.showWarningMessage = original;
  });
  test("one destination-specific confirmation per write, including replacement", async () => {
    for (const exists of [false, true]) {
      const plan = await confirmClientSettings(proxy, secrets, {
        ...target,
        exists,
      });
      assert.deepStrictEqual(plan?.credential, {
        kind: "write",
        value: llm.value,
      });
      assert.strictEqual(details.length, 1);
      const detail = details.pop()!;
      assert.ok(detail.includes(target.file));
      assert.match(detail, /plain text/);
      assert.ok(!detail.includes(llm.value) && !detail.includes(admin.value));
    }
  });
  test("shows the real destination and stops if a linked directory changes during confirmation", async function () {
    if (process.platform === "win32") {
      this.skip();
    }
    const dir = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), "am-confirm-"),
    );
    try {
      const link = path.join(dir, ".codex");
      const actual = path.join(dir, "personal");
      fs.mkdirSync(actual);
      fs.symlinkSync(actual, link, "dir");
      const settings = { ...target, file: path.join(link, "config.toml") };
      await confirmClientSettings(proxy, secrets, settings);
      assert.ok(details[0].includes(path.join(actual, "config.toml")));
      vscode.window.showWarningMessage = (async () => {
        fs.unlinkSync(link);
        fs.mkdirSync(link);
        return "Save Settings";
      }) as typeof vscode.window.showWarningMessage;
      await assert.rejects(
        confirmClientSettings(proxy, secrets, settings),
        /destination changed/,
      );
      assert.strictEqual(stored.size, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  test("clearing follows the approved directory when a profile link switches", async function () {
    if (process.platform === "win32") {
      this.skip();
    }
    const dir = fs.mkdtempSync(
      path.join(fs.realpathSync.native(os.tmpdir()), "am-profile-"),
    );
    try {
      const link = path.join(dir, ".claude");
      const first = path.join(dir, "first");
      const second = path.join(dir, "second");
      fs.mkdirSync(first);
      fs.mkdirSync(second);
      fs.symlinkSync(first, link, "dir");
      const settings = {
        ...target,
        client: "Claude Code",
        file: path.join(link, "settings.json"),
      };
      const initial = await confirmClientSettings(proxy, secrets, settings);
      assert.strictEqual(initial?.file, path.join(first, "settings.json"));
      await initial!.saved();
      const existing = { ...settings, exists: true, existingKey: llm.value };
      keys = { llm: unset, admin };
      fs.unlinkSync(link);
      fs.symlinkSync(second, link, "dir");
      const manual = await confirmClientSettings(proxy, secrets, existing);
      assert.strictEqual(manual?.credential.kind, "preserve");
      fs.unlinkSync(link);
      fs.symlinkSync(first, link, "dir");
      const managed = await confirmClientSettings(proxy, secrets, existing);
      assert.strictEqual(managed?.credential.kind, "clear");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  test("Grok clear refuses a linked manual file and can retry on the original", async function () {
    if (process.platform === "win32") {
      this.skip();
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-grok-"));
    const previousHome = process.env.GROK_HOME;
    const register = vscode.commands.registerCommand;
    const getModels = chatModelsCache.getChatModels;
    const pick = vscode.window.showQuickPick;
    const info = vscode.window.showInformationMessage;
    const error = vscode.window.showErrorMessage;
    const errors: string[] = [];
    let configure!: () => Promise<void>;
    try {
      process.env.GROK_HOME = dir;
      vscode.commands.registerCommand = (id, handler) => {
        if (id === "agent-maestro.configureGrokBuild") {
          configure = handler;
        }
        return new vscode.Disposable(() => {});
      };
      chatModelsCache.getChatModels = async () => [
        {
          id: "sample",
          family: "grok",
          name: "sample",
          vendor: "copilot",
        } as vscode.LanguageModelChat,
      ];
      vscode.window.showQuickPick = (async (
        items: readonly (vscode.QuickPickItem & { modelId?: string })[],
      ) =>
        items.find(
          (item) => item.modelId === "sample",
        )) as unknown as typeof pick;
      vscode.window.showInformationMessage = async () => undefined;
      vscode.window.showErrorMessage = async (message: string) => {
        errors.push(message);
        return undefined;
      };
      registerConfiguratorCommands(
        {
          ...proxy,
          getStatus: () => ({ port: 23333 }),
        } as unknown as ProxyServer,
        { subscriptions: [], secrets } as unknown as vscode.ExtensionContext,
      );
      const file = path.join(dir, "config.toml");
      const managed = path.join(dir, "managed.toml");
      const manual = path.join(dir, "manual.toml");
      await configure();
      assert.deepStrictEqual(errors, []);
      const original = fs.readFileSync(file, "utf8");
      assert.ok(original.includes(llm.value));
      fs.renameSync(file, managed);
      fs.writeFileSync(manual, original);
      fs.symlinkSync(manual, file);
      keys = { llm: unset, admin };
      await configure();
      assert.match(errors.join(" "), /regular file/);
      assert.strictEqual(fs.readFileSync(manual, "utf8"), original);
      assert.strictEqual(stored.size, 1);
      fs.unlinkSync(file);
      fs.renameSync(managed, file);
      await configure();
      assert.strictEqual(stored.size, 0);
      assert.ok(!fs.readFileSync(file, "utf8").includes(llm.value));
    } finally {
      vscode.commands.registerCommand = register;
      chatModelsCache.getChatModels = getModels;
      vscode.window.showQuickPick = pick;
      vscode.window.showInformationMessage = info;
      vscode.window.showErrorMessage = error;
      if (previousHome === undefined) {
        delete process.env.GROK_HOME;
      } else {
        process.env.GROK_HOME = previousHome;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  test("cancel leaves no write plan or saved marker", async () => {
    vscode.window.showWarningMessage = async () => undefined;
    assert.strictEqual(
      await confirmClientSettings(proxy, secrets, { ...target, exists: true }),
      undefined,
    );
    assert.strictEqual(stored.size, 0);
  });
  test("user key is never supplied to a shared project or recorded there", async () => {
    for (const client of ["Claude Code", "Gemini CLI"]) {
      const plan = await confirmClientSettings(proxy, secrets, {
        ...target,
        client,
        project: true,
      });
      assert.deepStrictEqual(plan?.credential, { kind: "external" });
      await plan?.saved();
    }
    assert.strictEqual(stored.size, 0);
  });
  test("first run without an LLM key needs no new confirmation, existing files need one", async () => {
    keys = { llm: unset, admin };
    const first = await confirmClientSettings(proxy, secrets, target);
    assert.deepStrictEqual(first?.credential, { kind: "preserve" });
    assert.strictEqual(details.length, 0);
    await confirmClientSettings(proxy, secrets, { ...target, exists: true });
    assert.strictEqual(details.length, 1);
    assert.ok(!details[0].includes("plain text"));
    await assert.rejects(
      confirmClientSettings(proxy, secrets, {
        ...target,
        existingKey: admin.value,
      }),
      /Admin API key/,
    );
  });
  test("manual matching credentials are not adopted, and an existing AM marker survives another Configure", async () => {
    const existing = { ...target, exists: true, existingKey: llm.value };
    const manual = await confirmClientSettings(proxy, secrets, existing);
    await manual!.saved();
    assert.strictEqual(stored.size, 0);
    const owned = await confirmClientSettings(proxy, secrets, target);
    await owned!.saved();
    const repeat = await confirmClientSettings(proxy, secrets, existing);
    await repeat!.saved();
    keys = { llm: unset, admin };
    const clear = await confirmClientSettings(proxy, secrets, existing);
    assert.strictEqual(clear?.credential.kind, "clear");
  });
  test("only clear a matching AM-written value after the next explicit setup", async () => {
    const first = await confirmClientSettings(proxy, secrets, target);
    assert.strictEqual(stored.size, 0);
    await first!.saved();
    assert.strictEqual(stored.size, 1);
    assert.ok(!JSON.stringify([...stored]).includes(llm.value));
    keys = { llm: unset, admin };
    const old = { ...target, exists: true, existingKey: llm.value };
    for (const changed of [{ file: "elsewhere" }, { existingKey: "manual" }]) {
      const plan = await confirmClientSettings(proxy, secrets, {
        ...old,
        ...changed,
      });
      assert.strictEqual(plan?.credential.kind, "preserve");
    }
    const clear = await confirmClientSettings(proxy, secrets, old);
    assert.strictEqual(clear?.credential.kind, "clear");
    await clear!.saved();
    assert.strictEqual(stored.size, 0);
  });
  test("cannot write locked or identical keys and never falls back to the Admin key", () => {
    assert.strictEqual(clientLlmKey({ llm: unset, admin }), undefined);
    assert.throws(() => clientLlmKey({ llm: admin, admin }), /separate LLM/);
    assert.throws(
      () => clientLlmKey({ llm: { status: "locked" }, admin }),
      /secret storage/,
    );
    assert.throws(
      () => clientLlmKey({ llm, admin: { status: "locked" } }),
      /secret storage/,
    );
  });
  test("a changed key during confirmation cancels the write", async () => {
    vscode.window.showWarningMessage = (async () => {
      keys = { llm: unset, admin };
      return "Save Settings";
    }) as typeof vscode.window.showWarningMessage;
    await assert.rejects(
      confirmClientSettings(proxy, secrets, target),
      /changed during setup/,
    );
  });
});
