# LLM Proxy Compatibility

Current-checkout reference, reviewed on 2026-09-05. This describes Agent Maestro's implementation, not full upstream API parity. Consult the [changelog](../CHANGELOG.md) and pending [changesets](../.changeset/) to distinguish released features from source changes.

For installation, client setup, ports, and authentication scope, start with the [README](../README.md). Only Copilot-vendor models are currently eligible for generation; client model IDs use exact/fuzzy matching followed by the configured or automatic fallback. Responses report the resolved model ID (`model`, or Gemini `modelVersion`), which can differ from the requested ID.

## Endpoints

All paths below are relative to `http://127.0.0.1:23333` by default.

| Protocol            | Method and path                                                              | Purpose                                   |
| ------------------- | ---------------------------------------------------------------------------- | ----------------------------------------- |
| Anthropic           | `POST /api/anthropic/v1/messages`                                            | Text/tool generation, optionally streamed |
| Anthropic           | `POST /api/anthropic/v1/messages/count_tokens`                               | Local token estimate                      |
| Anthropic           | `GET /api/anthropic/v1/models` and `GET /api/anthropic/v1/models/{model_id}` | All available models, not only Claude     |
| OpenAI Chat         | `POST /api/openai/v1/chat/completions`                                       | Chat and client-tool generation           |
| OpenAI Responses    | `POST /api/openai/v1/responses`                                              | Responses items and streaming events      |
| OpenAI Models       | `GET /api/openai/v1/models` and `GET /api/openai/v1/models/{model_id}`       | Proxy-eligible models, exact retrieval    |
| Gemini              | `POST /api/gemini/v1beta/models/{model}:generateContent`                     | Non-streaming generation                  |
| Gemini              | `POST /api/gemini/v1beta/models/{model}:streamGenerateContent`               | Streaming generation                      |
| Gemini              | `POST /api/gemini/v1beta/models/{model}:countTokens`                         | Local token estimate                      |
| Codex compatibility | `POST /api/openai/v1/alpha/search`                                           | Experimental standalone web search        |

