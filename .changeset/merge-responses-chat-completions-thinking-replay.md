---
"agent-maestro": patch
---

Reattach trailing `chatCompletions` encrypted reasoning carriers (such as Gemini `thoughtSignature` items) to their preceding assistant message when replaying OpenAI `/v1/responses` history, avoiding split unsigned commentary messages and standalone empty signature messages.
