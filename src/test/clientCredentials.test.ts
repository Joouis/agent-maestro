import * as assert from "assert";
import * as vscode from "vscode";

import {
  clientLlmKey,
  confirmClientSettings,
} from "../commands/clientCredentials";
import type { ApiKeys } from "../server/middleware/authMiddleware";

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
