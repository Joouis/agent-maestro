import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import {
  BLOCK_END,
  BLOCK_START,
  type PlanContext,
  applyPlan,
  describePlan,
  launchAgentPath,
  planPersistence,
  planRemoval,
  planTargets,
  upsertBlock,
} from "../../utils/persistEnv";

const VARS = {
  GEMINI_API_KEY: "Powered by Agent Maestro",
  GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:23333/api/gemini",
};

suite("persistEnv Test Suite", () => {
  let home: string;

  const ctx = (
    platform: NodeJS.Platform,
    env: NodeJS.ProcessEnv = {},
  ): PlanContext => ({
    platform,
    home,
    env,
    uid: 501,
    exists: (p) => fs.existsSync(p),
  });
  const touch = (rel: string, content = "") => {
    const p = path.join(home, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
    return p;
  };
  // Slash-separated so expectations read the same on every OS.
  const edited = (plan: ReturnType<typeof planPersistence>) =>
    plan.edits
      .map((e) => path.relative(home, e.path).split(path.sep).join("/"))
      .sort();
  const tilde = (rel: string) => `~${path.sep}${path.join(...rel.split("/"))}`;

  setup(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "persistEnv-"));
  });

  teardown(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  suite("upsertBlock", () => {
    test("appends a block with a blank separator", () => {
      const out = upsertBlock("alias ll='ls -l'\n", "X=1");
      assert.strictEqual(
        out,
        `alias ll='ls -l'\n\n${BLOCK_START}\nX=1\n${BLOCK_END}\n`,
      );
    });

    test("replaces an existing block in place", () => {
      const before = `a\n${BLOCK_START}\nX=1\n${BLOCK_END}\nb\n`;
      assert.strictEqual(
        upsertBlock(before, "X=2"),
        `a\n${BLOCK_START}\nX=2\n${BLOCK_END}\nb\n`,
      );
    });

    test("is idempotent", () => {
      const once = upsertBlock("a\n", "X=1");
      assert.strictEqual(upsertBlock(once, "X=1"), once);
    });

    test("removes the block and its separator", () => {
      const original = "a\n";
      assert.strictEqual(
        upsertBlock(upsertBlock(original, "X=1"), ""),
        original,
      );
    });

    test("keeps CRLF line endings", () => {
      const out = upsertBlock("a\r\n", "X=1");
      assert.strictEqual(
        out,
        `a\r\n\r\n${BLOCK_START}\r\nX=1\r\n${BLOCK_END}\r\n`,
      );
    });

    test("rejects unmatched or repeated markers", () => {
      for (const bad of [
        `a\n${BLOCK_START}\nuser line\n`,
        `a\n${BLOCK_END}\n`,
        `${BLOCK_END}\n${BLOCK_START}\n`,
        `${BLOCK_START}\n${BLOCK_END}\n${BLOCK_START}\n${BLOCK_END}\n`,
      ]) {
        assert.throws(() => upsertBlock(bad, "X=1"), /Unmatched/);
        assert.throws(() => upsertBlock(bad, ""), /Unmatched/);
      }
    });

    test("removal leaves files without a block unchanged", () => {
      assert.strictEqual(upsertBlock("a\nb", ""), "a\nb");
    });
  });

  suite("planPersistence", () => {
    test("Windows uses setx only", () => {
      const plan = planPersistence(VARS, ctx("win32"));
      assert.deepStrictEqual(plan.edits, []);
      assert.deepStrictEqual(
        plan.commands.map((c) => [c.file, ...c.args]),
        [
          ["setx", "GEMINI_API_KEY", VARS.GEMINI_API_KEY],
          ["setx", "GOOGLE_GEMINI_BASE_URL", VARS.GOOGLE_GEMINI_BASE_URL],
        ],
      );
    });

    test("Linux with no shell config files plans nothing", () => {
      const plan = planPersistence(VARS, ctx("linux"));
      assert.deepStrictEqual(plan, { edits: [], commands: [] });
    });

    test("only existing files are targeted", () => {
      touch(".bashrc");
      touch(".profile");
      const plan = planPersistence(VARS, ctx("linux"));
      assert.deepStrictEqual(edited(plan), [".bashrc", ".profile"]);
    });

    test("bash login uses the first existing login file", () => {
      touch(".bash_profile");
      touch(".profile");
      const plan = planPersistence(VARS, ctx("linux"));
      assert.ok(edited(plan).includes(".bash_profile"));
      // .profile is still a target for sh/dash.
      assert.ok(edited(plan).includes(".profile"));
    });

    test("zsh writes every existing startup file under ZDOTDIR", () => {
      const zdot = path.join(home, "zdot");
      touch("zdot/.zshenv");
      touch("zdot/.zshrc");
      touch(".zshrc");
      const plan = planPersistence(VARS, ctx("linux", { ZDOTDIR: zdot }));
      assert.deepStrictEqual(edited(plan), ["zdot/.zshenv", "zdot/.zshrc"]);
    });

    test("fish needs an existing conf.d directory", () => {
      fs.mkdirSync(path.join(home, ".config", "fish"), { recursive: true });
      assert.deepStrictEqual(planPersistence(VARS, ctx("linux")).edits, []);

      fs.mkdirSync(path.join(home, ".config", "fish", "conf.d"));
      const plan = planPersistence(VARS, ctx("linux"));
      assert.deepStrictEqual(edited(plan), [
        ".config/fish/conf.d/agent-maestro.fish",
      ]);
      assert.ok(
        plan.edits[0].content.includes(
          "set -gx GEMINI_API_KEY 'Powered by Agent Maestro'",
        ),
      );
    });

    test("nushell and pwsh blocks hold values directly", () => {
      touch(".config/nushell/env.nu");
      touch(".config/powershell/Microsoft.PowerShell_profile.ps1");
      const plan = planPersistence(VARS, ctx("linux"));
      const nu = plan.edits.find((e) => e.path.endsWith("env.nu"));
      const ps = plan.edits.find((e) => e.path.endsWith(".ps1"));
      assert.strictEqual(
        nu?.content.split("\n")[1],
        `$env.GOOGLE_GEMINI_BASE_URL = "${VARS.GOOGLE_GEMINI_BASE_URL}"`,
      );
      assert.strictEqual(
        ps?.content.split("\n")[0],
        "$env:GEMINI_API_KEY = 'Powered by Agent Maestro'",
      );
    });

    test("nushell honors XDG_CONFIG_HOME and the macOS location", () => {
      const xdg = path.join(home, "xdg");
      touch("xdg/nushell/env.nu");
      touch("Library/Application Support/nushell/env.nu");
      const plan = planPersistence(
        VARS,
        ctx("darwin", { XDG_CONFIG_HOME: xdg }),
      );
      const nuPaths = edited(plan).filter((p) => p.endsWith("env.nu"));
      assert.deepStrictEqual(nuPaths, [
        "Library/Application Support/nushell/env.nu",
        "xdg/nushell/env.nu",
      ]);
    });

    test("macOS adds a LaunchAgent and launchctl steps", () => {
      const plan = planPersistence(VARS, ctx("darwin"));
      assert.deepStrictEqual(edited(plan), [
        "Library/LaunchAgents/com.agent-maestro.env.plist",
      ]);
      assert.ok(
        plan.edits[0].content.includes("launchctl setenv GEMINI_API_KEY"),
      );
      assert.deepStrictEqual(
        plan.commands.map((c) => c.args[0]),
        ["setenv", "setenv", "bootout", "bootstrap"],
      );
      assert.strictEqual(plan.commands[2].ignoreFailure, true);
      assert.strictEqual(plan.commands[3].args[1], "gui/501");
    });

    test("values are quoted for the shell", () => {
      touch(".bashrc");
      const plan = planPersistence({ K: "a'b $HOME" }, ctx("linux"));
      assert.strictEqual(plan.edits[0].content, `export K='a'\\''b $HOME'`);
    });

    test("plan targets list paths only", () => {
      touch(".bashrc");
      assert.deepStrictEqual(
        planTargets(planPersistence(VARS, ctx("darwin")), home),
        [
          tilde(".bashrc"),
          tilde("Library/LaunchAgents/com.agent-maestro.env.plist"),
        ],
      );
      assert.deepStrictEqual(
        planTargets(planPersistence(VARS, ctx("win32")), home),
        ["User environment variables"],
      );
    });

    test("plan descriptions differ per platform and hide values", () => {
      touch(".bashrc");
      const secret = { GEMINI_API_KEY: "sk-secret-value" };
      const linux = describePlan(planPersistence(secret, ctx("linux")), home);
      const mac = describePlan(planPersistence(secret, ctx("darwin")), home);
      const win = describePlan(planPersistence(secret, ctx("win32")), home);
      assert.deepStrictEqual(linux, [
        `Append an Agent Maestro section to ${tilde(".bashrc")}`,
      ]);
      assert.deepStrictEqual(mac, [
        `Append an Agent Maestro section to ${tilde(".bashrc")}`,
        `Add login item ${tilde("Library/LaunchAgents/com.agent-maestro.env.plist")}`,
      ]);
      assert.deepStrictEqual(win, ["Set user environment variables"]);
      for (const line of [...linux, ...mac, ...win]) {
        assert.ok(!line.includes("sk-secret-value"));
      }
    });

    test("command descriptions do not reveal values", () => {
      const secret = { GEMINI_API_KEY: "sk-secret-value" };
      for (const platform of ["win32", "darwin"] as const) {
        const plan = planPersistence(secret, ctx(platform));
        for (const c of plan.commands) {
          assert.ok(!c.display.includes("sk-secret-value"));
        }
      }
    });
  });

  suite("applyPlan and planRemoval", () => {
    test("only restricts existing profiles when persisting a personal key", async function () {
      if (process.platform === "win32") {
        this.skip();
      }
      const profile = touch(".profile", "export EXAMPLE=kept\n");
      fs.chmodSync(profile, 0o644);
      const mode = () => fs.statSync(profile).mode & 0o777;
      await applyPlan(planPersistence(VARS, ctx("linux")));
      assert.strictEqual(mode(), 0o644);
      const plan = planPersistence(
        { ...VARS, GEMINI_API_KEY: "example-key" },
        ctx("linux"),
      );
      await applyPlan(plan, undefined, undefined, home);
      assert.strictEqual(mode(), 0o600);
      assert.ok(
        fs.readFileSync(profile, "utf8").startsWith("export EXAMPLE=kept"),
      );
      fs.chmodSync(profile, 0o755);
      await applyPlan(plan, undefined, undefined, home);
      assert.strictEqual(mode(), 0o700);
    });

    test("lists linked profile targets and preserves linked keyless files without partial key writes", async function () {
      if (process.platform === "win32") {
        this.skip();
      }
      const target = touch("shell-config", "original");
      fs.symlinkSync(target, path.join(home, ".profile"));
      const fish = touch("dotfiles/fish");
      const link = path.join(home, ".config/fish/conf.d/agent-maestro.fish");
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(fish, link);
      const plan = planPersistence(VARS, ctx("linux"));
      assert.ok(
        planTargets(plan, home).some((label) => label.includes("shell-config")),
      );
      assert.ok(
        planTargets(plan, home).some((label) =>
          label.includes("dotfiles/fish"),
        ),
      );
      await assert.rejects(
        applyPlan(plan, undefined, undefined, home),
        /regular file/,
      );
      assert.strictEqual(fs.readFileSync(target, "utf8"), "original");
      fs.unlinkSync(path.join(home, ".profile"));
      touch(".profile", "unchanged");
      await assert.rejects(
        applyPlan(plan, undefined, undefined, home),
        /regular file/,
      );
      assert.strictEqual(
        fs.readFileSync(path.join(home, ".profile"), "utf8"),
        "unchanged",
      );
      await applyPlan(plan);
      assert.ok(fs.lstatSync(link).isSymbolicLink());
      assert.ok(fs.readFileSync(fish, "utf8").includes("GEMINI_API_KEY"));
    });

    test("stops before any profile changes when a Fish directory is linked", async function () {
      if (process.platform === "win32") {
        this.skip();
      }
      const profile = touch(".profile", "unchanged");
      fs.chmodSync(profile, 0o644);
      const fish = path.join(home, "dotfiles/fish");
      const target = path.join(fish, "conf.d/agent-maestro.fish");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.mkdirSync(path.join(home, ".config"));
      fs.symlinkSync(fish, path.join(home, ".config/fish"), "dir");
      const plan = planPersistence(
        { ...VARS, GEMINI_API_KEY: "example-key" },
        ctx("linux"),
      );
      for (const existing of [false, true]) {
        if (existing) {
          fs.writeFileSync(target, "original");
        }
        await assert.rejects(
          applyPlan(plan, undefined, undefined, home),
          /symbolic link/,
        );
        assert.strictEqual(fs.readFileSync(profile, "utf8"), "unchanged");
        assert.strictEqual(fs.statSync(profile).mode & 0o777, 0o644);
        assert.strictEqual(fs.existsSync(target), existing);
        if (existing) {
          assert.strictEqual(fs.readFileSync(target, "utf8"), "original");
        }
      }
    });

    test("a broken keyless Fish link leaves earlier profiles untouched", async function () {
      if (process.platform === "win32") {
        this.skip();
      }
      const profile = touch(".profile", "unchanged");
      const link = path.join(home, ".config/fish/conf.d/agent-maestro.fish");
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(path.join(home, "missing"), link);
      await assert.rejects(
        applyPlan(planPersistence(VARS, ctx("linux"))),
        /broken link/,
      );
      assert.strictEqual(fs.readFileSync(profile, "utf8"), "unchanged");
      assert.ok(fs.lstatSync(link).isSymbolicLink());
    });

    test("a broken LaunchAgents directory leaves keyless profiles untouched", async function () {
      if (process.platform === "win32") {
        this.skip();
      }
      const profile = touch(".profile", "unchanged");
      fs.mkdirSync(path.join(home, "Library"));
      fs.symlinkSync(
        path.join(home, "missing"),
        path.dirname(launchAgentPath(home)),
        "dir",
      );
      await assert.rejects(
        applyPlan(planPersistence(VARS, ctx("darwin")), async () => {}),
        /broken link/,
      );
      assert.strictEqual(fs.readFileSync(profile, "utf8"), "unchanged");
    });

    test("a linked home permits regular profiles under either home path", async function () {
      if (process.platform === "win32") {
        this.skip();
      }
      const real = path.join(home, "personal");
      const alias = path.join(home, "alias");
      const profile = touch("personal/.profile");
      const zsh = touch("personal/.zshrc");
      fs.symlinkSync(real, alias, "dir");
      const plan = planPersistence(
        { GEMINI_API_KEY: "sample" },
        {
          ...ctx("linux", { ZDOTDIR: real }),
          home: alias,
        },
      );
      await applyPlan(plan, undefined, undefined, alias);
      for (const file of [profile, zsh]) {
        assert.ok(fs.readFileSync(file, "utf8").includes(BLOCK_START));
      }
    });

    test("round trip restores user files and deletes owned files", async () => {
      const bashrc = touch(".bashrc", "export PATH=$PATH:~/bin\n");
      fs.mkdirSync(path.join(home, ".config", "fish", "conf.d"), {
        recursive: true,
      });

      await applyPlan(planPersistence(VARS, ctx("linux")));
      assert.ok(fs.readFileSync(bashrc, "utf8").includes(BLOCK_START));

      await applyPlan(planRemoval(Object.keys(VARS), ctx("linux"), true));
      assert.strictEqual(
        fs.readFileSync(bashrc, "utf8"),
        "export PATH=$PATH:~/bin\n",
      );
      assert.ok(
        !fs.existsSync(
          path.join(home, ".config", "fish", "conf.d", "agent-maestro.fish"),
        ),
      );
    });

    test("sourcing the profile exports the values", async function () {
      if (process.platform === "win32") {
        this.skip();
      }
      touch(".profile");
      await applyPlan(planPersistence(VARS, ctx("linux")));
      const { execFileSync } = await import("child_process");
      const out = execFileSync(
        "/bin/sh",
        ["-c", `. "${path.join(home, ".profile")}"; echo "$GEMINI_API_KEY"`],
        { env: { HOME: home, PATH: process.env.PATH } },
      ).toString();
      assert.strictEqual(out.trim(), VARS.GEMINI_API_KEY);
    });

    test("removal on macOS unloads and deletes the LaunchAgent", async () => {
      await applyPlan(planPersistence(VARS, ctx("darwin")), async () => {});
      assert.ok(fs.existsSync(launchAgentPath(home)));

      const calls: string[] = [];
      await applyPlan(
        planRemoval(Object.keys(VARS), ctx("darwin"), true),
        async (file, args) => {
          calls.push(`${file} ${args.join(" ")}`);
          if (args[0] === "bootout") {
            throw new Error("not loaded");
          }
        },
      );
      assert.ok(!fs.existsSync(launchAgentPath(home)));
      assert.deepStrictEqual(calls, [
        "launchctl bootout gui/501/com.agent-maestro.env",
        "launchctl unsetenv GEMINI_API_KEY",
        "launchctl unsetenv GOOGLE_GEMINI_BASE_URL",
      ]);
    });

    test("macOS removal lists unsetenv even without files", () => {
      const plan = planRemoval(Object.keys(VARS), ctx("darwin"), true);
      assert.deepStrictEqual(plan.edits, []);
      assert.deepStrictEqual(planTargets(plan, home), [
        "User environment variables",
      ]);
      assert.deepStrictEqual(
        planTargets(planRemoval(Object.keys(VARS), ctx("darwin"), false), home),
        [],
      );
    });

    test("removal lists only profiles with a marker", () => {
      touch(".bashrc", "alias ll='ls -l'\n");
      const profile = touch(
        ".profile",
        `${BLOCK_START}\nexport X=1\n${BLOCK_END}\n`,
      );
      const plan = planRemoval(Object.keys(VARS), ctx("linux"), false);
      assert.deepStrictEqual(
        plan.edits.map((e) => e.path),
        [profile],
      );
    });

    test("macOS launchctl steps are best effort", async () => {
      const zshrc = touch(".zshrc");
      await applyPlan(planPersistence(VARS, ctx("darwin")), async () => {
        throw new Error(
          "Bootstrap failed: 125: Domain does not support specified action",
        );
      });
      assert.ok(fs.readFileSync(zshrc, "utf8").includes(BLOCK_START));
    });

    test("macOS removal unsets variables when the plist remains", () => {
      touch("Library/LaunchAgents/com.agent-maestro.env.plist");
      const plan = planRemoval(Object.keys(VARS), ctx("darwin"), false);
      assert.deepStrictEqual(
        plan.commands.map((c) => c.args[0]),
        ["bootout", "unsetenv", "unsetenv"],
      );
    });

    test("removal leaves system variables alone unless AM set them", () => {
      for (const platform of ["win32", "darwin"] as const) {
        const plan = planRemoval(Object.keys(VARS), ctx(platform), false);
        assert.ok(
          plan.commands.every(
            (c) => c.args[0] === "bootout" && c.ignoreFailure,
          ),
        );
      }
    });

    test("Windows removal uses the broadcasting API and reports failures", async () => {
      const plan = planRemoval(Object.keys(VARS), ctx("win32"), true);
      assert.strictEqual(plan.commands.length, 1);
      assert.strictEqual(plan.commands[0].file, "powershell.exe");
      assert.ok(
        plan.commands[0].args[3].includes(
          "[Environment]::SetEnvironmentVariable('GEMINI_API_KEY', $null, 'User')",
        ),
      );
      await assert.rejects(
        applyPlan(plan, async () => {
          throw new Error("denied");
        }),
        /failed: denied/,
      );
    });

    test("a required command failure is reported", async () => {
      await assert.rejects(
        applyPlan(planPersistence(VARS, ctx("win32")), async () => {
          throw new Error("denied");
        }),
        /setx GEMINI_API_KEY failed: denied/,
      );
    });

    test("onFirstCommand runs only after a command succeeds", async () => {
      let calls = 0;
      const onFirst = async () => {
        calls++;
      };

      // A bad marker aborts before any command.
      touch(".zshrc", `${BLOCK_START}\n`);
      await assert.rejects(
        applyPlan(
          planPersistence(VARS, ctx("darwin")),
          async () => {},
          onFirst,
        ),
      );
      assert.strictEqual(calls, 0);

      // The first command fails.
      await assert.rejects(
        applyPlan(
          planPersistence(VARS, ctx("win32")),
          async () => {
            throw new Error("denied");
          },
          onFirst,
        ),
      );
      assert.strictEqual(calls, 0);

      // The second command fails after the first succeeded.
      let n = 0;
      await assert.rejects(
        applyPlan(
          planPersistence(VARS, ctx("win32")),
          async () => {
            if (n++ > 0) {
              throw new Error("denied");
            }
          },
          onFirst,
        ),
      );
      assert.strictEqual(calls, 1);
    });

    test("command errors do not leak argument values", async () => {
      const secret = { GEMINI_API_KEY: "sk-secret-value" };
      await assert.rejects(
        applyPlan(planPersistence(secret, ctx("win32")), async (file, args) => {
          throw new Error(`Command failed: ${file} ${args.join(" ")}`);
        }),
        (error: Error) =>
          !error.message.includes("sk-secret-value") &&
          error.message.includes("<redacted>"),
      );
    });

    test("a bad marker in one file leaves every file untouched", async () => {
      const bashrc = touch(".bashrc", "keep\n");
      const profile = touch(".profile", `${BLOCK_START}\nuser line\n`);
      await assert.rejects(
        applyPlan(planPersistence(VARS, ctx("linux"))),
        /\.profile: Unmatched/,
      );
      assert.strictEqual(fs.readFileSync(bashrc, "utf8"), "keep\n");
      assert.strictEqual(
        fs.readFileSync(profile, "utf8"),
        `${BLOCK_START}\nuser line\n`,
      );
    });
  });
});
