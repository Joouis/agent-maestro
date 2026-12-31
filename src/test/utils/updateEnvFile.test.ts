import * as assert from "assert";
import fs from "fs";
import * as os from "os";
import * as path from "path";

import {
  resolvePersonalSettings,
  writeClientFile,
} from "../../utils/clientConfigFile";
import {
  parseDotEnv,
  quoteEnvKey,
  updateEnvFile,
} from "../../utils/updateEnvFile";

suite("UpdateEnvFile Test Suite", () => {
  const testDir = path.join(
    fs.realpathSync(os.tmpdir()),
    "updateEnvFile-tests",
  );
  const testEnvFile = path.join(testDir, ".env");

  setup(() => {
    // Create test directory
    if (!fs.existsSync(testDir)) {
      fs.mkdirSync(testDir, { recursive: true });
    }
  });

  teardown(() => {
    // Clean up test directory
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  suite("Creating new .env files", () => {
    test("should create a new .env file with provided values", async () => {
      const updates = {
        API_KEY: "my-api-key",
        BASE_URL: "http://localhost:3000",
        DEBUG: "true",
      };

      await updateEnvFile(testEnvFile, updates);

      const content = fs.readFileSync(testEnvFile, "utf8");
      assert.ok(content.includes("API_KEY=my-api-key"));
      assert.ok(content.includes("BASE_URL=http://localhost:3000"));
      assert.ok(content.includes("DEBUG=true"));
    });

    test("should create parent directories if they don't exist", async () => {
      const nestedPath = path.join(testDir, "nested", "deep", ".env");

      await updateEnvFile(nestedPath, { KEY: "value" });

      assert.ok(fs.existsSync(nestedPath));
      const content = fs.readFileSync(nestedPath, "utf8");
      assert.ok(content.includes("KEY=value"));
    });
  });

  test("replaces exported user keys, preserves comments, and restricts file permissions", async () => {
    fs.writeFileSync(
      testEnvFile,
      "# kept\n export GEMINI_API_KEY = old\nOTHER=value\n",
      { mode: 0o644 },
    );
    for (const key of [
      "example-key",
      "key#has=equals",
      "key'with#quote",
      "a\\nb",
    ]) {
      await updateEnvFile(
        testEnvFile,
        { GEMINI_API_KEY: quoteEnvKey(key) },
        [],
        true,
      );
      const content = fs.readFileSync(testEnvFile, "utf8");
      assert.deepStrictEqual(parseDotEnv(content), {
        GEMINI_API_KEY: key,
        OTHER: "value",
      });
      assert.ok(content.startsWith("# kept"));
      assert.strictEqual(content.match(/GEMINI_API_KEY/g)?.length, 1);
      if (process.platform !== "win32") {
        assert.strictEqual(fs.statSync(testEnvFile).mode & 0o777, 0o600);
      }
    }
  });

  test("a companion failure leaves both fresh and existing credential files unchanged", async () => {
    const invalidPath = path.join(testDir, "not-a-settings-file");
    fs.mkdirSync(invalidPath);
    for (const previous of [undefined, "GEMINI_API_KEY=old"]) {
      if (previous !== undefined) {
        fs.writeFileSync(testEnvFile, previous);
      }
      await assert.rejects(
        updateEnvFile(testEnvFile, { GEMINI_API_KEY: "example" }, [], true, {
          file: invalidPath,
          contents: "{}",
        }),
      );
      assert.strictEqual(
        fs.existsSync(testEnvFile)
          ? fs.readFileSync(testEnvFile, "utf8")
          : undefined,
        previous,
      );
      assert.ok(!fs.readdirSync(testDir).some((name) => name.endsWith(".tmp")));
    }
  });

  test("personal setup follows existing keyless dotfiles but refuses a new key through a link", async function () {
    if (process.platform === "win32") {
      this.skip();
    }
    const actual = path.join(testDir, "dotfile");
    fs.writeFileSync(actual, "OTHER=kept");
    fs.symlinkSync(actual, testEnvFile);
    await updateEnvFile(testEnvFile, { GEMINI_MODEL: "sample" });
    assert.ok(fs.lstatSync(testEnvFile).isSymbolicLink());
    assert.ok(fs.readFileSync(actual, "utf8").includes("GEMINI_MODEL=sample"));
    await assert.rejects(
      updateEnvFile(testEnvFile, { GEMINI_API_KEY: "example" }, [], true),
      /regular file/,
    );
    assert.ok(!fs.readFileSync(actual, "utf8").includes("GEMINI_API_KEY"));
  });

  test("distinguishes inline comments from a hash inside a quoted key", () => {
    assert.strictEqual(
      parseDotEnv("GEMINI_API_KEY=example # keep").GEMINI_API_KEY,
      "example",
    );
    assert.strictEqual(
      parseDotEnv('export GEMINI_API_KEY="example#key" # keep').GEMINI_API_KEY,
      "example#key",
    );
  });

  test("does not insert a key into multiline text, even with a separate real assignment", async () => {
    const settings = path.join(testDir, "settings.json");
    for (const suffix of [
      "",
      "\nGEMINI_API_KEY=old",
      "\nTEMPLATE=overridden\nGEMINI_API_KEY=old",
    ]) {
      const source = 'TEMPLATE="first\nGEMINI_API_KEY=sample\nlast"' + suffix;
      fs.writeFileSync(testEnvFile, source);
      await assert.rejects(
        updateEnvFile(testEnvFile, { GEMINI_API_KEY: "new" }, [], true, {
          file: settings,
          contents: "{}",
        }),
        /multiline/,
      );
      assert.strictEqual(fs.readFileSync(testEnvFile, "utf8"), source);
      assert.ok(!fs.existsSync(settings));
    }
    const safe = 'TEMPLATE="first\nlast"';
    fs.writeFileSync(testEnvFile, safe);
    await updateEnvFile(testEnvFile, { GEMINI_API_KEY: "new" }, [], true);
    assert.strictEqual(
      fs.readFileSync(testEnvFile, "utf8"),
      safe + "\nGEMINI_API_KEY=new",
    );
  });

  test("rejects the workspace root .env even before its first write", function () {
    if (process.platform === "win32") {
      this.skip();
    }
    const root = path.join(testDir, "project");
    const personal = path.join(testDir, ".gemini");
    fs.mkdirSync(root);
    fs.symlinkSync(root, personal, "dir");
    const file = path.join(personal, ".env");
    assert.throws(
      () => resolvePersonalSettings(file, [testDir + "-missing", root]),
      /share/,
    );
    assert.doesNotThrow(() => resolvePersonalSettings(file, []));
  });

  test("checks nested workspaces and links in both directions", function () {
    if (process.platform === "win32") {
      this.skip();
    }
    const root = path.join(testDir, "repo");
    const nested = path.join(root, "packages/app/.claude");
    fs.mkdirSync(nested, { recursive: true });
    const user = path.join(testDir, ".claude");
    fs.symlinkSync(nested, user, "dir");
    const file = path.join(user, "settings.json");
    assert.throws(() => resolvePersonalSettings(file, [root]), /share/);
    fs.unlinkSync(user);
    fs.mkdirSync(user);
    assert.strictEqual(resolvePersonalSettings(file, [root]), file);
    fs.symlinkSync(user, path.join(root, ".claude"), "dir");
    assert.throws(() => resolvePersonalSettings(file, [root]), /share/);
  });

  test("checks workspace spelling using the filesystem's own case rules", () => {
    const root = path.join(testDir, "MyProject");
    const other = path.join(testDir, "myproject");
    fs.mkdirSync(root);
    const file = path.join(other, "nested", ".gemini", ".env");
    if (fs.existsSync(other)) {
      assert.throws(() => resolvePersonalSettings(file, [root]), /share/);
    } else {
      assert.doesNotThrow(() => resolvePersonalSettings(file, [root]));
    }
  });

  test("reports a broken personal directory before confirmation", function () {
    if (process.platform === "win32") {
      this.skip();
    }
    const link = path.join(testDir, ".codex");
    fs.symlinkSync(path.join(testDir, "missing"), link, "dir");
    assert.throws(
      () => resolvePersonalSettings(path.join(link, "config.toml"), []),
      /broken link/,
    );
  });

  test("explains how to configure when the workspace is home", () => {
    const file = path.join(testDir, ".claude", "settings.json");
    assert.throws(
      () => resolvePersonalSettings(file, [testDir]),
      /open another folder/,
    );
  });

  test("creates private preferences alongside a new key", function () {
    if (process.platform === "win32") {
      this.skip();
    }
    const settings = path.join(testDir, "settings.json");
    writeClientFile(testEnvFile, "key", true, {
      file: settings,
      contents: "{}",
    });
    assert.strictEqual(fs.statSync(settings).mode & 0o777, 0o600);
  });

  test("keeps the Gemini preferences link separate from a private key", async function () {
    if (process.platform === "win32") {
      this.skip();
    }
    const preferences = path.join(testDir, "dotfile");
    const settings = path.join(testDir, "settings.json");
    fs.writeFileSync(preferences, "{}");
    fs.chmodSync(preferences, 0o640);
    fs.symlinkSync(preferences, settings);
    await updateEnvFile(testEnvFile, { GEMINI_API_KEY: "example" }, [], true, {
      file: settings,
      contents: '{"updated":true}',
    });
    assert.ok(fs.lstatSync(settings).isSymbolicLink());
    assert.strictEqual(fs.statSync(preferences).mode & 0o777, 0o640);
    assert.strictEqual(
      fs.readFileSync(preferences, "utf8"),
      '{"updated":true}',
    );
    assert.strictEqual(
      fs.readFileSync(testEnvFile, "utf8"),
      "GEMINI_API_KEY=example",
    );
  });

  test("restores a companion if installing the credential fails", () => {
    const settings = path.join(testDir, "settings.json");
    const rename = fs.renameSync;
    try {
      fs.renameSync = (from, to) => {
        if (to === testEnvFile) {
          throw new Error("rename failed");
        }
        rename(from, to);
      };
      for (const previous of [undefined, "original"]) {
        if (previous) {
          fs.writeFileSync(settings, previous);
        }
        assert.throws(
          () =>
            writeClientFile(testEnvFile, "new", true, {
              file: settings,
              contents: "updated",
            }),
          /rename failed/,
        );
        assert.strictEqual(
          fs.existsSync(settings)
            ? fs.readFileSync(settings, "utf8")
            : undefined,
          previous,
        );
        assert.ok(!fs.existsSync(testEnvFile));
      }
    } finally {
      fs.renameSync = rename;
    }
  });

  test("reports both the install and restore errors when rollback fails", () => {
    const settings = path.join(testDir, "settings.json");
    fs.writeFileSync(settings, "original");
    const rename = fs.renameSync;
    const installError = new Error("install failed");
    const restoreError = new Error("restore failed");
    try {
      fs.renameSync = (from, to) => {
        if (to === testEnvFile) {
          throw installError;
        }
        if (to === settings && fs.readFileSync(from, "utf8") === "original") {
          throw restoreError;
        }
        rename(from, to);
      };
      assert.throws(
        () =>
          writeClientFile(testEnvFile, "new", true, {
            file: settings,
            contents: "updated",
          }),
        (error) => {
          assert.ok(error instanceof AggregateError);
          assert.deepStrictEqual(error.errors, [installError, restoreError]);
          return true;
        },
      );
      assert.deepStrictEqual(fs.readdirSync(testDir), ["settings.json"]);
    } finally {
      fs.renameSync = rename;
    }
  });

  suite("Updating existing .env files", () => {
    test("should update existing key values", async () => {
      // Create initial file
      fs.writeFileSync(testEnvFile, "EXISTING_KEY=old-value\nOTHER_KEY=other");

      await updateEnvFile(testEnvFile, { EXISTING_KEY: "new-value" });

      const content = fs.readFileSync(testEnvFile, "utf8");
      assert.ok(content.includes("EXISTING_KEY=new-value"));
      assert.ok(content.includes("OTHER_KEY=other"));
      assert.ok(!content.includes("old-value"));
    });

    test("should add new keys while preserving existing ones", async () => {
      // Create initial file
      fs.writeFileSync(testEnvFile, "EXISTING=existing-value");

      await updateEnvFile(testEnvFile, { NEW_KEY: "new-value" });

      const content = fs.readFileSync(testEnvFile, "utf8");
      assert.ok(content.includes("EXISTING=existing-value"));
      assert.ok(content.includes("NEW_KEY=new-value"));
    });

    test("should preserve comments and blank lines", async () => {
      // Create initial file with comments
      const initialContent = `# Configuration file
API_KEY=old-key

# Database settings
DB_HOST=localhost`;
      fs.writeFileSync(testEnvFile, initialContent);

      await updateEnvFile(testEnvFile, { API_KEY: "new-key" });

      const content = fs.readFileSync(testEnvFile, "utf8");
      assert.ok(content.includes("# Configuration file"));
      assert.ok(content.includes("# Database settings"));
      assert.ok(content.includes("API_KEY=new-key"));
      assert.ok(content.includes("DB_HOST=localhost"));
    });
  });

  suite("Preserving keys", () => {
    test("should not overwrite keys specified in preserveKeys", async () => {
      // Create initial file
      fs.writeFileSync(testEnvFile, "API_KEY=existing-secret");

      await updateEnvFile(
        testEnvFile,
        { API_KEY: "new-value", OTHER: "other-value" },
        ["API_KEY"],
      );

      const content = fs.readFileSync(testEnvFile, "utf8");
      assert.ok(
        content.includes("API_KEY=existing-secret"),
        "Preserved key should keep original value",
      );
      assert.ok(content.includes("OTHER=other-value"));
    });

    test("should add preserved keys if they don't exist", async () => {
      // Create empty file
      fs.writeFileSync(testEnvFile, "");

      await updateEnvFile(testEnvFile, { NEW_KEY: "default-value" }, [
        "NEW_KEY",
      ]);

      const content = fs.readFileSync(testEnvFile, "utf8");
      assert.ok(
        content.includes("NEW_KEY=default-value"),
        "Non-existing preserved key should be added with provided value",
      );
    });

    test("should handle mixed preserve and update keys", async () => {
      fs.writeFileSync(testEnvFile, "PRESERVE=keep\nUPDATE=old");

      await updateEnvFile(
        testEnvFile,
        {
          PRESERVE: "should-not-change",
          UPDATE: "new",
          NEW: "added",
        },
        ["PRESERVE"],
      );

      const content = fs.readFileSync(testEnvFile, "utf8");
      assert.ok(content.includes("PRESERVE=keep"));
      assert.ok(content.includes("UPDATE=new"));
      assert.ok(content.includes("NEW=added"));
    });
  });

  suite("Edge cases", () => {
    test("should handle empty updates object", async () => {
      fs.writeFileSync(testEnvFile, "EXISTING=value");

      await updateEnvFile(testEnvFile, {});

      const content = fs.readFileSync(testEnvFile, "utf8");
      assert.strictEqual(content, "EXISTING=value");
    });

    test("should handle values with special characters", async () => {
      await updateEnvFile(testEnvFile, {
        URL: "http://example.com?param=value&other=123",
        QUOTED: '"quoted value"',
        EQUALS: "key=value=more",
      });

      const content = fs.readFileSync(testEnvFile, "utf8");
      assert.ok(
        content.includes("URL=http://example.com?param=value&other=123"),
      );
      assert.ok(content.includes('QUOTED="quoted value"'));
      assert.ok(content.includes("EQUALS=key=value=more"));
    });

    test("should handle empty values", async () => {
      await updateEnvFile(testEnvFile, {
        EMPTY: "",
        NOT_EMPTY: "value",
      });

      const content = fs.readFileSync(testEnvFile, "utf8");
      assert.ok(content.includes("EMPTY="));
      assert.ok(content.includes("NOT_EMPTY=value"));
    });

    test("should handle keys with underscores and numbers", async () => {
      await updateEnvFile(testEnvFile, {
        MY_API_KEY_123: "value",
        CONFIG_V2_ENABLED: "true",
      });

      const content = fs.readFileSync(testEnvFile, "utf8");
      assert.ok(content.includes("MY_API_KEY_123=value"));
      assert.ok(content.includes("CONFIG_V2_ENABLED=true"));
    });

    test("should handle Windows-style line endings (CRLF)", async () => {
      fs.writeFileSync(testEnvFile, "KEY1=value1\r\nKEY2=value2\r\n");

      await updateEnvFile(testEnvFile, { KEY1: "updated" });

      const content = fs.readFileSync(testEnvFile, "utf8");
      assert.ok(content.includes("KEY1=updated"));
      assert.ok(content.includes("KEY2=value2"));
    });
  });
});