The running [`/openapi.json`](http://127.0.0.1:23333/openapi.json) lists routes. Some LLM bodies deliberately use permissive schemas; the support rules below and the [Responses reference](openai-responses-api-design.md) describe limits that a generic schema does not capture.

`GET /api/openai/v1/models` and `GET /api/openai/v1/models/{model_id}` list and retrieve proxy-eligible Copilot models (`owned_by: "copilot"`). Single-model retrieval requires an exact ID and returns HTTP 404 when unavailable; discovery failures return HTTP 500 rather than an empty list. VS Code does not expose model creation timestamps, so `created` is `0`; clients that sort by `created` or filter out zero timestamps may treat all models as tied or hide them.

## Request Examples

Replace each example model with an available Copilot model. `YOUR_LLM_API_KEY` means the key set with **Agent Maestro: Set LLM API Key**; omit the header only for direct local requests when no LLM key is set. An Admin key alone keeps local model access available. Remote inference always requires a key. These requests generate model output and consume model quota.

### Anthropic

```bash
curl --fail-with-body http://127.0.0.1:23333/api/anthropic/v1/messages \
  -H 'Content-Type: application/json' \
  -H 'x-api-key: YOUR_LLM_API_KEY' \
  -d '{"model":"claude-sonnet-4.6","max_tokens":64,"messages":[{"role":"user","content":"Reply with OK."}]}'
```

### OpenAI Chat

```bash
curl --fail-with-body http://127.0.0.1:23333/api/openai/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer YOUR_LLM_API_KEY' \
  -d '{"model":"gpt-5.5","messages":[{"role":"user","content":"Reply with OK."}]}'
```

### OpenAI Responses

```bash
curl --fail-with-body http://127.0.0.1:23333/api/openai/v1/responses \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer YOUR_LLM_API_KEY' \
  -d '{"model":"gpt-5.5","input":"Reply with OK.","max_output_tokens":64}'
```

Copilot Responses estimates a 16 MiB image budget and a 20 MiB combined budget including normalized text, tool schemas and projected non-PNG image expansion. Agent Maestro reduces older PNG and JPEG screenshots first and preserves the newest image. It skips progressive JPEGs, multi-frame JPEGs before EOI (trailing bytes after EOI are ignored), images requiring EXIF orientation transforms, images exceeding 16,384 px on a side, and interlaced or non-8-bit PNGs. Across both passes it limits fresh decoding to 32 megapixels and 32 MiB of compressed input per request, and reuses recent thumbnails from a bounded in-memory LRU cache (16 MiB) so long screenshot histories advance across turns without repeatedly decoding the same older images.

If Copilot returns HTTP 413 before producing any output, ordinary Responses requests retry once when older images can be reduced further. Hosted search only gets the initial resizing pass. These estimates cannot guarantee acceptance. If you receive `request_too_large`, compact the conversation or reduce the images and tool output.

### Gemini

```bash
curl --fail-with-body http://127.0.0.1:23333/api/gemini/v1beta/models/gemini-3.5-flash:generateContent \
  -H 'Content-Type: application/json' \
  -H 'x-goog-api-key: YOUR_LLM_API_KEY' \
  -d '{"contents":[{"role":"user","parts":[{"text":"Reply with OK."}]}]}'
```

## Content, Tools, and History

The proxy converts messages to VS Code LM parts. It does not execute ordinary client function/custom tools; the client must execute them and return their results. Hosted web search is the explicit exception described below.

- Text and supported base64 image inputs become text/data parts. URL-only images and unsupported content may become textual metadata rather than fetched content. Anthropic document blocks are skipped; OpenAI `input_file` is serialized as JSON. Do not assume these fallbacks provide the model with the referenced file.
- Anthropic client tools with `input_schema` remain client tools, including tools named `WebSearch` or `web_search`. Unsupported server tools are filtered; unsupported web-search versions/options are rejected.
- Chat supports function and custom call histories. Responses additionally supports custom/namespace declarations and Codex collaboration items; see its [support table](openai-responses-api-design.md#supported-rejected-and-ignored-inputs).
- Responses supports `tool_search` with `execution: "client"` and an object parameter schema; omitted or null execution is treated as client execution. Calls return native `tool_search_call` items in both streaming and non-streaming responses. Clients execute discovery and return matching `tool_search_output` items; only results with a preceding search call expose tools on the next request. Malformed or colliding discovered declarations are skipped with a warning instead of blocking subsequent turns; request-level conflicts remain errors. Call/result history remains paired. The search tool is registered with the VS Code LM API as `agent_maestro_tool_search` because Copilot's Responses path (GPT models) strips LM tools named `tool_search`; clients still see native `tool_search` items. While client search is declared, `agent_maestro_tool_search` is a reserved tool name: declaring another tool with it returns HTTP 400, and discovered tools with it are skipped with a warning. AM does not search or execute MCP tools itself. Explicit server-executed search is rejected.
- Gemini IDs may be omitted. Explicit result IDs are matched first, then same-name ID-less results use FIFO within the current tool-call turn. They cannot consume future calls.

Complete inbound snapshots are normalized before dispatch. Calls without results become short execution-status-unknown notes; orphaned results retain ordinary context. Identical same-turn duplicates are merged, while conflicting calls/results remain conflict context. Complete pairs across turns survive with unique upstream IDs when needed. Wrong-role Anthropic tool blocks also become context; results retain supported media and error status.

For Gemini models, Agent Maestro groups a complete set of parallel results into one reply and orders them by the original calls' IDs. This preserves the association when repeated calls to the same tool finish out of order.

Normalization does not execute tools, summarize result bodies, rewrite client sessions, or change newly generated response IDs. The [pairing implementation](../src/server/utils/toolResultPairing.ts) defines turn boundaries and handles conflicting results. The [normalization design](records/2026-09-04-tool-history-normalization-design.md) explains the original decisions. Gemini Live/NON_BLOCKING incremental results are outside this finite-history contract.

## Usage, Context, and Reasoning

| Topic              | AM behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Usage              | Prefer Copilot-provided input/output/cache/reasoning counters when available; use local counting otherwise. Fallback cache counters are zero.                                                                                                                                                                                                                                                                                                                                     |
| Counting endpoints | Anthropic `count_tokens` and Gemini `countTokens` estimate the serialized request body with `client.countTokens`; they do not resolve provider caches.                                                                                                                                                                                                                                                                                                                            |
| Cache hints        | OpenAI `prompt_cache_key` is forwarded to Copilot as the conversation ID; cache hits depend on Copilot's `chat.responsesApi.promptCacheKey.enabled` experiment. Anthropic `cache_control` and Gemini `cachedContent` do not create provider cache entries through AM.                                                                                                                                                                                                             |
| Context window     | Copilot request configuration uses the selected model's `maxInputTokens`.                                                                                                                                                                                                                                                                                                                                                                                                         |
| OpenAI effort      | Chat `reasoning_effort` and Responses `reasoning.effort` enter Copilot configuration; application depends on the selected model/provider.                                                                                                                                                                                                                                                                                                                                         |
| Anthropic effort   | AM requests thinking from Copilot when `thinking.type` specifies a mode other than `disabled`, such as `adaptive` or `enabled`. Supported Claude models can then apply `output_config.effort`. Effort alone does not enable thinking. AM does not return thinking blocks.                                                                                                                                                                                                         |
| Gemini thinking    | `generationConfig.thinkingConfig.thinkingLevel` (`MINIMAL` to `XHIGH`; `MODEL_DEFAULT` leaves the model default) enters Copilot configuration as reasoning effort. Copilot drops levels a model does not support, so AM moves Gemini efforts to the nearest supported level: `xhigh` only on Gemini 4 Neon and Hydrogen, `minimal` only on Gemini 3.6 Flash. Requests that set reasoning effort directly (OpenAI routes) are fitted the same way. `thinkingBudget` is not mapped. |

Local estimates may differ from provider usage. Claude Code compaction behavior and the 1M marker are documented in [context-window handling](claude-code-context-window.md).

### Reasoning Effort and Temperature

Effort controls reasoning depth. Temperature controls sampling randomness. Through the AM endpoints shown below, Copilot forwarded `low` and `high` for all 25 tested model IDs. Only the three Gemini models in this comparison retained the requested temperatures (`0`, `0.23`, `0.71`).

_Verified 2026-12-21 with AM 3.0.1, VS Code 1.152.0-insider and Copilot Chat 0.80.2026121808._

| Models tested                       | AM endpoint                               | Copilot request type | Outbound effort field  | Temperature |
| ----------------------------------- | ----------------------------------------- | -------------------- | ---------------------- | ----------- |
| Claude 5.5 and 5.6 (5)              | Anthropic Messages with adaptive thinking | `ChatMessages`       | `output_config.effort` | Omitted     |
| Gemini 4 Carbon, Hydrogen, Neon (3) | Gemini `generateContent`                  | `ChatCompletions`    | `reasoning_effort`     | Preserved   |
| GPT-5 and GPT-6 (12)                | OpenAI Responses                          | `ChatResponses`      | `reasoning.effort`     | Omitted     |
| Microsoft MAI (4) and Grok 4.7 (1)  | OpenAI Responses                          | `ChatResponses`      | `reasoning.effort`     | Omitted     |

- For **Claude**, use Messages with adaptive thinking. In the OpenAI Chat test with `reasoning_effort` set to `low` and `temperature` set to `0.39`, Copilot omitted effort for all five Claude IDs.
- **Gemini** accepts `generationConfig.temperature` alongside `generationConfig.thinkingConfig.thinkingLevel`. AM maps `HIGH` to `high`.
- **GPT-5 and GPT-6** used `ChatResponses` even through AM's Chat Completions endpoint. Copilot forwarded `reasoning.effort` set to `none` for `gpt-5.6-luna`, `gpt-5.6-sol`, `gpt-5.6-sol-fast`, `gpt-6-luna` and `gpt-6-sol`. Separate requests with `none` still omitted `temperature` and `top_p`.

On `ChatResponses`, Copilot [originally deleted temperature](https://github.com/microsoft/vscode-copilot-chat/blob/947b1b0423aebf171daabd8d592cfced0fa647be/src/platform/endpoint/node/chatEndpoint.ts#L254-L255) and [now omits it during request construction](https://github.com/microsoft/vscode-copilot-chat/pull/764). In a separate test on one model per vendor, sending a nonstandard boolean `reasoning` value (`true` or `false`) had no effect on temperature forwarding.

Direct API rules vary. [Anthropic](https://platform.claude.com/docs/en/build-with-claude/working-with-messages) advises omitting temperature. [OpenAI](https://developers.openai.com/api/docs/guides/latest-model/gpt-6-astra) restricts it on GPT-6 with reasoning enabled. [xAI](https://docs.grok.com/developers/model-capabilities/text/best-practices) recommends `0.7` for Grok 4.7. Copilot omitted the temperature field for Grok in our tests.

**Verify forwarding** after upgrades with a distinctive prompt, effort `high` (`HIGH` for Gemini) and temperature `0.71`.

1. Run **Developer: Show Chat Debug View** in the VS Code window hosting AM. Match the prompt and model, then inspect `reasoning` or `otherOptions` under **Metadata**.
2. Right-click the same request, choose **Show Raw Request Body** and compare the JSON with what the client sent. Claude's effort appeared only here. Logs show what Copilot sent, but cannot confirm the provider's sampling behavior. [Redact sensitive content](#diagnostic-logs) before sharing.

## Streaming and Cancellation

The [heartbeat note](sse-heartbeats.md) is authoritative for wire frames: Anthropic uses ping events, Chat uses comments, Responses uses JSON `keepalive` events, and Gemini uses blank lines. Heartbeats do not add generated content or extend request deadlines.

Anthropic Messages, OpenAI Chat Completions and Responses, and Gemini `generateContent` and `streamGenerateContent` cancel unfinished model requests after ten minutes or on client disconnect. Token-count endpoints have separate handling.

- **Before response headers are sent**, timeouts return HTTP 504. Gemini returns a JSON error with `DEADLINE_EXCEEDED` for both `generateContent` and `streamGenerateContent` at this stage. Check the HTTP status before parsing events. If the client disconnects first, the handler returns an empty response with status 499 internally.
- **After an SSE stream opens**, Anthropic and OpenAI report timeouts through stream error events. Gemini sends a final SSE data frame containing error text and a candidate with `finishReason: "OTHER"`, then closes. A client disconnect closes the stream without a replacement response.

## Web Search

Configure an optional Exa key with **Agent Maestro: Set Exa API Key**. Queries and result/page URLs leave the local environment and are sent to Exa. Search is selected explicitly through declared hosted tools or Codex commands; AM does not automatically attach workspace files. Provider billing and anonymous limits are independent of Copilot model usage.

| Contract                | Trigger                                           | Output and limits                                                                                                                                                         |
| ----------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anthropic hosted search | Declare `web_search_20250305`                     | At most one Exa search and a tool-free synthesis round; normal text plus bounded `Sources` links, not native encrypted search/citation blocks.                            |
| Responses hosted search | Declare `web_search` or `web_search_2025_08_26`   | At most one Exa search and a tool-free synthesis round; `web_search_call` items, source URLs, URL citations, and hosted-tool events. Tested scope is GPT-5-family models. |
| Codex standalone search | Codex sends `web.run` commands to `/alpha/search` | Up to four queries, direct/reference `open`, and literal `find`; AM returns tool text and does not run a model loop.                                                      |

Hosted search accepts domain filters and country-level location, but rejects unsupported options. Anthropic allow/block lists are mutually exclusive; Responses permits both. Hosted searches use at most five results and 8,000 characters of evidence; the response output budget is shared across model rounds. Mixed client/server tool calls prioritize client tools, and immediate client-tool-result continuations cannot initiate hosted search. Search synthesis exposes no further tools.

Responses `external_web_access: false` is rejected. Standalone cache-only search is a different contract: it sends `maxAgeHours: -1` through anonymous Exa MCP or the authenticated Exa Search API, and `open`/`find` can use only pages already cached in the current extension process. Domain, recency, country, and cache-only standalone searches work without an Exa key, subject to anonymous rate limits. Advanced searches return bounded highlights to the client; anonymous MCP requests limit the unused extracted text to one character per result.

### Codex Standalone Configuration

The experimental protocol was verified against Codex `0.151.0-alpha.7.1`. Run **Agent Maestro: Configure Codex Settings**, or merge the following into an existing configuration (do not replace unrelated settings):

```toml
model_provider = "agent-maestro"
web_search = "live"

[features]
standalone_web_search = true

[model_providers.agent-maestro]
name = "Agent Maestro"
base_url = "http://127.0.0.1:23333/api/openai/v1"
wire_api = "responses"
supports_standalone_web_search = true
```

Use the model selected by the configurator. `click`, image search, screenshots, finance, weather, sports, and time commands return recoverable unsupported results. Malformed requests return 400; valid but unavailable operations return explanatory tool output. References and page text are bounded, kept in process memory, and expire after 30 minutes idle or restart.

Direct page targets must be public HTTP(S) URLs. Local DNS/address checks are defense in depth, not a guarantee against provider-side SSRF or DNS rebinding: Exa fetches with its own resolver.

For the exact options accepted by this checkout, see the validators for [Anthropic](../src/server/utils/anthropicWebSearch.ts), [Responses](../src/server/utils/openaiResponsesWebSearch.ts) and [Codex standalone](../src/server/webSearch/codexStandaloneWebSearch.ts). The original designs explain the trade-offs behind [Anthropic search](records/2026-08-26-anthropic-server-web-search-design.md), [Responses search](records/2026-08-30-openai-responses-web-search-design.md) and [standalone search](records/2026-08-31-codex-standalone-web-search-design.md).

### Grok Build

**Configure Grok Build Settings** writes an `agent-maestro` model to `~/.grok/config.toml` (or `$GROK_HOME/config.toml`) and selects it with `models.default`. A new entry uses Chat Completions. An existing `api_backend` of `chat_completions`, `responses`, or `messages` is kept, and `base_url` points at the matching proxy prefix. Any other backend is removed. It does not set `supports_backend_search` or `models.web_search`. Grok Build backend search is a server tool the proxy does not serve, and the Chat Completions path does not replace a client search tool the way Codex Responses and standalone search do. Grok Build keeps its own client web search.

## Diagnostic Logs

Supported LLM generation failures can append JSON diagnostics to one timestamped `*-debug.log` per extension session in the first workspace folder. The file is created on the first logged error, not merely on startup. If no workspace or writable location exists, file logging can fail; the response includes a log path only when available.

| Channel/field                              | Redaction boundary                                                                                                       |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Diagnostic `requestBody`, Anthropic        | Known `messages` content is redacted. System prompts, tool definitions, unknown fields/blocks, and some metadata remain. |
| Diagnostic `requestBody`, OpenAI/Gemini    | Raw request body is retained.                                                                                            |
| Diagnostic `lmChatMessages`, all protocols | Text/tool bodies are removed; names, IDs, roles, and structural metadata remain.                                         |
| Diagnostic `error`, all protocols          | Error text, stack, and raw error metadata can remain.                                                                    |
| Debug-level Output channel                 | Separate from file sanitization; can include request/response content.                                                   |
| Search-provider/normalizer summaries       | Dedicated summaries use counts/categories; this does not sanitize the other channels above.                              |

Review logs from **every protocol** before sharing them. Keep `*-debug.log` out of source control. A successful response or a redacted message field is not a guarantee that all diagnostics are content-free.
