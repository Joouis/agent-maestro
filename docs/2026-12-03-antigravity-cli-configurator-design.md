# Antigravity CLI Configurator, 2026-12-03

> **Status:** Implemented; see [README Antigravity CLI environment](../README.md#antigravity-cli-environment). Baseline: `f66b6d9` (v2.17.1). Tested against agy 1.5.22.

## Problem

Agent Maestro (AM) already configures Claude Code, Codex, Grok Build, and Gemini CLI by writing each tool's own config file. Antigravity CLI (`agy`) cannot be configured that way:

- `~/.gemini/antigravity-cli/settings.json` must contain `"modelProvider": "gemini"`. Without it, agy ignores `GEMINI_API_KEY` and uses Google sign-in.
- The API key and base URL are read **only from the process environment**: `GEMINI_API_KEY` and `GOOGLE_GEMINI_BASE_URL`. agy does not read `.env` files, and `settings.json` has no `env` block ([Antigravity settings](https://antigravity.google/docs/settings/), [KeyVia guide](https://keyvia.cc/en/docs/antigravity)).
- `GOOGLE_GEMINI_BASE_URL` is the root URL without `/v1beta`, because agy appends the path. AM's value is `http://127.0.0.1:<proxyPort>/api/gemini`, the same as the Gemini CLI configurator.

We do not know how users start agy: from a VS Code terminal, another terminal app, SSH, or WSL. So the two variables must persist at the user level, on Windows, macOS, and Linux.

## Goals and non-goals

Goals:

- One command, **Configure Antigravity CLI**, that makes agy work from any newly started shell.
- Every write outside VS Code is shown to the user first and needs explicit consent.
- Writes are idempotent, update automatically when the port changes, and can be fully undone by a **Remove** command.
- No administrator or root rights.

Non-goals:

- Creating shell config files or directories the user does not already have.
- Changing system-wide files (`/etc/*`, `HKLM`, `/Library/*`).
- Updating processes that are already running. Unix gives no way to do this.

## Why this differs from earlier configurators

Unix has no single, shell-independent store for per-user environment variables. A process inherits its environment from its parent, so a variable has to be injected wherever a session starts, and each kind of session has a different entry point. Windows has one store (`HKCU\Environment`), and macOS has `launchd`, so those platforms need only one write. Linux, and terminal sessions on macOS, need writes into each shell's startup files.

These variables also have side effects. Gemini CLI and the Google GenAI SDKs read the same names, so after configuration they also point at AM. This must be stated in the consent dialog.

## Design

### Variables

| Name                     | Value                                                                                                                              |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `GEMINI_API_KEY`         | Existing key if the user keeps it, otherwise the placeholder `Powered by Agent Maestro`; see [Existing API key](#existing-api-key) |
| `GOOGLE_GEMINI_BASE_URL` | `http://${LOOPBACK_HOST}:${proxyPort}/api/gemini`                                                                                  |

Both are built by one function, so every layer below writes the same data.

### Layers

| Layer   | Windows                         | macOS                            | Linux                              |
| ------- | ------------------------------- | -------------------------------- | ---------------------------------- |
| VS Code | `environmentVariableCollection` | same                             | same                               |
| System  | `setx` (`HKCU\Environment`)     | LaunchAgent + `launchctl setenv` | none (shell layer only)            |
| Shell   | not needed                      | shell table below                | shell table below (main mechanism) |

**VS Code layer.** `context.environmentVariableCollection` with `persistent = true`. New integrated terminals get the variables at once, without touching the system. It is always set alongside the system writes; there is no separate terminals-only option, since users who decline system changes can cancel and set the variables themselves.

**Windows.** Run `setx NAME value` for each variable. It writes `HKCU\Environment` and broadcasts `WM_SETTINGCHANGE`, so newly started cmd, PowerShell, pwsh, and Git Bash processes inherit the variables. No admin rights are needed. To remove, run `reg delete HKCU\Environment /v NAME /f`. Under WSL, the extension host runs on Linux, so only the Linux path applies.

**macOS system layer.** Create **only our own file**, `~/Library/LaunchAgents/com.agent-maestro.env.plist`, with `RunAtLoad` running `launchctl setenv` for each variable. Then:

1. Run `launchctl setenv` directly so it applies right away.
2. Run `launchctl bootout gui/$UID/com.agent-maestro.env`, ignoring errors, then `launchctl bootstrap gui/$UID <plist>`.

This covers every app launched by launchd after it restarts, including terminal apps, whatever shell they run. It needs no sudo. Since macOS 13, adding the agent shows a "Background Items Added" notification and a Login Items entry. The consent dialog says so in advance. To remove: `bootout`, delete the plist, and `launchctl unsetenv`.

**Linux has no system layer.** `~/.config/environment.d` was considered and rejected: it only covers systemd graphical sessions, while agy is started from terminals, which the shell layer covers. Users of unsupported shells get the manual `export` lines in the completion message.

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
| bash        | `~/.bashrc`                                                                                                | source block                                        |
| bash login  | the first existing of `~/.bash_profile`, `~/.bash_login`, `~/.profile` (bash reads only that one)          | source block                                        |
| sh/dash/ksh | `~/.profile`                                                                                               | source block                                        |
| zsh         | `${ZDOTDIR:-$HOME}/.zshenv`; if missing, whichever of `.zprofile` and `.zshrc` exist                       | source block                                        |
| fish        | `~/.config/fish/conf.d/` (directory)                                                                       | new `agent-maestro.fish` with `set -gx KEY "VALUE"` |
| nushell     | `env.nu` under `$XDG_CONFIG_HOME/nushell`, `~/.config/nushell`, or `~/Library/Application Support/nushell` | block with `$env.KEY = "VALUE"`                     |
| pwsh        | `~/.config/powershell/Microsoft.PowerShell_profile.ps1`, `profile.ps1`                                     | block with `$env:KEY = "VALUE"`                     |

Rules:

- If a block already exists, replace it in place. Sourcing the file twice (for example `.bash_profile` sourcing `.bashrc`) is harmless.
- nushell and pwsh cannot source POSIX scripts, so their blocks hold the values directly and are rewritten when the port changes.
- Values are quoted per shell syntax. Both values are under AM's control, but escaping is still applied.
- tcsh, csh, elvish, and xonsh are not supported. The completion message shows how to set the variables by hand.
- Writes keep the file's existing line endings and permissions, and add a final newline.

### Command flow

```mermaid
flowchart TD
  A[Configure Antigravity CLI] --> K{AM API keys}
  K -->|only Admin key| X[Stop: run Set LLM API Key first]
  K -->|LLM key or none| Q[Choose API key<br/>see API key choice table]
  Q -->|Cancel| Z[No changes]
  Q --> P[Plan targets for this platform]
  P -->|targets found| F{Consent: list settings.json + targets}
  P -->|none| N{No shell profile: show export lines}
  F -->|Cancel| Z
  F -->|Continue| W[Write settings.json and VS Code terminal env<br/>apply plan, log every path]
  N -->|Cancel| Z
  N -->|Copy Commands| C[Write settings.json and VS Code terminal env<br/>copy commands]
  W --> S[Record port, key source, paths in globalState]
  C --> S2[Record port, key source, empty paths]
  S --> D[Notify: open a new terminal to run agy]
```

Planning and applying are separate steps. `planPersistence()` returns the exact list of files to create or modify and commands to run, without side effects. The modal shows that list, and `applyPlan(plan)` runs exactly that list. What the user approves is what gets written.

Example modal (Linux). The variables themselves go to the output log, not the modal:

```text
Agent Maestro will update:
  ~/.bashrc
  ~/.profile
  ~/.config/fish/conf.d/agent-maestro.fish

[Continue]  [Cancel]
```

The modal lists paths only; the per-file action is logged. The list depends on the platform. macOS adds `~/Library/LaunchAgents/com.agent-maestro.env.plist` and a note about the "Background Items Added" notification. Windows adds `User environment variables`; the registry path `HKCU\Environment` is too technical for the dialog. The restart and undo hints appear in the success notification, after the write.

**Gemini CLI override warning.** Gemini CLI loads `.env` files without overriding variables that are already set (checked in 0.68.0: `if (!Object.hasOwn(process.env, key))`). So global variables take precedence over `~/.gemini/.env` and the workspace `.gemini/.env` or `.env`. When one of those files sets `GEMINI_API_KEY` or `GOOGLE_GEMINI_BASE_URL` to a different value, the modal names the file and says its settings will be overridden. A generic "Gemini CLI and GenAI SDKs also read these variables" line was dropped: it was noise for users without a conflicting setup.

If no target is found, the modal offers no Continue button. It shows the `export` lines to copy instead.

### API key choice

The key written depends on AM's authentication state and any existing `GEMINI_API_KEY` (from `process.env`, then the current `environmentVariableCollection`):

| AM keys            | Existing key  | Result                                                                       |
| ------------------ | ------------- | ---------------------------------------------------------------------------- |
| none               | none          | Placeholder, no prompt                                                       |
| none               | found         | Ask: **Keep existing key** / **Replace with placeholder**                    |
| LLM key set        | none or other | Ask: **Use Agent Maestro LLM API Key** (plus **Keep existing key** if found) |
| LLM key set        | equals it     | Use it, no prompt                                                            |
| only Admin key set | any           | Stop and ask the user to run **Set LLM API Key** first                       |

- Without the LLM key, a placeholder would be rejected with 401, so it is never written silently.
- The Admin key also opens LLM routes, but it guards control routes too, so it is never copied into dotfiles.
- Keys are masked to the first and last 4 characters in dialogs and never logged. A real key is stored in plain text, and the dialogs say so.
- `globalState` records which source was used (`agentMaestro`, `existing`, `placeholder`). Port-change rewrites read the key from that source again and do not ask.
- An existing `GOOGLE_GEMINI_BASE_URL` that differs from AM's URL is always replaced.

The confirmation lists `~/.gemini/antigravity-cli/settings.json` alongside the environment targets. The no-profile **Copy Commands** dialog states that it also updates `settings.json` and the VS Code terminal environment.

### Port changes

The proxy port is read only at activation, so the check runs then: if `globalState` records persistence with a different port, AM rewrites exactly the recorded paths that still exist, using each file's own syntax, instead of re-detecting targets; otherwise a newly created `.zshenv` could leave an older `.zshrc` section stale. It also re-runs the Windows `setx` or macOS `launchctl` steps and updates the VS Code terminal environment. The terminals-only **Copy Commands** path records an empty path list, so its terminal environment is resynced too. No new targets are added without asking again.

### Removal

**Remove Antigravity CLI Environment** deletes every marked block, every file AM created, and the Windows registry values; runs `bootout` and `unsetenv` on macOS; clears `environmentVariableCollection`; and clears the `globalState` flag. It leaves `settings.json` alone. The cleanup covers both the current candidate locations and the recorded paths, so it works after a lost `globalState` and after `ZDOTDIR` or `XDG_CONFIG_HOME` changed. The state is cleared only after every step succeeds. `execFile` errors are redacted before they reach notifications or logs, because Node embeds the full command line, including any key.

## Implementation outline

- `src/utils/persistEnv.ts` — `planPersistence(vars, ctx)`, `planRemoval(keys, ctx)`, `applyPlan(plan)`, and `describePlan(plan, home)`. Platform, home directory, and command runner are injectable for tests. Marker-block helpers live here.
- `src/commands/configuratorCommands.ts` — `agent-maestro.configureAntigravityCli` and `agent-maestro.removeAntigravityCliEnv`.
- `src/extension.ts` — the port-change hook in the existing `onDidChangeConfiguration` handler.
- `package.json` — the two commands. `README.md` — an agy section listing what is written and how to undo it. Changeset: `minor`.

## Testing

Unit tests (Mocha, temp home directory):

- Marker blocks: insert, replace in place, remove; CRLF files; missing final newline.
- Existing-key detection order, masking, keep vs. replace, no prompt for the placeholder.
- Planning: only existing targets are selected; bash login file precedence; `ZDOTDIR`; fish `conf.d` present vs. absent; nushell XDG vs. macOS path; empty plan.
- Content snapshots per shell and per platform, including quoting.
- Windows and macOS command sequences, using a fake command runner.

Manual only, so it must be stated in the PR: new terminals on all three platforms, a macOS GUI app after relogin, a Linux GNOME session, SSH, WSL, and that removal restores a clean state.

## Rejected: base URL in `customModelsConfig`

`customModelsConfig.customModels.<key>.modelName` accepts `gemini-api://<base_url>/models/<model>`, which suggested `settings.json` could carry the base URL and drop `GOOGLE_GEMINI_BASE_URL` from the global environment. Tested against agy 1.5.22 with a request-logging listener:

| Setup                                                     | Request seen                                                                                              |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `GOOGLE_GEMINI_BASE_URL` only (control)                   | `POST /api/gemini/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse`                     |
| custom model, no env base URL (with or without `http://`) | none; agy calls the Google default endpoint and gets 404                                                  |
| custom model + env base URL                               | `POST /api/gemini/v1beta/models/127.0.0.1:23411/api/gemini/models/gemini-3.5-flash:streamGenerateContent` |

agy treats everything after `gemini-api://` as an opaque model ID and always sends it to the environment base URL. So `GOOGLE_GEMINI_BASE_URL` is still required, and the custom model adds nothing. A model picker step is not needed either, because AM fuzzy-matches agy's built-in Gemini model IDs. Re-check this if agy's `customModelsConfig` changes.
