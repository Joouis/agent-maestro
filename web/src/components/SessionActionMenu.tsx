import {
  Activity,
  AlertCircle,
  GitFork,
  List,
  ListChecks,
  Loader2,
  Pencil,
  Pin,
  PinOff,
  Trash2,
  X,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { AGENT_DISPLAY } from "../agentMeta";
import {
  type ConnectionState,
  type EndpointPublicView,
  type EndpointStatus,
  type EndpointsListResponse,
  MAX_SESSION_TITLE_LENGTH,
  type PodiumNodeInfo,
  type SessionTask,
  type UnifiedSession,
  deriveForkTitle,
  getEndpointIdFromSessionId,
  normalizeSessionTitle,
} from "../types";

export interface ResolvedSessionOwner {
  endpointId: string;
  isRemote: boolean;
  ownerNodeId?: string;
  ownerName: string;
  ready: boolean;
  primaryReady?: boolean;
  peerStatus?: EndpointStatus;
  peerLastErrorCode?: string;
  hasApiKey: boolean;
}

export interface SessionMenuHostStatus {
  tone: "neutral" | "caution";
  spinner?: boolean;
  label: string;
  detail?: string;
}

export function getSessionHostStatus(
  owner: ResolvedSessionOwner | undefined,
  connectionState?: ConnectionState,
): SessionMenuHostStatus | undefined {
  if (!owner) {
    if (connectionState === "reconnecting") {
      return {
        tone: "neutral",
        spinner: true,
        label: "Reconnecting…",
        detail: "Session actions resume when connected.",
      };
    }
    if (connectionState === "offline") {
      return {
        tone: "caution",
        label: "Host offline",
        detail: "Session actions are paused.",
      };
    }
    return undefined;
  }

  const primaryReady =
    owner.primaryReady ?? (!owner.isRemote ? owner.ready : true);

  if (connectionState === "reconnecting") {
    return {
      tone: "neutral",
      spinner: true,
      label: "Reconnecting…",
      detail: "Session actions resume when connected.",
    };
  }
  if (connectionState === "offline") {
    return {
      tone: "caution",
      label: "Host offline",
      detail: "Session actions are paused.",
    };
  }
  if (!primaryReady) {
    return {
      tone: "neutral",
      spinner: true,
      label: "Checking connection…",
      detail: "Session actions resume once verified.",
    };
  }
  if (owner.ready && owner.ownerNodeId) {
    return undefined;
  }

  if (owner.isRemote) {
    const rawName = owner.ownerName.trim();
    const machine =
      rawName && rawName !== "Remote" ? rawName : "Remote machine";
    if (
      owner.peerStatus === "connecting" ||
      owner.peerLastErrorCode === "stream_dropped"
    ) {
      return {
        tone: "neutral",
        spinner: true,
        label: `Reconnecting to ${machine}…`,
      };
    }
    if (
      owner.peerStatus === "auth_error" ||
      owner.peerStatus === "secret_locked" ||
      owner.peerStatus === "auth_required_unconfirmed"
    ) {
      return {
        tone: "caution",
        label: `${machine} needs attention`,
        detail: "Check Endpoints to reconnect.",
      };
    }
    if (owner.peerStatus === "connected") {
      return {
        tone: "neutral",
        spinner: true,
        label: `Checking ${machine}…`,
      };
    }
    return {
      tone: "caution",
      label: `${machine} offline`,
    };
  }

  return {
    tone: "caution",
    label: "Host offline",
    detail: "Session actions are paused.",
  };
}

export function resolveSessionOwner(
  sessionId: string,
  localNode: PodiumNodeInfo | null,
  endpoints: readonly EndpointPublicView[],
  verifiedPrimary: string | undefined,
  verifiedHosts: EndpointsListResponse | undefined,
): ResolvedSessionOwner {
  const endpointId = getEndpointIdFromSessionId(sessionId);
  const primaryVerified =
    !!verifiedPrimary &&
    !!localNode?.nodeId &&
    verifiedPrimary === localNode.nodeId;
  if (endpointId === "local") {
    return {
      endpointId: "local",
      isRemote: false,
      ownerNodeId: localNode?.nodeId,
      ownerName: "Local",
      ready: primaryVerified,
      primaryReady: primaryVerified,
      hasApiKey: true,
    };
  }
  const peer = endpoints.find((ep) => ep.id === endpointId);
  const peerVerified =
    !!peer?.enabled &&
    !!peer.nodeId &&
    peer.status === "connected" &&
    !!verifiedHosts?.endpoints.some(
      (ep) => ep.id === peer.id && ep.enabled && ep.nodeId === peer.nodeId,
    );
  return {
    endpointId,
    isRemote: true,
    ownerNodeId: peer?.nodeId,
    ownerName: peer?.name ?? "Remote",
    ready: primaryVerified && peerVerified,
    primaryReady: primaryVerified,
    peerStatus: peer?.status,
    peerLastErrorCode: peer?.lastErrorCode,
    hasApiKey: Boolean(peer?.hasApiKey),
  };
}

export type SessionDeleteActionState =
  | { visible: false }
  | { visible: true; enabled: true }
  | { visible: true; enabled: false; reason?: string };

export function getSessionForkDisabledReason(options: {
  sessionId: string;
  forkingSessionId?: string | null;
  forking?: boolean;
  forkDisabled?: boolean;
  forkDisabledReason?: string;
  hostBlocked?: boolean;
}): { disabled: boolean; reason?: string } {
  if (options.hostBlocked) {
    return { disabled: true };
  }
  if (options.forkDisabledReason) {
    return { disabled: true, reason: options.forkDisabledReason };
  }
  const isThisSessionForking =
    Boolean(options.forking) ||
    (options.forkingSessionId !== undefined &&
      options.forkingSessionId === options.sessionId);
  if (isThisSessionForking) {
    return { disabled: true, reason: "Forking…" };
  }
  const anotherForkInProgress =
    Boolean(options.forkDisabled) ||
    (options.forkingSessionId !== undefined &&
      options.forkingSessionId !== null &&
      options.forkingSessionId !== options.sessionId);
  if (anotherForkInProgress) {
    return { disabled: true, reason: "Another fork is in progress" };
  }
  return { disabled: false };
}

export function getSessionDeleteActionState(
  session: UnifiedSession,
  owner?: ResolvedSessionOwner,
  connectionState?: ConnectionState,
): SessionDeleteActionState {
  const capability = session.capabilities.deleteSession;
  if (capability === undefined) {
    return { visible: false };
  }
  const hostStatus = getSessionHostStatus(owner, connectionState);
  if (hostStatus) {
    return { visible: true, enabled: false };
  }
  if (owner?.isRemote && !owner.hasApiKey) {
    const rawName = owner.ownerName.trim();
    const reason =
      rawName && rawName !== "Remote"
        ? `Add ${rawName}'s Admin API Key in Endpoints`
        : "Set a remote Admin API Key in Endpoints";
    return {
      visible: true,
      enabled: false,
      reason,
    };
  }
  if (capability === true) {
    return { visible: true, enabled: true };
  }
  if (session.controlMode === "attached" || session.lockState === "busy") {
    return {
      visible: true,
      enabled: false,
      reason: session.lockReason ?? "Open in another terminal",
    };
  }
  if (
    session.status === "waiting_approval" ||
    session.status === "waiting_question"
  ) {
    return {
      visible: true,
      enabled: false,
      reason: "Resolve pending request first",
    };
  }
  if (session.status === "running") {
    return {
      visible: true,
      enabled: false,
      reason: "Stop the running turn first",
    };
  }
  return {
    visible: true,
    enabled: false,
    reason: session.lockReason ?? "Deletion unavailable for this session",
  };
}

export interface SessionActionMenuModel {
  session: UnifiedSession;
  ownerName?: string;
  hostStatus?: SessionMenuHostStatus;
  canRename?: boolean;
  renameDisabled?: boolean;
  onRename?: () => void;
  showPin?: boolean;
  isPinned?: boolean;
  pinDisabled?: boolean;
  onTogglePin?: () => void;
  canFork?: boolean;
  forkDisabled?: boolean;
  forkDisabledReason?: string;
  onFork?: () => void;
  deleteState: SessionDeleteActionState;
  onDelete?: () => void;
  compactTurns?: { onOpen: () => void };
  compactTasks?: { label: string; onOpen: () => void };
  compactNextPending?: { onNext: () => void };
}

export function hasAnySessionMenuAction(
  model: SessionActionMenuModel,
): boolean {
  return Boolean(
    model.compactTurns ||
    model.compactTasks ||
    model.compactNextPending ||
    (model.canRename && model.onRename) ||
    (model.showPin && model.onTogglePin) ||
    (model.canFork && model.onFork) ||
    (model.deleteState.visible && model.onDelete),
  );
}

interface MenuSurfaceProps {
  open: boolean;
  mode: "popover" | "sheet";
  anchor?: {
    top?: number;
    bottom?: number;
    left?: number;
    right?: number;
    pointX?: number;
    pointY?: number;
  };
  triggerElement?: HTMLElement | null;
  model: SessionActionMenuModel;
  onClose: (restoreFocus?: boolean) => void;
}

export function SessionActionMenuSurface({
  open,
  mode,
  anchor,
  triggerElement,
  model,
  onClose,
}: MenuSurfaceProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const statusStripId = useId();
  const [placement, setPlacement] = useState<{
    top: number;
    left: number;
    direction: "down" | "up";
  } | null>(null);

  const hasCompactSection = Boolean(
    model.compactTurns || model.compactTasks || model.compactNextPending,
  );
  const hasPrimaryItems = Boolean(
    (model.canRename && model.onRename) ||
    (model.showPin && model.onTogglePin) ||
    (model.canFork && model.onFork),
  );
  const hasDelete = Boolean(model.deleteState.visible && model.onDelete);
  const hasSessionActions = hasPrimaryItems || hasDelete;
  const showHostStatusStrip = Boolean(model.hostStatus && hasSessionActions);

  // Position desktop popover within viewport bounds and re-clamp if status strip toggles.
  useLayoutEffect(() => {
    if (!open || mode !== "popover") {
      setPlacement(null);
      return;
    }
    const menuWidth = menuRef.current?.offsetWidth || 224;
    const menuHeight = menuRef.current?.offsetHeight || 220;
    const margin = 8;
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;

    let left: number;
    let top: number;
    let direction: "down" | "up" = "down";
    if (anchor?.pointX !== undefined && anchor?.pointY !== undefined) {
      left = Math.min(anchor.pointX, vw - menuWidth - margin);
      if (
        anchor.pointY + menuHeight > vh - margin &&
        anchor.pointY - menuHeight >= margin
      ) {
        top = anchor.pointY - menuHeight;
        direction = "up";
      } else {
        top = Math.min(anchor.pointY, vh - menuHeight - margin);
      }
    } else if (triggerElement) {
      const rect = triggerElement.getBoundingClientRect();
      left = Math.min(
        Math.max(margin, rect.right - menuWidth),
        vw - menuWidth - margin,
      );
      top = rect.bottom + 4;
      if (
        top + menuHeight > vh - margin &&
        rect.top - menuHeight - 4 >= margin
      ) {
        top = rect.top - menuHeight - 4;
        direction = "up";
      }
    } else {
      left = margin;
      top = margin;
    }
    left = Math.max(margin, left);
    top = Math.max(margin, Math.min(top, vh - menuHeight - margin));
    setPlacement({ top, left, direction });
  }, [
    open,
    mode,
    anchor,
    triggerElement,
    showHostStatusStrip,
    model.hostStatus?.label,
  ]);

  // Manage popover keyboard, focus, outside click, and scroll/resize dismissal.
  useEffect(() => {
    if (!open || mode !== "popover") return;
    const menu = menuRef.current;
    const firstEnabled = menu?.querySelector<HTMLButtonElement>(
      '[role="menuitem"]:not([aria-disabled="true"])',
    );
    const firstItem =
      firstEnabled ??
      menu?.querySelector<HTMLButtonElement>('[role="menuitem"]');
    if (firstItem) {
      firstItem.focus({ preventScroll: true });
    } else {
      menu?.focus({ preventScroll: true });
    }

    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        menu &&
        target &&
        !menu.contains(target) &&
        (!triggerElement || !triggerElement.contains(target))
      ) {
        onCloseRef.current(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current(true);
      } else if (event.key === "Tab") {
        onCloseRef.current(false);
      }
    };
    const onScrollOrResize = (event: Event) => {
      if (
        event.type === "scroll" &&
        menu &&
        event.target instanceof Node &&
        menu.contains(event.target)
      ) {
        return;
      }
      onCloseRef.current(false);
    };
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("scroll", onScrollOrResize, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("scroll", onScrollOrResize, true);
    };
  }, [open, mode, triggerElement]);

  // Manage mobile native <dialog> bottom sheet.
  useLayoutEffect(() => {
    if (!open || mode !== "sheet") return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (dialog.showModal) {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.open = true;
    }
    return () => {
      dialog.close?.();
    };
  }, [open, mode]);

  if (!open) return null;

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== "ArrowDown" &&
      event.key !== "ArrowUp" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }
    const menu = menuRef.current;
    if (!menu) return;
    const items = Array.from(
      menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
    );
    if (!items.length) return;
    event.preventDefault();
    const activeIdx = items.indexOf(
      document.activeElement as HTMLButtonElement,
    );
    if (event.key === "Home") {
      items[0].focus();
      return;
    }
    if (event.key === "End") {
      items[items.length - 1].focus();
      return;
    }
    const step = event.key === "ArrowDown" ? 1 : -1;
    const nextIdx =
      activeIdx < 0
        ? step === 1
          ? 0
          : items.length - 1
        : (activeIdx + step + items.length) % items.length;
    items[nextIdx].focus();
  };

  const runAction = (
    fn: () => void,
    disabled = false,
    restoreFocus = false,
  ) => {
    if (disabled) return;
    onClose(restoreFocus);
    fn();
  };

  const itemClass = (disabled: boolean) =>
    mode === "sheet"
      ? `flex min-h-11 w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm font-medium transition-colors ${
          disabled
            ? "cursor-not-allowed text-slate-400 dark:text-slate-500"
            : "text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
        }`
      : `flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] font-medium transition-colors ${
          disabled
            ? "cursor-not-allowed text-slate-400 dark:text-slate-500"
            : "text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
        }`;

  const destructiveClass = (disabled: boolean) =>
    mode === "sheet"
      ? `flex min-h-11 w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm font-medium transition-colors ${
          disabled
            ? "cursor-not-allowed text-red-400/75 dark:text-red-400/55"
            : "text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/50"
        }`
      : `flex min-h-8 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] font-medium transition-colors ${
          disabled
            ? "cursor-not-allowed text-red-400/75 dark:text-red-400/55"
            : "text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/50"
        }`;

  const iconClass = (disabled: boolean) =>
    disabled
      ? "size-4 shrink-0 text-slate-400 dark:text-slate-500"
      : "size-4 shrink-0 text-slate-500 dark:text-slate-400";

  const renameDisabled = Boolean(model.renameDisabled || showHostStatusStrip);
  const pinDisabled = Boolean(model.pinDisabled || showHostStatusStrip);
  const forkDisabled = Boolean(
    model.forkDisabled || model.forkDisabledReason || showHostStatusStrip,
  );
  const forkReason = showHostStatusStrip ? undefined : model.forkDisabledReason;
  const deleteDisabled =
    !model.deleteState.visible ||
    !model.deleteState.enabled ||
    showHostStatusStrip;
  const deleteReason =
    !showHostStatusStrip &&
    model.deleteState.visible &&
    !model.deleteState.enabled
      ? model.deleteState.reason
      : undefined;

  const agentLabel =
    AGENT_DISPLAY[model.session.agentId]?.label ?? model.session.agentId;
  const sheetHostLabel =
    model.ownerName && model.ownerName !== "Local"
      ? model.ownerName
      : model.session.endpointName || "Local";

  const menuContent = (
    <>
      {hasCompactSection && (
        <>
          {model.compactTurns && (
            <button
              type="button"
              role={mode === "popover" ? "menuitem" : undefined}
              tabIndex={mode === "popover" ? -1 : undefined}
              onClick={() => runAction(model.compactTurns!.onOpen)}
              className={itemClass(false)}
            >
              <List className={iconClass(false)} />
              <span className="min-w-0 flex-1">Turns</span>
            </button>
          )}
          {model.compactTasks && (
            <button
              type="button"
              role={mode === "popover" ? "menuitem" : undefined}
              tabIndex={mode === "popover" ? -1 : undefined}
              data-testid="session-actions-compact-tasks"
              onClick={() => runAction(model.compactTasks!.onOpen)}
              className={itemClass(false)}
            >
              <Activity className={iconClass(false)} />
              <span className="min-w-0 flex-1">{model.compactTasks.label}</span>
            </button>
          )}
          {model.compactNextPending && (
            <button
              type="button"
              role={mode === "popover" ? "menuitem" : undefined}
              tabIndex={mode === "popover" ? -1 : undefined}
              onClick={() => runAction(model.compactNextPending!.onNext)}
              className={itemClass(false)}
            >
              <ListChecks className="podium-pending-icon size-4 shrink-0" />
              <span className="min-w-0 flex-1">Next pending</span>
            </button>
          )}
          {hasSessionActions && (
            <div
              role="separator"
              className="my-1 border-t border-slate-200/80 dark:border-slate-700/80"
            />
          )}
        </>
      )}

      {showHostStatusStrip && model.hostStatus && (
        <div
          id={statusStripId}
          role="status"
          data-testid="session-actions-host-status"
          className={`mb-1 flex items-start gap-2 rounded-lg px-2.5 py-2 text-xs leading-snug ${
            model.hostStatus.tone === "caution"
              ? "border border-amber-200/80 bg-amber-50 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/60 dark:text-amber-200"
              : "bg-slate-100/90 text-podium-status dark:bg-slate-800/80"
          }`}
        >
          {model.hostStatus.spinner ? (
            <Loader2
              aria-hidden="true"
              className="mt-0.5 size-3.5 shrink-0 motion-safe:animate-spin text-slate-500 dark:text-slate-400"
            />
          ) : (
            <AlertCircle
              aria-hidden="true"
              className="mt-0.5 size-3.5 shrink-0"
            />
          )}
          <div className="min-w-0 flex-1">
            <p className="font-medium">{model.hostStatus.label}</p>
            {model.hostStatus.detail && (
              <p className="mt-0.5 text-xs font-normal opacity-90">
                {model.hostStatus.detail}
              </p>
            )}
          </div>
        </div>
      )}

      {model.canRename && model.onRename && (
        <button
          type="button"
          role={mode === "popover" ? "menuitem" : undefined}
          tabIndex={mode === "popover" ? -1 : undefined}
          aria-disabled={renameDisabled || undefined}
          onClick={() => runAction(model.onRename!, renameDisabled)}
          className={itemClass(renameDisabled)}
        >
          <Pencil className={iconClass(renameDisabled)} />
          <span className="min-w-0 flex-1">Rename</span>
        </button>
      )}

      {model.showPin && model.onTogglePin && (
        <button
          type="button"
          role={mode === "popover" ? "menuitem" : undefined}
          tabIndex={mode === "popover" ? -1 : undefined}
          aria-disabled={pinDisabled || undefined}
          onClick={() => runAction(model.onTogglePin!, pinDisabled, true)}
          className={itemClass(pinDisabled)}
        >
          {model.isPinned ? (
            <PinOff className={`${iconClass(pinDisabled)} rotate-35`} />
          ) : (
            <Pin className={`${iconClass(pinDisabled)} rotate-35`} />
          )}
          <span className="min-w-0 flex-1">
            {model.isPinned ? "Unpin" : "Pin"}
          </span>
        </button>
      )}

      {model.canFork && model.onFork && (
        <button
          type="button"
          role={mode === "popover" ? "menuitem" : undefined}
          tabIndex={mode === "popover" ? -1 : undefined}
          aria-disabled={forkDisabled || undefined}
          onClick={() => runAction(model.onFork!, forkDisabled, true)}
          className={itemClass(forkDisabled)}
        >
          <GitFork className={iconClass(forkDisabled)} />
          <span className="min-w-0 flex-1">
            <span className="block">Fork</span>
            {forkReason && (
              <span className="mt-0.5 block text-xs font-normal text-slate-600 dark:text-slate-400">
                {forkReason}
              </span>
            )}
          </span>
        </button>
      )}

      {hasDelete && hasPrimaryItems && (
        <div
          role="separator"
          className="my-1 border-t border-slate-200/80 dark:border-slate-700/80"
        />
      )}

      {hasDelete && model.deleteState.visible && model.onDelete && (
        <button
          type="button"
          role={mode === "popover" ? "menuitem" : undefined}
          tabIndex={mode === "popover" ? -1 : undefined}
          aria-disabled={deleteDisabled || undefined}
          onClick={() => runAction(model.onDelete!, deleteDisabled, true)}
          className={destructiveClass(deleteDisabled)}
        >
          <Trash2 className="size-4 shrink-0" />
          <span className="min-w-0 flex-1">
            <span className="block">Delete</span>
            {deleteReason && (
              <span className="mt-0.5 block text-xs font-normal text-slate-600 dark:text-slate-400">
                {deleteReason}
              </span>
            )}
          </span>
        </button>
      )}
    </>
  );

  if (mode === "sheet") {
    return createPortal(
      <dialog
        ref={dialogRef}
        aria-label="Session actions"
        aria-describedby={showHostStatusStrip ? statusStripId : undefined}
        onCancel={(event) => {
          event.preventDefault();
          onClose(true);
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget) {
            onClose(true);
          }
        }}
        className="fixed inset-x-0 top-auto bottom-0 m-0 w-full max-w-none rounded-t-2xl bg-white px-3 pt-2 pb-[calc(1rem+env(safe-area-inset-bottom))] text-slate-900 shadow-xl ring-1 ring-slate-200 backdrop:bg-slate-950/45 dark:bg-slate-900 dark:text-slate-100 dark:ring-slate-700"
      >
        <div className="flex max-h-[min(76dvh,36rem)] flex-col">
          <div className="mb-1.5 flex shrink-0 items-start justify-between gap-2 pl-3">
            <div className="min-w-0 flex-1 pt-2">
              <p className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
                {model.session.title}
              </p>
              <p className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">
                {agentLabel} · {sheetHostLabel}
              </p>
            </div>
            <button
              type="button"
              aria-label="Close session actions"
              onClick={() => onClose(true)}
              className="grid size-11 shrink-0 place-items-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
            >
              <X className="size-4" />
            </button>
          </div>
          <div className="flex flex-col gap-0.5 overflow-y-auto overscroll-contain">
            {menuContent}
          </div>
        </div>
      </dialog>,
      document.body,
    );
  }

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      tabIndex={-1}
      aria-label="Session actions"
      aria-describedby={showHostStatusStrip ? statusStripId : undefined}
      onKeyDown={handleMenuKeyDown}
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null;
        if (
          next &&
          !menuRef.current?.contains(next) &&
          (!triggerElement || !triggerElement.contains(next))
        ) {
          onCloseRef.current(false);
        }
      }}
      style={{
        position: "fixed",
        top: placement?.top ?? -9999,
        left: placement?.left ?? -9999,
      }}
      className={`${
        placement?.direction === "up"
          ? "podium-popover-enter"
          : "podium-popover-enter-down"
      } z-50 w-56 rounded-xl border border-slate-200/90 bg-white p-1 shadow-lg ring-1 ring-black/5 outline-none dark:border-slate-700/90 dark:bg-slate-900 dark:shadow-black/50 dark:ring-white/10`}
    >
      {menuContent}
    </div>,
    document.body,
  );
}

