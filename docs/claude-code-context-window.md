# Claude Code Context Window Handling

Current implementation note, reviewed on 2026-12-23. See [LLM compatibility](llm-compatibility.md) for usage reporting and general proxy limits.

Agent Maestro bridges three different context-window models when Claude Code uses
VS Code language models through the Anthropic-compatible proxy:

- GitHub Copilot advertises each model's prompt budget through
  `LanguageModelChat.maxInputTokens`.
- VS Code/Copilot accepts provider-specific `configuration.contextSize` to choose
  the prompt/input budget used for the actual request.
- Claude Code has its own model and compaction logic, including special handling
  for 1M-context models.

The proxy passes the selected VS Code model's advertised `maxInputTokens` to
Copilot as `configuration.contextSize`, and the configurator uses it only to
append `[1m]` for 1M-tier models. Claude Code itself decides when to compact.

## Source Of Truth

Use `maxInputTokens` from the selected VS Code language model as the prompt/input
budget. Do not infer the context window from model names except where Claude Code
requires a marker for its own client-side behavior.

The prompt budget is separate from the response budget:

- `configuration.contextSize` is the prompt/input budget. In Copilot debug
  output, this appears as `maxPromptTokens`.
- Anthropic/OpenAI/Gemini response limits remain controlled by request options such
  as `max_tokens`, `max_output_tokens`, or equivalent fields.

## Configurator Behavior

`Agent Maestro: Configure Claude Code Settings` writes Claude Code environment
variables to the selected user or project `settings.json` file.

For models whose `maxInputTokens` looks like a 1M tier, Agent Maestro appends
`[1m]` to `ANTHROPIC_MODEL` so Claude Code enables its extended-context path.
The current band is:

- greater than `800_000`
- less than `1_500_000`

This intentionally targets the current 1M tier. Future larger tiers should get a
separate rule instead of widening this band.

The configurator no longer writes `CLAUDE_CODE_AUTO_COMPACT_WINDOW` or
`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`. When updating the selected settings file, it
removes any `CLAUDE_CODE_AUTO_COMPACT_WINDOW` entry regardless of who added it,
and clears `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` only when set to the legacy `"85"`
default (preserving other custom percentages). Cleanup applies only to the scope
you select (`~/.claude/settings.json` or `.claude/settings.json`); overrides in
the other scope remain until updated or removed.

Fallback token estimates and `/v1/messages/count_tokens` responses report VS Code's
raw token count unscaled. If you need earlier compaction for a specific setup,
use `/autocompact` or set overrides in a place setup does not rewrite (such as
`.claude/settings.local.json` or your shell environment).

## Proxy Behavior

Before calling `LanguageModelChat.sendRequest`, Agent Maestro applies
`withCopilotConfiguration` to generation requests. The helper returns updated
options for Copilot-provided models; other providers are left unchanged.
For a model advertising `maxInputTokens: 1000000`, this adds the numeric budget:

```json
{
  "configuration": {
    "contextSize": 1000000
  }
}
```

This avoids VS Code/Copilot falling back to a smaller default context size for a
model that advertises a larger prompt budget.

## Model Routing

Claude Code uses the `[1m]` marker and `context-1m` beta header as client-side
signals for its 1M context path. Agent Maestro does not translate those signals
into synthetic Copilot model IDs; it passes the requested model ID into normal
exact/fuzzy matching against Copilot's advertised model list.

This keeps routing aligned with Copilot's current model catalogue, where the real
model IDs and their `maxInputTokens` values are the source of truth. For example,
if Copilot advertises `claude-opus-4.8` as a 1M model, Claude Code requests should
continue to route to `claude-opus-4.8` instead of a fabricated internal variant.

## Known Limits

- The `[1m]` threshold is a 1M-tier heuristic based on currently advertised
  Copilot model windows.
- If Copilot changes the meaning of `maxInputTokens` or `configuration.contextSize`,
  update this design and the tests together.
