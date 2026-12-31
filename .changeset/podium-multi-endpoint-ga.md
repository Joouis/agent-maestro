---
"agent-maestro": minor
---

Graduate Podium multi-endpoint federation to GA and consolidate documentation:

- **Enabled by default**: Removed the `agent-maestro.experimental.multiEndpoint` setting and Command Palette `when` guards so **Endpoints**, Private Dev Tunnel commands, and Fleet Bundle export/import commands are available out of the box while keeping a zero-clutter single-host UI when no remote endpoints are paired.
- **Upgrade note for earlier preview users**: If you paired remote endpoints in an earlier preview and `agent-maestro.experimental.multiEndpoint` is currently off (or was never enabled after the experimental toggle was introduced), previously enabled endpoints will automatically reconnect after upgrading (individually disabled endpoints stay disabled). Open **Endpoints** in Podium to disable or remove any endpoint you no longer want connected.
- **Consolidated documentation**: Unified multi-endpoint setup, architecture, Private Dev Tunnels, sleeping-machine recovery, Fleet Away Mode, and Primary switching into `docs/podium/endpoints.md` and updated user-facing guides.
