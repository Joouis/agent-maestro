# Podium image attachments

> **Proposed, 2026-12-23.** Baseline is Agent Maestro 3.0.1 (`d967454`). See [New Chat](../podium/sessions.md#new-chat), [drafts and delivery](../podium/experience.md#drafts-and-delivery) and the [driver matrix](../podium/drivers.md#capability-matrix) for current behavior. Track implementation on the [Podium roadmap](../podium/roadmap.md#conversations).

## Report a bug from a phone

A developer spots a clipped button in Podium and takes a screenshot. They open **New Chat**, select the agent and workspace, tap **+**, pick the screenshot, optionally describe the bug and tap **Send**. The agent receives the screenshot in the first turn. The developer can send another screenshot in the same conversation without visiting a desktop or sharing a cloud link.

## Composer

Share the picker and thumbnail strip through [ComposerBox](../../web/src/components/ComposerBox.tsx). Keep draft ownership in [NewChatPane](../../web/src/components/NewChatPane.tsx) and the [reply draft store](../../web/src/components/replyDrafts.ts) used by [Composer](../../web/src/components/Composer.tsx).

- Put **+** at the start of the lower toolbar with the accessible name **Add images**. Keep the text area full width and the 44 px Send target reachable with the keyboard open. Use the system image picker with multiple selection. Allow camera capture where available without forcing the camera to open.
- Show one horizontally scrolling row of thumbnails above the text. Tap to enlarge, remove individual images or add more. Preserve selection order. Cancelling the picker leaves the draft untouched. Announce progress and errors per image.
- Keep files and previews in tab memory. Choosing an image creates no session and sends no bytes. Count an image alone as content when storing, marking, editing, submitting or restoring a draft. Preserve it across mobile Back and session switches. On Fork, leave a draft containing images intact in the source and start the child with an empty composer. Keep existing text-only copy behavior.
- While a draft includes images, disable Steer even if the user types a caption. During a running turn keep Stop available where supported. A send shortcut must never interrupt, queue or send a caption alone. Wait for an explicit Send when idle. Preserve existing Enter and input method behavior for eligible sends.
- Recheck the destination after a change of machine, agent, model or workspace. Retire old upload references and require a fresh Send. If the new target cannot accept images, explain why and keep the draft editable. Never silently drop a screenshot or move it to another machine.

## One Send, two steps

Upload once per image so a weak connection can retry just the failed file. Keep binary data out of the existing JSON mutation requests. The following API additions are proposals.

On Send, freeze the draft revision, prepared files, destination and configuration. Both steps require the same fresh `clientRequestId`, verified `ownerNodeId` and `expectedModel`. Use the resolved model ID shown to the user. If New Chat has no resolved default or saved selection, keep the images in the draft and prompt the user to choose a supported model before uploading.

1. Upload each image to `POST /api/v1/podium/attachments` as multipart data with its position and target. Use `agentId` and `cwd` for New Chat or the session ID for a reply. The owner binds each upload to the attempt and returns an opaque `attachmentId`, verified media type, byte count and expiry. Uploading alone cannot start a turn.
2. After all uploads succeed, send the ordered, nonempty `attachmentIds` and optional `caption` to `POST /api/v1/sessions` or `POST /api/v1/sessions/{id}/messages`. Extend [sendSessionMessage](../../web/src/api.ts) to carry the attempt fields for managed image replies. Require `mode: "start"` for these replies. Reject other modes on the owner. A missing or invalid image blocks the entire message.

Image requests must omit `text`. Both [current schemas](../../src/server/schemas/podium.ts) require it, so an older host that [takes over the port](../podium/architecture.md) between upload and dispatch will reject even a captioned image. Reject mixed shapes on new hosts. Keep the complete draft on rejection and never fall back to sending the caption alone.

### Example creation request for a single screenshot

```json
{
  "agentId": "codex",
  "cwd": "/work/app",
  "ownerNodeId": "node-example",
  "expectedModel": "model-example",
  "clientRequestId": "draft-12345678",
  "attachmentIds": ["att_example"]
}
```

Preserve the existing text-only contract. In the [routes](../../src/server/routes/podiumRoutes.ts), apply the existing text length limit to captions and normalize an absent caption to empty text internally. SessionHub and each driver must accept empty or whitespace-only text only with at least one validated image, for both creation and replies. Extend [web](../../web/src/api.ts) and [agent](../../src/agents/types.ts) contracts together. Pass resolved images to drivers. Keep filenames, host paths and synthetic instructions out of the prompt.

## Delivery and recovery

### Before dispatch

Keep text, files and successful references on upload failure. On explicit retry, upload only missing or expired files. Match repeated uploads by destination, request ID, position and verified content. Reject changed content in the same slot. Edits to text, images, order or target start a new revision and request ID. Discard late upload callbacks for a retired revision. Recheck the target before proceeding.

### Once the message request leaves the browser

- Verify current Podium access, owner identity and destination authorization before consulting a receipt. If access changed after an earlier attempt, block the retry without disclosing the prior result. Keep delivery unresolved in the browser.
- In [SessionHub](../../src/agents/sessionHub.ts), extend the [creation fingerprint](../podium/sessions.md#retries-and-duplicate-creation) with owner, expected model and ordered image digests. For managed replies key the receipt by session and request ID and compare owner, expected model, mode, trimmed caption and ordered digests. Keep the reference-to-digest mapping with the receipt. Check it before requiring live files. Coalesce identical in-flight requests, reject conflicting input and replay settled results without dispatching. On creation replay, check the session still exists. Report terminal removal and offer recovery instead of recreating the row.
- Atomically reserve the entire attachment set with the operation. Release the reservation on a confirmed failure before dispatch. On success or possible dispatch, consume the references permanently. A missing receipt cannot make consumed references valid again. Restart invalidates all staged IDs.
- For a lost response, allow explicit Retry with the original request and IDs for two minutes from the first message attempt. The browser's 90-second timeout leaves about 30 seconds to start a retry. Recheck the deadline on tap and on return from the background. The owner's two-minute retention starts at settlement.
- Return to uploading only when the owner confirms the original attempt failed before dispatch. An uncertain receipt blocks another dispatch. If a different host rejects Retry, the original outcome remains unknown. Keep the draft and never re-upload automatically or reuse the attempt for a new send.
- After the deadline, a restart or an unresolvable outcome, keep the draft and show a duplicate warning. Have the user inspect the session list or conversation before deliberately sending as a new attempt. A later event with the same caption or image count cannot confirm delivery. Never auto-resend on reconnect.

### First-turn recovery

HTTP 201 can precede a first-turn failure. In [App](../../web/src/App.tsx), retain the submitted revision and files independently of the visible pane, keyed by attempt and then by returned session. Show an optimistic image count and a recovery action even when the caption is empty. If the session disappears before its first recorded prompt, offer recovery from the list even after mobile Back. Preserve the destination and any newer edits. Release the pending copy when the first prompt is recorded or the user discards it. Signing out or reloading clears tab memory.

## Driver support and history

Advertise image input separately for creation and idle sends. Treat a missing capability as unsupported. Enable each path only after verifying a real image reaches the model.

For a new dispatch, serialize the final writer and model checks with other starts and configuration changes through native submission. Reject a busy reply or a mismatch between `expectedModel` and the effective model, even if both support images. Keep the draft, show the changed target and require a fresh Send. In Codex, `mode: "start"` skips steering but can still call `turn/start`.

For New Chat, reject a conflicting `config.model` before creation. Pass `expectedModel` as the requested model even when `config.model` is omitted. After native initialization and before sending any prompt or image, compare the client's confirmed model with `expectedModel` using resolved IDs. If the model differs or cannot be confirmed, release the provisional runtime, keep the draft and report a pre-dispatch failure. Echoing the requested value locally cannot establish the active model.

| Path                                                             | Current input                   | Proposed change                                                               |
| ---------------------------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------- |
| [Codex](../../src/agents/drivers/codexDriver.ts)                 | Text items in `turn/start`      | Verify native image items for both a new thread and a resumed managed thread. |
| [Claude Code](../../src/agents/drivers/claudeStreamClient.ts)    | A string in `message.content`   | Verify ordered image and optional text blocks in the CLI stream.              |
| [Copilot and Antigravity](../../src/agents/drivers/acpClient.ts) | Text blocks in `session/prompt` | Verify negotiated ACP image support for each client and model.                |

Keep [external replies](../podium/drivers.md#external-reply-protocol), steering and question answers text-only initially. If a native input uses an owner-created path, verify read access with existing permissions, when the client finishes reading and whether resume needs the file. Disable that path if safe cleanup cannot be established. Never broaden workspace access.

Preserve image-only turns in native transcript parsing and `user_message` events. Show an image count when pixels are unavailable. Use it for the title fallback and turn navigator too. Keep image bytes out of SSE, session lists and notifications. Later, enable tap-to-open history through a session-authorized read when the native record exposes a recoverable image.

## Storage and routing

- P0 supports the host serving Podium, including a phone connected through Podium Anywhere. Disable images for [paired machines](../podium/endpoints.md#routing-and-identity) before upload. Peer support requires both ends to advertise it, Admin authentication, a verified owner identity and bounded binary forwarding through the primary.
- Apply [Podium access and origin rules](../../README.md#access-and-authentication) before accepting uploads. Before staging and again at dispatch, verify the owner identity and authorize the canonical workspace with `authorizeWorkspaceCwd` or check access to the selected session. Bind references to that destination and attempt. Reject arbitrary paths, URLs and references from another session.
- Use one metadata policy and shared test fixtures in the browser and on the owner. Allow image structure, pixels, transparency, density and color information. EXIF (including GPS), XMP, comments, text blocks, embedded thumbnails and unrecognized metadata require normalization. In the browser, apply orientation and re-encode those images before upload. Preserve conforming screenshots unchanged and reuse prepared bytes on retry. Reject nonconforming or unverifiable files before staging. Direct API clients must normalize such files themselves.
- Store staged bytes privately outside the workspace. Exclude bytes and original filenames from Podium logs. Native clients and providers can retain copies. The [Maestro proxy diagnostics](../llm-compatibility.md#diagnostic-logs) can currently include inline images in debug output or workspace error logs. Require image redaction in both channels before enabling a proxied path.
- Proposed starting limits are four images per turn, 4 MiB and 16 megapixels per image, subject to tighter driver limits. Start with static PNG, JPEG and WebP. Preserve screenshot detail. Offer local conversion for oversized or unsupported photos when the browser can decode them. Show the result before Send. Validate actual format, dimensions and streamed byte limits on the owner.
- Bound total temporary storage. Expire unused uploads after a proposed 15 minutes. This limit applies only to staging. Protect reserved files until the driver finishes reading, then delete consumed bytes. Sweep abandoned files on startup. Release browser object URLs on removal, draft disposal and sign-out.

## Rollout and acceptance

- **P0** covers phone selection, preview, removal, first turns, idle follow-ups and retries for verified managed Codex and Claude Code paths. On iOS Safari and Android Chrome, send a screenshot containing a unique label absent from the prompt and filename. Verify the agent reads it, exactly one session appears and a second image reaches the same session.
- **P0 driver checks** include an idle session becoming busy during upload and a vision model through the Maestro proxy. Check debug output and generation failure diagnostics for image data. Inspect each CLI's native records and replay after cleanup. If images are inline, test records larger than the bounded metadata scans for title, turn boundaries, status and image counts. Keep bytes out of replay events.
- **P0 draft tests** cover a failed second upload, image-only Back → 201 → session removal, recovery from the list, Fork, a caption during a running turn, unsupported writers and text-only sends.
- **P0 delivery tests** lose creation and reply responses on both sides of the retry deadline and across restart. Combine Back, lost 201 and removal before retry. Verify recovery without duplicate dispatch or a resurrected row. For both routes, lose a captioned send response and retry after an older host takes over. Verify the rejection leaves the original outcome unresolved, preserves the draft and triggers no upload.
- **P0 model tests** cover an absent default, a resolved default, conflicting configuration and a native fallback or missing model confirmation. Switch between two supported models in another tab during upload. Verify that a mismatch stops delivery before either model receives the image.
- **P0 validation tests** cover changed order, expired or cross-session IDs, revoked workspace access, owner changes and cleanup. Check that both ends agree on an unchanged phone screenshot, a PNG with text metadata and an oriented photo with GPS. The last two must pass after normalization and fail in their original form.
- **P1** adds desktop paste and drop, recoverable history previews and verified ACP support. **P2** adds cropping and annotation.
