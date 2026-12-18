# Agent Maestro v3 Pre-Release Checklist

**Hold v3.0.0 until the remaining P0 checks have sign-off.** Before every release rehearsal and release PR, fetch `origin/main` and merge any missing commits into the release branch. Confirm `git merge-base --is-ancestor origin/main HEAD` succeeds before running `pnpm changeset:version`. This preserves previous release notes and avoids publishing the same changes twice.

The 2026-12-15 rehearsal covered the `v3` working tree based on `80727be`, including pending Podium changes, against `origin/main` at `d545a78`. After merge `20a3009` and the loopback fix, the production build, both test suites, release notes and port handoff were checked again. Recheck affected items on the final release commit. A checked box covers only the configuration named in that row. Record the date, revision, platform, client version and result when closing each remaining check.

## P0 — Required before release

### 1. Build, startup and package size

- [x] **Build and regression suites.** On macOS arm64 with Node 26.13.1 and pnpm 11.28.11, `pnpm install --offline --frozen-lockfile` and `pnpm build:prod` passed, including type checks and lint. `pnpm test:web` passed 271 tests in 27 files. The extension suite passed 1,140 tests in VS Code 1.151.0 using `pnpm build-tests` and `pnpm exec vscode-test --code-version 1.151.0 --skip-extension-dependencies --timeout 10000`.
- [x] **Package contents.** The temporary `3.0.0` pre-release VSIX passed ZIP integrity and version checks. Its 28 files matched the production allowlist, including the Copilot connector, icon and all 19 Podium files. All nine references in `index.html` resolved. No source maps, test harnesses or build metadata shipped.
- [x] **Startup comparison.** The [original VS Code measurement](2026-12-11-v3-startup-size-evaluation.md) recorded 537.2 ms cold on v2 and 333.4 ms on an earlier v3 build under WSL2. The macOS rerun below used five fresh Node processes per build, production bundles, a stub VS Code API and no model provider. Each process served `/health` and released its port on deactivation.

| Measurement                          |   v2.18.1 | v3 rehearsal |
| ------------------------------------ | --------: | -----------: |
| Compressed VSIX, bytes               |   780,195 |    1,171,490 |
| Minified `dist/extension.cjs`, bytes | 2,591,942 |    1,475,620 |
| Median bundle load plus activation   |     99 ms |        62 ms |
| Median heap increase after GC        | 17.38 MiB |     8.32 MiB |

Podium increases the total archive size by 50.2%. The extension entry bundle shrank by 43.1%. Only `onStartupFinished` remains in `activationEvents`.

### 2. Idle resources and shutdown

- [x] **Podium closed.** A local Node host with four real drivers and synthetic histories recorded zero file watchers, polling intervals and spawned agents during the first 65 seconds. Median heap was 20.41 MiB, RSS 40.8 MiB and CPU 0.67% of one core. The sampler ran GC every five seconds.
- [x] **Open and close twice.** In Chrome, browse histories for all four agents, then close every tab. Each cycle reached nine watchers, six intervals including SSE heartbeats and 18 open file descriptors. After the 60-second idle grace period, watchers, intervals and subscribers returned to zero. File descriptors returned to 15. Heap after GC was 23.57 and 23.95 MiB after the two cycles.
- [x] **Managed Codex 0.172.0.** Two clean homes each completed a New Chat against a loopback model fixture. The managed child exited after the idle timeout. In VS Code 1.151.0 the test host shut down on a reload request and on normal test exit. Both released the managed child and HTTP port. Reload cancelled the test runner, so the next activation was verified in a separately launched window.
- [ ] **Complete the lifecycle check.** On the release build, switch configurations and run a turn with each managed client. Check idle release for Claude Code, Copilot and Antigravity. Exercise uninterrupted **Reload Window** and **Quit** with active children, then confirm no orphan processes and immediate port reuse.

### 3. Remote access and permissions

