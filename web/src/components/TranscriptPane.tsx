import {
  ArrowDown,
  ArrowLeft,
  Folder,
  Loader2,
  Radio,
  ShieldAlert,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type {
  ConnectionState,
  InteractionReply,
  PendingInteraction,
  PodiumSettings,
  SendMessageMode,
  UnifiedEvent,
  UnifiedSession,
} from "../types";
import { Composer } from "./Composer";
import { InteractionCard } from "./InteractionCard";
import { TranscriptBlockView, buildTranscriptBlocks } from "./TranscriptItem";

interface TranscriptPaneProps {
  session: UnifiedSession | null;
  events: UnifiedEvent[];
  pendingInteractions: PendingInteraction[];
  loading: boolean;
  connectionState: ConnectionState;
  globalConnectionState: ConnectionState;
  podiumSettings: PodiumSettings | null;
  onBackMobile: () => void;
  onRefreshSession: () => Promise<UnifiedSession | undefined>;
  onSendMessage: (text: string, mode?: SendMessageMode) => Promise<void>;
  onInterruptTurn: () => Promise<void>;
  onRespondInteraction: (
    requestId: string,
    reply: InteractionReply,
  ) => Promise<void>;
  onToggleAwayMode: (awayMode: boolean) => Promise<void>;
  onOpenRemoteApprovalModal: () => void;
}

const NEAR_BOTTOM_THRESHOLD_PX = 96;

function controlModeLabel(session: UnifiedSession): string {
  if (session.controlMode === "attached") {
    return "Attached";
  }
  if (session.lockState === "busy") {
    return "Busy · live watch";
  }
  if (session.controlMode === "managed") {
    return "Managed";
  }
  return session.capabilities.sendMessage
    ? "Live watch · interactive"
    : "Read-only live watch";
}

export function TranscriptPane({
  session,
  events,
  pendingInteractions,
  loading,
  connectionState,
  globalConnectionState,
  podiumSettings,
  onBackMobile,
  onRefreshSession,
  onSendMessage,
  onInterruptTurn,
  onRespondInteraction,
  onToggleAwayMode,
  onOpenRemoteApprovalModal,
}: TranscriptPaneProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  const [showJumpButton, setShowJumpButton] = useState(false);

  const isSessionActive =
    session?.status === "running" ||
    session?.status === "waiting_approval" ||
    session?.status === "waiting_question";

  const blocks = useMemo(
    () => buildTranscriptBlocks(events, isSessionActive),
    [events, isSessionActive],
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

  // Auto-scroll when new events or pending interactions arrive while pinned near the bottom.
  useEffect(() => {
    if (pinnedRef.current) {
      scrollToBottom("auto");
    }
  }, [events.length, pendingInteractions.length, scrollToBottom]);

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
      <main className="hidden flex-1 flex-col items-center justify-center bg-slate-50/70 px-6 text-center md:flex dark:bg-slate-950">
        <div className="mb-3.5 flex h-12 w-12 items-center justify-center rounded-2xl border border-indigo-200/70 bg-gradient-to-br from-indigo-50 to-blue-50 text-indigo-600 shadow-xs dark:border-indigo-500/25 dark:from-indigo-950/60 dark:to-slate-900 dark:text-indigo-400">
          <Radio className="h-5 w-5" />
        </div>
        <h2 className="text-sm font-semibold tracking-tight text-slate-800 dark:text-slate-100">
          Select a session to watch live
        </h2>
        <p className="mt-1.5 max-w-xs text-xs leading-relaxed text-slate-500 dark:text-slate-400">
          Pick any Codex or Claude Code session from the sidebar. Messages,
          reasoning, and tool executions stream automatically.
        </p>
      </main>
    );
  }

  const waitingForApproval =
    session.status === "waiting_approval" ||
    pendingInteractions.some((p) => p.kind !== "user_input");
  const waitingForQuestion =
    !waitingForApproval &&
    (session.status === "waiting_question" || pendingInteractions.length > 0);

  return (
    <main className="relative flex h-full min-w-0 flex-1 flex-col bg-slate-50/70 dark:bg-slate-950">
      <header className="flex items-center gap-2.5 border-b border-slate-200/80 bg-white/90 px-3 py-2.5 backdrop-blur-sm md:px-5 dark:border-slate-800/80 dark:bg-slate-900/90">
        <button
          type="button"
          onClick={onBackMobile}
          aria-label="Back to sessions"
          className="rounded-lg p-1.5 text-slate-600 transition hover:bg-slate-100 md:hidden dark:text-slate-300 dark:hover:bg-slate-800"
        >
          <ArrowLeft className="h-5 w-5" />
        </button>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-sm font-semibold tracking-tight text-slate-900 dark:text-slate-100">
              {session.title}
            </h2>
            {waitingForApproval ? (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800 ring-1 ring-amber-200/80 dark:bg-amber-950/60 dark:text-amber-300 dark:ring-amber-800/60">
                <ShieldAlert className="h-3 w-3" />
                Approval needed
              </span>
            ) : waitingForQuestion ? (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800 ring-1 ring-amber-200/80 dark:bg-amber-950/60 dark:text-amber-300 dark:ring-amber-800/60">
                <ShieldAlert className="h-3 w-3" />
                Input needed
              </span>
            ) : session.status === "running" ? (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 ring-1 ring-emerald-200/70 dark:bg-emerald-950/60 dark:text-emerald-300 dark:ring-emerald-800/60">
                <Loader2 className="h-3 w-3 animate-spin" />
                Running
              </span>
            ) : null}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-slate-500 dark:text-slate-400">
            <span className="font-medium uppercase tracking-wide text-slate-600 dark:text-slate-300">
              {session.agentId} · {session.source}
            </span>
            {session.cwd && (
              <span className="flex min-w-0 items-center gap-1 truncate">
                <Folder className="h-3 w-3 shrink-0 opacity-70" />
                <span className="truncate font-mono">{session.cwd}</span>
              </span>
            )}
            <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
              {controlModeLabel(session)}
            </span>
          </div>
        </div>

        <div
          className="hidden shrink-0 items-center gap-1.5 rounded-full border border-slate-200/90 bg-slate-50/70 px-2.5 py-1 text-[11px] font-medium text-slate-600 sm:flex dark:border-slate-700/80 dark:bg-slate-800/60 dark:text-slate-300"
          title="SSE connection status"
        >
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              connectionState === "connected"
                ? "bg-emerald-500"
                : connectionState === "reconnecting"
                  ? "animate-pulse bg-amber-500"
                  : "bg-slate-400"
            }`}
          />
          {connectionState === "connected"
            ? "Connected"
            : connectionState === "reconnecting"
              ? "Reconnecting..."
              : "Offline"}
        </div>
      </header>

      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="flex-1 overflow-y-auto px-3 py-5 md:px-6"
        >
          <div className="mx-auto max-w-3xl space-y-3.5 pb-10">
            {loading && blocks.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-16 text-xs text-slate-500 dark:text-slate-400">
                <Loader2 className="h-4 w-4 animate-spin" />
                Loading transcript...
              </div>
            ) : blocks.length === 0 ? (
              <div className="py-16 text-center text-xs text-slate-500 dark:text-slate-400">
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
            className="absolute right-4 bottom-4 flex items-center gap-1.5 rounded-full border border-slate-200 bg-white/95 px-3.5 py-2 text-xs font-medium text-slate-700 shadow-md backdrop-blur-xs transition hover:border-indigo-300 hover:bg-indigo-50/90 hover:text-indigo-700 dark:border-slate-700 dark:bg-slate-900/95 dark:text-slate-200 dark:hover:border-indigo-500/50 dark:hover:bg-slate-800"
          >
            <ArrowDown className="h-3.5 w-3.5" />
            Jump to latest
          </button>
        )}
      </div>

      {pendingInteractions.length > 0 && (
        <div className="max-h-[45vh] overflow-y-auto border-t border-amber-200/80 bg-amber-50/40 px-3 py-2.5 md:px-6 dark:border-amber-900/50 dark:bg-slate-950/95">
          <div className="mx-auto max-w-3xl space-y-2">
            {pendingInteractions.map((interaction) => (
              <InteractionCard
                key={interaction.requestId}
                interaction={interaction}
                onRespond={onRespondInteraction}
              />
            ))}
          </div>
        </div>
      )}

      <Composer
        session={session}
        hasPendingInteractions={pendingInteractions.length > 0}
        podiumSettings={podiumSettings}
        globalConnectionState={globalConnectionState}
        onRefreshSession={onRefreshSession}
        onSendMessage={onSendMessage}
        onInterruptTurn={onInterruptTurn}
        onToggleAwayMode={onToggleAwayMode}
        onOpenRemoteApprovalModal={onOpenRemoteApprovalModal}
      />
    </main>
  );
}
