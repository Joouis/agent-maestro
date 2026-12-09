import { ArrowDown, ArrowLeft, Folder, Loader2, Radio } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ConnectionState, UnifiedEvent, UnifiedSession } from "../types";
import { TranscriptBlockView, buildTranscriptBlocks } from "./TranscriptItem";

interface TranscriptPaneProps {
  session: UnifiedSession | null;
  events: UnifiedEvent[];
  loading: boolean;
  connectionState: ConnectionState;
  onBackMobile: () => void;
}

const NEAR_BOTTOM_THRESHOLD_PX = 96;

export function TranscriptPane({
  session,
  events,
  loading,
  connectionState,
  onBackMobile,
}: TranscriptPaneProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  const [showJumpButton, setShowJumpButton] = useState(false);

  const blocks = useMemo(
    () => buildTranscriptBlocks(events, session?.status === "running"),
    [events, session?.status],
  );

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    el.scrollTo({ top: el.scrollHeight, behavior });
    pinnedRef.current = true;
    setShowJumpButton(false);
  }, []);

  // Reset auto-scroll when switching sessions.
  useEffect(() => {
    pinnedRef.current = true;
    setShowJumpButton(false);
  }, [session?.id]);

  // Auto-scroll when new events arrive while pinned near the bottom.
  useEffect(() => {
    if (pinnedRef.current) {
      scrollToBottom("auto");
    }
  }, [events.length, scrollToBottom]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= NEAR_BOTTOM_THRESHOLD_PX;
    pinnedRef.current = nearBottom;
    setShowJumpButton(!nearBottom);
  };

  if (!session) {
    return (
      <main className="hidden flex-1 flex-col items-center justify-center bg-zinc-50 px-6 text-center md:flex dark:bg-zinc-950">
        <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border border-zinc-200 bg-white text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400">
          <Radio className="h-5 w-5" />
        </div>
        <h2 className="text-sm font-semibold text-zinc-800 dark:text-zinc-200">
          Select a session to watch live
        </h2>
        <p className="mt-1 max-w-xs text-xs leading-relaxed text-zinc-500 dark:text-zinc-400">
          Pick any Codex Desktop or CLI session from the sidebar. Messages,
          reasoning, and tool executions stream automatically.
        </p>
      </main>
    );
  }

  return (
    <main className="relative flex h-full min-w-0 flex-1 flex-col bg-zinc-50 dark:bg-zinc-950">
      <header className="flex items-center gap-2.5 border-b border-zinc-200 bg-white px-3 py-2.5 md:px-5 dark:border-zinc-800 dark:bg-zinc-900">
        <button
          type="button"
          onClick={onBackMobile}
          aria-label="Back to sessions"
          className="rounded-lg p-1.5 text-zinc-600 transition hover:bg-zinc-100 md:hidden dark:text-zinc-300 dark:hover:bg-zinc-800"
        >
          <ArrowLeft className="h-5 w-5" />
        </button>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              {session.title}
            </h2>
            {session.status === "running" && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                <Loader2 className="h-3 w-3 animate-spin" />
                Running
              </span>
            )}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
            <span className="uppercase tracking-wide">
              {session.agentId} · {session.source}
            </span>
            {session.cwd && (
              <span className="flex min-w-0 items-center gap-1 truncate">
                <Folder className="h-3 w-3 shrink-0 opacity-70" />
                <span className="truncate font-mono">{session.cwd}</span>
              </span>
            )}
            <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-[10px] dark:bg-zinc-800">
              Read-only live watch
            </span>
          </div>
        </div>

        <div
          className="hidden shrink-0 items-center gap-1.5 rounded-full border border-zinc-200 px-2.5 py-1 text-[11px] text-zinc-600 sm:flex dark:border-zinc-700 dark:text-zinc-300"
          title="SSE connection status"
        >
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              connectionState === "connected"
                ? "bg-emerald-500"
                : connectionState === "reconnecting"
                  ? "animate-pulse bg-amber-500"
                  : "bg-zinc-400"
            }`}
          />
          {connectionState === "connected"
            ? "Connected"
            : connectionState === "reconnecting"
              ? "Reconnecting..."
              : "Offline"}
        </div>
      </header>

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto px-3 py-4 md:px-6"
      >
        <div className="mx-auto max-w-3xl space-y-3 pb-10">
          {loading && blocks.length === 0 ? (
            <div className="flex items-center justify-center gap-2 py-16 text-xs text-zinc-500 dark:text-zinc-400">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading transcript...
            </div>
          ) : blocks.length === 0 ? (
            <div className="py-16 text-center text-xs text-zinc-500 dark:text-zinc-400">
              Waiting for messages in this session...
            </div>
          ) : (
            blocks.map((block) => (
              <TranscriptBlockView
                key={
                  block.kind === "work_log"
                    ? block.key
                    : `${block.kind}-${block.seq}`
                }
                block={block}
              />
            ))
          )}
        </div>
      </div>

      {showJumpButton && (
        <button
          type="button"
          onClick={() => scrollToBottom("smooth")}
          className="absolute right-4 bottom-5 flex items-center gap-1.5 rounded-full bg-zinc-900 px-3.5 py-2 text-xs font-medium text-white shadow-lg transition hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
        >
          <ArrowDown className="h-3.5 w-3.5" />
          Jump to latest
        </button>
      )}
    </main>
  );
}
