---
"agent-maestro": patch
---

Reduce extension startup latency and package size for v3: switch Gemini routes/utils to type-only `@google/genai` imports (cutting `dist/extension.cjs` by 472 KB / 47.9% vs. v2.18.1), activate strictly on `onStartupFinished` instead of `onLanguage`, code-split Podium web modals and vendor chunks, and exclude dev-only source maps/metafiles in `.vscodeignore`.
