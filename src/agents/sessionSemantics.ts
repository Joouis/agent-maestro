import type { UnifiedEvent, UnifiedSession } from "./types";

/** Maximum length (in UTF-16 code units) for normalized session titles. */
export const MAX_SESSION_TITLE_LENGTH = 140;

/** URL-safe opaque task identifier pattern (never contains `/` or `:`). */
export const SAFE_TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;

/** Maximum UTF-16 length for opaque task control/link identifiers in `SessionTask`. */
export const MAX_TASK_IDENTIFIER_LENGTH = 256;

/** Collapses runs of whitespace to single spaces and trims both ends. */
export function normalizeSessionTitle(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

/**
 * Derives the title for a forked session. Uses `explicitTitle` when non-empty
 * after normalization; otherwise appends `" (fork)"` to `sourceTitle` while
 * staying within `MAX_SESSION_TITLE_LENGTH`.
 */
export function deriveForkTitle(
  sourceTitle: string | undefined,
  explicitTitle?: string,
): string {
  if (explicitTitle) {
    const normalized = normalizeSessionTitle(explicitTitle);
    if (normalized.length > 0) {
      return normalized.slice(0, MAX_SESSION_TITLE_LENGTH);
    }
  }
  const base = normalizeSessionTitle(sourceTitle ?? "") || "Untitled session";
  const suffix = " (fork)";
  const maxBaseLen = Math.max(1, MAX_SESSION_TITLE_LENGTH - suffix.length);
  const clipped =
    base.length > maxBaseLen ? base.slice(0, maxBaseLen).trimEnd() : base;
  return `${clipped || "Session"}${suffix}`;
}

/**
 * True when a session is a confirmed subagent (including orphaned native
 * subagents without a resolved `lineage.parentSessionId`), which must stay
 * strictly read-only across all mutation paths and excluded from sidebar pins
 * and unread-result tracking.
 */
export function isConfirmedSubagentSession(
  session: Pick<UnifiedSession, "lineage" | "source"> | undefined,
): boolean {
  if (!session) {
    return false;
  }
  return (
    session.lineage?.relation === "subagent" || session.source === "subagent"
  );
}

/**
 * Identifies transcript events that open a visible conversation turn.
 * Passive `agent_notice` events (`opensTurn !== true`) are turn-neutral;
 * autonomous follow-up notices (`opensTurn === true`) open a turn so windowing,
 * TurnJournal slicing, TurnPresentation grouping, and TurnChanges attribute
 * autonomous replies cleanly without polluting human-prompt indexing (`promptIndex`).
 */
export type TurnOpenerEvent = Extract<
  UnifiedEvent,
  { type: "user_message" | "agent_notice" }
>;

export function isTurnOpener<
  T extends Pick<UnifiedEvent, "type"> & { opensTurn?: boolean },
>(event: T): event is Extract<T, { type: "user_message" | "agent_notice" }> {
  return (
    event.type === "user_message" ||
    (event.type === "agent_notice" && event.opensTurn === true)
  );
}

/**
 * True when an event is a passive `agent_notice` (completion or status notice
 * that did NOT wake the session into an autonomous follow-up turn).
 */
export function isPassiveAgentNotice<
  T extends Pick<UnifiedEvent, "type"> & { opensTurn?: boolean },
>(event: T): event is Extract<T, { type: "agent_notice" }> {
  return event.type === "agent_notice" && event.opensTurn !== true;
}
