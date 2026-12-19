# Agent Maestro v3 Pre-Release Checklist

**December 18, 2026 · Ready for candidate testing. Hold public release until P0 sign-off.**

Use `agent-maestro-3.0.0-afcf008.vsix` from the v3 preview draft (Podium build `4499c49c`). The draft description still labels `50ebb5d` as latest. There was no release PR or `v3.0.0` tag at this check.

## What to run next

The owner signed off on everyday phone use and basic push delivery. The [Chrome run](#chrome-regression), [remote access checks](#3-remote-access-and-permissions) and [managed client checks](#2-idle-resources-and-shutdown) passed. Only the local VSIX contains the idle configuration fix. Repeat the check on the release candidate. Next, run the desktop browser smoke in Safari and Firefox.

| Run                                                     | Open P0 checks | What to cover                                                                |
| ------------------------------------------------------- | -------------: | ---------------------------------------------------------------------------- |
| [Desktop and agents](#4-operating-systems-and-browsers) |              3 | Browsers, operating systems and [external replies](#6-external-idle-replies) |
| [Live proxy](#5-v2-upgrade-and-model-proxy)             |              1 | Web search, images and Grok editing                                          |
| [Release preparation](#release-preparation)             |              2 | Store listing and release PR                                                 |

6 P0 checks remain open. Record the date, commit, platform, client version and result for each. Repeat affected checks on the release commit. Exclude credentials, raw logs and private conversations.

## P0 — Required before release

### 1. Build, startup and package size

- [x] **Production build.** A clean Git archive of `afcf008` on macOS arm64 with Node 26.13.1 and pnpm 11.28.11 passed `pnpm install --offline --frozen-lockfile`, `pnpm build:prod`, type checks and extension lint. `pnpm test:web` passed 415 tests in 29 files.
- [x] **Extension tests.** VS Code 1.151.0 passed all 1,203 preview tests and all 1,205 tests with the local idle configuration fix. An earlier run timed out on [parallel Claude approvals](../src/test/agents/claudeDriverHook.test.ts#L1336) and passed on retry. See [test observations](#test-observations).
- [x] **Preview package.** The local VSIX matched the SHA-256 digest on GitHub. ZIP integrity, manifest version, pre-release flag and all eight local entry-page references passed. The archive contains 33 files, including 22 Podium files, three bundled fonts, the font and QR licenses and the Copilot connector. No source maps, tests or build metadata shipped. Only `onStartupFinished` activates the extension.
- [x] **Startup baseline.** The [WSL2 measurement](2026-12-11-v3-startup-size-evaluation.md) recorded 537.2 ms cold on v2 and 333.4 ms on an earlier v3 build. The December 15 macOS sample used five Node processes per build, a stub VS Code API and no provider. Each served `/health` and released its port on deactivation.

| macOS measurement                    |   v2.18.1 | December 15 rehearsal | December 18 preview |
| ------------------------------------ | --------: | --------------------: | ------------------: |
| Compressed VSIX, bytes               |   780,195 |             1,171,490 |           1,343,891 |
| Minified `dist/extension.cjs`, bytes | 2,591,942 |             1,475,620 |           1,541,375 |
| Median bundle load plus activation   |     99 ms |                 62 ms |          Unmeasured |
| Median heap increase after GC        | 17.38 MiB |              8.32 MiB |          Unmeasured |

The December 18 preview is 72.3% larger than the v2 archive. The extension entry bundle is 40.5% smaller. The rebuilt entry bundle matches the preview byte for byte after accounting for the embedded version (`2.18.1` in source, `3.0.0-afcf008` in the VSIX).

**Preview upgrade.** VS Code 1.151.0 installed `3.0.0-6236a15` followed by `3.0.0-afcf008` in a disposable profile. With the Chrome tab open, switching between development hosts running those installed bundles triggered the Doctor arrow on reconnect. Cancelling Update preserved the draft. After clearing the test draft, explicit Update moved Podium from `7ca01100` to `4499c49c`, kept the selected conversation and cleared the arrow.

### 2. Idle resources and shutdown

- [x] **Configuration after idle.** On December 18 a local VSIX built from the working tree based on `afcf008` passed two consecutive 60-second idle cycles in Chrome. Antigravity kept Gemini 4 Carbon, High and Plan. Claude Code kept Opus, High and Plan even when the process exited before the first send with those settings. The preview on GitHub still has the original behavior.
- [x] **Idle release.** With Chrome connected, all four managed clients exited about 60 seconds after their last replies. All four sessions returned to `discovered` and could resume. No tracked child remained.
- [x] **Reload Window and Quit.** Both commands ran with four active requests. After reload, the new host answered `/health` in 1.1 seconds, Chrome reconnected and all four sessions completed a follow-up. The old children exited within 2.2 seconds of each command. On quit, a separate listener rebound port `33333` within 0.14 seconds.

<details>
<summary>December 18 managed client evidence</summary>

On macOS arm64, VS Code Insiders 1.152.0 loaded the unpacked `afcf008` preview in a disposable profile. A separate test extension issued the workbench commands. An external process tracked the extension host, CLI processes and port throughout reload and quit. Chrome 159.0.8154.59 connected to Podium. Codex 0.172.0, Claude Code 2.1.322, Copilot CLI 1.0.129-5 and Antigravity 1.6.1 used temporary homes and a loopback service that supplied scripted model responses.

- All four accepted changes while managed. The toolbar matched the session API and the clients completed follow-ups. After Codex restarted, its turn record confirmed the selected model, effort and sandbox. Changing settings during an active turn returned `409 turn_in_progress` for all four. A separate Codex writer blocked sending and configuration with `409 session_busy`. Sending recovered after it exited.
- The preview showed Gemini 4 Carbon before sending but used Gemini 3.1 Pro after idle. Claude Code reverted an unsent Opus selection to Sonnet.
- **Local VSIX retest.** Insiders loaded the unpacked test VSIX (SHA-256 prefix `fed11c84f525`, extension bundle `918142b0630d`) with the browser and CLI versions above. Both clients exited twice with Chrome connected. Each new process received a follow-up from the composer. The toolbar and session API agreed before and after sending. The loopback service received `gemini-4-carbon` with `HIGH` and `claude-opus-5-5` with `high`.
- **Driver regressions.** Scripted tests covered overlapping transcript reads, watcher teardown, a rejected edit after an external turn, switching back to an earlier model, and Claude shutdown records after a large message. A Claude retry kept the latest selection after a temporary writer conflict. After a failed Antigravity restore, a retry showing Plan started with bypass disabled. All 1,205 extension tests and 415 web tests passed.

</details>

<details>
<summary>December 15 lifecycle evidence from the rehearsal based on <code>80727be</code></summary>

- [x] **Podium closed.** Four real drivers with synthetic histories produced no file watchers, polling intervals or spawned agents in 65 seconds. Median heap was 20.41 MiB, RSS 40.8 MiB and CPU 0.67% of one core with GC every five seconds.
- [x] **Two open/close cycles.** Chrome reached nine watchers, six intervals and 18 open descriptors. After the 60-second grace period, watchers, intervals and subscribers returned to zero and descriptors to 15. Heap after GC was 23.57 and 23.95 MiB.
- [x] **Managed Codex 0.172.0.** Two clean homes completed New Chat against a loopback fixture and released the child on idle. VS Code 1.151.0 released the child and port on reload and exit. Reload cancelled the runner, so a separate window verified the next activation.

</details>

### 3. Remote access and permissions

**Private tunnel, December 18.** On macOS arm64, VS Code 1.151.0 privately forwarded port `33333` from an isolated Insiders 1.152.0 host running `afcf008`. Signed-out requests to `/podium` and `/health` received HTTP 302. Chrome 159 reached GitHub sign-in. Edge 159.0.4402.72 used its existing GitHub login to reach AM. Both runs ended with the test port and temporary profiles removed.

- [x] **Private sign-in.** [Podium Anywhere](../README.md#remote-access) prompted for host setup without an Admin key. After AM sign-in, refresh retained the selected conversation and new synthetic messages arrived over SSE without a reload. Adding an LLM key preserved the login. All three Admin key rotations returned Edge to sign-in automatically. Logout closed the stream and a refresh still required login.
- [x] **Forwarded requests.** A temporary same-origin test page in Edge passed all 48 [access matrix](../README.md#access-and-authentication) checks across no keys (7), LLM only (12), Admin only (12) and both (17). The checks covered health, sign-in status, session listing, OpenAI Chat and Responses, Anthropic Messages and Gemini. Local model fixtures supplied the replies. Only Admin granted remote session access.
- [x] **Approvals and files.** [Hook tests](../src/test/server/podiumHookRoutes.test.ts) passed for local access, secret checks and body limits. [Session controls](../src/test/server/podiumControlRoutes.test.ts) and [preview tests](../src/test/server/sessionPreview.test.ts) passed for owner and workspace boundaries. Over local HTTPS, Chrome opened Markdown and source lines, kept a draft across folder selection and showed a High risk label for each agent. Dismissing the menu kept the starting mode and sent no creation request.
- [x] **Diagnostics review.** Normal Agent Maestro Output excluded synthetic prompts and replies. The tested Output and diagnostic files contained no test keys or cookie headers. **Error files can still contain prompt text at the default log level.** Review [diagnostic handling](llm-compatibility.md#diagnostic-logs) before sharing any file.

<details>
<summary>December 18 tunnel observations, local HTTPS checks and logging evidence</summary>

**Tunnel observations.** The first sign-in after rotation stayed on “Signing in…” for about 30 seconds. The host recorded no completed login request during that wait. Refresh and retry succeeded. Two further rotations on a fresh host succeeded on the first attempt. The cause remains unknown.

On the fresh host, AM received the forwarded HTTPS host, a loopback Origin and `Sec-Fetch-Site: same-origin`. Its three sign-in responses and one logout response set `HttpOnly`, `SameSite=Strict` and `Secure`. Logout also set `Max-Age=0`. The host recorded only the cookie attributes. The packaged extension and Podium bundles matched the VSIX byte for byte.

**Local HTTPS.** On macOS arm64, a disposable VS Code Insiders 1.152.0 profile loaded the preview bundle and used temporary keys. Playwright CLI 0.1.26 drove Chrome 159.0.8154.59. Direct HTTP and a loopback HTTPS forwarder exercised no keys, LLM only, Admin only and both keys. The forwarder terminated TLS locally. GitHub and the VS Code forwarding service were outside this test.

| Check       | Result                                                                                                                                                                                                                                                                                                         |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Access      | 68 of 68 checks matched the expected response for health, the Podium shell, login status, session access and model lists. With only Admin configured, direct local inference remained keyless.                                                                                                                 |
| Generation  | 64 of 64 cases passed across OpenAI Chat, Responses, Anthropic Messages and Gemini. The extension handled the HTTP requests. A local VS Code model fixture supplied the responses.                                                                                                                             |
| Sign-in     | The forwarded browser showed setup without Admin. Login, refresh and logout passed. The HTTPS cookie had `HttpOnly`, `SameSite=Strict` and `Secure`. Adding an LLM key kept the login. Admin rotation returned the page to sign-in without a manual reload. Login with the replacement key succeeded.          |
| Diagnostics | Simulated provider failures at Info and Debug created workspace `*-debug.log` files. OpenAI Chat, Responses and Gemini retained the test prompt in `requestBody`. Anthropic redacted the tested message text. All four removed it from `lmChatMessages`. Debug Output also included request and reply content. |

</details>

### 4. Operating systems and browsers

- [x] **Mobile browser and installed app.** The owner accepted phone use on December 18 based on regular remote use. Device, OS, browser and exact build were not recorded. Recheck keyboards, safe areas, background recovery and network changes if those paths change.
- [x] **Home Screen Web Push.** The owner accepted basic push delivery on December 18 after occasional use. Individual device versions and [lock-screen, permission and tap-routing results](podium/notifications.md#verification) were not recorded.
- [x] **Chrome on macOS.** The [December 18 regression](#chrome-regression) covered the packaged Podium UI, four CLI clients, touch emulation, reconnection, updates and notifications.
- [ ] **Desktop browsers.** Repeat the browser smoke in Safari and Firefox. The earlier Firefox runner stopped at `Could not find profile folder` before loading Podium.
- [ ] **Native clients.** macOS discovery passed for all four agents. Repeat on Windows and Linux. On Windows cover `.cmd` and `.exe` launchers, quoting, spaces, drive and UNC paths, WSL watch-only fallback and process tree cleanup.
- [x] **December 15 browser smoke.** Chrome 159 and Playwright WebKit 27.2 on macOS passed at 1280 × 800, 390 × 844, 320 × 568 and 844 × 390. Coverage included latest five turns, narrow-screen Back, Environment Doctor, empty states and horizontal overflow after height changes.
- [x] **December 17–18 design and review.** The Impeccable review and manual revisions covered [mobile handoff](../PRODUCT.md), [typography](../DESIGN.md), Activity, approvals and draft recovery (`97413f0`). The picker and typography review closed in two rounds (`5fdc330`, `6236a15`). Browser checks at 390 and 1110 px used synthetic sessions, a delayed folder lookup, Back, Escape and keyboard focus. The next two-round review covered update checks, quiet Codex turns and transcript formatting (`afcf008`). Both closed with no outstanding critical or important findings.

### 5. v2 upgrade and model proxy

- [ ] **Marketplace listing.** The packaged description still leads with “AI playground” and omits Podium. The ten categories match v2, including Debuggers, Education and Testing. Decide which describe v3 and review the description alongside the [README](../README.md) and [homepage](#v3-launch-materials). Check both store previews and imagery.
- [ ] **Release PR.** The [release procedure](../.claude/commands/release.md) starts from `main`. Confirm it includes the reviewed v3 work before generating version files. Review migration notes, history and CI on the actual release branch using [release preparation](#release-preparation).
- [ ] **Live proxy regression.** With approval for [live calls](testing.md#pre-release-live-cli-regression), finish web search and the image format and size matrix. Verify Grok editing in an explicitly authorized workspace if claiming write support. The earlier run used a small public fixture and did not compare live v2 traffic.

<details>
<summary>Upgrade, listing and proxy evidence</summary>

- [x] **Legacy settings.** The December 15 VS Code 1.151.0 profile contained all four retired settings and the old MCP port variable. That build exposed 18 commands. The five retired commands were absent, the legacy port stayed free and `/health`, `/podium` and `/openapi.json` returned 200. The extension log showed no migration error. See [cleanup instructions](../README.md#migrating-from-roo-cline-or-mcp-task-orchestration).
- [x] **Current manifest.** The December 18 VSIX declares 22 commands and still excludes all five retired commands. The icon is present, VS Code stays at `^1.142.0` and five keywords cover Podium, coding agents, remote approvals, Copilot CLI and Antigravity. Multiple endpoints remain [experimental and opt-in](../README.md#connect-another-machine).
- [x] **Release history.** Merge `20a3009` brought in `v2.18.1` and removed two already released Gemini changesets. A December 15 disposable rehearsal preserved older history.
- [x] **Live proxy smoke.** The December 15 [proxy run](../.agents/skills/proxy-e2e/SKILL.md) used VS Code Insiders 1.151.0 on port `33333` with 30 models. Each client received a separate copy of `arraysFind.ts` and its test from VS Code `a5250de`. All five completed a tool round trip and reported cache reuse. AM logged zero warnings or errors during the listed runs.

| Client              | Model and API                  | Seconds | Completed streams | Cache reads in order | Tool result            |
| ------------------- | ------------------------------ | ------: | ----------------: | -------------------- | ---------------------- |
| Codex 0.172.0       | `gpt-5.6-sol` · Responses      |     7.3 |                 3 | 0, 10058, 12923      | Read and edit (+1/−4)  |
| Claude Code 2.1.322 | `claude-sonnet-5.5` · Messages |     5.1 |                 3 | 0, 1510, 6458        | Read and edit (+1/−4)  |
| Antigravity 1.5.31  | `gemini-4-hydrogen` · Gemini   |    10.1 |                 3 | 0, 9615, 12407       | Read and edit (+1/−4)  |
| Gemini CLI 0.68.0   | `gemini-4-hydrogen` · Gemini   |     9.1 |                 2 | 0, 7906              | Two reads in plan mode |
| Grok Build 1.0.77   | `grok-4.7` · Chat Completions  |     5.3 |                 3 | 1408, 1408, 4480     | Two reads              |

Timings start after model consent. Gemini needed process-scoped trust for the fixture. Grok declined an edit despite exit code 0. The table counts its separate read-only run and excludes a later disconnected request.

- [x] **Image smoke.** The December 15 run of [test-vision.ts](../scripts/test-vision.ts) sent the extension icon through Chat Completions, Responses, Anthropic Messages and an Anthropic tool result. All four identified the wand and sparkles.

</details>

### 6. External idle replies

- [x] **Codex CLI, December 18.** Chrome at 390 × 844 sent one `externalReply` through the local host and one through an authenticated peer. Each returned a `submitted` receipt. Both original interactive terminals recorded exactly one user message and one assistant reply in the selected thread. The separate attached-daemon test also reached its original terminal.
- [ ] **Remaining [external reply checks](../.agents/skills/podium-e2e/SKILL.md#idle-replies-to-an-external-session).** Repeat on Codex Desktop and Copilot CLI and Desktop. Verify single same-thread pickup, original ownership and no replay on reconnect. For a quiet Codex turn, check that Retry only rechecks and sending stays locked until completion. Verify locked Claude Code and Antigravity sessions retain their documented watch and approval behavior.
- [x] **Automated regression.** The December 18 suite covered receipts, replacement probes, delayed completions, interrupted logs, quiet turns, connector installation and removal. [Earlier client trials](podium/drivers.md#evidence-and-limits) document real pickups separately. Distinguish a submission receipt from actual pickup in the original client.

## Release preparation

1. Fetch `origin/main` before every rehearsal and release PR. Merge any missing commits into the release branch and confirm `git merge-base --is-ancestor origin/main HEAD` succeeds. On December 18, `origin/v3` matched `afcf008` and included `origin/main` at `d545a78`.
2. The `pnpm changeset status --since=origin/main` plan for `afcf008` targets `3.0.0` with 94 changesets. Including the local idle fix in a temporary index gives 95 changesets (2 major, 19 minor, 74 patch). Lead with the [removed task APIs and MCP server](../README.md#migrating-from-roo-cline-or-mcp-task-orchestration) and [authentication changes](../README.md#access-and-authentication). Review four older phase labels and the duplicate list prefix produced when the [formatter](../.changeset/changelog.js) processes `podium-dark-mode-toggle.md`.
3. When a release is authorized, generate and review the version files in the dedicated release PR. Confirm `3.0.0 → 2.18.1 → 2.18.0`, prior history, [Gated Build](../.github/workflows/gated-build.yml) and affected checks. Review the final stable VSIX and rerun the web tests separately from the PR workflow.
4. Keep publication separate. The [publish workflow](../.github/workflows/publish.yml) publishes to both stores on manual dispatch or a `v*` tag push. Pushing a matching tag also creates a GitHub release. [Website deployment](../.github/workflows/deploy-website.yml) is a separate manual action.

## Chrome regression

December 18, 2026 · macOS arm64 · Playwright CLI 0.1.26 · headless Google Chrome 159.0.8154.59 · VS Code 1.152.0-insider · preview `3.0.0-afcf008` · Podium `4499c49c`.

The isolated extension host loaded the unpacked preview and found no Copilot models. The four real CLIs received scripted responses from local OpenAI, Anthropic and Gemini fixtures. Synthetic histories supplied long conversations, files and diagrams. This run did not exercise paid providers, a real private tunnel or an OS notification service.

| Area                    | Observed result                                                                                                                                                                                                                                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Native clients          | Codex 0.172.0, Claude Code 2.1.322, Copilot CLI 1.0.127-0 and Antigravity 1.6.1 each appeared in Podium, created a chat, accepted a follow-up, stopped, continued and forked. Codex rename and effort changes persisted.                                                                                           |
| Session list and drafts | Activity, All, By project, agent filters, search, cross-tab pin sync and workspace browsing worked. Switching sessions kept drafts. A server restart disabled Send, then restored the live conversation and draft.                                                                                                 |
| Decisions               | Claude questions required an explicit choice. Allow once wrote the test file and Decline left it absent. The external Claude hook started with Away off, forwarded a request when on and was removed afterwards. Copilot connector install, repair and removal passed.                                             |
| Reading                 | Loaded 19 turns in groups of 5, 10 and 4. Checked work-log input, output and exit status, copy without browser metadata, diff counts, Mermaid source and zoom, and Markdown, source, HTML and image previews.                                                                                                      |
| Layout and input        | Checked widths of 320, 390, 768, 844 and 1280 px with long code and diagrams. Approval buttons stayed on one line at 320 × 568, 390 × 844 and 844 × 390. Touch Enter inserted a newline. Desktop Enter submitted once. Simulated IME confirmation sent nothing. Back and Forward preserved drafts.                 |
| Updates                 | With a simulated host response, an inconclusive list-refresh check retried once after 5.02 seconds. A different build showed Update. Cancel kept a draft. Explicit reload kept the session link.                                                                                                                   |
| Remote host             | The optional peer controls were hidden by default. After pairing, the remote workspace picker, New Chat, rename, fork, Doctor and reply worked. Taking the peer offline showed a warning while local history stayed usable. Removing it cleared the peer UI.                                                       |
| Notifications           | Chrome activated the service worker at `/podium`. Simulated taps opened the session or list. With zero browser clients on the test peer, a local receiver decrypted a test push. A 410 response removed the subscription and released the responder. All 22 served web files matched the preview and cache policy. |

The untrusted Claude workspace returned 403 and kept the draft. The same test folder returned 201 after trust was granted in the disposable profile. A simulated 409 kept the reply for one explicit retry. Browser network errors matched these cases and the deliberate server restarts. No unexpected page exception was observed. Native Desktop clients, per-agent approval and lock variants, and real device gestures remain outside this Chrome result.

## Test observations

- **Claude parallel approvals.** The [test](../src/test/agents/claudeDriverHook.test.ts#L1380-L1398) assumes the second displayed card resolves the second call. A temporary probe observed this in 20 ordinary runs. When the first discovery was deliberately delayed, the second card resolved the first call in all three runs. The remaining card stayed pending as expected. This can explain a timeout, though the original failure was not instrumented. A test fix should track which request resolved while keeping both requests in flight.
- **Reproduction.** The December 18 run used a physical macOS temporary directory, `pnpm build-tests` and `pnpm exec vscode-test --code-version 1.151.0 --skip-extension-dependencies --timeout 10000`. Earlier checks reproduced path alias failures on unchanged code when `/var` and `/private/var` identified the same directory.

## P1 — Recommended before release

- [ ] **Recovery.** Repeat lock, truncation and crash recovery for Claude Code, Copilot and Antigravity. The earlier tailer recovered from malformed JSONL. After a managed Codex child exited mid-turn a follow-up started a new child and returned to idle.
- [ ] **Onboarding.** Exercise the VS Code **Configure** commands in a disposable profile. The earlier empty-home check showed Doctor guidance and disabled New Chat. Adding only Codex and choosing Re-check enabled a new session (HTTP 201) with a read-only fixture reply.

<details>
<summary>December 15 scale, port and caching evidence</summary>

- [x] **Long sessions and scale.** Chrome 159 rendered 240 distinct sessions across four agents after 50 initial rows and 190 SSE additions. A synthetic 120-turn transcript contained 1,200 events. The newest five turns appeared in 134 ms at 1280 × 800 and 145 ms at 390 × 844. Loading all 12 older pages took 1,068 and 836 ms respectively. The test opened a 1 MiB tool result and a 500-line diff, then collapsed them before scrolling. Both runs recorded 60 animation frames/s, 17 ms p95 frame intervals and 6.2 → 12.2 MiB JavaScript heap after GC. These local samples apply to this fixture and host.
- [x] **Default port handoff.** A default-address fixture representing another AM window triggered monitoring and automatic takeover after one 60-second interval.
- [x] **Explicit loopback handoff on macOS.** Two `ProxyServer` instances shared one `127.0.0.1` address and port in a local harness. Before the fix the second instance failed with `EADDRINUSE`. With the configured address used for both checks and binding, it kept waiting through the first 60-second check. After the first instance stopped, the second took over at the next check, served `/health` and released the port on shutdown.
- [x] **Caching and reload.** All 19 web files matched the build byte for byte. The 10 hashed assets returned `public, max-age=31536000, immutable`. The remaining files and `/podium` returned `no-cache`. Endpoint, notification, remote approval and Mermaid code load on demand. Doctor ships with the initial page. A two-build browser test with an active service worker retained the loaded page on resume, then **Reload Podium** picked up the new build at the same URL.

</details>

## V3 launch materials

- [x] **Homepage and first-run copy.** The [homepage](../website/src/components/landing/Hero.tsx) pairs “Your coding agents, in concert.” with VS Code configuration and a Podium login-test approval. The README describes model choice and remote sessions.
- [x] **Website verification.** On December 18 the production build, both TypeScript projects, all four tests and ESLint on the changed TypeScript files passed. Full-site lint reports seven warnings and two existing empty-interface errors in [command.tsx](../website/src/components/ui/command.tsx#L23) and [textarea.tsx](../website/src/components/ui/textarea.tsx#L4). Both files match `origin/main`.
- [ ] **Release copy.** Align Marketplace, Open VSX and GitHub notes with the final product description and the two upgrade changes. Retain the current homepage until device testing informs further layout changes.
- [ ] **Screenshots and capture.** Show the same synthetic conversation on desktop and phone in the real Podium UI. Include multiple agents, approvals, steps, file changes, diffs and diagrams. Label any multi-endpoint example as experimental.
- [ ] **Demo GIF.** Plan a short sequence with a phone notification, approval, file review and follow-up. The [current recording](../website/src/components/landing/Demo.tsx) covers Claude Code setup. Schedule new media after maintainer confirmation.
