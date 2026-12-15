# P1.2 · Pinned and recently visited sessions

Implemented on v3 · 2026-12-15 · [Requirements](v3-requirements.md#p1--finding-and-switching-sessions)

## What users see

Pin or unpin from any visible session row with a labeled touch target. New pins go first. All and By project show the same ordered Pinned section above their remaining rows. Remove pinned IDs from the rest of each list. Keep machine, agent and text filters. Activity keeps its own eligibility and priority order. Pin status remains visible there. Do not duplicate a row, including when results contain duplicate IDs.

A compact Recently visited strip in a fixed footer outside the scrolling list links to at most three distinct sessions this tab actually opened. Selecting an item moves it to the front. Background updates, tab focus, pin hydration and preloading never reorder it. Respect active machine, agent and text filters. A shortcut can open a session outside Activity without changing the view. Shortcuts are separate navigation, with full accessible names. Do not persist visits over reload. Drop transient state on sign-out, session deletion, machine removal (including `endpoint_removed`) and replacement.

## Portable preferences

Only the primary AM writes `~/.agent-maestro/podium.json`. A versioned object stores an ordered array of pins. Each pin carries an agent-qualified native session ID and, for a peer, the paired host's stable node ID. Omit node ID for a local pin. A remote pin stays remote even when imported on the former peer. Local pins use local identity so copying the file to another host works. Never persist per-installation endpoint IDs, titles, credentials, history, drafts or recent visits. Leave unresolved pins on disk. Resolve them again after pairing or refresh when the owning session is available. Never bind a pin by hostname, URL, title or an old, reused endpoint ID.

Expose an Admin-policy read and a pin/unpin mutation on `/api/v1/podium/pins`. Forbid peer-hop callers. Use the AM's paired node identity, validate the current target on pin and refuse stale or mismatched peers. Send the expected peer identity on remote changes. Do not silently discard other pins on updates. Serialize read-modify-write operations on the primary server, deduplicate, bound file size and count, write a private temporary file then atomically rename. Treat missing files as empty. Report malformed or unsupported files without overwriting. Refuse symlinks and non-regular files. Do not follow client-supplied paths. An isolated test must never touch a real preference file.

Read the shared order on load, manual refresh, every global stream open (including reconnect), machine changes and return to a visible tab. Notify other open tabs of pin changes using a data-free invalidation on the existing global stream. Ignore stale reads after later updates or sign-out. If a pin is outside the loaded discovery window, look up its session metadata by ID without opening a transcript. Keep failures local to the pin. Provide an Unpin action for unavailable pins using their exact stored references, even when the peer is offline. At the 50-pin limit reject additions with a visible error and keep all existing pins. A disabled, unpaired, mismatched or unavailable destination must not redirect to a different session. Browsers on older hosts retain browsing even without the pins API.

## Verification

Use private home directories and isolated machines. Check pin order, unpin, filtered and grouped views, an ineligible Activity item, duplicate delivery and two browser tabs including a missed notification during reconnect. An unauthenticated remote browser stays at the standard sign-in gate. Restart and copy the JSON to a second primary with a different endpoint ID, then verify resolution by node and session. Cover malformed state, missing peers, concurrent mutations, no accidental client secrets and older history. Check three recent visits, background activity, mobile Back and desktop keyboard navigation.
