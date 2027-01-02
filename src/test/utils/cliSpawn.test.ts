import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import {
  buildCliSpawnSpec,
  createCliVersionCache,
  findExecutableOnWindowsPath,
  parseCliVersionOutput,
  probeCliVersion,
} from "../../utils/cliSpawn";

suite("cliSpawn version probing", () => {
  test("parseCliVersionOutput extracts semver across Codex, Claude, Copilot, Agy, and ANSI CSI/OSC sequences", () => {
    assert.strictEqual(parseCliVersionOutput("codex-cli 0.175.0\n"), "0.175.0");
    assert.strictEqual(
      parseCliVersionOutput("2.1.333 (Claude Code)\n"),
      "2.1.333",
    );
    assert.strictEqual(
      parseCliVersionOutput(
        "GitHub Copilot CLI 1.0.124.\nRun 'copilot update' to check for updates.\n",
      ),
      "1.0.124",
    );
    assert.strictEqual(parseCliVersionOutput("1.5.28\n"), "1.5.28");
    assert.strictEqual(
      parseCliVersionOutput("\x1b[32mv2.4.1-beta.1\x1b[0m\n"),
      "2.4.1-beta.1",
    );
    assert.strictEqual(
      parseCliVersionOutput("\x1b[?25l\x1b]0;title\x07v3.1.4\x1b[?25h\n"),
      "3.1.4",
    );
    assert.strictEqual(parseCliVersionOutput("v24.22.3\n"), "24.22.3");
    assert.strictEqual(parseCliVersionOutput("127.0.0.1"), undefined);
    assert.strictEqual(parseCliVersionOutput(""), undefined);
    assert.strictEqual(parseCliVersionOutput("no version here"), undefined);
  });

  test("probeCliVersion prefers stdout over stderr, enforces 4 KiB byte cap, and handles failure & timeout", async () => {
    // Run `process.execPath --version` in Node mode so this works both in plain
    // Node and inside the Electron-based VS Code test host.
    const nodeVersion = await probeCliVersion(process.execPath, {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      timeoutMs: 3_000,
    });
    assert.ok(nodeVersion, "Expected node --version to parse");
    assert.strictEqual(nodeVersion, process.versions.node);

    // Non-existent command must resolve cleanly to undefined.
    const missing = await probeCliVersion(
      path.join(os.tmpdir(), "nonexistent-am-cli-binary-xyz"),
      { timeoutMs: 1_000 },
    );
    assert.strictEqual(missing, undefined);

    if (process.platform !== "win32") {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-cli-ver-"));
      try {
        // 1. Non-zero exit script must resolve to undefined.
        const failBin = path.join(tmpDir, "fail-cli");
        await fs.writeFile(failBin, "#!/bin/sh\necho '1.2.3'\nexit 1\n", {
          mode: 0o755,
        });
        assert.strictEqual(
          await probeCliVersion(failBin, { timeoutMs: 2_000 }),
          undefined,
        );

        // 2. stderr warning version emitted before stdout must not shadow stdout version.
        const stderrFirstBin = path.join(tmpDir, "stderr-first-cli");
        await fs.writeFile(
          stderrFirstBin,
          "#!/bin/sh\necho 'Node.js v22.14.0 deprecation warning' >&2\necho 'my-cli 4.5.6'\n",
          { mode: 0o755 },
        );
        assert.strictEqual(
          await probeCliVersion(stderrFirstBin, { timeoutMs: 2_000 }),
          "4.5.6",
        );

        // 3. Version printed beyond the 4,096-byte cap in a single oversized chunk must be ignored.
        const bigBin = path.join(tmpDir, "big-cli");
        await fs.writeFile(
          bigBin,
          `#!/bin/sh\nhead -c 5000 /dev/zero | tr '\\0' 'x'\necho ' 9.9.9'\n`,
          { mode: 0o755 },
        );
        assert.strictEqual(
          await probeCliVersion(bigBin, { timeoutMs: 2_000 }),
          undefined,
        );

        // 4. Hanging CLI times out promptly and kills even a SIGTERM-ignoring descendant via group SIGKILL.
        const pidFile = path.join(tmpDir, "descendant.pid");
        const hangBin = path.join(tmpDir, "hang-cli");
        await fs.writeFile(
          hangBin,
          `#!/bin/sh\n/bin/sh -c 'trap "" TERM; sleep 10' &\necho $! > "${pidFile}"\nwait\n`,
          { mode: 0o755 },
        );
        const startedAt = Date.now();
        const timedOut = await probeCliVersion(hangBin, { timeoutMs: 200 });
        const elapsedMs = Date.now() - startedAt;
        assert.strictEqual(timedOut, undefined);
        assert.ok(
          elapsedMs < 2_000,
          `Expected timeout to resolve promptly, took ${elapsedMs}ms`,
        );

        // Verify the SIGTERM-ignoring descendant was terminated by the 250ms group SIGKILL.
        const rawPid = await fs.readFile(pidFile, "utf8").catch(() => "");
        const descendantPid = Number.parseInt(rawPid.trim(), 10);
        assert.ok(
          Number.isFinite(descendantPid) && descendantPid > 0,
          `Expected descendant pid file to be written, got "${rawPid}"`,
        );
        const deadline = Date.now() + 2_000;
        let stillAlive = true;
        while (Date.now() < deadline) {
          try {
            process.kill(descendantPid, 0);
            await new Promise((r) => setTimeout(r, 30));
          } catch {
            stillAlive = false;
            break;
          }
        }
        assert.strictEqual(
          stillAlive,
          false,
          `Expected descendant PID ${descendantPid} to exit after probe timeout`,
        );
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    }
  });

  test("createCliVersionCache coalesces concurrent probes, caches within TTL, and refreshes when forced", async () => {
    let calls = 0;
    let releaseFirst!: (v: string | undefined) => void;
    const cachedProbe = createCliVersionCache(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise<string | undefined>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return Promise.resolve(`1.0.${calls}`);
    }, 60_000);

    // Two concurrent probes share a single underlying spawn.
    const p1 = cachedProbe(false);
    const p2 = cachedProbe(false);
    assert.strictEqual(calls, 1);
    releaseFirst("1.0.1");
    assert.deepStrictEqual(await Promise.all([p1, p2]), ["1.0.1", "1.0.1"]);

    // Subsequent non-forced call hits cache.
    assert.strictEqual(await cachedProbe(false), "1.0.1");
    assert.strictEqual(calls, 1);

    // Forced refresh bypasses cache and starts a fresh probe even if a non-forced probe is in flight.
    let releaseThird!: (v: string | undefined) => void;
    let releaseFourth!: (v: string | undefined) => void;
    const racingCache = createCliVersionCache(() => {
      calls += 1;
      if (calls === 2) {
        return new Promise<string | undefined>((resolve) => {
          releaseThird = resolve;
        });
      }
      return new Promise<string | undefined>((resolve) => {
        releaseFourth = resolve;
      });
    }, 60_000);
    const staleInFlight = racingCache(false);
    const forcedFresh = racingCache(true);
    assert.strictEqual(calls, 3);
    // Newer forced probe settles first, then older in-flight probe settles -> cache keeps newer result.
    releaseFourth("2.0.0");
    assert.strictEqual(await forcedFresh, "2.0.0");
    releaseThird("1.0.0");
    assert.strictEqual(await staleInFlight, "1.0.0");
    assert.strictEqual(await racingCache(false), "2.0.0");
  });

  test("findExecutableOnWindowsPath handles quoted, padded, empty, and mixed-case PATH entries", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-win-path-"));
    const quotedDir = path.join(tmpDir, "Program Files", "My CLI");
    await fs.mkdir(quotedDir, { recursive: true });
    const binPath = path.join(quotedDir, "agy.cmd");
    await fs.writeFile(binPath, "@echo off\r\n", "utf8");

    try {
      // Mixed-case `pAtH` key, empty quotes `""`, whitespace padding, and quoted dir.
      const found = findExecutableOnWindowsPath("agy", {
        pAtH: ` "" ; ; "${quotedDir}" ;  `,
      });
      assert.strictEqual(found, binPath);

      // Duplicate `PATH` (empty/partial) + `Path` (Windows native) must merge both keys
      // both during discovery AND in the spawned child environment.
      const mergedFound = findExecutableOnWindowsPath("agy", {
        PATH: "",
        Path: `"${quotedDir}"`,
      });
      assert.strictEqual(mergedFound, binPath);

      const spec = buildCliSpawnSpec("agy", ["--version"], {
        platform: "win32",
        baseEnv: {
          PATH: "C:\\first",
          Path: `"${quotedDir}";C:\\first`,
        },
      });
      const spawnedPathKeys = Object.keys(spec.env).filter(
        (k) => k.toLowerCase() === "path",
      );
      assert.deepStrictEqual(spawnedPathKeys, ["PATH"]);
      assert.strictEqual(spec.env.PATH, `C:\\first;${quotedDir}`);

      // Empty quoted entries must not resolve relative binaries from cwd.
      const cwdMiss = findExecutableOnWindowsPath("definitely-not-a-bin", {
        Path: '"" ; "  " ; ;',
      });
      assert.strictEqual(cwdMiss, undefined);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
