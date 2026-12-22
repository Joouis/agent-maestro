# Agent Maestro v3 Pre-Release Checklist

> **Historical snapshot · December 19, 2026.** All 49 checks passed for the v3 launch. [v3.0.0](https://github.com/Joouis/agent-maestro/releases/tag/v3.0.0) has since shipped. For a new candidate, follow the [release procedure](../.claude/commands/release.md) and [testing guide](testing.md).

| Area                                                | Completed |
| --------------------------------------------------- | --------: |
| [P0 — Required](#p0--required-before-release)       |   35 / 35 |
| [P1 — Recommended](#p1--recommended-before-release) |     6 / 6 |
| [Launch materials](#v3-launch-materials)            |     8 / 8 |

The [performance comparison](#7-performance-and-optimization) closed P0. The December 19 local package included the cleanup on top of `e4e3cfb` (Podium build `2ee70103`). Its manifest still declared `2.18.1` pending the release PR. The preview draft last checked on December 19 contained `3.0.0-afcf008` (Podium build `4499c49c`). No release PR or `v3.0.0` tag existed at that check.

The totals include checked items in the expandable evidence sections. The results span several builds. The owner confirmed everyday phone use and basic push delivery. The [Chrome regression](#chrome-regression), [remote access](#3-remote-access-and-permissions), [client lifecycle](#2-idle-resources-and-shutdown), [platform checks](#4-operating-systems-and-browsers), [external replies](#6-external-idle-replies) and [live proxy regression](#5-v2-upgrade-and-model-proxy) each identify the scope tested. The latest [P1 checks](#p1--recommended-before-release) used `e4e3cfb`.

The [release preparation notes](#release-preparation) document the remaining work at sign-off. See [release PR #323](https://github.com/Joouis/agent-maestro/pull/323) for the final version change and validation.

## P0 — Required before release

### 1. Build and packaging

- [x] **Production build.** A clean Git archive of `afcf008` on macOS arm64 with Node 26.13.1 and pnpm 11.28.11 passed `pnpm install --offline --frozen-lockfile`, `pnpm build:prod`, type checks and extension lint. `pnpm test:web` passed 415 tests in 29 files.
- [x] **Extension tests.** VS Code 1.151.0 passed all 1,203 preview tests and all 1,205 tests with the local idle configuration fix. An earlier run timed out on [parallel Claude approvals](../src/test/agents/claudeDriverHook.test.ts#L1336) and passed on retry. See [test observations](#test-observations).
- [x] **Preview package.** The local VSIX matched the SHA-256 digest on GitHub. ZIP integrity, manifest version, pre-release flag and all eight local entry-page references passed. The archive contains 33 files, including 22 Podium files, three bundled fonts, the font and QR licenses and the Copilot connector. No source maps, tests or build metadata shipped. Only `onStartupFinished` activates the extension.
- [x] **Preview upgrade.** VS Code 1.151.0 installed `3.0.0-6236a15` followed by `3.0.0-afcf008` in a disposable profile. With the Chrome tab open, switching between development hosts running those installed bundles triggered the Doctor arrow on reconnect. Cancelling Update preserved the draft. After clearing the test draft, explicit Update moved Podium from `7ca01100` to `4499c49c`, kept the selected conversation and cleared the arrow.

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
- [x] **Desktop browsers.** On December 18, Safari 27.3 and Playwright Firefox 162.0 passed on macOS 27.3 arm64 at `972d468`. All 23 files in the production build's `dist/` matched the [local VSIX](#2-idle-resources-and-shutdown). Both browsers showed empty states, opened Environment Doctor, loaded the latest five of eight synthetic turns, expanded earlier history and previewed a workspace file. Both received a ninth turn without reload and synchronized a pin and unpin. Narrow-screen Back and reopening worked. Neither browser showed page-level horizontal overflow at 1280 × 800, 390 × 844, 390 × 520, 320 × 568 or 844 × 390.
- [x] **Linux clients.** On December 18, VS Code 1.151.0 in a Debian 12 ARM64 container discovered Codex 0.172.0, Claude Code 2.1.322, Copilot CLI 1.0.126-2 and Antigravity 1.6.1. The [local VSIX](#2-idle-resources-and-shutdown) matched the production files at `972d468`. All four clients created sessions and continued them after a host restart.
- [x] **Windows clients.** On December 18, [all five checks](https://github.com/Joouis/agent-maestro/actions/runs/50441592557/job/155638922979) passed on Windows Server 2025 x64 with VS Code 1.151.0. The [test branch](https://github.com/Joouis/agent-maestro/pull/321) at `da36a72` used the production code from `972d468`. Podium identified Codex 0.172.0, Claude Code 2.1.322, Copilot CLI 1.0.126-2 and Antigravity 1.6.1 and listed one synthetic session per client. All four drivers offered watch-only access for a WSL path. The runner had [no mounted WSL distribution](#test-observations).
- [x] **December 15 browser smoke.** Chrome 159 and Playwright WebKit 27.2 on macOS passed at 1280 × 800, 390 × 844, 320 × 568 and 844 × 390. Coverage included latest five turns, narrow-screen Back, Environment Doctor, empty states and horizontal overflow after height changes.
- [x] **December 17–18 design and review.** The Impeccable review and manual revisions covered [mobile handoff](../PRODUCT.md), [typography](../DESIGN.md), Activity, approvals and draft recovery (`97413f0`). The picker and typography review closed in two rounds (`5fdc330`, `6236a15`). Browser checks at 390 and 1110 px used synthetic sessions, a delayed folder lookup, Back, Escape and keyboard focus. The next two-round review covered update checks, quiet Codex turns and transcript formatting (`afcf008`). Both closed with no outstanding critical or important findings.

### 5. v2 upgrade and model proxy

- [x] **Marketplace listing.** On December 18, both local package previews showed the model proxy and Podium, with AI and Chat as the only categories. The [launch materials](#v3-launch-materials) include the new walkthrough and upgrade copy. The earlier preview VSIX and live listings still have their previous descriptions.
- [x] **Live proxy regression.** On December 18, all five clients completed a [live tool round trip](testing.md#pre-release-live-cli-regression) at `972d468`. Hosted and standalone search worked, all 32 image cases passed, and Grok edited a disposable copy with an explicit file permission. The run used VS Code Insiders on macOS arm64. Repeat affected checks on the release commit.

<details>
<summary>December 18 live search, image and client results</summary>

VS Code Insiders 1.152.0 with bundled Copilot 0.80.2026121603 ran the production build (manifest 2.18.1) in an empty development window on `127.0.0.1:33333`. The [GPT cache setting](copilot-gpt-prompt-cache.md) was implicit. Health returned 200 and the OpenAI model list exposed 29 Copilot models. Two unauthenticated discovery probes returned 401 on the Admin routes. Those accounted for both AM warnings. AM logged no errors.

- **Search.** GPT-5.6 Sol returned a completed `web_search_call` and a URL citation through Responses. Claude Sonnet 5.5 returned a Sources section through Messages. Each used one anonymous Exa search. Codex CLI 0.172.0 also completed a standalone search through `/alpha/search`. In a direct API check, reusing a reference under a new request ID returned `unknown_reference`. Keeping the same ID let search, open and literal find succeed. The cached find made zero provider calls.
- **Images.** [The vision script](../scripts/test-vision.ts) exercised Chat Completions and Responses with GPT-5.6 Sol, plus Claude Sonnet 5.5 with a user image and an image in a tool result. All 32 responses had text and a normal finish. Each route recognized the icon in PNG, JPEG and GIF at 512 × 512 and 1024 × 1024. The 1 × 1 and 1024 × 935 WebP fixtures produced descriptions of a uniform pixel and a puzzle globe with multilingual characters.
- **File changes.** Each client read `arraysFind.ts` and its test from a separate copy of VS Code `a5250de70fc`. The four editors simplified the same two conditional returns. For each edit, 420 comparisons against the original matched both return values and predicate calls. Gemini CLI stayed in plan mode. The source checkout remained clean.

| Client              | Model and API                  | Seconds | Completed streams | Cache reads in completion order | Tool result           |
| ------------------- | ------------------------------ | ------: | ----------------: | ------------------------------- | --------------------- |
| Codex 0.172.0       | `gpt-5.6-sol` · Responses      |     5.2 |                 3 | 0, 10087, 12950                 | Read and edit (+2/−8) |
| Claude Code 2.1.322 | `claude-sonnet-5.5` · Messages |     7.0 |                 3 | 0, 1579, 6511                   | Read and edit (+2/−8) |
| Antigravity 1.6.1   | `gemini-4-hydrogen` · Gemini   |    12.7 |                 3 | 0, 11667, 13439                 | Read and edit (+2/−8) |
| Gemini CLI 0.68.0   | `gemini-4-hydrogen` · Gemini   |    11.0 |                 2 | 0, 8381                         | Two reads             |
| Grok Build 1.0.77   | `grok-4.7` · Chat Completions  |     6.9 |                 4 | 1664, 1408, 4224, 7296          | Read and edit (+2/−8) |

**Grok permissions and disconnect.** The first headless run with `acceptEdits` exited 0 despite cancelling `search_replace`. The table records a fresh run limited to `read_file` and `search_replace` with an `Edit` rule for the fixture file. The CLI reported three model rounds. AM also served an auxiliary request that resolved from `grok-4.6` to `grok-4.7`. A second successful edit through a loopback observer confirmed four HTTP 200 streams ending in `[DONE]` with no malformed frames. After the final answer, the client opened a fifth request with no tools and disconnected after HTTP 200. Both successful runs showed this disconnect. The table excludes that incomplete stream.

</details>

<details>
<summary>Upgrade, listing and proxy evidence</summary>

- [x] **Legacy settings.** The December 15 VS Code 1.151.0 profile contained all four retired settings and the old MCP port variable. That build exposed 18 commands. The five retired commands were absent, the legacy port stayed free and `/health`, `/podium` and `/openapi.json` returned 200. The extension log showed no migration error. See [cleanup instructions](../README.md#migrating-from-roo-cline-or-mcp-task-orchestration).
- [x] **Preview manifest.** The December 18 VSIX declares 22 commands and still excludes all five retired commands. The icon is present, VS Code stays at `^1.142.0` and five keywords cover Podium, coding agents, remote approvals, Copilot CLI and Antigravity. Multiple endpoints remain [experimental and opt-in](../README.md#connect-another-machine).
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
- [x] **Codex Desktop and Copilot CLI and Desktop.** On December 18, Chrome 159.0.8154.59 at 390 × 844 passed the [external reply checks](../.agents/skills/podium-e2e/SKILL.md#idle-replies-to-an-external-session) at `972d468` on macOS arm64. Each client received one local reply and one through an Admin-authenticated peer. All six sends returned HTTP 200 with a `submitted` receipt. Each original client recorded exactly one matching user message and one assistant reply per send, kept the same writer and became ready again. Podium showed the replies without a refresh. Reloading produced no second POST or duplicate turn.
- [x] **Quiet Codex CLI 0.172.0.** After more than two minutes without a rollout update, Podium reported the unfinished turn. Retry issued one detail GET and no POST. The input stayed blank and disabled. After the local model fixture finished the turn, Podium displayed the reply once and enabled the composer automatically.
- [x] **Locked sessions.** Claude Code 2.1.322 and Antigravity 1.6.1 streamed follow-ups from their original terminals while Podium kept free-text replies disabled. Claude passed through a request with Away Mode off. With it on, Allow once created the expected test file and Decline left the file absent. Answering in the original client dismissed the card in 0.29 seconds without a browser POST. Antigravity kept its permission prompt in the terminal. Cancelling there left the file absent.
- [x] **Automated regression.** The December 18 suite covered receipts, replacement probes, delayed completions, interrupted logs, quiet turns, connector installation and removal. [Earlier client trials](podium/drivers.md#evidence-and-limits) document real pickups separately. Distinguish a submission receipt from actual pickup in the original client.

<details>
<summary>December 18 external client setup and cleanup</summary>

VS Code Insiders 1.152.0 ran the production build on loopback. Copilot CLI 1.0.129-5 used separate interactive terminals for local and paired sessions. The CLI tests used scripted model responses. Codex Desktop (embedded client 0.179.0-alpha.5.1) and GitHub Copilot Desktop 1.8.0 used live models in dedicated conversations. Private instances of the [peer harness](../scripts/podium-peer-harness.cjs) restricted Desktop discovery to the selected test IDs. Each Desktop conversation received both replies.

Environment Doctor installed and repaired the connector in an isolated CLI home. The local configuration changed on repair and retained mode `0600`. Copilot Desktop used the signed-in profile and its existing extension approval policy. After uninstall, Doctor reported zero connections and the still-open Desktop session offered no reply. Both Desktop conversations were archived. The temporary connectors, Claude hook and endpoint registrations were removed.

</details>

### 7. Performance and optimization

- [x] **December 19 comparison.** The final local VSIX is 1,271,208 bytes, down 61,279 bytes (4.6%) from `e4e3cfb`. The extension entry is 1,275,606 bytes, down 17.4%. The initial Zod change and the subsequent packaging cleanup are measured separately below.

**Final package.** The [Mermaid loader](../web/src/utils/mermaidLoader.ts) now caches only the SVG renderer. Named imports let the extension use three manifest fields without embedding the entire manifest. Together they saved 22,435 VSIX bytes. Updating the README image paths added three compressed bytes. The two local store packagers produced 34 matching files, including identical fonts. The final entry SHA-256 starts with `0ab4b94b82b7`.

Chrome loaded 376,592 encoded bytes of Podium assets before opening the first conversation. The first diagram added 463,852 JS bytes, down from 483,962. All six example diagrams produced identical SVGs in both themes. The final build passed type checks, lint, 1,207 extension tests and 417 web tests. All 23 Podium web files matched the packaged bytes over HTTP, including the install icons and service worker. Podium Setup reuses the three hashed fonts through `setup-fonts.css` and generates its QR code locally. Website and store screenshots stay out of the VSIX.

**Renderer decision.** V3 keeps `beautiful-mermaid`. In a separate 42-case comparison, three inputs that rendered in the current build fell back to source in the Pele prototype. One input worked only in Pele. The [P3 follow-up](podium/roadmap.md#exploring) covers compatibility and first use on slow connections after v3.

**Startup benchmark.** The following timings compare the original builds with the [Zod optimization](../esbuild.js) alone. Both v3 builds reached `/health` in about 68 ms from module load. End-to-end startup showed no clear improvement. The later cleanup was checked for size and behavior only.

| Production build                           |   v2.18.1 | v3 `e4e3cfb` | v3 with Zod filter |
| ------------------------------------------ | --------: | -----------: | -----------------: |
| VSIX, bytes                                |   780,195 |    1,332,487 |          1,293,640 |
| Unpacked, bytes                            | 2,670,636 |    4,312,009 |          4,050,654 |
| `dist/extension.cjs`, bytes                | 2,591,942 |    1,545,110 |          1,283,755 |
| Entry compressed in VSIX, bytes            |   747,052 |      403,251 |            364,404 |
| Podium compressed in VSIX, bytes           |         — |      891,474 |            891,474 |
| Module load, ms                            |     68.33 |        36.69 |              33.85 |
| From load start to valid `/health`, ms     |     96.40 |        67.65 |              67.79 |
| From load start through `/api/v1/info`, ms |     99.06 |        71.28 |              71.40 |

Times are medians from 12 fresh VS Code profiles per build. In the Zod-only benchmark, the extension entry is 50.5% smaller than v2.18.1. Its VSIX is 65.8% larger because it now includes Podium, its fonts and offline diagram rendering. The browser loads Mermaid on demand.

<details>
<summary>Build inputs, acceptance criteria and behavior checks</summary>

The comparison used clean Git archives of `v2.18.1` (`d545a78`) and `e4e3cfb`. The third build adds only the Zod locale filter in `esbuild.js` to `e4e3cfb`. All three source manifests still declare `2.18.1`. All builds ran on an M4 Pro on AC power with macOS 27.3, pnpm 11.28.11, Node 26.13.1 and each revision’s frozen lockfile. The same `@vscode/vsce` 4.1.1 packaged each production build with `--no-dependencies`. The entry SHA-256 prefixes in table order were `691036b9aa47`, `4c5a9e367ea6` and `c931c8356ce0`. Recheck the stable package after versioning.

For this comparison, a v3 optimization qualified if it saved at least 10% and 100,000 raw bytes in a production asset or cut a repeatable critical path by more than 10% and 50 ms. Disqualifiers included behavior changes, new idle agent work, package growth or a confirmed slowdown over both 10% and 5 ms for a host phase (50 ms for a page). Use v2 as historical context. It includes the old MCP server, activates earlier and has no Podium.

Enabling esbuild metadata reproduced the shipped JS byte for byte. OpenAPI retains the Zod namespace, pulling 63 locale modules into v3. Agent Maestro uses English only for Zod validation. Keeping just English reduced the locale contribution from 263,831 to 2,717 bytes. Recheck the registry path and English-only assumption when upgrading Zod 4.6.7 or adding translated errors. The [package allowlist](../.vscodeignore) still excludes build artifacts. The Google SDK stays out of the runtime bundle.

The Zod-only build passed type checks, lint, 1,207 extension tests and 417 web tests. Rebuilding it reproduced all 34 packaged files. Only the extension entry changed from `e4e3cfb`. Both v3 packages excluded source maps and build metadata. OpenAPI matched across 55 paths and 50 schemas. Four proxy probes returned the same responses, including a Gemini model lookup that returned 404. Three invalid Podium requests returned identical HTTP 400 responses with English messages.

</details>

<details>
<summary>VS Code startup, first requests and idle resources</summary>

VS Code 1.151.1 (Node 24.22.3) started 54 times with isolated homes, an empty window and loopback ports. Each unpacked VSIX used the same external timing wrapper around the original bundle. The host logs showed natural activation via `onLanguage` for v2 and `onStartupFinished` for v3. Each of the six build orders ran twice with new profiles, then once more in new processes reusing the first six profiles per build. OS caches stayed intact. Pilot runs were separate.

| Median time, ms                                              | v2.18.1 | v3 `e4e3cfb` | v3 with Zod filter |
| ------------------------------------------------------------ | ------: | -----------: | -----------------: |
| Fresh profile, `activate()` alone                            |   10.18 |        12.24 |              14.22 |
| Load start to activation complete, including host scheduling |   84.73 |        54.41 |              54.33 |
| First `/openapi.json` request                                |   14.57 |        15.29 |              15.93 |
| Load through `/api/v1/info` plus first OpenAPI request       |  113.34 |        86.50 |              88.06 |
| Reused profile, load start to `/health`                      |   97.25 |        62.72 |              63.05 |
| VS Code launch to `/health`, fresh profile                   |   1,455 |        1,506 |              1,493 |
| VS Code launch to `/health`, reused profile                  |     994 |          968 |              1,011 |

Fresh-profile v3 readiness had interquartile ranges of 62.53–69.01 and 64.02–68.90 ms. Paired changes are medians of the within-block differences (optimized minus baseline). Paired 95% bootstrap intervals use 6,000 resamples with seed 2181. Module loading improved by 2.64 ms (1.91–3.66), while `activate()` took 2.08 ms longer (0.20–3.17). The paired change through `/health` was +1.42 ms (−2.14 to +3.37). With reused profiles, the full editor launch took 43 ms longer (14–74) across six pairs, about 4.5%. The interval starting at module load changed by −1.28 ms (−2.44 to +3.78). Editor launch includes work before the extension loads.

Each build also ran once for 60.5 seconds with Podium closed. No extension-attributed watcher creation, child launches or agent history directory scans were observed. Whole-host CPU time was 470 / 336 / 331 ms and final RSS was 193 / 182 / 179 MiB in table order. These single samples include other host work. Every timed run deactivated and released its ports. Separately, 12 fresh Node 26 processes per build with a stub VS Code API measured 17.81 / 8.82 / 8.70 MiB of retained heap after loading the module and running GC, before activation.

</details>

<details>
<summary>Podium first use and browser cache</summary>

Chrome 159 on loopback opened the unmodified v3 packages with 12 synthetic Claude sessions of five turns each. After one warm-up per host, 12 pairs of clean browser contexts at 1280 × 820 alternated build order. Each context repeated the navigation with the browser cache populated. Both hosts had already listed the fixtures. No phone, remote tunnel or model provider participated in these timings.

| Median time, ms                          | Clean `e4e3cfb` | Clean with Zod filter | Cached `e4e3cfb` | Cached with Zod filter |
| ---------------------------------------- | --------------: | --------------------: | ---------------: | ---------------------: |
| Navigation to usable row and ready fonts |          105.95 |                105.80 |            73.05 |                  72.95 |
| Click to formatted Markdown              |           49.90 |                 49.35 |            50.10 |                  50.05 |
| Click to decoded Mermaid image           |          150.25 |                141.60 |            83.20 |                  83.05 |
| Navigation to diagram                    |          254.60 |                250.00 |           156.40 |                 156.30 |

Each rendering measurement includes two animation frames. Text and diagram rendering overlap. The paired change from navigation to diagram was −13.05 ms (95% interval −18.10 to +3.70) in clean contexts. An earlier pilot took 1,063 ms to show the optimized list. Six additional pairs with a new host and browser each time, without a prior session listing, had list medians of 141 and 132 ms and maxima of 154 and 135 ms. The pilot delay remains unexplained.

Both builds loaded 376,590 encoded body bytes for the initial Podium assets, including 223,699 bytes of JS (755,629 decoded). Browser-reported transfer size fell from 380,190 to 7,253 bytes on the cached visit. Rendering the first diagram added 483,962 encoded JS bytes. API traffic is excluded. The browser recorded no long tasks in the 48 main navigations. One additional baseline run with a fresh host recorded a long task.

</details>

## Release preparation

The [release procedure](../.claude/commands/release.md) starts from `main`. Before generating version files, confirm that `main` includes the reviewed v3 work, the [user guide](user-guide.md) and all README media in [assets/demo](../assets/demo) and [website/public/demo](../website/public/demo). The release PR and publication each require separate approval.

1. Fetch `origin/main` before every rehearsal and release PR. Merge any missing commits into the release branch and confirm `git merge-base --is-ancestor origin/main HEAD` succeeds. On December 19, `origin/v3` matched `e4e3cfb` and included `origin/main` at `d545a78`.
2. The `pnpm changeset status --since=origin/main` plan for `e4e3cfb` targets `3.0.0` with 99 committed changesets (2 major, 19 minor, 78 patch). The Zod and bundle cleanup patches bring the local total to 101. Once the v3 work is on an up-to-date local `main`, run `pnpm changeset status` before versioning. Omit `--since` to include pending changesets already on `origin/main`. Lead with the [removed task APIs and MCP server](../README.md#migrating-from-roo-cline-or-mcp-task-orchestration) and [authentication changes](../README.md#access-and-authentication). Review four older phase labels and the duplicate list prefix produced when the [formatter](../.changeset/changelog.js) processes `podium-dark-mode-toggle.md`.
3. When a release is authorized, generate and review the version files in the dedicated release PR. Confirm `3.0.0 → 2.18.1 → 2.18.0`, prior history, [Gated Build](../.github/workflows/gated-build.yml) and affected checks. Review the final stable VSIX and rerun the web tests separately from the PR workflow.
4. Keep publication separate. The [publish workflow](../.github/workflows/publish.yml) publishes to both stores on manual dispatch or a `v*` tag push. Pushing a matching tag also creates a GitHub release with automatically generated notes. Add the [reviewed introduction](#draft-release-introduction) to that release and verify that the upgrade warning appears above the generated notes. [Website deployment](../.github/workflows/deploy-website.yml) is a separate manual action.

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

- **Linux runtime.** The isolated host ran under Xvfb with external networking disconnected. The test user's login profile added a CLI directory with spaces to `PATH`. The workspace name contained spaces and Chinese characters. All four clients completed a turn against a loopback model fixture and exited after about 60 seconds idle. A fresh host found the same four session IDs and histories, accepted one follow-up in each and released all four children again.
- **Windows launchers.** The native executable took precedence over a batch launcher earlier on the search path. Both preserved spaces, Chinese characters, embedded quotes, an ampersand, a trailing backslash and an empty argument. The working directory check accepted a local drive path with spaces and Chinese characters and rejected UNC and drive-relative paths. Terminating the batch launcher stopped both the wrapper and its child.
- **WSL coverage.** The runner had no available WSL distribution. With a WSL UNC home, all four drivers advertised live watching and disabled creating sessions and sending messages. Reading files from a mounted WSL distribution remains unverified. In a separate Linux test with copies of the histories under a simulated `/mnt/c` path, all four drivers kept history readable, returned `400 unsupported` on send and spawned no managed clients. On macOS, 27 filtered tests and additional checks with placeholder launchers passed.
- **Desktop browser smoke.** A private Safari window opened Podium directly and used a same-origin test frame for exact dimensions. Safari remote automation stayed off. Keyboard activation followed by Escape returned focus to Environment Doctor. A pointer click followed by Escape focused Theme instead. Playwright CLI 0.1.26 started Firefox with a disposable macOS home (`CFFIXED_USER_HOME`) and an explicit profile. Its console reported no errors. Two cancelled pin reads were followed by successful reads and both browsers ended with no pins.
- **Ubuntu CI.** In the [first run](https://github.com/Joouis/agent-maestro/actions/runs/50441592086/attempts/1) on Ubuntu 26.04 with VS Code 1.151.1, the [push concurrency test](../src/test/server/notificationManager.test.ts#L1575) exceeded its two-second timeout. On the [same-commit retry](https://github.com/Joouis/agent-maestro/actions/runs/50441592086/job/155639828100) it took 91 ms and all 1,205 tests passed. A separate macOS run recorded one pass in 165 ms before its test host stalled on exit and was stopped. The cause of the Ubuntu timeout remains unknown.
- **Claude parallel approvals.** The [test](../src/test/agents/claudeDriverHook.test.ts#L1380-L1398) assumes the second displayed card resolves the second call. A temporary probe observed this in 20 ordinary runs. When the first discovery was deliberately delayed, the second card resolved the first call in all three runs. The remaining card stayed pending as expected. This can explain a timeout, though the original failure was not instrumented. A test fix should track which request resolved while keeping both requests in flight.
- **Reproduction.** The December 18 run used a physical macOS temporary directory, `pnpm build-tests` and `pnpm exec vscode-test --code-version 1.151.0 --skip-extension-dependencies --timeout 10000`. Earlier checks reproduced path alias failures on unchanged code when `/var` and `/private/var` identified the same directory.

## P1 — Recommended before release

- [x] **Recovery.** Claude Code, Copilot CLI and Antigravity CLI each recovered from an external writer lock, a truncated transcript and a managed child crash. All nine cases ended with one follow-up and one reply in the original session. Reloading Podium did not replay any messages.
- [x] **Onboarding.** All six client setup commands wrote the expected local endpoints in disposable VS Code profiles. Claude Code and Gemini CLI passed at both user and project scope. The separate Copilot Prompt Cache command handled both an unavailable setting and a test setting declaration.

<details>
<summary>December 19 recovery and onboarding evidence</summary>

The macOS arm64 run used `pnpm build:prod` at `e4e3cfb` (extension bundle SHA-256 prefix `4c5a9e367ea6`). VS Code Insiders 1.152.0 hosted Podium on loopback. Playwright CLI 0.1.26 drove Chrome 159.0.8154.59. Claude Code 2.1.322, Copilot CLI 1.0.129-5 and Antigravity CLI 1.6.1 used temporary homes and scripted local model replies. Each check used a session created for this run.

| Fault               | Observed result for all three clients                                                                                                                                                                                                                            |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| External writer     | Live PID records for Claude and Copilot and an OS file lock for Antigravity blocked writes with `409 session_busy`. Retry kept the composer disabled while locked. After release, Retry enabled sending and the follow-up returned `200`.                        |
| Truncated history   | After the client exited, the last reply was removed from the test transcript. Both the API and the open conversation dropped it. Appending half the record kept it hidden. Restoring the remaining bytes brought it back once, with the original history intact. |
| Managed child crash | The test stopped the managed process during an active request while the fixture held the reply. Podium showed an error. Sending again started a different process in the same session and returned to idle.                                                      |

VS Code 1.151.1 ran the registered Configure commands with scripted picker choices and a test model catalog. The four model pickers also handled an empty catalog without writing client settings. The checks covered cancelling setup, declining an overwrite, updating existing files and checking the generated JSON, TOML and environment files. A separate run used the native Claude Code pickers to select Project Settings, choose a test model and skip the optional classifier. Only the project received the client settings file.

The Antigravity check wrote and removed a temporary shell block and LaunchAgent file. A stub recorded `launchctl` actions to avoid changing the macOS login environment. The Copilot setting was absent in the clean profile. With its boolean declaration supplied by a test extension, the command applied explicit mode, switched back to implicit and cleared a workspace override. These checks covered configuration output. They did not launch Claude Desktop, exercise a real macOS login item or call a paid provider.

</details>

<details>
<summary>December 15 scale, port and caching evidence</summary>

- [x] **Long sessions and scale.** Chrome 159 rendered 240 distinct sessions across four agents after 50 initial rows and 190 SSE additions. A synthetic 120-turn transcript contained 1,200 events. The newest five turns appeared in 134 ms at 1280 × 800 and 145 ms at 390 × 844. Loading all 12 older pages took 1,068 and 836 ms respectively. The test opened a 1 MiB tool result and a 500-line diff, then collapsed them before scrolling. Both runs recorded 60 animation frames/s, 17 ms p95 frame intervals and 6.2 → 12.2 MiB JavaScript heap after GC. These local samples apply to this fixture and host.
- [x] **Default port handoff.** A default-address fixture representing another AM window triggered monitoring and automatic takeover after one 60-second interval.
- [x] **Explicit loopback handoff on macOS.** Two `ProxyServer` instances shared one `127.0.0.1` address and port in a local harness. Before the fix the second instance failed with `EADDRINUSE`. With the configured address used for both checks and binding, it kept waiting through the first 60-second check. After the first instance stopped, the second took over at the next check, served `/health` and released the port on shutdown.
- [x] **Caching and reload.** All 19 web files matched the build byte for byte. The 10 hashed assets returned `public, max-age=31536000, immutable`. The remaining files and `/podium` returned `no-cache`. Endpoint, notification, remote approval and Mermaid code load on demand. Doctor ships with the initial page. A two-build browser test with an active service worker retained the loaded page on resume, then **Reload Podium** picked up the new build at the same URL.

</details>

## V3 launch materials

- [x] **Positioning.** The [product brief](../PRODUCT.md) and [homepage](../website/src/pages/Index.tsx) present two independent paths. Use Copilot models in a coding client or follow sessions from a phone with the current provider. The [README](../README.md) leads to either path and the [user guide](user-guide.md) retains detailed setup, access and troubleshooting instructions.
- [x] **Store copy.** Verified the package description, the AI and Chat categories, 25 keywords, icon and README in local Marketplace and Open VSX packages. Both contain 34 files, including the setup stylesheet. Local desktop and narrow layout previews used the packaged Markdown and local images. Recheck each registry after publication. README images and guide links resolve against GitHub’s default branch. Merge the assets and guide into `main` before publishing. Verify the [interactive demo](https://agent-maestro.joouis.dev/#demo) after deploying the site.
- [x] **Podium Setup.** The unpacked Marketplace VSIX opened the guide in an isolated VS Code 1.151.1 window. The reload help expanded and showed the active port. Both local packages reuse the three Podium fonts. Chromium rendered eight states across four themes and ten viewport sizes. Sample QR codes decoded to the expected link in dark, narrow light and high-contrast layouts. The extension suite passed all 1,207 tests using a physical macOS temporary directory.
- [x] **Demo images.** The [README illustration](../assets/demo/overview.png) pairs the VS Code setup command with a Podium approval. The [desktop and phone overview](../assets/demo/handoff.png), [file preview](../website/public/demo/desktop.png) and [diff and diagram](../assets/demo/review.png) show the production Podium UI with a fictional login fix. The website walkthrough uses [Activity](../website/public/demo/activity.webp), [source](../website/public/demo/inspect.webp), [approval](../website/public/demo/approve.webp) and [reply](../website/public/demo/reply.webp) captures. All sessions belong to one sample host.
- [x] **Demo and sharing.** The [12-second GIF](../website/public/demo/handoff.gif) combines an illustrated notification with four Podium captures. The [social card](../website/public/demo/social.png) is 1200 × 630. The website uses a manual walkthrough so visitors can read at their own pace. The GIF plays only when opened separately.
- [x] **Website verification.** The final cleanup removed 43 unused direct dependencies. The production JS and CSS shrank from 410,947 to 244,170 bytes. On December 19 Chrome produced identical full-page screenshots before and after cleanup at 320, 390, 768, 1024, 1440 and 1920 px. The walkthrough, download links, social preview, client picker, FAQ, deep link and 404 return link passed. Both TypeScript projects, lint and eight tests passed. The three screenshots used only by the README and guides now live in [assets/demo](../assets/demo).

**Earlier website checks.** On December 18 the production build, both TypeScript projects, all seven tests and full website lint passed with seven existing Fast Refresh warnings. Chrome checked the walkthrough, all seven client choices, FAQ and page width at 320, 390, 768, 820, 1024, 1280, 1440 and 1920 px. The first headline line stayed intact through 2560 px. On December 19 all eight site tests passed. Fresh Chrome visits to the README’s `/#demo` link reached the walkthrough at 320, 390, 768 and 1440 px. Deploy the site separately after the v3 release is available.

- [x] **Podium sidebar.** The December 19 review build based on `972d468` passed 417 web tests. Chrome loaded production Podium with sample sessions. The list pencil stayed hidden at 320 and 390 px. On wide touch layouts it stayed invisible and ignored taps until keyboard focus entered the row. Tab reached the pencil at 768 and 1024 px under touch emulation. Mouse hover and keyboard access worked at 1200 px. After resizing from 1200 to 650 px during a rename, saving returned focus to the row. Each save issued one request to a simulated endpoint. Running rows retained an accessible label. The spinner stayed still with reduced motion enabled. The [Activity screenshot](../website/public/demo/activity.webp) and other launch images use the updated list.
- [x] **GitHub release copy.** Use the draft below alongside the generated changelog. Check it again on the release PR.

### Draft release introduction

**Your coding agents, in concert.** Agent Maestro 3 brings Podium to VS Code. Follow local Codex, Claude Code, GitHub Copilot and Antigravity CLI sessions from your phone. Inspect a change, answer a request or send a follow-up when the original client is ready.

Keep your current model provider or connect a compatible client to the GitHub Copilot models available in VS Code. Run **Agent Maestro: Set Up Podium Anywhere** to connect your phone.

**Upgrading from v2?** The Roo and Cline task APIs and the MCP task server have been retired. The Admin key protects Podium and the control API. An Admin key alone leaves direct local model access keyless. Set a separate LLM key to protect local inference. Podium Anywhere requires the Admin key even on a private VS Code tunnel. Set both keys before using transparent TCP forwarding, which can make remote requests appear local. [Migration steps and access rules](https://github.com/Joouis/agent-maestro#access-and-authentication)
