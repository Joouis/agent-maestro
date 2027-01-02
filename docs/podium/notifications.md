# Podium notifications and installed apps

A tab can show immediate activity while it receives live events. Mobile operating systems can suspend that tab as soon as the user switches apps or locks the screen. Web Push lets AM continue watching selected activity and reach an enrolled device through its browser's push service. The host running AM must stay available.

See [installation and notification setup](../../README.md#install-podium-and-enable-notifications) for user actions. The [v3 device results](../v3-release-checklist.md#4-operating-systems-and-browsers) record the original coverage. Follow [verification](#verification) when testing changes on a device.

## Delivery paths

| Path                                   | Source                                                                                                             | Lifetime                                                                                    |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| In-app status and approval cards       | Browser event streams                                                                                              | While the browser can receive updates                                                       |
| Optional browser notification fallback | Events observed in that browser with local preferences                                                             | Requires an active page. It cannot keep an external approval waiting after the page closes. |
| Web Push                               | [NotificationManager](../../src/server/notifications/notificationManager.ts) on the host where the device enrolled | Can operate with every tab closed while the subscription stays eligible                     |

The primary combines local and [paired session activity](endpoints.md#demand-and-recovery). A device enrolled with that primary needs no separate peer registration to receive those alerts. Notification delivery and the ability to approve an external Claude request on a particular host have different scopes.

## Enrollment and persistence

1. The [notification dialog](../../web/src/components/NotificationsModal.tsx) checks browser support, permission, standalone state and the current registration. The server's `GET /api/v1/notifications/config` reads configuration without creating a VAPID key. Ask for permission from a user gesture. On iOS and iPadOS, open the installed Home Screen app and sign in there first.
2. On explicit enrollment, obtain the application server public key through `POST /api/v1/notifications/vapid-key`, subscribe through the service worker and register the subscription with AM. The registration belongs to the browser origin. A different tunnel URL needs a new enrollment.
3. The server keeps per-port metadata in `podium-push-subs-<port>.json` under VS Code global storage. Sensitive subscription material and the VAPID keypair live in `SecretStorage`. The browser keeps local registration references and fallback preferences. None of these belong in the [portable pins file](experience.md#pins-and-recent-visits).
4. Registration records refer to a control authentication revision. Reloading VS Code with the same configuration can preserve enrollment. Changing the Admin credential can require re-enrollment. Follow the [control access policy](../../README.md#access-and-authentication) independently of model client settings. The browser signs in to the AM where the device is registered.
5. Reconcile the current subscription with AM on return. A service worker can attempt a replacement on `pushsubscriptionchange`. An expired or revoked registration must not be silently recreated by a stale update. Explicitly enable again if recovery cannot match the device.

Each device has a label, preferences and delivery health. Approvals, questions, errors and **Reply finished** are all on by default; **Reply finished** can be toggled off per device while approvals, questions and errors remain active whenever the device is unmuted. Muting preserves registration. Removing a device revokes its subscription on AM. **Clear Podium Push Subscriptions** resets the registrations on the current port.

## From a session update to a notification

```mermaid
sequenceDiagram
    participant H as Local hub or peer
    participant N as Primary AM
    participant G as Browser push service
    participant W as Service worker
    participant B as Podium
    H->>N: Snapshot followed by session changes
    N->>N: Compare state and apply device preferences
    N->>G: Encrypted notification
    G-->>N: Gateway result
    G-->>W: Deliver when possible
    W->>W: Display redacted alert
    W->>B: Focus or open the selected session on tap
    B->>N: Open Podium on the primary and refresh state
```

- Establish a baseline before interpreting changes. Reconnecting a peer or receiving a cached snapshot must not announce the entire backlog. Track outstanding interaction IDs and prior session status to distinguish a new request from an unchanged card.
- A new approval or question can notify the device. A transition into error or a new terminal error can report failure. A completion triggers immediately on an observed running-to-idle transition without foreground pending interactions, or after a short (~2 s) debounce on a foreground waiting-to-idle transition (cancelled if the session resumes running, waits again, or enters error). Error and completion alerts are mutually exclusive on the same update. A first sighting of idle history is insufficient.
- Confirmed subagent sessions and programmatic (`exec`, `sdk`, `sdk-cli`) runs are excluded from all notification kinds; subagent approvals that bubble up onto a non-excluded parent session still notify on the parent. Claude Away Mode also passes through hooks for confirmed subagent and programmatic sessions so non-interactive callers are never held waiting on a filtered alert.
- Bound tracked sessions, recent request keys, pending work and concurrent delivery. Apply cooldowns so repeated status updates do not flood the device. A stale result for a replaced registration must never overwrite the replacement's health.
- Keep lock-screen text to an agent label and event type. Exclude session titles, paths, commands and prompts. The [service worker](../../web/public/sw.js) chooses a Podium destination on tap. It prefers an existing page, otherwise opens a new one. The page rechecks authentication and session state. The alert itself cannot approve a request.

The [Web Push implementation](../../src/server/notifications/webPushCrypto.ts) uses Node crypto for VAPID and `aes128gcm` payloads. [Push transport](../../src/server/notifications/pushTransport.ts) sends directly to the approved gateway with bounded responses and deadlines. It does not depend on a third-party push account or the model proxy. Environments requiring a corporate HTTP proxy may prevent direct delivery.

### Actionable and observed requests

The [shared alert selector](../../src/agents/interactionSignals.ts) prefers live control requests. A driver can also report an [observed native prompt](drivers.md#recorded-interactions) in a running session. Use its stable ID and event kind for deduplication across timestamp changes, initial snapshot buffering and peer reconnects. Older peers can still report only a waiting status. Both server push and browser fallback distinguish questions from approvals and deliver them whenever the device or tab is unmuted.

The first current peer snapshot establishes the notification baseline. Requests received live during that snapshot can still alert. Later reconnects compare pending requests against the previous state, including questions opened during the outage. A stale cache cannot establish a baseline. For overlapping Copilot approvals, the first observed ID and up to 127 additional IDs let each request alert separately.

Only the driver can establish a pending request. Rendering a historical card never triggers delivery. A prompt that opens and closes between scans may appear only in history. If the original client never records a decision or exposes a live request, Podium cannot reconstruct it from a tool's exit code.

## Presence and Away Mode

An enrolled device can justify keeping file watchers alive. Holding an external permission prompt requires stronger evidence that somebody could respond.

| Decision                                     | Conditions                                                                                                                                                                                                     |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keep background watchers                     | An eligible, unmuted registration matches current authentication, has fewer than five consecutive failures and has been updated or accepted by the gateway within 30 days. Delivery keys must be usable.       |
| Count a push device as an approval responder | The device is unmuted and authorized, with working delivery keys, zero consecutive failures and a gateway acceptance within seven days. A newly saved registration by itself is insufficient.                  |
| Hold a new local Claude permission hook      | The user enabled Away Mode on that host and it has an interactive browser subscriber, an eligible push responder, or a connected Primary signaling an active direct responder. The host must still be running. |

A push service accepting a message cannot prove that a person saw it. A failed delivery can remove the last approval responder while ordinary background monitoring remains active. The preference for Away Mode persists independently of its current effectiveness. Losing the last responder starts a short disconnect grace period for held requests, normally 15 seconds. A timely reconnect can cancel release. Otherwise let the native client handle the prompt. See [external approvals](drivers.md#claude-external-approvals).

A background subscription and an inbound peer connection do not count as interactive browsers on their own. When a primary with an active direct responder (an open browser tab or a verified approval push device) pairs with an updated peer advertising `peer_responder`, the primary forwards its direct responder availability over its global SSE stream and `PUT /api/v1/podium/peer-responder` so [Fleet Away Mode](endpoints.md#fleet-parity-and-primary-switching) can hold remote Claude approval hooks without restarting streams. Removing the last eligible background subscription releases its demand on the hub and on remote streams.

## Delivery recovery

| Observation                                           | Next step                                                                                                                                    |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Permission denied or unsupported                      | Check the browser permission and installed-app context. Use in-page controls where Web Push is unavailable.                                  |
| Gateway accepted the test but the phone stayed silent | Check OS notification settings, focus modes and the installed app's origin. Verify delivery on a real locked device.                         |
| Gateway returned 404 or 410                           | AM removes the expired subscription. Enable again on the device.                                                                             |
| VAPID mismatch or an authentication revision changed  | Refresh the registration from the authorized app. The server must not count obsolete delivery evidence as current.                           |
| Repeated transient failures                           | Check direct gateway reachability and send a test after connectivity returns. A subscription at the failure limit stops sustaining watchers. |

## Updates and caching

An installed Podium window can stay in memory across an extension update. Returning from the background can bring the same JavaScript back to the foreground. The service worker handles notifications and subscription synchronization. It does not serve a cached application shell.

The SVG favicon keeps a dark wand in both browser color schemes. The in-page logo follows the Podium theme. Vite embeds the 180 × 180 Apple touch PNG in the page so the Home Screen installer can read it without another request through a private tunnel. The manifest and notification icons still use the PNG files under `/podium/icons/`.

[Static routes](../../src/server/routes/staticRoutes.ts) use revalidation for the entry page, manifest, worker and other stable filenames. Content-hashed assets can be cached immutably. [Vite](../../web/vite.config.ts) supplies a build identifier so two builds with the same extension version can be distinguished.

[Doctor](../../web/src/components/DoctorModal.tsx) is available in the initial bundle. It shows the loaded web build. The refresh icon reruns diagnostics for the selected machine. Switching machines never changes which host serves the page.

Podium checks the primary host's entry page without using the browser cache when the global stream opens or reconnects, the page returns to the foreground, the user refreshes the session list (including pull-to-refresh), or Doctor opens. Compare build IDs for equality so a rebuild at the same version or a rollback can trigger an update. A marked page can recognize an older production shell by its Podium entry script and missing build ID. Otherwise fall back to the primary AM version.

A failed or inconclusive check preserves the last verified result and retries once after five seconds. A new check, hiding the page, signing out or closing the page cancels a pending retry. Checks never reload the page automatically.

A mismatch adds a blue arrow to the Doctor entry and shows **Update** in the footer. Only an explicit click reloads the current URL. Podium asks for confirmation when there is unsaved work or a pending interaction in the open conversation. Reinstalling the PWA is unnecessary for an ordinary page update.

## Verification

[Manager tests](../../src/test/server/notificationManager.test.ts) cover event transitions, registration and responder changes. [Crypto](../../src/test/server/webPushCrypto.test.ts), [transport](../../src/test/server/pushTransport.test.ts) and [browser tests](../../web/src/utils/notifications.test.ts) cover the other boundaries. For installed-app validation, exercise permission, lock-screen content, tap routing, subscription removal and a same-version update on the target device.
