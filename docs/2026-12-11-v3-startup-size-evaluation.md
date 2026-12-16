# Agent Maestro v3 Pre-Release P0 #1 Evaluation — Startup Latency & VSIX Package Size vs. v2

> **Historical measurement from 2026-12-12.** The [release checklist](v3-release-checklist.md#1-build-startup-and-package-size) records later builds and the macOS measurements.
> **Baseline (`v2`):** `main` @ `d545a78` (`v2.18.1`)
> **Candidate (`v3`):** `v3` @ `0b73cbb` (pre-optimization) → post-optimization (this commit)
> **Environment:** Linux x64 (WSL2), Node `v24.22.3` (VS Code Extension Host), VS Code `1.150.0` (`@vscode/test-electron` headless under `xvfb-run`), `pnpm@11.28.11`, `@vscode/vsce`

## Executive Summary

**Verdict: PASS (signed off for P0 #1).**

Despite shipping the entire Podium multi-agent web console (4 native agent drivers, New Chat, Session Fork, Diff & Mermaid rendering, and Multi-AM Endpoint federation), `v3` is **faster to activate**, **lighter in Extension Host memory**, and has a **47.9% smaller `dist/extension.cjs`** than `v2.18.1`:

| Metric                                                    |          `v2.18.1` (`main`) |           `v3` (Before Opt) |                `v3` (After Opt) |                                    Delta (`v3` After vs. `v2`) |
| --------------------------------------------------------- | --------------------------: | --------------------------: | ------------------------------: | -------------------------------------------------------------: |
| **Compressed `.vsix` size**                               |    **767.4 KB** (785,780 B) |    1,174.9 KB (1,203,133 B) |    **1,051.5 KB** (1,076,700 B) | +284.1 KB (+37.0%, includes full Podium SPA + offline Mermaid) |
| **Unpacked VSIX total (`files`)**                         |        2,608.0 KB (8 files) |       4,174.6 KB (14 files) |       **3,703.8 KB** (21 files) |                                                    +1,095.7 KB |
| **`dist/extension.cjs` (raw)**                            |    **2,531.2 KB** (2.47 MB) |        1,789.9 KB (1.75 MB) |        **1,317.7 KB** (1.29 MB) |                                       **-1,213.5 KB (-47.9%)** |
| **`dist/extension.cjs` (deflated in VSIX)**               |                    735.0 KB |                    468.6 KB |                    **339.1 KB** |                                         **-395.9 KB (-53.9%)** |
| **`dist/web/` total (raw / deflated)**                    |                        0 KB |       2,304.8 KB / 687.5 KB |       **2,305.0 KB / 688.8 KB** |      Podium SPA (+188 KB initial gzipped, 490 KB lazy Mermaid) |
| **VS Code 1.150 Cold `activate()`**                       |                **537.2 ms** |                           — |                    **333.4 ms** |                                  **-203.8 ms (-37.9% faster)** |
| **VS Code 1.150 Warm `activate()` (2 runs)**              |        **423.2 / 405.5 ms** |                           — |            **311.7 / 236.2 ms** |                                        **-26% to -42% faster** |
| **Cold Node `require()` + `activate()` (median, 5 runs)** | 437.9 ms (`406.8` + `31.0`) | 282.8 ms (`250.4` + `32.4`) | **249.7 ms** (`214.9` + `37.1`) |                                  **-188.1 ms (-43.0% faster)** |
| **Extension Host Heap Delta / RSS (isolated Node)**       |          28.8 MB / 116.7 MB |           16.6 MB / 92.2 MB |           **14.3 MB / 86.4 MB** |                      **-14.4 MB heap (-50.2%) / -30.3 MB RSS** |
| **Extension Host Heap / RSS (VS Code 1.150)**             |          59.4 MB / 227.5 MB |          48.9 MB / 203.6 MB |          **53.9 MB / 217.8 MB** |                                 **-5.5 MB heap / -9.7 MB RSS** |
| **Idle `fs.watch` / child processes at activation**       |                   `0` / `0` |                   `0` / `0` |                   **`0` / `0`** |                                   Verified zero-idle compliant |

---

## 1. VSIX Package & Bundle Analysis

### 1.1 `dist/extension.cjs` esbuild Production Metafile Breakdown

Removing legacy v2 adapters (`@roo-code/types`, `fastmcp`, `@modelcontextprotocol/sdk`, `undici`, `iconv-lite`, `ajv`) already cut `dist/extension.cjs` from `2,531.2 KB` down to `1,789.9 KB`.

Inspecting the `v3` production metafile uncovered a **472 KB dead-code leak**: `src/server/routes/geminiRoutes.ts` and `src/server/utils/gemini.ts` imported only two string enums (`FinishReason` and `FunctionCallingConfigMode`) as runtime values from `@google/genai`, which pulled the entire `@google/genai` SDK + `google-auth-library` + `ws` + `web-streams-polyfill` + `node-fetch` + `gaxios` + `gtoken` + `bignumber.js` runtime graph into the bundle.

Converting those two imports to `import type` with string literal values (`"STOP"`, `"OTHER"`, `"AUTO"`, `"VALIDATED"`, `"ANY"`) eliminated the entire unused dependency graph:

| Module / Package                                                                                                              | `v2.18.1` (`main`) | `v3` (Before Opt) |      `v3` (After Opt) |
| ----------------------------------------------------------------------------------------------------------------------------- | -----------------: | ----------------: | --------------------: |
| `zod`                                                                                                                         |   523.1 KB (20.7%) |  444.3 KB (24.8%) |  **443.7 KB (33.7%)** |
| `[src] src/agents`                                                                                                            |                  — |  364.9 KB (20.4%) |  **364.3 KB (27.6%)** |
| `[src] src/server`                                                                                                            |    232.1 KB (9.2%) |  329.5 KB (18.4%) |  **328.4 KB (24.9%)** |
| `iconv-lite`                                                                                                                  |   480.5 KB (19.0%) |                 — |                     — |
| `undici`                                                                                                                      |   437.7 KB (17.3%) |                 — |                     — |
| `@google/genai` + `google-auth-library` + `ws` + `web-streams-polyfill` + `node-fetch` + `gaxios` + `gtoken` + `bignumber.js` |          ~242.7 KB |         ~472.2 KB | **0 KB (eliminated)** |
| `@roo-code/types` + `ajv` + `@modelcontextprotocol/sdk`                                                                       |           243.4 KB |                 — |                     — |
| `hono` + `@hono/node-server` + `@asteasolutions/zod-to-openapi` + `@hono/zod-openapi`                                         |            73.8 KB |           88.6 KB |    **88.6 KB (6.7%)** |
| `[src] src/utils` + `src/commands` + `package.json`                                                                           |            52.1 KB |           58.2 KB |    **59.0 KB (4.5%)** |
| `image-size` + `smol-toml`                                                                                                    |                  — |           30.8 KB |    **30.7 KB (2.3%)** |
| **Total `dist/extension.cjs`**                                                                                                |     **2,531.2 KB** |    **1,789.9 KB** |        **1,317.7 KB** |

> **Note:** `@anthropic-ai/sdk`, `openai`, and `@google/genai` remain in `package.json` `dependencies` (used for compile-time TypeScript types and Mocha integration tests) and are 100% tree-shaken out of the production `dist/extension.cjs` bundle (`0` bytes bundled; `vsce package --no-dependencies` packages zero `node_modules/`).

### 1.2 `dist/web/` Podium SPA Bundle & Code-Splitting

Before optimization, Vite emitted a single `660.3 KB` (`188.2 KB` gzipped) initial JS chunk alongside the lazy `1,588.7 KB` (`489.5 KB` gzipped) `beautiful-mermaid`/`elkjs` chunk.

We applied two targeted SPA optimizations:

1. **Lazy-loaded modal dialogs** (`DoctorModal`, `EndpointsModal`, `RemoteApprovalModal`) via `React.lazy` + `<Suspense fallback={null}>` (moving pure helper `hasDoctorWarnings` into `web/src/agentMeta.ts` so `SessionSidebar` does not pull `DoctorModal` into the entry chunk).
2. **Configured stable vendor chunk splitting** (`react-vendor`, `markdown-vendor`) in `web/vite.config.ts` so React and Markdown dependencies cache independently under `/podium/assets/*` (`Cache-Control: public, max-age=31536000, immutable`) across future UI releases.

| Asset (`dist/web/`)                                             | Load Timing                             |     Raw Size |   Gzip Size |
| --------------------------------------------------------------- | --------------------------------------- | -----------: | ----------: |
| `index.html` + `theme-init.js` + `favicon.svg`                  | Initial                                 |       5.1 KB |     ~2.2 KB |
| `assets/index-*.css`                                            | Initial                                 |     105.2 KB |     14.9 KB |
| `assets/index-*.js` (App shell + Sidebar + Transcript)          | Initial                                 | **230.5 KB** | **61.5 KB** |
| `assets/react-vendor-*.js` (`react` / `react-dom`)              | Initial (cached vendor)                 | **218.2 KB** | **68.1 KB** |
| `assets/markdown-vendor-*.js` (`react-markdown` / `remark-gfm`) | Initial (cached vendor)                 | **164.4 KB** | **49.2 KB** |
| `assets/rolldown-runtime-*.js` + `assets/trash-*.js`            | Initial / shared                        |       1.5 KB |      0.9 KB |
| `assets/DoctorModal-*.js`                                       | Lazy (on modal open)                    |      13.1 KB |      3.9 KB |
| `assets/EndpointsModal-*.js`                                    | Lazy (on modal open)                    |      22.7 KB |      5.9 KB |
| `assets/RemoteApprovalModal-*.js`                               | Lazy (on modal open)                    |      10.9 KB |      3.4 KB |
| `assets/dist-*.js` (`beautiful-mermaid` + `elkjs`)              | Lazy (only when Mermaid fence rendered) |   1,588.8 KB |    489.5 KB |

- **Initial JS downloaded on cold `/podium` load:** `614.7 KB` raw / **`179.7 KB` gzipped** across 3 cacheable chunks (down from 1 monolithic `660.3 KB` / `188.2 KB` gzipped chunk; zero initial chunks exceed 250 KB raw).
- **Mermaid chunk (`dist-*.js`)** remains strictly deferred via dynamic `import()` and accounts for `483.9 KB` of the `1,051.5 KB` compressed `.vsix` (enabling zero-network, strict-CSP offline diagram rendering).

### 1.3 `.vscodeignore` Dev-Artifact Leak Audit

Auditing `pnpm exec vsce ls --no-dependencies` after running a dev build (`node esbuild.js`) revealed that the previous `.vscodeignore` rule (`!dist`) leaked **1.83 MB** of dev artifacts (`dist/extension.cjs.map` + `dist/meta.json`) if someone packaged without running `rimraf dist` first.

We replaced `!dist` with explicit production allowlist entries in `.vscodeignore`:

```gitignore
!dist/extension.cjs
!dist/web/**
```

Verified via `node esbuild.js && pnpm exec vsce ls --no-dependencies`: `dist/extension.cjs.map`, `dist/meta.json`, `scripts/podium-peer-harness.cjs`, `out/`, `src/`, and `web/src/` are **all excluded** (0 bytes in VSIX).

---

## 2. Activation Latency, `activationEvents`, & Zero-Idle I/O Audit

### 2.1 Removing Legacy `"onLanguage"` from `activationEvents`

`package.json` previously listed `["onLanguage", "onStartupFinished"]` (left over from the June 2025 initial commit). Real VS Code 1.150 `exthost.log` confirmed `"onLanguage"` forced eager activation before startup finished whenever any document opened (`activationEvent: 'onLanguage'`), competing directly with editor startup.

Removing `"onLanguage"` and keeping only `["onStartupFinished"]` (VS Code automatically synthesizes command activation events for contributed commands) defers activation strictly until after workbench startup completes — confirmed in VS Code 1.150 `exthost.log`:

```text
ExtensionService#_doActivateExtension Joouis.agent-maestro, startup: false, activationEvent: 'onStartupFinished'
```

### 2.2 Cold & Warm Activation Timings

Measured apples-to-apples in real VS Code `1.150.0` (headless via `xvfb-run`, isolated `--user-data-dir`, both builds configured with `onStartupFinished` so `ext.activate()` measures full `require()` + `activate()`):

- **Cold activation (`v2.18.1` → `v3`):** `537.2 ms` → **`333.4 ms`** (**-37.9%**)
- **Warm activation (`v2.18.1` → `v3`):** `423.2 / 405.5 ms` → **`311.7 / 236.2 ms`** (**-26% to -42%**)
- **Isolated Node 5-run median (`require` + `activate`):**
  - `v2.18.1`: `406.8 ms` `require()` + `31.0 ms` `activate()` = **`437.9 ms`**
  - `v3` (before opt): `250.4 ms` `require()` + `32.4 ms` `activate()` = **`282.8 ms`**
  - `v3` (after opt): `214.9 ms` `require()` + `37.1 ms` `activate()` = **`249.7 ms`**
- **`ProxyServer` + 4 drivers + `OpenAPIHono` construction overhead:** only `~6 ms` higher in `activate()` than v2 (`37.1 ms` vs. `31.0 ms`), more than offset by `-192 ms` faster `require()`. Lazy-loading Podium routes/drivers is **not needed** — activation is already well under 350 ms cold / 250 ms warm.

### 2.3 Zero-Idle Background I/O Verification (Podium Closed)

Instrumented `node:fs`, `node:fs/promises`, and `node:child_process` during `activate()` with Podium closed:

- **`fs.watch` calls:** `0`
- **Child processes spawned (`spawn` / `execFile`):** `0` (no `codex app-server`, `claude`, `copilot --acp`, or `agy acp`)
- **Active Node handles after `activate()`:** `['Socket']` (the HTTP listening socket only — zero timers or watchers)
- **Filesystem reads under agent home directories during `activate()`:**
  - `~/.codex`, `~/.copilot`, `~/.gemini`: **0 reads**
  - `~/.claude/settings.json` & `~/.claude/config.json`: read once by the existing `performClaudeCodeSelfCheck()` (identical to `v2.18.1`); `ClaudeDriver` performs **0** scans of `~/.claude/projects` until a Podium client connects or an API request arrives.
