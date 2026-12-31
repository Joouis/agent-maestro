---
"agent-maestro": patch
---

Preserve `chatCompletions` plaintext reasoning (`reasoning_text`) in `/v1/responses` `reasoning.content` and reattach trailing `chatCompletions` encrypted reasoning carriers (such as Gemini `thoughtSignature` items) to their preceding assistant message on replay, maintaining multi-step hidden-thinking continuity without splitting assistant turns.