function shortWorkspacePath(cwd: string): string {
  if (!cwd) return "";
  const cleaned = cwd.replace(/[/\\]+$/, "");
  const parts = cleaned.split(/[/\\]/);
  return parts.length >= 2
    ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
    : cleaned;
}

function formatDialogHostProse(ownerName: string): string {
  return ownerName === "Local" ? "this computer" : ownerName;
}

export interface ForkDialogProps {
  session: UnifiedSession;
  ownerName: string;
  title: string;
  submitting: boolean;
  hostStatus?: SessionMenuHostStatus;
  error: { message: string; sessionId?: string } | null;
  onTitleChange: (next: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
  onOpenUncertainFork?: (sessionId: string) => void;
}

export function ForkSessionDialog({
  session,
  ownerName,
  title,
  submitting,
  hostStatus,
  error,
  onTitleChange,
  onCancel,
  onConfirm,
  onOpenUncertainFork,
}: ForkDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const defaultTitle = deriveForkTitle(session.title);
  const agentLabel = AGENT_DISPLAY[session.agentId]?.label ?? session.agentId;
  const normalizedTitle = normalizeSessionTitle(title);
  const confirmBlocked = submitting || Boolean(hostStatus);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const prev =
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body &&
      !dialog.contains(document.activeElement)
        ? document.activeElement
        : null;
    returnFocusRef.current = prev;
    if (dialog.showModal) {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.open = true;
    }
    inputRef.current?.focus({ preventScroll: true });
    return () => {
      dialog.close?.();
      const target = returnFocusRef.current;
      returnFocusRef.current = null;
      if (
        target?.isConnected &&
        (document.activeElement === null ||
          document.activeElement === document.body ||
          dialog.contains(document.activeElement))
      ) {
        target.focus({ preventScroll: true });
      }
    };
  }, []);

  // Reopen if browser forced close (e.g. Chromium double-Escape) while submitting
  // and an error arrived before retirement.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !error) return;
    if (!dialog.open) {
      if (dialog.showModal) dialog.showModal();
      else dialog.open = true;
    }
  }, [error]);

  return createPortal(
    <dialog
      ref={dialogRef}
      aria-labelledby="fork-session-dialog-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!submitting) {
          onCancel();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && submitting) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !submitting) {
          onCancel();
        }
      }}
      className="fixed inset-x-0 top-auto bottom-0 m-0 w-full max-w-none rounded-t-2xl bg-white p-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))] text-slate-900 shadow-xl ring-1 ring-slate-200 backdrop:bg-slate-950/50 md:inset-0 md:m-auto md:max-w-md md:rounded-2xl md:p-5 dark:bg-slate-900 dark:text-slate-100 dark:ring-slate-700"
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!confirmBlocked) {
            onConfirm();
          }
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <h2
            id="fork-session-dialog-title"
            className="text-base font-semibold tracking-tight text-slate-900 dark:text-slate-100"
          >
            Fork session
          </h2>
          <button
            type="button"
            disabled={submitting}
            aria-label="Close fork dialog"
            onClick={onCancel}
            className="grid size-11 shrink-0 place-items-center rounded-lg text-slate-500 hover:bg-slate-100 disabled:opacity-40 md:size-8 dark:text-slate-400 dark:hover:bg-slate-800"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="mt-3 rounded-xl border border-slate-200/80 bg-slate-50/80 px-3 py-2.5 text-xs dark:border-slate-800 dark:bg-slate-950/60">
          <p className="line-clamp-2 font-semibold text-slate-900 dark:text-slate-100">
            {session.title}
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-slate-600 dark:text-slate-400">
            <span className="font-medium">{agentLabel}</span>
            <span aria-hidden="true">·</span>
            <span>{ownerName}</span>
            {session.cwd && (
              <>
                <span aria-hidden="true">·</span>
                <span
                  className="min-w-0 truncate font-mono"
                  title={session.cwd}
                >
                  {shortWorkspacePath(session.cwd)}
                </span>
              </>
            )}
          </div>
        </div>

        <div className="mt-4">
          <label
            htmlFor="fork-session-title-input"
            className="block text-xs font-medium text-slate-700 dark:text-slate-300"
          >
            New session title{" "}
            <span className="font-normal text-slate-500 dark:text-slate-400">
              (optional)
            </span>
          </label>
          <input
            ref={inputRef}
            id="fork-session-title-input"
            type="text"
            value={title}
            onChange={(event) => onTitleChange(event.target.value)}
            maxLength={MAX_SESSION_TITLE_LENGTH}
            disabled={submitting}
            placeholder={defaultTitle}
            className="mt-1.5 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none transition placeholder:text-slate-400 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-60 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder:text-slate-500"
          />
          {!normalizedTitle && (
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Leave blank to use{" "}
              <span className="font-medium text-slate-700 dark:text-slate-300">
                {defaultTitle}
              </span>
              .
            </p>
          )}
        </div>

        {hostStatus && !submitting && (
          <div
            role="status"
            className={`mt-3 flex items-start gap-2 rounded-xl px-3 py-2 text-xs ${
              hostStatus.tone === "caution"
                ? "border border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200"
                : "bg-slate-100 text-podium-status dark:bg-slate-800/80"
            }`}
          >
            {hostStatus.spinner ? (
              <Loader2
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0 motion-safe:animate-spin"
              />
            ) : (
              <AlertCircle
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0"
              />
            )}
            <span className="min-w-0 flex-1 font-medium">
              {hostStatus.label}
            </span>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="mt-3 flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
          >
            <AlertCircle className="mt-0.5 size-4 shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="break-words">{error.message}</p>
              {error.sessionId && onOpenUncertainFork && (
                <button
                  type="button"
                  data-testid="open-uncertain-fork-dialog-button"
                  onClick={() => onOpenUncertainFork(error.sessionId!)}
                  className="mt-2 inline-flex min-h-8 items-center rounded-lg border border-red-300 bg-white px-2.5 py-1 text-xs font-medium text-red-800 hover:bg-red-100 dark:border-red-700 dark:bg-red-950 dark:text-red-200 dark:hover:bg-red-900/70"
                >
                  Open fork
                </button>
              )}
            </div>
          </div>
        )}

        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={submitting}
            onClick={onCancel}
            className="min-h-11 rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50 md:min-h-9 md:px-3.5 md:py-1.5 md:text-xs dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={confirmBlocked}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-indigo-500 disabled:opacity-60 md:min-h-9 md:px-3.5 md:py-1.5 md:text-xs"
          >
            {submitting && <Loader2 className="size-3.5 animate-spin" />}
            <span>{submitting ? "Forking…" : "Fork session"}</span>
          </button>
        </div>
      </form>
    </dialog>,
    document.body,
  );
}

