# Antigravity CLI Configurator, 2026-12-03

> **Implemented in v2.18.0.** See the [Antigravity CLI environment guide](../user-guide.md#antigravity-cli-environment) for setup and removal, or the [README overview](../../README.md#antigravity-cli-environment) for a summary. The original design used `f66b6d9` (v2.17.1) as its baseline and was tested against agy 1.5.22.

## Problem

Agent Maestro (AM) already configures Claude Code, Codex, Grok Build, and Gemini CLI by writing each tool's own config file. Antigravity CLI (`agy`) cannot be configured that way:

- `~/.gemini/antigravity-cli/settings.json` must contain `"modelProvider": "gemini"`. Without it, agy ignores `GEMINI_API_KEY` and uses Google sign-in.
- The API key and base URL are read **only from the process environment**: `GEMINI_API_KEY` and `GOOGLE_GEMINI_BASE_URL`. agy does not read `.env` files, and `settings.json` has no `env` block ([Antigravity settings](https://antigravity.google/docs/settings/), [KeyVia guide](https://keyvia.cc/en/docs/antigravity)).
- `GOOGLE_GEMINI_BASE_URL` is the root URL without `/v1beta`, because agy appends the path. AM's value is `http://127.0.0.1:<proxyPort>/api/gemini`, the same as the Gemini CLI configurator.

We do not know how users start agy: from a VS Code terminal, another terminal app, SSH, or WSL. So the two variables must persist at the user level, on Windows, macOS, and Linux.

## Goals and non-goals

Goals:

- One command, **Configure Antigravity CLI Settings**, that makes agy work from any newly started shell.
- Every write outside VS Code is shown to the user first and needs explicit consent.
- Writes are idempotent and can be fully undone by a **Remove** command. After a port change, the user runs the command again, as with the other configurators.
- No administrator or root rights.

Non-goals:

- Creating shell config files or directories the user does not already have.
- Changing system-wide files (`/etc/*`, `HKLM`, `/Library/*`).
- Updating processes that are already running. Unix gives no way to do this.

## Why this differs from earlier configurators

Unix has no single, shell-independent store for per-user environment variables. A process inherits its environment from its parent, so a variable has to be injected wherever a session starts, and each kind of session has a different entry point. Windows has one store (`HKCU\Environment`), and macOS has `launchd`, so those platforms need only one write. Linux, and terminal sessions on macOS, need writes into each shell's startup files.

These variables also have side effects. Gemini CLI and the Google GenAI SDKs read the same names, so after configuration they also point at AM. The consent dialog warns when a Gemini CLI `.env` setting would be overridden; see [Gemini CLI override warning](#command-flow).

## Design

### Variables

| Name                     | Value                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `GEMINI_API_KEY`         | AM LLM API Key if set, otherwise the placeholder `Powered by Agent Maestro`; see [API key choice](#api-key-choice) |
| `GOOGLE_GEMINI_BASE_URL` | `http://${LOOPBACK_HOST}:${proxyPort}/api/gemini`                                                                  |

Every layer below writes the same two values.

### Layers

| Layer   | Windows                         | macOS                            | Linux                              |
| ------- | ------------------------------- | -------------------------------- | ---------------------------------- |
| VS Code | `environmentVariableCollection` | same                             | same                               |
| System  | `setx` (`HKCU\Environment`)     | LaunchAgent + `launchctl setenv` | none (shell layer only)            |
| Shell   | not needed                      | shell table below                | shell table below (main mechanism) |

**VS Code layer.** `context.environmentVariableCollection` with `persistent = false`. VS Code's own environment is a snapshot from launch, so without this its new integrated terminals would miss the variables until VS Code restarts (mainly on Windows, where nothing re-reads `setx` values). After a restart VS Code inherits the persisted values itself, so the collection is session-only: persisting it would let a stale copy mask newer system values.

**Windows.** Run `setx NAME value` for each variable. It writes `HKCU\Environment` and broadcasts `WM_SETTINGCHANGE`, so newly started cmd, PowerShell, pwsh, and Git Bash processes inherit the variables. No admin rights are needed. Removal is described under [Removal](#removal). Under WSL, the extension host runs on Linux, so only the Linux path applies.

**macOS system layer.** Create **only our own file**, `~/Library/LaunchAgents/com.agent-maestro.env.plist`, with `RunAtLoad` running `launchctl setenv` for each variable. Then:

1. Run `launchctl setenv` directly so it applies right away.
2. Run `launchctl bootout gui/$UID/com.agent-maestro.env`, ignoring errors, then `launchctl bootstrap gui/$UID <plist>`.

This covers every app launched by launchd after it restarts, including terminal apps, whatever shell they run. It needs no sudo. Since macOS 13, adding the agent shows a "Background Items Added" notification and a Login Items entry. The consent dialog says so in advance. Removal runs `bootout` and deletes the plist; see [Removal](#removal) for when `launchctl unsetenv` runs.

**Linux has no system layer.** `~/.config/environment.d` was considered and rejected: it only covers systemd graphical sessions, while agy is started from terminals, which the shell layer covers.

### Shell layer (macOS and Linux)

Each existing shell config gets an Agent Maestro section: a block between marker comments, so AM can replace or remove it without touching the user's own lines (the same approach conda and nvm use). POSIX shells get `export` lines directly:

```sh
# >>> agent-maestro >>>
export GEMINI_API_KEY='Powered by Agent Maestro'
export GOOGLE_GEMINI_BASE_URL='http://127.0.0.1:23333/api/gemini'
# <<< agent-maestro <<<
```

An earlier draft had every rc file source a shared `~/.agent-maestro/env.sh`. With only two variables, that indirection added a file users would not recognize, for no real gain, so it was dropped.

**Write only what exists.** If a file or directory in the table below is missing, skip it. The only shell file AM creates is `agent-maestro.fish` inside a fish `conf.d/` directory that already exists.

| Shell       | Target (only if it exists)                                                                                 | Content                                             |
| ----------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| bash        | `~/.bashrc`                                                                                                | `export` block                                      |
| bash login  | the first existing of `~/.bash_profile`, `~/.bash_login`, `~/.profile` (bash reads only that one)          | `export` block                                      |
| sh/dash/ksh | `~/.profile`                                                                                               | `export` block                                      |
| zsh         | each existing of `.zshenv`, `.zprofile`, `.zshrc` under `${ZDOTDIR:-$HOME}` (later files could override)   | `export` block                                      |
| fish        | `~/.config/fish/conf.d/` (directory)                                                                       | new `agent-maestro.fish` with `set -gx KEY "VALUE"` |
| nushell     | `env.nu` under `$XDG_CONFIG_HOME/nushell`, `~/.config/nushell`, or `~/Library/Application Support/nushell` | block with `$env.KEY = "VALUE"`                     |
| pwsh        | `~/.config/powershell/Microsoft.PowerShell_profile.ps1`, `profile.ps1`                                     | block with `$env:KEY = "VALUE"`                     |

Rules:

- If a block already exists, replace it in place. Running it twice (for example `.bash_profile` sourcing `.bashrc`) is harmless.
- Values are quoted per shell syntax. Both values are under AM's control, but escaping is still applied.
- tcsh, csh, elvish, and xonsh are not supported; users set the variables by hand.
- Writes keep the file's existing line endings and permissions, and add a final newline. Files AM creates (fish, plist) are mode `0600`, since they may hold a key.
- Unmatched or repeated markers abort the whole write before any file changes, since a wrong pairing would delete user lines. The error names the file to fix by hand.

### Command flow

```mermaid
flowchart TD
  A[Configure Antigravity CLI Settings] --> K{AM API keys}
  K -->|locked or LLM = Admin| X[Stop with a fix-it message]
  K -->|distinct LLM key or no LLM key| Q[AM LLM key or placeholder<br/>see API key choice]
  Q --> P[Plan targets for this platform]
  P -->|targets found| F{Consent: list settings.json + targets}
  P -->|none| N{No shell profile: show export lines}
  F -->|Cancel| Z[No changes]
  F -->|Continue| W[Apply plan, then write settings.json<br/>and VS Code terminal env, log every path]
  N -->|Cancel| Z
  N -->|Copy Commands| C[Write settings.json and VS Code terminal env<br/>copy commands with the real key]
  C --> D2[Notify: commands copied]
  W --> S[Record that system variables were set]
  S --> D[Notify: open a new terminal to run agy]
```

Planning and applying are separate steps. `planPersistence()` returns the exact list of files to create or modify and commands to run, without side effects. The modal shows that list, and `applyPlan(plan)` runs exactly that list.

Example modal (Linux). Values are not shown; the log records the base URL and each change:

```text
Agent Maestro will update:
• ~/.gemini/antigravity-cli/settings.json
• ~/.bashrc
• ~/.profile
• ~/.config/fish/conf.d/agent-maestro.fish

[Continue]  [Cancel]
```

The list depends on the platform. macOS adds `~/Library/LaunchAgents/com.agent-maestro.env.plist` and a note about the "Background Items Added" notification. Windows adds `User environment variables`; the registry path `HKCU\Environment` is too technical for the dialog. The restart and undo hints appear in the success notification, after the write.

**Gemini CLI override warning.** Gemini CLI loads `.env` files without overriding variables that are already set (checked in 0.68.0: `if (!Object.hasOwn(process.env, key))`). So global variables take precedence over `~/.gemini/.env` and each workspace folder's `.gemini/.env` or `.env`. When one of those files, in any workspace folder, sets `GEMINI_API_KEY` or `GOOGLE_GEMINI_BASE_URL` to a different value, the modal says Gemini CLI `.env` settings will be overridden, without naming files. A generic "Gemini CLI and GenAI SDKs also read these variables" line was dropped: it was noise for users without a conflicting setup.

If no target is found (Linux only; Windows always has `setx` and macOS a LaunchAgent), the modal offers **Copy Commands** instead of **Continue** and shows the `export` lines, with a real key replaced by a placeholder; only the copied text contains it. The dialog asks the user to create `~/.profile` or `~/.bashrc`, and the lines are wrapped in the same markers, so Remove finds them in any file it scans.

`settings.json` is parsed before anything is written and written only after the plan succeeds, so a bad marker or failed command leaves agy's settings and the terminal environment unchanged.

### API key choice

The key depends only on AM's own authentication state:

| AM keys                          | Key written                                                  |
| -------------------------------- | ------------------------------------------------------------ |
| none or only Admin key           | Placeholder                                                  |
| LLM key set, distinct from Admin | AM LLM API Key                                               |
| LLM = Admin                      | None: stop and ask the user to set a distinct LLM API Key    |
| either key locked                | None: stop; LLM routes return 503 until the key is set again |

- An existing `GEMINI_API_KEY` is never kept. The consent dialog says it will be replaced, without showing its value; no key value is ever logged. Users of AM point agy at the proxy, so a real Google key has no role there, and never keeping it means no other credential can reach the user environment.
- The Admin key also opens LLM routes, but it guards control routes too, so it is never written.
- When the AM LLM API Key is written, the consent dialog says it is stored in plain text. Shell profiles keep their existing permissions, so on a system where the home directory is readable by others, other local users could read it. Modern defaults (Ubuntu 21.04+ `0750` homes, macOS) prevent this, and the placeholder is not a secret.
- An existing `GOOGLE_GEMINI_BASE_URL` that differs from AM's URL is always replaced.

### Port changes

There is no automatic resync. An earlier version rewrote the variables on activation when the port changed, but that ran without consent, followed temporary overrides such as `AGENT_MAESTRO_PROXY_PORT` in a development host, and needed per-path tracking. Like the other configurators, the user runs the command again after changing the port.

### Removal

**Remove Antigravity CLI Environment** deletes every marked block in the current candidate files and every file AM created, and clears the session terminal environment. It removes the user-level system variables (Windows user environment, macOS `launchctl unsetenv`) only if `globalState` records that AM set them, so same-named values set by the user or another tool survive. The flag is set right after the first system write succeeds, so a failure before any write leaves the user's own values alone and a partial failure stays removable, and on macOS the `unsetenv` steps count as a removal target even when no files remain. A remaining plist also triggers `unsetenv`, since it sets the variables at login even if the first `setenv` failed before the flag was saved. On Windows it uses `[Environment]::SetEnvironmentVariable(name, $null, 'User')`, which broadcasts `WM_SETTINGCHANGE` (unlike `reg delete`) and is a no-op for missing names, so its failures are reported. On macOS every `launchctl` step is best effort, because a headless Mac reached over Remote-SSH has no `gui/<uid>` domain; the shell layer still applies there. The ownership flag is keyed by host name and platform, because `globalState` is shared between local and remote windows (for example Windows and WSL). `settings.json` is left alone. The dialog lists only files that contain a marker, plus the system variables when they will be removed; when nothing is found, it says so instead of asking. Processes started after configuration, including VS Code itself, keep the inherited values, so the success message asks the user to restart VS Code and open terminals. `execFile` errors are redacted before they reach notifications or logs, because Node embeds the full command line, including any key.

## Implementation outline

- `src/utils/persistEnv.ts` — `planPersistence(vars, ctx)`, `planRemoval(keys, ctx, removeSystemVars)`, `applyPlan(plan, run?)`, `describePlan` (log), and `planTargets` (dialogs). Platform, home directory, and command runner are injectable for tests. Marker-block helpers live here.
- `src/commands/antigravityCommands.ts` — `agent-maestro.configureAntigravityCli` and `agent-maestro.removeAntigravityCliEnv`.
- `package.json` — the two commands. `README.md` — an agy section listing what is written and how to undo it. Changeset: `minor`.

## Testing

Unit tests (Mocha, temp home directory):

- Marker blocks: insert, replace in place, remove; CRLF files; idempotence; unmatched markers abort all writes.
- Planning: only existing targets are selected; bash login file precedence; `ZDOTDIR`; fish `conf.d` present vs. absent; nushell XDG vs. macOS path; empty plan; every existing zsh file.
- Content per shell and per platform, including quoting; a real `/bin/sh` sources the result.
- Removal round trip; system variables are removed only when AM set them; Windows removal uses the broadcasting API and reports failures.
- Windows and macOS command sequences with a fake command runner; command errors do not leak values.

The key choice and dialogs run in the extension host and are verified manually: configure and remove on Linux (WSL), Windows, and macOS, then run agy through AM.

## Rejected: base URL in `customModelsConfig`

`customModelsConfig.customModels.<key>.modelName` accepts `gemini-api://<base_url>/models/<model>`, which suggested `settings.json` could carry the base URL and drop `GOOGLE_GEMINI_BASE_URL` from the global environment. Tested against agy 1.5.22 with a request-logging listener:

| Setup                                                     | Request seen                                                                                              |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `GOOGLE_GEMINI_BASE_URL` only (control)                   | `POST /api/gemini/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse`                     |
| custom model, no env base URL (with or without `http://`) | none; agy calls the Google default endpoint and gets 404                                                  |
| custom model + env base URL                               | `POST /api/gemini/v1beta/models/127.0.0.1:23411/api/gemini/models/gemini-3.5-flash:streamGenerateContent` |

agy treats everything after `gemini-api://` as an opaque model ID and always sends it to the environment base URL. So `GOOGLE_GEMINI_BASE_URL` is still required, and the custom model adds nothing. A model picker step is not needed either, because AM fuzzy-matches agy's built-in Gemini model IDs. Re-check this if agy's `customModelsConfig` changes.
