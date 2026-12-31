---
"agent-maestro": minor
---

Add Podium multi-endpoint fleet parity and Primary switching:

- **Non-disruptive peer responder signaling**: Primary hosts advertise direct remote responder availability to paired peers over `X-AM-Peer-Connection-Id` / `X-AM-Peer-Responder` SSE headers and serialized `PUT /api/v1/podium/peer-responder` updates without restarting streams or causing reciprocal `A <-> B` loops.
- **Fleet Away Mode and remote Doctor management**: Authenticated Primaries can toggle Away Mode across Local and all online peers (`POST /api/v1/podium/fleet/away-mode`) with owner-pinned Claude hook confirmation and locked `port_mismatch` protection, and manage Claude hooks and Copilot external-replies connectors on remote peers from **Claude Remote Approvals** and **Environment Doctor**.
- **Primary switching (fleet export/import)**: Added local VS Code commands (`Agent Maestro: Export Podium Fleet Bundle` / `Import Podium Fleet Bundle`) for scrypt + AES-256-GCM encrypted `.am-fleet.json` migration with pre-auth `nodeIdHash` `pendingVerification` protection, plus metadata-only **Export** / **Import** manifest controls in the **Endpoints** modal.
