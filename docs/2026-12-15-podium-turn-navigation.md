# P2.1 · Turn navigation

Implemented on v3 · 2026-12-15 · [Requirements](v3-requirements.md#p2--working-within-a-conversation) · [Paging](2026-12-09-podium-phase1-design.md#history-paging)

## Interaction

A compact Turns button in the conversation header opens a scrollable prompt list. At desktop width anchor the list to the header. On phones open a bottom sheet with generous tap targets. Each entry previews a user prompt, including the current turn, with a timestamp and an indication of the visible turn. Distinguish repeated text by occurrence. Provide a direct jump and previous/next controls for keyboard and touch users. Preserve the existing jump-to-latest action and avoid stealing normal text selection or composer shortcuts. Dismiss with Escape, backdrop or Close and restore focus. Close when switching sessions.

## History and positioning

Derive entries from the current ordered transcript. Follow the existing turn boundary convention. Consecutive user inputs with a common native turn ID share a turn number. Every user prompt has a separate jump and preview, including steering inputs. Key each destination by the session and message ID and disambiguate repeated IDs by sequence. Display an occurrence suffix for additional prompts in the same turn. If replay changes sequence numbers, restore by ID alone only for a unique message in both windows. Use a fallback label when text is empty. Without a turn ID each prompt starts a turn. Previews use plain text. Show how many turns are loaded, without treating the oldest loaded prompt as the first in history. A Load earlier action in the open list reuses the ten-turn pagination request, pending guard and retry. Do not download all history on opening the list. Keep the current selection stable while a page prepends, live data arrives, or an unmounted request completes.

Jump within the transcript scroll container using the prompt element's identity. Anchor its body at the reading edge, limited by the bottom of the scroll range, avoiding date dividers and the composer. Reuse P0 reading positions and layout correction. Jumps must not automatically page or snap to the newest message when a reply grows above the reader. A jump clamped to the end keeps following paused, even during streaming. Following resumes only on manual scrolling to the end or using Scroll to latest. Use the last explicit target for successive jumps even if several prompts share the same bottom-clamped position. After a manual scroll, identify the current prompt at the reading edge. Step only among loaded prompts and offer Load earlier at the boundary. Ignore a target that disappeared during a reset. Keep external drafts and live subscriptions intact.

## Verification

Check same-turn appends, untagged prompts, duplicate text and IDs, blank previews, bottom-clamped jumps during streaming, empty and long conversations, loading/retrying an earlier page, direct/back/forward jumps, prepends and a stream reset. Verify scroll position with actual browser geometry at phone and desktop widths, including keyboard dismissal, focus, no horizontal overflow and live appends while reading an older turn.
