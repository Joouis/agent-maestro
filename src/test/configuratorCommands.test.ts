import * as assert from "assert";

import {
  buildClaudeCodeSettings,
  buildCodexConfig,
} from "../commands/configuratorCommands";

suite("Configurator Merge Helpers", () => {
  suite("buildClaudeCodeSettings", () => {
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

    test("removes CLAUDE_CODE_AUTO_COMPACT_WINDOW and legacy default CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", () => {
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
      assert.strictEqual(
        Object.hasOwn(env, "CLAUDE_CODE_AUTO_COMPACT_WINDOW"),
        false,
      );
      assert.strictEqual(
        Object.hasOwn(env, "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"),
        false,
      );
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

    test("preserves user-customized CLAUDE_AUTOCOMPACT_PCT_OVERRIDE values other than 85", () => {
      const result = buildClaudeCodeSettings({
        current: {
          env: {
            CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000",
            CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "60",
          },
        },
        proxyPort: 24444,
        defaultModelValue: "claude-sonnet-4-6",
      });

      const env = result.env as Record<string, unknown>;
      assert.strictEqual(
        Object.hasOwn(env, "CLAUDE_CODE_AUTO_COMPACT_WINDOW"),
        false,
      );
      assert.strictEqual(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, "60");
      assert.strictEqual(
        env.ANTHROPIC_BASE_URL,
        "http://127.0.0.1:24444/api/anthropic",
      );
    });
  });

  suite("buildCodexConfig", () => {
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

    test("removes top-level model_context_window while preserving nested profile settings", () => {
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

      assert.strictEqual(Object.hasOwn(result, "model_context_window"), false);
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
