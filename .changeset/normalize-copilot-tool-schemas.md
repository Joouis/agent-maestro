---
"agent-maestro": patch
---

Normalize MCP tool parameter schemas for Copilot Gemini models when they declare array-level `enum`s, combine `anyOf`/`oneOf` with sibling `type`/`properties`/`required` on the same node, use top-level `allOf`/unions without `properties`, use `type` arrays inside `allOf`, or use boolean schemas (`true` / `false`) in property/item/combinator positions, preventing upstream Gemini `/chat/completions` from rejecting tool definitions with HTTP 400.
