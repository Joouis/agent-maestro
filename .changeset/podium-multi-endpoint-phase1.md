---
"agent-maestro": minor
---

Improve Podium multi-endpoint pairing and mixed-version resilience:

- Discover active Private Dev Tunnels directly from the host's signed-in VS Code GitHub account in the Endpoints modal, and authorize same-account Private Dev Tunnels silently during Test, Add/Edit, and explicit Reconnect when a local Admin API Key is set.
- Allow reusing a saved remote Admin API Key when rotating a Private Dev Tunnel URL for the same machine after verifying the tunnel grant and pre-auth `/health` node fingerprint.
- Map unmatched routes on older peers to `501 endpoint_feature_unsupported` without dropping the endpoint or closing the active session, and surface incompatible `protocolVersion` peers with explicit upgrade guidance.