Use the [v3 access matrix](../README.md#access-and-authentication) as the expected behavior. The local suite passed. The candidate still needs end-to-end verification on the intended remote setup.

- [ ] Check direct and forwarded access with neither key, either key and both keys. Verify the Admin setup screen on a private tunnel, sign-in, refresh, rotation and logout. Confirm existing local model clients still work with only Admin configured.
- [ ] Confirm remote model and control access, the public health check, browser origins and HTTPS cookie settings (`HttpOnly`, `SameSite`, `Secure`) match the documented policy.
- [ ] Confirm the Claude permission hook stays local and retains its secret and body-size checks. Sign off workspace and native session boundaries, including the New Chat directory picker. Confirm elevated permission modes are clearly distinguished and require deliberate selection.
- [ ] Review diagnostic output at normal and debug levels. Keep credentials, cookies and raw prompts out of normal logs and release evidence.

### 4. Operating systems and browsers

- [x] **macOS browser smoke.** Chrome 159 and Playwright WebKit 27.2 passed at 1280 × 800, 390 × 844, 320 × 568 and 844 × 390. Checks covered the latest five turns, narrow-screen Back, Environment Doctor, empty states and horizontal overflow after reducing the viewport height.
- [ ] **Desktop browsers.** Repeat in Safari and Firefox. The Playwright Firefox binary stopped at `Could not find profile folder` before loading Podium. WebKit emulation leaves Safari and iOS device behavior open.
- [ ] **Native clients.** Check discovery for all four agents on macOS, Windows and Linux. On Windows cover `.cmd` and `.exe` launchers, quoting, spaces, drive and UNC paths, WSL mount fallback to watch-only and process tree cleanup.
- [ ] **Android Chrome and iOS Safari.** Test real keyboards, safe areas, popovers, long approval commands, fixed actions, nested Steps scrolling and Back in the browser and installed PWA. Background the app, change between Wi-Fi and cellular, then check live updates and session selection after reconnecting.
- [ ] **iOS Home Screen Web Push.** Use authenticated HTTPS, sign in inside the standalone app, grant permission from a user gesture, check redacted lock-screen delivery and tap through to the correct session.

### 5. v2 upgrade and model proxy

- [x] **Legacy settings.** An isolated VS Code 1.151.0 profile contained all four retired settings and the old MCP port environment variable. The rehearsal build started with 18 current commands, all five retired commands absent and the legacy port free. `/health`, `/podium` and `/openapi.json` returned 200. The extension log showed no migration error. See the [cleanup instructions](../README.md#migrating-from-roo-cline-or-mcp-task-orchestration).
- [x] **Listing assets and requirements.** The icon is present, the VS Code requirement stays at `^1.142.0` and the README explains Podium, remote sign-in and v2 migration.
- [ ] **Marketplace metadata.** After the rehearsal, the original description, categories and keywords were restored alongside the five new keywords. Review the final description and categories in the next packaged preview.
- [x] **Release history.** Merge `20a3009` brought `v2.18.1` (`d545a78`) into `v3`, preserving the v3 listing and removing the two Gemini changesets already released on main. Running `pnpm changeset:version` in a disposable copy produced `3.0.0 → 2.18.1 → 2.18.0` with the full earlier history intact.
- [ ] **Release PR.** Verify the generated history starts with `3.0.0 → 2.18.1 → 2.18.0`. Review the older phase descriptions and the extra bullet generated from `podium-dark-mode-toggle.md`. Preview the Marketplace README and imagery before publishing.
- [x] **Live proxy smoke.** The [proxy workflow](../.agents/skills/proxy-e2e/SKILL.md) used the isolated Insiders 1.151.0 host on port `33333` with 30 models. Each client received its own copy of `arraysFind.ts` and its test from VS Code `a5250de`. The table counts completed streams in AM logs. All five clients completed a tool round trip and reported cache reuse. AM logged zero warnings or errors during the listed runs.

| Client              | Model and API                  | Seconds | Completed streams | Cache reads in order | Tool result            |
| ------------------- | ------------------------------ | ------: | ----------------: | -------------------- | ---------------------- |
| Codex 0.172.0       | `gpt-5.6-sol` · Responses      |     7.3 |                 3 | 0, 10058, 12923      | Read and edit (+1/−4)  |
| Claude Code 2.1.322 | `claude-sonnet-5.5` · Messages |     5.1 |                 3 | 0, 1510, 6458        | Read and edit (+1/−4)  |
| Antigravity 1.5.31  | `gemini-4-hydrogen` · Gemini   |    10.1 |                 3 | 0, 9615, 12407       | Read and edit (+1/−4)  |
| Gemini CLI 0.68.0   | `gemini-4-hydrogen` · Gemini   |     9.1 |                 2 | 0, 7906              | Two reads in plan mode |
| Grok Build 1.0.77   | `grok-4.7` · Chat Completions  |     5.3 |                 3 | 1408, 1408, 4480     | Two reads              |

The initial consent wait ended before inference completed. Timings above start after model access was granted. Gemini needed process-scoped trust for its temporary fixture. Grok declined an edit in headless mode despite exit code 0. Its separate read-only run completed, then one additional request disconnected. The table excludes the disconnected request.

- [x] **Image smoke.** `scripts/test-vision.ts` sent a copy of the public extension icon via Chat Completions, Responses, Anthropic Messages and an Anthropic tool result. All four identified the wand and sparkles.
- [ ] **Finish proxy regression.** Run the [remaining provider checks](testing.md) for live web search and the full image format and size matrix. Verify Grok editing with an explicitly authorized workspace if signing off the write path. The run above used a small public fixture and did not compare live traffic against a running v2 proxy.

### 6. External idle replies

- [x] **Automated regression.** The extension suite covered idle eligibility, native receipts, delayed completions, replacement polls and connector installation, repair and removal. The [earlier client tests](podium/drivers.md#evidence-and-limits) record separate CLI and Desktop results.
- [ ] **Release candidate.** Repeat the [external reply workflow](../.agents/skills/podium-e2e/SKILL.md#idle-replies-to-an-external-session) for macOS Codex CLI and Desktop, plus Copilot CLI and Desktop. Confirm one same-thread reply, original ownership, reconnect without replay, authenticated peer delivery and Copilot connector removal. Confirm locked Claude Code and Antigravity sessions retain their documented watch and approval behavior.

## P1 — Recommended before release

- [x] **Long sessions and scale.** Chrome 159 rendered 240 distinct sessions across four agents after 50 initial rows and 190 SSE additions. A synthetic 120-turn transcript contained 1,200 events. The newest five turns appeared in 134 ms at 1280 × 800 and 145 ms at 390 × 844. Loading all 12 older pages took 1,068 and 836 ms respectively. The test opened a 1 MiB tool result and a 500-line diff, then collapsed them before scrolling. Both runs recorded 60 animation frames/s, 17 ms p95 frame intervals and 6.2 → 12.2 MiB JavaScript heap after GC. These local samples apply to this fixture and host.
- [ ] **Recovery.** The tailer recovered from malformed JSONL in both runs. Terminating a managed Codex child mid-turn produced an error, then a follow-up started a fresh child and returned to idle. Repeat lock, truncation and crash recovery with the remaining native clients.
- [x] **Default port handoff.** A default-address fixture representing another AM window triggered monitoring and automatic takeover after one 60-second interval.
- [x] **Explicit loopback handoff on macOS.** Two `ProxyServer` instances shared one `127.0.0.1` address and port in a local harness. Before the fix the second instance failed with `EADDRINUSE`. With the configured address used for both checks and binding, it kept waiting through the first 60-second check. After the first instance stopped, the second took over at the next check, served `/health` and released the port on shutdown.
- [ ] **Onboarding.** Zero installed clients showed the empty list, Doctor guidance and unavailable New Chat state. Adding only Codex to an empty home showed one healthy agent after Re-check. Enter created one session (HTTP 201) and displayed the fixture reply in read-only mode. Exercise the VS Code **Configure** commands end to end in a disposable profile.
- [x] **Caching and reload.** All 19 web files matched the build byte for byte. The 10 hashed assets returned `public, max-age=31536000, immutable`. The remaining files and `/podium` returned `no-cache`. Endpoint, notification, remote approval and Mermaid code load on demand. Doctor ships with the initial page. A two-build browser test with an active service worker retained the loaded page on resume, then **Reload Podium** picked up the new build at the same URL.

## V3 launch materials

**Deferred during hands-on testing.** Wait for the maintainer to confirm readiness before starting. No date is scheduled.

- [ ] **Product introduction.** Prepare reusable copy about Podium and the Copilot model proxy for the README, VS Code Marketplace, Open VSX, project website and GitHub release notes. Consider “Your coding agents, in concert.” as a working tagline.
- [ ] **Homepage.** Show how the v2 proxy and [VS Code setup commands](../README.md#2-configure-your-client) connect coding clients to Copilot models through OpenAI-, Anthropic- and Gemini-compatible APIs. Show how v3 Podium brings sessions together so users can find pending requests and pick up work from their phones. Make clear that Podium also works with agents using their own providers. Revisit the headline and layout with the release screenshots.
- [ ] **Screenshots.** Lead with the same conversation on desktop and phone. Show multiple agents, mobile approvals and a conversation with steps, file changes, diffs and diagrams. Label any [multi-endpoint](podium/endpoints.md) example as experimental while the feature is opt-in.
- [ ] **Demo GIF.** Storyboard about 15 seconds following a developer away from the desk. Show a phone notification, approval, live progress, file review and a follow-up message.
- [ ] **Capture.** Use the real Podium UI with synthetic sessions. Consider automating capture so the visuals can be refreshed after UI changes.
