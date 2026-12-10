import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import {
  CLAUDE_HOOK_MANAGED_HEADER,
  CLAUDE_HOOK_SECRET_HEADER,
  CLAUDE_PERMISSION_HOOK_PATH,
  ClaudeHookConfigError,
  buildExpectedClaudeHookUrl,
  getClaudeSettingsPath,
  inspectClaudePermissionHookStatus,
  installClaudePermissionHook,
  isAgentMaestroHookUrl,
  uninstallClaudePermissionHook,
  updateClaudeSettingsFile,
  withClaudeSettingsLock,
} from "../../agents/drivers/claudeHookConfig";
import { CLAUDE_MANAGED_SESSION_ENV_VAR } from "../../agents/drivers/claudeStreamClient";

suite("claudeHookConfig", () => {
  let tmpDir: string;

  setup(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-claude-hook-cfg-"));
  });

  teardown(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("isAgentMaestroHookUrl recognizes IPv4, localhost, and IPv6 loopback URLs only", () => {
    assert.strictEqual(
      isAgentMaestroHookUrl(
        `http://127.0.0.1:23333${CLAUDE_PERMISSION_HOOK_PATH}`,
      ),
      true,
    );
    assert.strictEqual(
      isAgentMaestroHookUrl(
        `http://localhost:33333${CLAUDE_PERMISSION_HOOK_PATH}`,
      ),
      true,
    );
    assert.strictEqual(
      isAgentMaestroHookUrl(`http://[::1]:23333${CLAUDE_PERMISSION_HOOK_PATH}`),
      true,
    );
    assert.strictEqual(
      isAgentMaestroHookUrl(
        `https://127.0.0.1:23333${CLAUDE_PERMISSION_HOOK_PATH}`,
      ),
      false,
    );
    assert.strictEqual(
      isAgentMaestroHookUrl(
        `http://sub.localhost:23333${CLAUDE_PERMISSION_HOOK_PATH}`,
      ),
      false,
    );
    assert.strictEqual(
      isAgentMaestroHookUrl(
        `http://192.168.1.5:23333${CLAUDE_PERMISSION_HOOK_PATH}`,
      ),
      false,
    );
    assert.strictEqual(
      isAgentMaestroHookUrl("http://127.0.0.1:23333/other"),
      false,
    );
  });

  test("fresh install creates 0o600 settings.json with full nested hook schema and inspect reports installed", async () => {
    const secret = "hook-secret-test-0123456789";
    await installClaudePermissionHook({
      claudeHome: tmpDir,
      port: 23333,
      secret,
    });

    const settingsPath = getClaudeSettingsPath(tmpDir);
    const stat = await fs.stat(settingsPath);
    if (process.platform !== "win32") {
      assert.strictEqual(stat.mode & 0o777, 0o600);
    }

    const parsed = JSON.parse(await fs.readFile(settingsPath, "utf8")) as {
      hooks: {
        PermissionRequest: Array<{
          hooks: Array<{
            type: string;
            url: string;
            timeout: number;
            headers: Record<string, string>;
            allowedEnvVars: string[];
          }>;
        }>;
      };
    };

    assert.strictEqual(parsed.hooks.PermissionRequest.length, 1);
    const handler = parsed.hooks.PermissionRequest[0].hooks[0];
    assert.strictEqual(handler.type, "http");
    assert.strictEqual(handler.url, buildExpectedClaudeHookUrl(23333));
    assert.strictEqual(handler.timeout, 300);
    assert.strictEqual(handler.headers[CLAUDE_HOOK_SECRET_HEADER], secret);
    assert.strictEqual(
      handler.headers[CLAUDE_HOOK_MANAGED_HEADER],
      `$${CLAUDE_MANAGED_SESSION_ENV_VAR}`,
    );
    assert.deepStrictEqual(handler.allowedEnvVars, [
      CLAUDE_MANAGED_SESSION_ENV_VAR,
    ]);

    const status = await inspectClaudePermissionHookStatus({
      claudeHome: tmpDir,
      port: 23333,
      secretState: { status: "set", value: secret },
    });
    assert.strictEqual(status.installed, true);
    assert.strictEqual(status.state, "installed");
    assert.strictEqual(status.configuredUrl, buildExpectedClaudeHookUrl(23333));
  });

  test("install tightens existing 0o644 file to 0o600 and preserves env, permissions, other hooks, sibling handlers, and matcher rules", async () => {
    const settingsPath = getClaudeSettingsPath(tmpDir);
    const initial = {
      env: {
        ANTHROPIC_BASE_URL: "http://127.0.0.1:23333/api/anthropic",
        ANTHROPIC_MODEL: "claude-opus-5.5",
      },
      permissions: { defaultMode: "default" },
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: "true" }] },
        ],
        PermissionRequest: [
          {
            matcher: "Bash",
            hooks: [
              {
                type: "http",
                url: buildExpectedClaudeHookUrl(23333),
                headers: { [CLAUDE_HOOK_SECRET_HEADER]: "user-custom" },
              },
            ],
          },
          {
            hooks: [{ type: "command", command: "echo sibling" }],
          },
        ],
      },
    };
    await fs.writeFile(settingsPath, JSON.stringify(initial, null, 2), {
      mode: 0o644,
    });

    const secret = "new-secret-abc";
    await installClaudePermissionHook({
      claudeHome: tmpDir,
      port: 23333,
      secret,
    });

    if (process.platform !== "win32") {
      const stat = await fs.stat(settingsPath);
      assert.strictEqual(stat.mode & 0o777, 0o600);
    }

    const updated = JSON.parse(
      await fs.readFile(settingsPath, "utf8"),
    ) as Record<string, unknown>;
    assert.deepStrictEqual(updated.env, initial.env);
    assert.deepStrictEqual(updated.permissions, initial.permissions);
    const hooks = updated.hooks as Record<string, unknown[]>;
    assert.deepStrictEqual(hooks.PreToolUse, initial.hooks.PreToolUse);
    // Matched user rule + sibling rule + newly appended AM rule
    assert.strictEqual(hooks.PermissionRequest.length, 3);

    // Re-install with a different port updates AM entry in-place without duplicating
    await installClaudePermissionHook({
      claudeHome: tmpDir,
      port: 33333,
      secret: "rotated-secret-xyz",
    });
    const afterPortUpdate = JSON.parse(
      await fs.readFile(settingsPath, "utf8"),
    ) as { hooks: { PermissionRequest: unknown[] } };
    assert.strictEqual(afterPortUpdate.hooks.PermissionRequest.length, 3);

    // Uninstall removes only the un-matched AM entry and keeps matched rule & sibling
    const res = await uninstallClaudePermissionHook({ claudeHome: tmpDir });
    assert.strictEqual(res.removed, true);
    const afterUninstall = JSON.parse(
      await fs.readFile(settingsPath, "utf8"),
    ) as { hooks: { PermissionRequest: unknown[]; PreToolUse: unknown[] } };
    assert.strictEqual(afterUninstall.hooks.PermissionRequest.length, 2);
    assert.deepStrictEqual(
      afterUninstall.hooks.PreToolUse,
      initial.hooks.PreToolUse,
    );
  });

  test("uninstall prunes empty PermissionRequest and hooks wrappers cleanly", async () => {
    await installClaudePermissionHook({
      claudeHome: tmpDir,
      port: 23333,
      secret: "s1",
    });
    const res = await uninstallClaudePermissionHook({ claudeHome: tmpDir });
    assert.strictEqual(res.removed, true);

    const parsed = JSON.parse(
      await fs.readFile(getClaudeSettingsPath(tmpDir), "utf8"),
    ) as Record<string, unknown>;
    assert.deepStrictEqual(parsed, {});

    const status = await inspectClaudePermissionHookStatus({
      claudeHome: tmpDir,
      port: 23333,
      secretState: { status: "unset" },
    });
    assert.strictEqual(status.state, "not_installed");
  });

  test("inspectClaudePermissionHookStatus detects port_mismatch, secret_mismatch, secret_locked, invalid_settings, and unsupported", async () => {
    const secret = "expected-secret";
    await installClaudePermissionHook({
      claudeHome: tmpDir,
      port: 23333,
      secret,
    });

    // port_mismatch
    const portMismatch = await inspectClaudePermissionHookStatus({
      claudeHome: tmpDir,
      port: 33333,
      secretState: { status: "set", value: secret },
    });
    assert.strictEqual(portMismatch.state, "port_mismatch");
    assert.strictEqual(portMismatch.installed, false);

    // secret_mismatch (different value or unset)
    const secretMismatch = await inspectClaudePermissionHookStatus({
      claudeHome: tmpDir,
      port: 23333,
      secretState: { status: "set", value: "different-secret" },
    });
    assert.strictEqual(secretMismatch.state, "secret_mismatch");

    const secretUnset = await inspectClaudePermissionHookStatus({
      claudeHome: tmpDir,
      port: 23333,
      secretState: { status: "unset" },
    });
    assert.strictEqual(secretUnset.state, "secret_mismatch");

    // secret_locked
    const secretLocked = await inspectClaudePermissionHookStatus({
      claudeHome: tmpDir,
      port: 23333,
      secretState: { status: "locked" },
    });
    assert.strictEqual(secretLocked.state, "secret_locked");

    // Cross-OS WSL mount -> unsupported
    const wslLinux = await inspectClaudePermissionHookStatus({
      claudeHome: "/mnt/c/Users/dev/.claude",
      port: 23333,
      secretState: { status: "unset" },
      platform: "linux",
    });
    assert.strictEqual(wslLinux.state, "unsupported");

    const wslWin = await inspectClaudePermissionHookStatus({
      claudeHome: "\\\\wsl$\\Ubuntu\\home\\dev\\.claude",
      port: 23333,
      secretState: { status: "unset" },
      platform: "win32",
    });
    assert.strictEqual(wslWin.state, "unsupported");

    // Corrupt JSON -> invalid_settings (install also refuses without overwriting)
    const settingsPath = getClaudeSettingsPath(tmpDir);
    await fs.writeFile(settingsPath, "{ invalid json", "utf8");
    const corrupt = await inspectClaudePermissionHookStatus({
      claudeHome: tmpDir,
      port: 23333,
      secretState: { status: "set", value: secret },
    });
    assert.strictEqual(corrupt.state, "invalid_settings");
    await assert.rejects(
      () =>
        installClaudePermissionHook({
          claudeHome: tmpDir,
          port: 23333,
          secret,
        }),
      (err: unknown) =>
        err instanceof ClaudeHookConfigError && err.code === "invalid_settings",
    );
    assert.strictEqual(
      await fs.readFile(settingsPath, "utf8"),
      "{ invalid json",
    );

    // Non-object root or non-array PermissionRequest -> invalid_settings
    await fs.writeFile(settingsPath, "[]", "utf8");
    assert.strictEqual(
      (
        await inspectClaudePermissionHookStatus({
          claudeHome: tmpDir,
          port: 23333,
          secretState: { status: "set", value: secret },
        })
      ).state,
      "invalid_settings",
    );

    await fs.writeFile(
      settingsPath,
      JSON.stringify({ hooks: { PermissionRequest: "bad" } }),
      "utf8",
    );
    assert.strictEqual(
      (
        await inspectClaudePermissionHookStatus({
          claudeHome: tmpDir,
          port: 23333,
          secretState: { status: "set", value: secret },
        })
      ).state,
      "invalid_settings",
    );
  });

  test("refuses symlinked settings.json without modifying target", async () => {
    if (process.platform === "win32") {
      return;
    }
    const targetPath = path.join(tmpDir, "dotfiles-settings.json");
    const settingsPath = getClaudeSettingsPath(tmpDir);
    await fs.writeFile(targetPath, JSON.stringify({ env: { A: "1" } }), "utf8");
    await fs.symlink(targetPath, settingsPath);

    const status = await inspectClaudePermissionHookStatus({
      claudeHome: tmpDir,
      port: 23333,
      secretState: { status: "unset" },
    });
    assert.strictEqual(status.state, "unsupported");

    await assert.rejects(
      () =>
        installClaudePermissionHook({
          claudeHome: tmpDir,
          port: 23333,
          secret: "s",
        }),
      (err: unknown) =>
        err instanceof ClaudeHookConfigError && err.code === "unsupported",
    );
    const lstat = await fs.lstat(settingsPath);
    assert.strictEqual(lstat.isSymbolicLink(), true);
  });

  test("cross-writer serialization prevents lost updates and recovers stale dead-PID lock safely", async () => {
    const settingsPath = getClaudeSettingsPath(tmpDir);
    await fs.writeFile(settingsPath, JSON.stringify({ base: true }), "utf8");

    // Simulate configureClaudeCode racing with installClaudePermissionHook
    await Promise.all([
      updateClaudeSettingsFile(settingsPath, (current) => ({
        ...current,
        env: { ANTHROPIC_MODEL: "claude-opus-5.5" },
      })),
      installClaudePermissionHook({
        claudeHome: tmpDir,
        port: 23333,
        secret: "race-secret",
      }),
    ]);

    const merged = JSON.parse(await fs.readFile(settingsPath, "utf8")) as {
      base: boolean;
      env?: Record<string, string>;
      hooks?: { PermissionRequest?: unknown[] };
    };
    assert.strictEqual(merged.base, true);
    assert.strictEqual(merged.env?.ANTHROPIC_MODEL, "claude-opus-5.5");
    assert.strictEqual(merged.hooks?.PermissionRequest?.length, 1);

    // Simulate a stale lockfile left by a dead PID (>30s old) and verify two
    // concurrent waiters recover cleanly without overlapping in critical section.
    const lockPath = `${settingsPath}.am.lock`;
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: 999_999, nonce: "dead-nonce", createdAt: 1 }),
      "utf8",
    );
    const oldTime = new Date(Date.now() - 60_000);
    await fs.utimes(lockPath, oldTime, oldTime);

    let inCritical = 0;
    let maxOverlap = 0;
    const work = () =>
      withClaudeSettingsLock(
        settingsPath,
        async () => {
          inCritical++;
          maxOverlap = Math.max(maxOverlap, inCritical);
          await new Promise((r) => setTimeout(r, 30));
          inCritical--;
        },
        { isPidAlive: () => false },
      );

    await Promise.all([work(), work()]);
    assert.strictEqual(maxOverlap, 1);
  });

  test("detects managed-header drift, duplicate AM handlers, stale hard-fallback (>120s), lock_timeout, and ownership-safe release", async () => {
    const settingsPath = getClaudeSettingsPath(tmpDir);
    const secret = "expected-secret-drift";

    // Legacy/drifted hook missing allowedEnvVars -> secret_mismatch
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        hooks: {
          PermissionRequest: [
            {
              hooks: [
                {
                  type: "http",
                  url: buildExpectedClaudeHookUrl(23333),
                  timeout: 300,
                  headers: {
                    [CLAUDE_HOOK_SECRET_HEADER]: secret,
                  },
                },
              ],
            },
          ],
        },
      }),
      "utf8",
    );
    const drifted = await inspectClaudePermissionHookStatus({
      claudeHome: tmpDir,
      port: 23333,
      secretState: { status: "set", value: secret },
    });
    assert.strictEqual(drifted.state, "secret_mismatch");

    // Duplicate AM handlers -> secret_mismatch, and repair deduplicates to 1
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        hooks: {
          PermissionRequest: [
            {
              hooks: [
                {
                  type: "http",
                  url: buildExpectedClaudeHookUrl(23333),
                  timeout: 300,
                  headers: {
                    [CLAUDE_HOOK_SECRET_HEADER]: secret,
                    [CLAUDE_HOOK_MANAGED_HEADER]: `$${CLAUDE_MANAGED_SESSION_ENV_VAR}`,
                  },
                  allowedEnvVars: [CLAUDE_MANAGED_SESSION_ENV_VAR],
                },
                {
                  type: "http",
                  url: buildExpectedClaudeHookUrl(23333),
                  timeout: 300,
                  headers: {
                    [CLAUDE_HOOK_SECRET_HEADER]: secret,
                    [CLAUDE_HOOK_MANAGED_HEADER]: `$${CLAUDE_MANAGED_SESSION_ENV_VAR}`,
                  },
                  allowedEnvVars: [CLAUDE_MANAGED_SESSION_ENV_VAR],
                },
              ],
            },
          ],
        },
      }),
      "utf8",
    );
    const duplicated = await inspectClaudePermissionHookStatus({
      claudeHome: tmpDir,
      port: 23333,
      secretState: { status: "set", value: secret },
    });
    assert.strictEqual(duplicated.state, "secret_mismatch");

    await installClaudePermissionHook({
      claudeHome: tmpDir,
      port: 23333,
      secret: "deduped-secret",
    });
    const afterDedup = await inspectClaudePermissionHookStatus({
      claudeHome: tmpDir,
      port: 23333,
      secretState: { status: "set", value: "deduped-secret" },
    });
    assert.strictEqual(afterDedup.state, "installed");

    // Active live lock -> lock_timeout
    const lockPath = `${settingsPath}.am.lock`;
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        nonce: "active-live-nonce",
        createdAt: Date.now(),
      }),
      "utf8",
    );
    await assert.rejects(
      () =>
        withClaudeSettingsLock(settingsPath, async () => undefined, {
          retryTimeoutMs: 60,
          isPidAlive: () => true,
        }),
      (err: unknown) =>
        err instanceof ClaudeHookConfigError && err.code === "lock_timeout",
    );

    // Hard fallback (>120s) recovers even when PID appears alive
    const veryOld = new Date(Date.now() - 150_000);
    await fs.utimes(lockPath, veryOld, veryOld);
    let ranHardFallback = false;
    await withClaudeSettingsLock(
      settingsPath,
      async () => {
        ranHardFallback = true;
      },
      { isPidAlive: () => true },
    );
    assert.strictEqual(ranHardFallback, true);

    // Ownership-checked release: if another owner replaces lockPath while a
    // slow writer is inside `fn`, the slow writer's finally MUST NOT unlink
    // the newer owner's lockfile.
    await withClaudeSettingsLock(settingsPath, async () => {
      await fs.unlink(lockPath);
      await fs.writeFile(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          nonce: "newer-owner-nonce",
          createdAt: Date.now(),
        }),
        "utf8",
      );
    });
    const surviving = JSON.parse(await fs.readFile(lockPath, "utf8")) as {
      nonce: string;
    };
    assert.strictEqual(surviving.nonce, "newer-owner-nonce");
    await fs.unlink(lockPath);

    // Interleaved release restore check: if a third writer acquires `lockPath`
    // while another owner's lock is being restored, `link()` MUST fail with
    // EEXIST rather than overwriting the active lock (unlike `rename()`).
    const tombstone = `${lockPath}.rel.test`;
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        nonce: "active-third-writer",
        createdAt: Date.now(),
      }),
      "utf8",
    );
    await fs.writeFile(
      tombstone,
      JSON.stringify({
        pid: process.pid,
        nonce: "displaced-second-writer",
        createdAt: Date.now(),
      }),
      "utf8",
    );
    await assert.rejects(
      () => fs.link(tombstone, lockPath),
      (err: unknown) => (err as NodeJS.ErrnoException).code === "EEXIST",
    );
    const intact = JSON.parse(await fs.readFile(lockPath, "utf8")) as {
      nonce: string;
    };
    assert.strictEqual(intact.nonce, "active-third-writer");
    await fs.unlink(tombstone);
    await fs.unlink(lockPath);

    // URL with query/fragment/userinfo is rejected by isAgentMaestroHookUrl
    assert.strictEqual(
      isAgentMaestroHookUrl(
        `http://127.0.0.1:23333${CLAUDE_PERMISSION_HOOK_PATH}?foo=1`,
      ),
      false,
    );
    assert.strictEqual(
      isAgentMaestroHookUrl(
        `http://user:pass@127.0.0.1:23333${CLAUDE_PERMISSION_HOOK_PATH}`,
      ),
      false,
    );
  });
});