export interface DeleteDialogProps {
  session: UnifiedSession;
  ownerName: string;
  hasUnsentDraft: boolean;
  backgroundWarningVisible: boolean;
  activeTasks?: readonly SessionTask[];
  truncatedActiveTasks?: number;
  submitting: boolean;
  hostStatus?: SessionMenuHostStatus;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

function summarizeBackgroundWork(session: UnifiedSession): string {
  const parts: string[] = [];
  const runtime = session.activity?.evidence === "runtime";
  const bgCount = runtime ? (session.activity?.backgroundRunning ?? 0) : 0;
  const subCount = runtime ? (session.activity?.subagentsRunning ?? 0) : 0;
  const childPendingCount =
    session.pendingInteractions?.filter((p) => Boolean(p.origin)).length ?? 0;

  if (bgCount > 0) {
    parts.push(
      `${bgCount} background ${bgCount === 1 ? "command" : "commands"}`,
    );
  }
  if (subCount > 0) {
    parts.push(`${subCount} ${subCount === 1 ? "subagent" : "subagents"}`);
  }
  if (childPendingCount > 0 && subCount === 0) {
    parts.push(
      `${childPendingCount} pending subagent ${childPendingCount === 1 ? "request" : "requests"}`,
    );
  }
  if (parts.length === 0) {
    return "Background work may still be running in this session.";
  }
  const summary =
    parts.length === 1
      ? parts[0]
      : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
  return `This session still has ${summary} running.`;
}

export function DeleteSessionDialog({
  session,
  ownerName,
  hasUnsentDraft,
  backgroundWarningVisible,
  activeTasks,
  truncatedActiveTasks = 0,
  submitting,
  hostStatus,
  error,
  onCancel,
  onConfirm,
}: DeleteDialogProps) {
  const MAX_DELETE_DIALOG_TASKS = 5;
  const visibleActiveTasks = (activeTasks ?? []).slice(
    0,
    MAX_DELETE_DIALOG_TASKS,
  );
  const authoritativeActiveTotal =
    session.activity?.evidence === "runtime"
      ? session.activity.backgroundRunning + session.activity.subagentsRunning
      : 0;
  const listedAndTruncatedRemainder =
    Math.max(0, (activeTasks?.length ?? 0) - visibleActiveTasks.length) +
    Math.max(0, truncatedActiveTasks);
  const omittedActiveTasks = Math.max(
    listedAndTruncatedRemainder,
    Math.max(0, authoritativeActiveTotal - visibleActiveTasks.length),
  );
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const agentLabel = AGENT_DISPLAY[session.agentId]?.label ?? session.agentId;
  const hostProse = formatDialogHostProse(ownerName);
  const confirmBlocked = submitting || Boolean(hostStatus);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const prev =
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body &&
      !dialog.contains(document.activeElement)
        ? document.activeElement
        : null;
    returnFocusRef.current = prev;
    if (dialog.showModal) {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.open = true;
    }
    // Always land keyboard focus on Cancel, never on the destructive button.
    cancelButtonRef.current?.focus({ preventScroll: true });
    return () => {
      dialog.close?.();
      const target = returnFocusRef.current;
      returnFocusRef.current = null;
      if (
        target?.isConnected &&
        (document.activeElement === null ||
          document.activeElement === document.body ||
          dialog.contains(document.activeElement))
      ) {
        target.focus({ preventScroll: true });
      }
    };
  }, []);

  // When a live update toggles background-work warning mode in either
  // direction, the destructive button remounts under a new key to prevent click
  // carry-over. If keyboard focus was on that removed button (and fell out to
  // body), return focus safely to Cancel.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.contains(document.activeElement)) {
      cancelButtonRef.current?.focus({ preventScroll: true });
    }
  }, [backgroundWarningVisible]);

  // Reopen if Chromium double-Escape closed the dialog before an error settled.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !error) return;
    if (!dialog.open) {
      if (dialog.showModal) dialog.showModal();
      else dialog.open = true;
    }
  }, [error]);

  return createPortal(
    <dialog
      ref={dialogRef}
      aria-labelledby="delete-session-dialog-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!submitting) {
          onCancel();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && submitting) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !submitting) {
          onCancel();
        }
      }}
      className="fixed inset-x-0 top-auto bottom-0 m-0 w-full max-w-none rounded-t-2xl bg-white p-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))] text-slate-900 shadow-xl ring-1 ring-slate-200 backdrop:bg-slate-950/50 md:inset-0 md:m-auto md:max-w-md md:rounded-2xl md:p-5 dark:bg-slate-900 dark:text-slate-100 dark:ring-slate-700"
    >
      <div className="flex items-center justify-between gap-2">
        <h2
          id="delete-session-dialog-title"
          className="text-base font-semibold tracking-tight text-slate-900 dark:text-slate-100"
        >
          Delete session
        </h2>
        <button
          type="button"
          disabled={submitting}
          aria-label="Close delete dialog"
          onClick={onCancel}
          className="grid size-11 shrink-0 place-items-center rounded-lg text-slate-500 hover:bg-slate-100 disabled:opacity-40 md:size-8 dark:text-slate-400 dark:hover:bg-slate-800"
        >
          <X className="size-4" />
        </button>
      </div>

      <div className="mt-3 rounded-xl border border-slate-200/80 bg-slate-50/80 px-3 py-2.5 text-xs dark:border-slate-800 dark:bg-slate-950/60">
        <p className="line-clamp-2 font-semibold text-slate-900 dark:text-slate-100">
          {session.title}
        </p>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-slate-600 dark:text-slate-400">
          <span className="font-medium">{agentLabel}</span>
          <span aria-hidden="true">·</span>
          <span>{ownerName}</span>
          {session.cwd && (
            <>
              <span aria-hidden="true">·</span>
              <span className="min-w-0 truncate font-mono" title={session.cwd}>
                {shortWorkspacePath(session.cwd)}
              </span>
            </>
          )}
        </div>
      </div>

      <div className="mt-3 space-y-2 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
        <p>
          Permanently delete this session from {hostProse}? It will no longer be
          resumable from {agentLabel} CLI either.
        </p>
        {session.agentId === "codex" && (
          <p className="text-slate-500 dark:text-slate-400">
            Any idle spawned subagent threads under this session are deleted
            too; if Codex cloud sync deletion is enabled, Codex may also delete
            the synced ChatGPT copy.
          </p>
        )}
        {session.agentId === "copilot" && (
          <p className="text-slate-500 dark:text-slate-400">
            Local session files on {hostProse} are removed; cloud-synced GitHub
            history (if any) is unaffected.
          </p>
        )}
        {hasUnsentDraft && (
          <p className="font-medium text-amber-800 dark:text-amber-300">
            Your unsent reply draft in this tab will also be discarded.
          </p>
        )}
      </div>

      {backgroundWarningVisible && (
        <div
          role="status"
          data-testid="delete-background-work-warning"
          className="mt-3 flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs leading-relaxed text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200"
        >
          <AlertCircle
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-300"
          />
          <div className="min-w-0 flex-1 space-y-1">
            <p className="font-semibold">{summarizeBackgroundWork(session)}</p>
            {visibleActiveTasks.length > 0 && (
              <ul
                data-testid="delete-active-task-list"
                className="list-disc space-y-0.5 pl-4 text-[11px]"
              >
                {visibleActiveTasks.map((task) => (
                  <li key={task.id} className="truncate">
                    {task.label}
                  </li>
                ))}
                {omittedActiveTasks > 0 && (
                  <li className="list-none pl-0 opacity-85">
                    +{omittedActiveTasks} more
                  </li>
                )}
              </ul>
            )}
            <p>
              Deleting permanently closes Podium&apos;s managed CLI runtime to
              stop active tasks. Detached grandchild processes on macOS/Linux
              may still need manual cleanup.
            </p>
          </div>
        </div>
      )}

      {hostStatus && !submitting && (
        <div
          role="status"
          className={`mt-3 flex items-start gap-2 rounded-xl px-3 py-2 text-xs ${
            hostStatus.tone === "caution"
              ? "border border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/50 dark:text-amber-200"
              : "bg-slate-100 text-podium-status dark:bg-slate-800/80"
          }`}
        >
          {hostStatus.spinner ? (
            <Loader2
              aria-hidden="true"
              className="mt-0.5 size-3.5 shrink-0 motion-safe:animate-spin"
            />
          ) : (
            <AlertCircle
              aria-hidden="true"
              className="mt-0.5 size-3.5 shrink-0"
            />
          )}
          <span className="min-w-0 flex-1 font-medium">{hostStatus.label}</span>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="mt-3 flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-300"
        >
          <AlertCircle className="mt-0.5 size-4 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
        </div>
      )}

      <div className="mt-5 flex items-center justify-end gap-2">
        <button
          ref={cancelButtonRef}
          type="button"
          disabled={submitting}
          onClick={onCancel}
          className="min-h-11 rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50 md:min-h-9 md:px-3.5 md:py-1.5 md:text-xs dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
        >
          Cancel
        </button>
        <button
          key={backgroundWarningVisible ? "confirm-bg-stop" : "confirm-delete"}
          type="button"
          disabled={confirmBlocked}
          onClick={onConfirm}
          className="inline-flex min-h-11 items-center gap-1.5 rounded-xl bg-red-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-red-700 disabled:opacity-60 md:min-h-9 md:px-3.5 md:py-1.5 md:text-xs"
        >
          {submitting && <Loader2 className="size-3.5 animate-spin" />}
          <span>
            {submitting
              ? "Deleting…"
              : backgroundWarningVisible
                ? "Stop tasks and delete"
                : "Delete permanently"}
          </span>
        </button>
      </div>
    </dialog>,
    document.body,
  );
}
