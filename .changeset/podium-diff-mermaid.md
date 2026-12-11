---
"agent-maestro": minor
---

feat(podium): add unified diff rendering and sandboxed lazy Mermaid diagram rendering

- Render expanded file-edit tool cards across Codex (`apply_patch` / heredoc), Claude Code (`Edit`, `MultiEdit`, `Write`, `NotebookEdit`), GitHub Copilot CLI (`edit`, `create`, `str_replace_editor`), and Antigravity (`edit_file`, `write_file`, `replace_file_content`, `multi_replace_file_content`) as clean unified diffs with a **Diff / Raw** toggle, collapsible long diffs, truthful stats/gutters, and unified diff copy.
- Render fenced `diff` / `patch` blocks in assistant Markdown as interactive `DiffView` cards and fenced `mermaid` blocks offline using lazy-loaded `beautiful-mermaid` (zero bytes in the initial Podium entry bundle), strict SVG/CSS allowlist sanitization, `<img src="blob:...">` isolation, Light/Dark theme sync, **Source / Diagram** toggle, and an accessible zoomable Portal lightbox.
- Harden `/podium` static routes with a strict `Content-Security-Policy` (`script-src 'self'`, `img-src 'self' data: blob:`, `object-src 'none'`), `X-Content-Type-Options: nosniff`, external `/podium/theme-init.js`, and 404 responses for missing static extensions.
