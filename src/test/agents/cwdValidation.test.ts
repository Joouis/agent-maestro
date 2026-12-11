import * as assert from "assert";
import type { BigIntStats, Dirent, Stats } from "fs";
import * as fsPromises from "fs/promises";
import * as os from "os";
import * as path from "path";

import {
  type CwdValidationFs,
  buildWindowsBatchInspectScript,
  isSameDirectory,
  isUnsafeRecentRoot,
  isValidAbsoluteLocalSyntax,
  isWithinRoot,
  listAllowedSubdirectories,
  resolveLocalRealpath,
} from "../../agents/drivers/cwdValidation";
import { isCrossOsMount } from "../../agents/drivers/pathSafety";
import { AgentControlError } from "../../agents/types";

function makeFakeStat(opts: {
  isDir?: boolean;
  isSymlink?: boolean;
  dev?: bigint;
  ino?: bigint;
}): Stats & BigIntStats {
  return {
    isDirectory: () => opts.isDir ?? true,
    isSymbolicLink: () => opts.isSymlink ?? false,
    isFile: () => !(opts.isDir ?? true) && !(opts.isSymlink ?? false),
    dev: (opts.dev ?? 1n) as unknown as number,
    ino: (opts.ino ?? 1n) as unknown as number,
  } as unknown as Stats & BigIntStats;
}

