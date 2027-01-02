import type { SessionTask, SessionTaskSnapshot, ToolTaskRef } from "../types";

export interface TaskLookup {
  byId: ReadonlyMap<string, SessionTask>;
  byOriginCallId: ReadonlyMap<string, SessionTask>;
  byNativeId: ReadonlyMap<string, SessionTask>;
}

export interface TaskResolution {
  task?: SessionTask;
  /**
   * True when `taskId` exists in the snapshot, but its `originCallId` points
   * to a newer invocation (task ID reuse). The earlier superseded call should
   * neither inherit the newer task's live status nor stay unresolved/exposed.
   */
  superseded: boolean;
}

export function buildTaskLookup(
  snapshot: SessionTaskSnapshot | null | undefined,
): TaskLookup | undefined {
  if (!snapshot || snapshot.tasks.length === 0) {
    return undefined;
  }
  const byId = new Map<string, SessionTask>();
  const byOriginCallId = new Map<string, SessionTask>();
  const byNativeId = new Map<string, SessionTask>();
  for (const task of snapshot.tasks) {
    byId.set(task.id, task);
    if (task.originCallId && !byOriginCallId.has(task.originCallId)) {
      byOriginCallId.set(task.originCallId, task);
    }
    if (task.nativeTaskId && !byNativeId.has(task.nativeTaskId)) {
      byNativeId.set(task.nativeTaskId, task);
    }
  }
  return { byId, byOriginCallId, byNativeId };
}

/**
 * Resolves the snapshot task for a tool invocation (`callId` + optional
 * `taskId`), matching by `originCallId` first and falling back to `byId` while
 * detecting when a reused `taskId` has been superseded by a newer call.
 */
export function resolveTaskForCall(
  callId: string,
  taskId: string | undefined,
  lookup: TaskLookup | undefined,
): TaskResolution {
  if (!lookup) {
    return { superseded: false };
  }
  const byOrigin = lookup.byOriginCallId.get(callId);
  if (byOrigin) {
    return { task: byOrigin, superseded: false };
  }
  if (taskId) {
    const byId = lookup.byId.get(taskId);
    if (byId) {
      if (!byId.originCallId || byId.originCallId === callId) {
        return { task: byId, superseded: false };
      }
      return { superseded: true };
    }
  }
  return { superseded: false };
}

/**
 * Completed Codex `CommandExecution` shells attach a `shell` taskRef with
 * terminal status/exitCode and never set `backgrounded: true`; if evicted by
 * the finished snapshot cap, do not treat them as unresolved/exposed.
 */
export function isCompletedInlineShellCall(input: {
  backgrounded?: boolean;
  task?: Pick<ToolTaskRef, "kind">;
  exitCode?: number;
  isError?: boolean;
  status?: "running" | "done" | "error";
}): boolean {
  return (
    !input.backgrounded &&
    input.task?.kind === "shell" &&
    (input.exitCode !== undefined ||
      input.isError === true ||
      input.status === "done" ||
      input.status === "error")
  );
}
