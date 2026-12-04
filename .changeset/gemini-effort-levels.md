---
"agent-maestro": patch
---

Pass Gemini `xhigh` reasoning effort to models that support it (Gemini 4 Neon and Hydrogen) instead of lowering it to `high`, and fit other Gemini efforts to the nearest supported level so Copilot does not fall back to the model default. Antigravity CLI's `xhigh` setting now takes effect.