suite("Podium CWD & Workspace Boundary Security", () => {
  let tmpRoot: string;

  setup(async () => {
    tmpRoot = await fsPromises.realpath(
      await fsPromises.mkdtemp(path.join(os.tmpdir(), "am-cwd-val-")),
    );
  });

  teardown(async () => {
    await fsPromises.rm(tmpRoot, { recursive: true, force: true });
  });

  test("isCrossOsMount catches bare /mnt/c and normalized Windows WSL UNC paths", () => {
    assert.strictEqual(isCrossOsMount("/mnt/c", "linux"), true);
    assert.strictEqual(isCrossOsMount("/mnt/c/", "linux"), true);
    assert.strictEqual(isCrossOsMount("/mnt/D/work", "linux"), true);
    assert.strictEqual(isCrossOsMount("/mnt/data/work", "linux"), false);
    assert.strictEqual(isCrossOsMount("\\\\wsl$\\Ubuntu\\home", "win32"), true);
    assert.strictEqual(isCrossOsMount("//wsl$/Ubuntu/home", "win32"), true);
    assert.strictEqual(
      isCrossOsMount("\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home", "win32"),
      true,
    );
    assert.strictEqual(isCrossOsMount("C:\\Users\\dev", "win32"), false);
  });

  test("syntactic validation rejects UNC, mixed-separator, device, drive-relative, and control-char paths", () => {
    // Win32 strict drive-letter requirement.
    assert.strictEqual(isValidAbsoluteLocalSyntax("C:\\repo", "win32"), true);
    assert.strictEqual(isValidAbsoluteLocalSyntax("d:/repo", "win32"), true);
    for (const bad of [
      "\\\\server\\share",
      "//server/share",
      "\\/server\\share",
      "/\\server/share",
      "\\\\?\\C:\\repo",
      "\\\\?\\UNC\\server\\share",
      "\\\\.\\pipe\\foo",
      "//?/C:/repo",
      "\\relative-to-drive",
      "/relative-to-drive",
      "C:drive-relative",
      "relative\\dir",
      "C:\\bad\0null",
      "C:\\bad\nnewline",
    ]) {
      assert.strictEqual(
        isValidAbsoluteLocalSyntax(bad, "win32"),
        false,
        `expected win32 syntax rejection for: ${JSON.stringify(bad)}`,
      );
    }

    // POSIX strict checks.
    assert.strictEqual(
      isValidAbsoluteLocalSyntax("/home/user/repo", "linux"),
      true,
    );
    for (const bad of [
      "relative/path",
      "//server/share",
      "\\\\server\\share",
      "\\/server/share",
      "/\\server/share",
      "/tmp/bad\0null",
      "/tmp/bad\x1fctrl",
    ]) {
      assert.strictEqual(
        isValidAbsoluteLocalSyntax(bad, "linux"),
        false,
        `expected linux syntax rejection for: ${JSON.stringify(bad)}`,
      );
    }
  });

  test("resolveLocalRealpath validates multi-hop symlinks, loops, files, and cross-OS hops on POSIX", async function () {
    if (process.platform === "win32") {
      this.skip();
    }
    const targetDir = path.join(tmpRoot, "real-project");
    await fsPromises.mkdir(targetDir);
    const filePath = path.join(tmpRoot, "not-a-dir.txt");
    await fsPromises.writeFile(filePath, "hello");

    const hop1 = path.join(tmpRoot, "hop1");
    const hop2 = path.join(tmpRoot, "hop2");
    await fsPromises.symlink(targetDir, hop2);
    await fsPromises.symlink(hop2, hop1);

    const resolved = await resolveLocalRealpath(hop1, { platform: "linux" });
    assert.strictEqual(resolved, targetDir);

    // Reject file (not a directory).
    await assert.rejects(
      () => resolveLocalRealpath(filePath, { platform: "linux" }),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "invalid_cwd",
    );

    // Reject missing path.
    await assert.rejects(
      () =>
        resolveLocalRealpath(path.join(tmpRoot, "missing"), {
          platform: "linux",
        }),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "invalid_cwd",
    );

    // Reject symlink loop.
    const loopA = path.join(tmpRoot, "loopA");
    const loopB = path.join(tmpRoot, "loopB");
    await fsPromises.symlink(loopB, loopA);
    await fsPromises.symlink(loopA, loopB);
    await assert.rejects(
      () => resolveLocalRealpath(loopA, { platform: "linux" }),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "invalid_cwd",
    );

    // Reject multi-hop symlink chain targeting a cross-OS mount before OS realpath runs.
    const crossLink = path.join(tmpRoot, "to-mnt-c");
    const chainToCross = path.join(tmpRoot, "chain-to-cross");
    await fsPromises.symlink("/mnt/c/Users", crossLink);
    await fsPromises.symlink(crossLink, chainToCross);
    await assert.rejects(
      () => resolveLocalRealpath(chainToCross, { platform: "linux" }),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "invalid_cwd",
    );
  });

  test("Windows resolveLocalRealpath rejects mapped network drives and unsupported reparse points without calling realpath", async () => {
    let realpathCalled = false;
    const makeMockWinFs = (
      overrides: Partial<CwdValidationFs>,
    ): CwdValidationFs => ({
      lstat: async () => makeFakeStat({ isDir: true }),
      stat: async () => makeFakeStat({ isDir: true }),
      statBigInt: async () => makeFakeStat({ isDir: true, dev: 1n, ino: 10n }),
      readlink: async () => {
        const err = new Error("EINVAL") as NodeJS.ErrnoException;
        err.code = "EINVAL";
        throw err;
      },
      realpath: async (p) => {
        realpathCalled = true;
        return p;
      },
      readdirWithFileTypes: async () => [],
      getWindowsDriveKind: async (drive) =>
        drive.toUpperCase() === "Z:" ? "remote" : "local",
      inspectWindowsPathSegmentsBatch: async (segments) =>
        segments.map((seg) => ({
          exists: true,
          isReparsePoint:
            seg.endsWith("\\cloud-mount") || seg.endsWith("\\unc-link"),
          isDirectory: true,
        })),
      ...overrides,
    });

    // 1. Mapped network drive Z:\ rejected before any realpath/stat.
    await assert.rejects(
      () =>
        resolveLocalRealpath("Z:\\team\\repo", {
          platform: "win32",
          fs: makeMockWinFs({}),
        }),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "invalid_cwd",
    );
    assert.strictEqual(realpathCalled, false);

    // 2. Non-symlink reparse point whose readlink returns EINVAL fails closed (never treated as ordinary dir),
    //    AND prefix inspection stops at the reparse point without querying deeper descendants.
    const inspectedViaSingle: string[] = [];
    await assert.rejects(
      () =>
        resolveLocalRealpath("C:\\work\\cloud-mount\\sub\\deep", {
          platform: "win32",
          fs: makeMockWinFs({
            inspectWindowsPathSegmentsBatch: undefined,
            inspectWindowsPathSegment: async (seg) => {
              inspectedViaSingle.push(seg);
              return {
                exists: true,
                isReparsePoint: seg.endsWith("\\cloud-mount"),
                isDirectory: true,
              };
            },
          }),
        }),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "invalid_cwd",
    );
    assert.strictEqual(realpathCalled, false);
    assert.deepStrictEqual(inspectedViaSingle, [
      "C:\\work",
      "C:\\work\\cloud-mount",
    ]);

    // 3. Batch inspector receives stopOnReparseOrStop: true and accepts a short prefix list
    //    stopping at the reparse point; script itself breaks on $reparse / MISSING / ERROR.
    let sawStopOption = false;
    await assert.rejects(
      () =>
        resolveLocalRealpath("C:\\work\\unc-link\\sub\\leaf", {
          platform: "win32",
          fs: makeMockWinFs({
            inspectWindowsPathSegmentsBatch: async (segments, opts) => {
              sawStopOption = Boolean(opts?.stopOnReparseOrStop);
              const out = [];
              for (const seg of segments) {
                const isReparse = seg.endsWith("\\unc-link");
                out.push({
                  exists: true,
                  isReparsePoint: isReparse,
                  isDirectory: true,
                });
                if (isReparse && opts?.stopOnReparseOrStop) {
                  break;
                }
              }
              return out;
            },
            readlink: async () => "\\\\attacker\\share\\sub",
          }),
        }),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "invalid_cwd",
    );
    assert.strictEqual(sawStopOption, true);
    assert.strictEqual(realpathCalled, false);
    assert.ok(
      buildWindowsBatchInspectScript(true).includes("if ($reparse) { break }"),
    );
    assert.ok(buildWindowsBatchInspectScript(true).includes("UTF8Encoding"));
    assert.ok(
      !buildWindowsBatchInspectScript(false).includes(
        "if ($reparse) { break }",
      ),
    );

    // 4. Ordinary local directory on C:\ resolves cleanly.
    const ok = await resolveLocalRealpath("C:\\work\\app", {
      platform: "win32",
      fs: makeMockWinFs({
        inspectWindowsPathSegmentsBatch: async (segments) =>
          segments.map(() => ({
            exists: true,
            isReparsePoint: false,
            isDirectory: true,
          })),
      }),
    });
    assert.strictEqual(ok, "C:\\work\\app");
    assert.strictEqual(realpathCalled, true);

    // 5. Windows listAllowedSubdirectories skips individual unreadable entries (allowEntryErrors)
    //    while surfacing runtime_unavailable if the batch inspector itself fails.
    const fakeWinDirents: Dirent[] = [
      {
        name: "System Volume Information",
        isDirectory: () => true,
        isSymbolicLink: () => false,
      },
      {
        name: "projects",
        isDirectory: () => true,
        isSymbolicLink: () => false,
      },
    ] as unknown as Dirent[];
    const winPartial = await listAllowedSubdirectories(
      "C:\\work",
      { allowOutsideWorkspaceAccess: true, allowedRoots: [] },
      {
        platform: "win32",
        fs: makeMockWinFs({
          readdirWithFileTypes: async () => fakeWinDirents,
          inspectWindowsPathSegmentsBatch: async (segments, opts) => {
            assert.strictEqual(opts?.allowEntryErrors, true);
            return segments.map((s) =>
              s.endsWith("System Volume Information")
                ? {
                    exists: false,
                    isReparsePoint: false,
                    isDirectory: false,
                    error: true,
                  }
                : { exists: true, isReparsePoint: false, isDirectory: true },
            );
          },
        }),
      },
    );
    assert.deepStrictEqual(
      winPartial.directories.map((d) => d.name),
      ["projects"],
    );

    await assert.rejects(
      () =>
        listAllowedSubdirectories(
          "C:\\work",
          { allowOutsideWorkspaceAccess: true, allowedRoots: [] },
          {
            platform: "win32",
            fs: makeMockWinFs({
              readdirWithFileTypes: async () => fakeWinDirents,
              inspectWindowsPathSegmentsBatch: async () => {
                throw new Error("powershell unavailable");
              },
            }),
          },
        ),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "runtime_unavailable",
    );
  });

  test("isWithinRoot / isSameDirectory handle ..cache and case-sensitive siblings on ino===0n without win32.relative case-folding", async () => {
    const ws = path.join(tmpRoot, "repo");
    const dotDotCache = path.join(ws, "..cache");
    const outside = path.join(tmpRoot, "repo-other");
    await fsPromises.mkdir(dotDotCache, { recursive: true });
    await fsPromises.mkdir(outside, { recursive: true });

    assert.strictEqual(
      await isWithinRoot(ws, dotDotCache, { platform: "linux" }),
      true,
    );
    assert.strictEqual(
      await isWithinRoot(ws, outside, { platform: "linux" }),
      false,
    );
    assert.strictEqual(
      await isSameDirectory(ws, ws, { platform: "linux" }),
      true,
    );
    assert.strictEqual(
      await isSameDirectory(ws, dotDotCache, { platform: "linux" }),
      false,
    );

    // Simulated Windows case-sensitive volume where stat.ino === 0n:
    // C:\repo\Foo must NOT match C:\repo\foo, while c:\repo\Foo matches C:\repo\Foo.
    const zeroInoFs: CwdValidationFs = {
      lstat: async () => makeFakeStat({ isDir: true, ino: 0n }),
      stat: async () => makeFakeStat({ isDir: true, ino: 0n }),
      statBigInt: async () => makeFakeStat({ isDir: true, dev: 0n, ino: 0n }),
      readlink: async () => "",
      realpath: async (p) => p,
      readdirWithFileTypes: async () => [],
    };
    assert.strictEqual(
      await isWithinRoot("C:\\repo\\Foo", "C:\\repo\\foo\\sub", {
        platform: "win32",
        fs: zeroInoFs,
      }),
      false,
    );
    assert.strictEqual(
      await isWithinRoot("c:\\repo\\Foo", "C:\\repo\\Foo\\sub", {
        platform: "win32",
        fs: zeroInoFs,
      }),
      true,
    );
    assert.strictEqual(
      await isSameDirectory("C:\\repo\\Foo", "C:\\repo\\foo", {
        platform: "win32",
        fs: zeroInoFs,
      }),
      false,
    );
  });

  test("isUnsafeRecentRoot blocks roots, $HOME, and local agent homes while safely skipping cross-OS & uncreated homes", async () => {
    const fakeHome = path.join(tmpRoot, "home");
    const claudeHome = path.join(fakeHome, ".claude");
    const claudeSub = path.join(claudeHome, "projects");
    const uncreatedCodex = path.join(fakeHome, ".codex-uncreated");
    const projectDir = path.join(fakeHome, "work", "app");
    await fsPromises.mkdir(claudeSub, { recursive: true });
    await fsPromises.mkdir(projectDir, { recursive: true });

    const hostPlatform = process.platform;
    const opts = { platform: hostPlatform, homedir: () => fakeHome };
    const crossOsHome =
      hostPlatform === "win32"
        ? "\\\\wsl.localhost\\Ubuntu\\home\\john\\.copilot"
        : "/mnt/c/Users/john/.copilot";
    const homes = [claudeHome, uncreatedCodex, crossOsHome];
    const fsRoot = path.parse(tmpRoot).root;

    assert.strictEqual(await isUnsafeRecentRoot(fsRoot, homes, opts), true);
    assert.strictEqual(await isUnsafeRecentRoot(fakeHome, homes, opts), true);
    assert.strictEqual(await isUnsafeRecentRoot(tmpRoot, homes, opts), true);
    assert.strictEqual(await isUnsafeRecentRoot(claudeHome, homes, opts), true);
    assert.strictEqual(await isUnsafeRecentRoot(claudeSub, homes, opts), true);
    // Genuine project directory inside $HOME is eligible even with watch-only cross-OS & uncreated agent homes.
    assert.strictEqual(
      await isUnsafeRecentRoot(projectDir, homes, opts),
      false,
    );
  });

  test("listAllowedSubdirectories skips symlinks when restricted, sets parent:null at root, handles showHidden and truncation", async function () {
    if (process.platform === "win32") {
      this.skip();
    }
    const ws = path.join(tmpRoot, "ws");
    const subA = path.join(ws, "alpha");
    const hidden = path.join(ws, ".git");
    const outside = path.join(tmpRoot, "outside");
    await fsPromises.mkdir(subA, { recursive: true });
    await fsPromises.mkdir(hidden, { recursive: true });
    await fsPromises.mkdir(outside, { recursive: true });
    await fsPromises.writeFile(path.join(ws, "file.txt"), "x");
    await fsPromises.symlink(outside, path.join(ws, "escape-link"));

    // Restricted: parent at workspace root is null, symlinks skipped, dotfiles hidden by default.
    const restricted = await listAllowedSubdirectories(
      ws,
      {
        allowOutsideWorkspaceAccess: false,
        allowedRoots: [ws],
        showHidden: false,
      },
      { platform: "linux" },
    );
    assert.strictEqual(restricted.parent, null);
    assert.deepStrictEqual(
      restricted.directories.map((d) => d.name),
      ["alpha"],
    );

    // showHidden: true includes .git but still skips symlinks.
    const withHidden = await listAllowedSubdirectories(
      ws,
      {
        allowOutsideWorkspaceAccess: false,
        allowedRoots: [ws],
        showHidden: true,
      },
      { platform: "linux" },
    );
    assert.deepStrictEqual(
      withHidden.directories.map((d) => d.name),
      [".git", "alpha"],
    );

    // Subdirectory inside workspace has parent pointing to workspace root.
    const subListing = await listAllowedSubdirectories(
      subA,
      { allowOutsideWorkspaceAccess: false, allowedRoots: [ws] },
      { platform: "linux" },
    );
    assert.strictEqual(subListing.parent, ws);

    // Outside workspace fails closed with 403 workspace_forbidden.
    await assert.rejects(
      () =>
        listAllowedSubdirectories(
          outside,
          { allowOutsideWorkspaceAccess: false, allowedRoots: [ws] },
          { platform: "linux" },
        ),
      (err: unknown) =>
        err instanceof AgentControlError && err.code === "workspace_forbidden",
    );

    // Truncation at 200 entries using mock readdir.
    const fakeDirents: Dirent[] = Array.from({ length: 205 }, (_, i) => ({
      name: `dir-${String(i).padStart(3, "0")}`,
      isDirectory: () => true,
      isSymbolicLink: () => false,
    })) as unknown as Dirent[];
    const truncated = await listAllowedSubdirectories(
      ws,
      { allowOutsideWorkspaceAccess: true, allowedRoots: [] },
      {
        platform: "linux",
        fs: {
          lstat: (p) => fsPromises.lstat(p),
          stat: (p) => fsPromises.stat(p),
          statBigInt: (p) => fsPromises.stat(p, { bigint: true }),
          readlink: (p) => fsPromises.readlink(p),
          realpath: (p) => fsPromises.realpath(p),
          readdirWithFileTypes: async () => fakeDirents,
        },
      },
    );
    assert.strictEqual(truncated.directories.length, 200);
    assert.strictEqual(truncated.truncated, true);
  });
});
