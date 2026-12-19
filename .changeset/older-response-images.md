---
"agent-maestro": patch
---

Reduce oversized Copilot Responses requests by resizing older PNG and JPEG screenshots, retry once when further reduction is possible before output, and report upstream HTTP 413 errors as `request_too_large`.
