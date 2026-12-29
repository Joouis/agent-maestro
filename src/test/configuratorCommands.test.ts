import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import {
  buildClaudeCodeSettings,
  buildCodexConfig,
  buildGeminiKeyUpdate,
} from "../commands/configuratorCommands";
import { performClaudeCodeSelfCheck } from "../utils/claude";
import { parseDotEnv } from "../utils/updateEnvFile";

suite("Configurator Merge Helpers", () => {
  suite("buildClaudeCodeSettings", () => {
    test("moves user authentication to the API-key header and removes only the managed key on clear", () => {
      const current = { env: { ANTHROPIC_AUTH_TOKEN: "old", OTHER: "kept" } };
      const options = { proxyPort: 23333, defaultModelValue: "model" };
      const configured = buildClaudeCodeSettings({
        ...options,
        current,
        credential: { kind: "write", value: "example" },
      });
      const env = configured.env as Record<string, unknown>;
      assert.strictEqual(env.ANTHROPIC_API_KEY, "example");
      assert.ok(!("ANTHROPIC_AUTH_TOKEN" in env));
      assert.strictEqual(env.OTHER, "kept");
      assert.strictEqual(current.env.ANTHROPIC_AUTH_TOKEN, "old");
      const cleared = buildClaudeCodeSettings({
        ...options,
        current: configured,
        credential: { kind: "clear" },
      });
      assert.ok(!("ANTHROPIC_API_KEY" in (cleared.env as object)));
    });
    test("project setup accepts private credentials at launch without introducing a token", () => {
      const result = buildClaudeCodeSettings({
        current: { env: { ANTHROPIC_AUTH_TOKEN: "Powered by Agent Maestro" } },
        proxyPort: 23333,
        defaultModelValue: "model",
        credential: { kind: "external" },
      });
      assert.ok(!("ANTHROPIC_API_KEY" in (result.env as object)));
      assert.ok(!("ANTHROPIC_AUTH_TOKEN" in (result.env as object)));
    });

    test("self-check restores the placeholder for AM user and project settings without a token", () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "am-self-check-"));
      const workspace = path.join(home, "project");
      const config = path.join(home, ".claude", "config.json");
      try {
        for (const root of [home, workspace]) {
          const settings = path.join(root, ".claude", "settings.json");
          fs.mkdirSync(path.dirname(settings), { recursive: true });
          const value = buildClaudeCodeSettings({
            current: {},
            proxyPort: 45678,
            defaultModelValue: "model",
            credential:
              root === home
                ? { kind: "write", value: "example" }
                : { kind: "external" },
          });
          fs.writeFileSync(settings, JSON.stringify(value));
          performClaudeCodeSelfCheck(home, workspace);
          assert.deepStrictEqual(JSON.parse(fs.readFileSync(config, "utf8")), {
            primaryApiKey: "Agent Maestro",
          });
          fs.unlinkSync(settings);
          fs.unlinkSync(config);
        }
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    test("creates fresh settings without context-window or compaction overrides", () => {
      const result = buildClaudeCodeSettings({
        current: {},
        proxyPort: 23333,
        defaultModelValue: "claude-opus-4-6[1m]",
        autoModeModelId: "claude-haiku-4-5",
      });

      const env = result.env as Record<string, unknown>;
      assert.strictEqual(
        Object.hasOwn(env, "CLAUDE_CODE_AUTO_COMPACT_WINDOW"),
        false,
      );
      assert.strictEqual(
        Object.hasOwn(env, "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"),
        false,
      );
      assert.strictEqual(
        env.ANTHROPIC_BASE_URL,
        "http://127.0.0.1:23333/api/anthropic",
      );
      assert.strictEqual(env.ANTHROPIC_AUTH_TOKEN, "Powered by Agent Maestro");
      assert.strictEqual(env.ANTHROPIC_MODEL, "claude-opus-4-6[1m]");
      assert.strictEqual(env.CLAUDE_CODE_AUTO_MODE_MODEL, "claude-haiku-4-5");
      assert.strictEqual(env.CLAUDE_CODE_AUTO_MODE_SERVER, "0");
    });

    test("preserves existing context-window and compaction env vars while clearing deprecated keys", () => {
      const result = buildClaudeCodeSettings({
        current: {
          hooks: { PreToolUse: [] },
          env: {
            ANTHROPIC_AUTH_TOKEN: "kept-token",
            ANTHROPIC_SMALL_FAST_MODEL: "claude-haiku-4-5",
            CLAUDE_CODE_AUTO_MODE_MODEL: "old-classifier",
            CLAUDE_CODE_AUTO_COMPACT_WINDOW: "936000",
            CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "85",
            CUSTOM_VAR: "keep",
          },
        },
        proxyPort: 23333,
        defaultModelValue: "claude-opus-4-6[1m]",
      });

      const env = result.env as Record<string, unknown>;
      assert.strictEqual(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "936000");
      assert.strictEqual(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, "85");
      assert.strictEqual(
        Object.hasOwn(env, "ANTHROPIC_SMALL_FAST_MODEL"),
        false,
      );
      assert.strictEqual(
        Object.hasOwn(env, "CLAUDE_CODE_AUTO_MODE_MODEL"),
        false,
      );
      assert.strictEqual(env.ANTHROPIC_MODEL, "claude-opus-4-6[1m]");
      assert.strictEqual(env.ANTHROPIC_AUTH_TOKEN, "kept-token");
      assert.strictEqual(env.CUSTOM_VAR, "keep");
      assert.deepStrictEqual(result.hooks, { PreToolUse: [] });
    });
  });

  test("re-quotes literal escapes for Gemini while preserving a matching manual key", () => {
    const value = "a\\rb";
    const update = (source: string) =>
      buildGeminiKeyUpdate(
        { kind: "write", value },
        source,
        parseDotEnv(source).GEMINI_API_KEY,
      );
    assert.deepStrictEqual(update('export GEMINI_API_KEY = "a\\rb"'), {
      GEMINI_API_KEY: "'a\\rb'",
    });
    assert.deepStrictEqual(update("GEMINI_API_KEY='a\\rb' # keep"), {});
  });

  suite("buildCodexConfig", () => {
    test("updates only AM credentials and preserves login preferences and unrelated headers", () => {
      const provider = {
        env_key: "OTHER_KEY",
        env_key_instructions: "old",
        auth: { command: "cmd" },
        experimental_bearer_token: "old",
        requires_openai_auth: true,
        http_headers: { Authorization: "old", Custom: "kept" },
        env_http_headers: { authorization: "OTHER_KEY" },
      };
      const existingConfig = {
        model_providers: {
          "agent-maestro": provider,
          other: { env_key: "OTHER" },
        },
      };
      const options = { proxyPort: 23333, modelId: "example", existingConfig };
      const result = buildCodexConfig({
        ...options,
        credential: { kind: "write", value: "example-key" },
      });
      const providers = result.model_providers as Record<
        string,
        Record<string, unknown>
      >;
      const updated = providers["agent-maestro"];
      assert.strictEqual(updated.experimental_bearer_token, "example-key");
      assert.strictEqual(updated.requires_openai_auth, true);
      assert.deepStrictEqual(updated.http_headers, { Custom: "kept" });
      assert.deepStrictEqual(updated.env_http_headers, {});
      for (const field of ["env_key", "env_key_instructions", "auth"]) {
        assert.ok(!(field in updated));
      }
      assert.deepStrictEqual(providers.other, { env_key: "OTHER" });
      assert.strictEqual(provider.http_headers.Authorization, "old");
      const kept = buildCodexConfig(options)
        .model_providers as typeof providers;
      assert.strictEqual(kept["agent-maestro"].env_key, "OTHER_KEY");
      assert.strictEqual(
        kept["agent-maestro"].experimental_bearer_token,
        "old",
      );
      const cleared = buildCodexConfig({
        ...options,
        existingConfig: result,
        credential: { kind: "clear" },
      }).model_providers as typeof providers;
      assert.ok(!("experimental_bearer_token" in cleared["agent-maestro"]));
    });

    test("creates fresh config without model_context_window and defaults web_search to live", () => {
      const result = buildCodexConfig({
        existingConfig: {},
        modelId: "gpt-5.5",
        proxyPort: 23333,
      });

      assert.strictEqual(Object.hasOwn(result, "model_context_window"), false);
      assert.strictEqual(result.model, "gpt-5.5");
      assert.strictEqual(result.model_provider, "agent-maestro");
      assert.strictEqual(result.web_search, "live");
      assert.deepStrictEqual(result.features, { standalone_web_search: true });
      const providers = result.model_providers as Record<
        string,
        Record<string, unknown>
      >;
      assert.strictEqual(
        providers["agent-maestro"].base_url,
        "http://127.0.0.1:23333/api/openai/v1",
      );
    });

    test("preserves existing top-level and profile model_context_window settings", () => {
      const result = buildCodexConfig({
        existingConfig: {
          model_context_window: 936000,
          web_search: "disabled",
          profiles: {
            custom: {
              model: "gpt-5.5",
              model_context_window: 200000,
            },
          },
          features: {
            other_feature: true,
          },
        },
        modelId: "gpt-5.5",
        proxyPort: 23333,
      });

      assert.strictEqual(result.model_context_window, 936000);
      assert.strictEqual(result.web_search, "disabled");
      const profiles = result.profiles as Record<
        string,
        Record<string, unknown>
      >;
      assert.strictEqual(profiles.custom.model_context_window, 200000);
      const features = result.features as Record<string, unknown>;
      assert.strictEqual(features.other_feature, true);
      assert.strictEqual(features.standalone_web_search, true);
      const providers = result.model_providers as Record<
        string,
        Record<string, unknown>
      >;
      assert.strictEqual(
        providers["agent-maestro"].base_url,
        "http://127.0.0.1:23333/api/openai/v1",
      );
    });
  });
});
