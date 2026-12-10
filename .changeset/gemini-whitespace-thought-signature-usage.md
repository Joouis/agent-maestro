---
"agent-maestro": patch
---

Improve Gemini API reliability for Antigravity CLI and Gemini CLI:

- Drop whitespace-only Gemini model turns (`:generateContent` and `:streamGenerateContent`) so degraded newline-only responses return empty candidate parts and trigger client empty-output auto-retry instead of stalling, while preserving leading whitespace once real text arrives and stripping pre-tool whitespace filler.
- Pass Gemini `thoughtSignature` (`reasoning_opaque`) bidirectionally for Gemini models via VS Code LM thinking parts (with a one-shot retry without replayed signatures on upstream 400 rejections), and drop `thought: true` text instead of passing it through as visible assistant content.
- Align Gemini `usageMetadata` with the Gemini API specification: `promptTokenCount` now includes `cachedContentTokenCount` and `candidatesTokenCount` excludes `thoughtsTokenCount` when Copilot's `completion_tokens` includes reasoning tokens.
