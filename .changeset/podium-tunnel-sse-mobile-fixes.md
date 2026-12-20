---
"agent-maestro": patch
---

Harden Podium for Dev Tunnels, large transcripts, and mobile viewports:

- Support VS Code Dev Tunnel rewritten `Origin` headers (including explicit default ports `:443`/`:80`) with strict `Sec-Fetch-Site` verification and accurate Web Push origin enrollment.
- Add cooperative SSE write backpressure, write-drain stall eviction, bounded snapshot/live replay buffering, and UTF-16 surrogate-safe slicing for large local and federated remote transcripts.
- Fix mobile horizontal page/transcript overflow, compact the read-only locked composer bar on mobile, and add a dedicated Mute (Do Not Disturb) toggle that pauses notification trigger options without losing saved preferences.
- Preserve inherited and in-flight composer drafts cleanly across session switches and forks, and copy newly generated LLM API keys to the clipboard before activating them.
