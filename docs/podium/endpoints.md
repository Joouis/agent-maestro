# Podium across machines

The **primary** is the Agent Maestro instance serving the browser. A **peer** is an AM instance paired with that primary. The **owner** is the machine on which the selected agent runs. These roles depend on where the user opened Podium. A host can serve its own users while supplying local sessions to another primary.

See [Connect another machine](../../README.md#connect-another-machine) for setup. The [endpoint manager](../../src/server/endpoints/endpointManager.ts) implements discovery, registration, forwarding, event sharing and recovery. The [roadmap](roadmap.md#multiple-endpoints) covers mixed-version support and mobile QR scanning.

The primary reads `agent-maestro.experimental.multiEndpoint` when it takes ownership of the server port, including after another VS Code window closes. With the default setting off, it serves its own sessions and node identity, pauses outgoing connections, and hides endpoint management and private pairing commands. Saved pairings return when re-enabled. A peer can still serve authenticated requests with the setting off. Reload the VS Code window and refresh Podium after changing it.

During a server restart, AM stops accepting changes to pairings and finishes any changes already in progress before releasing the port. The next owner reads the saved list only if the setting is enabled. In single-host mode, opening a saved link to a remote session returns the browser to the local session list.

## Routing and identity

```mermaid
flowchart LR
    UI["Browser on phone or desktop"] -->|"One origin"| P["Primary AM"]
    P -->|"Local ID"| L["Local SessionHub"]
    P -->|"Endpoint A"| A["AM on machine A"]
    P -->|"Endpoint B"| B["AM on machine B"]
    A --> HA["A's local drivers"]
    B --> HB["B's local drivers"]
```

The browser opens one origin and signs in there. The primary makes peer requests server-side. This design keeps peer credentials out of browser storage, shares live subscriptions between tabs and works when the primary can reach a machine the phone cannot. It also means a successful browser visit to a host does not establish that the primary can reach it.

| Identifier                             | Lifetime                                        | Use                                                                                            |
| -------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `nodeId`                               | Stable for an AM installation until regenerated | Recognize the owner across pairing and address changes. Remote pins refer to this identity.    |
| `endpointId`                           | Local to a saved registration on the primary    | Route a request to an enabled endpoint. Deleting and pairing it again can change this value.   |
| `agentId:nativeId`                     | Local to the owning host                        | Select the native conversation.                                                                |
| `ep:<endpointId>:<agentId>:<nativeId>` | Browser-facing remote reference                 | Keep equal native IDs on different machines distinct in lists, streams, drafts and navigation. |

Always use the [shared codec](../../src/agents/types.ts). A session operation carries its destination in the session ID. Operations without a session, such as finding workspaces or starting New Chat, select an endpoint separately. Remove exactly one prefix before dispatch. Restore that namespace on session IDs, source references such as `forkedFrom`, pending interactions, stream events and returned session references. Native identifiers remain meaningful to the owner.

**One hop.** A peer request sees the owner's local data. The owner never forwards it to its own paired machines. The primary accepts only supported peer event types and supplies the machine identity itself. An upstream session must belong to the expected owner. A local-only query narrows the data set. Subscriber identity separately determines whether the connection represents a browser, another AM or a background consumer.

## Pairing and storage

1. **Test the candidate.** The primary normalizes the base URL, checks the AM health response, then requests `/api/v1/podium/node`. The node descriptor supplies installation identity, protocol and AM versions, hostname, platform, path separator and authentication requirements. An interactive tunnel sign-in page cannot satisfy a server-to-server handshake.
2. **Confirm identity.** Reject self-pairing, a duplicate host registration and an unexpected replacement node. Two cloned profiles can share a node ID. Regenerate the identity on the clone from VS Code before pairing. Never treat a matching hostname or URL as proof that a changed node owns the old sessions.
3. **Save on the primary.** VS Code `globalState` stores the node ID and endpoint metadata. `SecretStorage` holds the per-registration credential bound to the normalized destination. A credential change uses a new secret reference. Persist the replacement before retiring the old reference. Public views expose configuration status without sending saved keys to the browser.
4. **Revalidate on use.** Recheck the destination before forwarding. Configuration changes retire old connection generations. Disabling or removing an endpoint stops its streams. A late callback for an earlier generation cannot repopulate a removed endpoint or authorize sending a draft to its replacement.

The [access matrix](../../README.md#access-and-authentication) applies independently at both ends. Current remote hosts require Admin authentication even on private tunnels. An older non-loopback host that explicitly advertises unauthenticated access requires separate confirmation for that URL. Changing the destination invalidates that consent. This compatibility path cannot grant access to a current host requiring sign-in. An [external idle reply](drivers.md#external-reply-protocol) over a peer connection always requires a verified Admin-authenticated destination.

[URL handling](../../src/server/endpoints/urlSafety.ts) and [peer transport](../../src/server/endpoints/safePeerTransport.ts) keep outbound policy in one place for JSON and SSE. They validate the destination and resolved address, preserve TLS host verification and bound time and response size. Redirects never move credentials to another origin. A tunnel, proxy or certificate problem should be handled at the connection boundary.

## Snapshots and live updates

Opening the local sidebar must not wait indefinitely for a sleeping laptop. List requests use a bounded wait for peer results and can return the available local rows and cached remote snapshots. A slow peer has its own status. An empty partial response does not prove its sessions disappeared.

- On subscription, send `endpoint_status` and any cached `endpoint_sessions_sync` before live deltas. During synchronization, buffer changes until the initial peer list can be reconciled. Rebuild from a fresh snapshot if the buffer overflows.
- Replace only the corresponding endpoint's rows. Apply later upserts and removals by full ID (preserving `deleted: true` on `session_removed` and carrying `bufferedDeletedIds` on live `endpoint_sessions_sync`). The [browser snapshot merger](../../web/src/utils/endpointSnapshot.ts) preserves a newer owner or status update over a late HTTP snapshot. Switching the machine filter should never append a second copy of a session.
- The selected transcript has a dedicated relay. Forward cursors, pending interactions and the [history window](sessions.md#history-paging). A slow downstream reader can pause the upstream stream. Bound queued bytes and close a stalled relay so it can reconnect without stalling the entire host.
- Local settings, connector installation and the primary's [pin store](experience.md#pins-and-recent-visits) remain local. The owner resolves workspace paths and project hints using its own OS. A Windows working directory is never interpreted as a path on the primary Mac.

## Demand and recovery

The primary shares one upstream global stream per enabled peer while it has demand. Several tabs can listen to the same stream. Eligible [background notifications](notifications.md#presence-and-away-mode) can keep it open. A peer subscriber alone must not start another round of outbound subscriptions. Otherwise reciprocally paired hosts could keep each other alive after the last browser closed.

The normal upstream idle grace period is five seconds. The last background listener can release demand immediately. Closing the shared global stream need not terminate an independently active conversation stream. The [hub's watcher grace period](architecture.md#resource-ownership) is a separate timer.

| Symptom                                       | How to interpret it                                                                                                                                                                                                                  |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Brief pulsing dot                             | The live stream dropped. Podium retries with backoff and allows a transient missed opening after a successful handshake. Cached rows can remain visible.                                                                             |
| **Live updates paused**                       | Repeated opens failed. The default connect timeout is 30 seconds. Once open, a separate 45-second idle timeout checks for a silent peer. The peer sends padded opening and heartbeat frames to help intermediaries flush the stream. |
| **Test** succeeds                             | The saved address and owner responded. Retry a pending live connection immediately. An active stream can recover its status after a verified list refresh. A scheduled retry alone cannot prove recovery.                            |
| Authentication, secret store or node mismatch | Surface the problem immediately. Verify the intended machine and its configuration before resuming writes.                                                                                                                           |
| `endpoint_outcome_unknown`                    | A mutation may already have reached the owner. Check the destination before retrying. Preserve the draft and [request identity](sessions.md#retries-and-duplicate-creation) where applicable.                                        |

Use the [paired host tests](../../src/test/server/podiumEndpoints.test.ts) to check duplicate IDs, local-only scope, slow peers, reconnection and stale responses. The [browser smoke workflow](../../.agents/skills/podium-e2e/SKILL.md) covers a real paired selection, mutation and return to local sessions.

## Private Dev Tunnels

[VS Code Ports](https://code.visualstudio.com/docs/debugtest/port-forwarding) defaults to private forwarding. A browser can authenticate to that tunnel independently of Agent Maestro. The primary AM makes its own requests to the owner, including when all Podium tabs are closed. See [setup on the primary](../../README.md#connect-another-machine).

### Grant and identity

The [VS Code command](../../src/commands/privateTunnelCommands.ts) accepts the forwarded HTTPS origin or its exact `/podium` link. The UI shows the normalized endpoint address. Credentials, query strings and fragments are rejected. Only a local command can grant access. A request from the browser cannot select a GitHub account or initiate login.

The [tunnel provider](../../src/server/endpoints/devTunnelAccess.ts) uses [VS Code authentication](https://code.visualstudio.com/api/references/vscode-api#authentication) with the GitHub scopes used by [VS Code Ports](https://github.com/microsoft/vscode/blob/main/extensions/tunnel-forwarding/src/extension.ts). A local user action may prompt for sign-in. Background renewal always requests the session silently. The account credential goes only to Microsoft's Dev Tunnels management service over HTTPS. Management requests reject redirects.

The management service lists tunnels by region. Match the returned cluster, port and the exact HTTPS origin derived from the service's `portUriFormat`. The hostname prefix is an alias. Before issuing a credential, verify this binding again and request only `connect` for the selected port using the [port resource](https://github.com/microsoft/dev-tunnels/blob/main/ts/src/management/tunnelManagementHttpClient.ts). A missing or mismatched grant stops the operation. The provider never silently widens access to every port. VS Code's built-in forwarding continues to host the destination.

After local confirmation the grant lasts ten minutes for a new endpoint. Saving records the tunnel ID alongside the endpoint URL in VS Code global state. A saved endpoint can be reauthorized directly. The primary verifies the association again before each token issuance. Tokens stay in memory. The remote Admin API Key remains in SecretStorage. The SPA sees only a private-access indicator and diagnostic status. Disabling clears the cached token, removing or replacing a destination retires its grant, and disconnecting stops AM from using the credential without changing the remote tunnel.

### Handshake and recovery

1. Without a grant, the ordinary `/health` check sends no credentials. With a grant, the primary obtains a `connect` token and sends only `X-Tunnel-Authorization: tunnel <connect-token>` to the bound HTTPS origin. All requests keep URL validation, DNS pinning, TLS validation and redirect refusal.
2. After AM health is verified, the primary adds `Authorization: Bearer <remote-admin-key>` and `X-AM-Peer-Hop: 1` for the node descriptor. Private pairing requires an authenticated AM node. Node identity pinning still applies. The same two credentials cover JSON, global SSE and conversation SSE.
3. Use the [tunnel authorization header](https://learn.microsoft.com/en-us/azure/developer/dev-tunnels/security#tunnel-access) separately from the AM key. Use the grant expiry as a cache hint and cap reuse at 23 hours. A request within one minute of expiry triggers renewal. Concurrent callers share issuance. A change to GitHub sessions invalidates cached access. The next opening verifies the destination and obtains a fresh port credential.
4. For ambiguous 401 or 403 responses AM checks health through the tunnel before blaming the Admin key. A rejected tunnel credential can trigger one fresh handshake and retry of a GET or an SSE opening. The detail stream retains its cursor. A message, approval, new chat or other mutation is never replayed automatically. Reconnect locally if VS Code needs user interaction.

| Symptom                                    | Recovery                                                                                                                           |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| Tunnel sign-in required                    | Run **Connect Private Dev Tunnel** on the computer named in **Endpoints**. Use the account that owns the forward, then test again. |
| Web page instead of AM health              | Verify the port and protocol in Ports. An interstitial or a different web application can also return HTML.                        |
| Address missing from the signed-in account | Verify the active forwarded URL and account. For a recreated port, copy the current link and reauthorize it.                       |
| Remote Admin API Key missing or rejected   | Set or update the remote AM key. Keep the port private.                                                                            |
| Network unreachable or identity changed    | Check connectivity or confirm the replacement host before reconnecting. A direct VPN or LAN route remains available.               |

### Verification

On 2026-12-17, a separate VS Code window used the built-in GitHub provider, found the specified VS Code-forwarded port, requested a port-specific connect credential and verified an AM `/health` response over the private tunnel. This read-only check did not send an AM key or exercise chat. The two-instance private tunnel experiment earlier that day used a CLI-issued credential and verified pairing, JSON, both SSE streams, restart and disconnect. Automated tests cover routing, renewal, mismatches, cancelled issuance and single-dispatch writes. The native provider has not been tested end to end across two physical computers or a natural token expiry.
