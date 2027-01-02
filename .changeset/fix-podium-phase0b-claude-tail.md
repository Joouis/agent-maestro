---
"agent-maestro": patch
---

Fix Claude transcript tail replacement handling: invalidate obsolete cached events and task projections on oversized child or main transcript replacement (emitting a single reset and recovering once back below the unread limit), and track file identity (`dev`/`ino`) on Claude's main transcript tail so same-or-larger atomic inode replacements reset cleanly.
