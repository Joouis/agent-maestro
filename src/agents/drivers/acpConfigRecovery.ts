import type { SessionConfig } from "../types";
import { applySessionSelection, mergeConfigValues } from "./acpConfigOptions";

export interface AcpCloseConfigRecoveryInput {
  /** Config fields replayed during `afterLoad` and awaiting `onPromptDispatched`. */
  replayed?: SessionConfig;
  /** Permission mode confirmed live on the closed runtime before prompt dispatch. */
  confirmedLivePermission?: string;
  /** Newer queued overrides that must win over older replayed/confirmed fields. */
  pendingOverrides?: SessionConfig;
  /** Whether the runtime closed because an external owner lock was observed. */
  externalLock?: boolean;
  /** Whether the runtime closed via graceful idle release (`prepareIdleRelease`). */
  idleRelease?: boolean;
}

export interface AcpCloseConfigRecoveryResult {
  /**
   * Restored `pendingConfigOverrides` value to store. When `undefined`, callers
   * must leave `pendingConfigOverrides` untouched.
   */
  nextPendingOverrides?: SessionConfig;
  /**
   * True when the caller should clear elevated pending/persisted permission
   * state for an external lock (driver-specific elevated mode policy).
   */
  clearElevatedPendingOnExternalLock: boolean;
  /**
   * Effective restored `permissionMode` from an unexpected (non-lock,
   * non-idle) close, allowing callers with mode-derived flags (e.g. Agy
   * `sessionBypassEnabled`) to sync them without duplicating merge logic.
   */
  unexpectedCloseRestoredPermissionMode?: string;
}

/**
 * Pure config-recovery calculation for ACP managed runtime close (`onRuntimeClosed`).
 *
 * Preserves the three close-reason semantics shared by `CopilotDriver` and
 * `AgyDriver` while leaving driver-specific side effects (e.g. Agy
 * `sessionBypassEnabled` / saved config and Copilot `extraOwnedPidsBySession`)
 * in each driver:
 * - `externalLock`: merge any unconfirmed `replayed` config beneath newer
 *   `pendingOverrides`, then signal the driver to strip elevated permissions.
 * - `idleRelease`: leave `pendingOverrides` untouched (`prepareIdleRelease`
 *   already preserved restrictive settings in `IdleSessionConfigs`).
 * - unexpected close: merge `replayed` + `confirmedLivePermission` beneath
 *   newer `pendingOverrides` so the replacement child restores the full
 *   unconfirmed selection before the next prompt.
 */
export function computeAcpCloseConfigRecovery(
  input: AcpCloseConfigRecoveryInput,
): AcpCloseConfigRecoveryResult {
  const replayed = mergeConfigValues(input.replayed);

  if (input.externalLock) {
    if (replayed) {
      const restored = applySessionSelection(replayed, input.pendingOverrides);
      if (restored) {
        return {
          nextPendingOverrides: restored,
          clearElevatedPendingOnExternalLock: true,
        };
      }
    }
    return {
      clearElevatedPendingOnExternalLock: true,
    };
  }

  if (input.idleRelease) {
    return {
      clearElevatedPendingOnExternalLock: false,
    };
  }

  const restoreBase = applySessionSelection(
    replayed,
    input.confirmedLivePermission !== undefined
      ? { permissionMode: input.confirmedLivePermission }
      : undefined,
  );
  if (!restoreBase) {
    return {
      clearElevatedPendingOnExternalLock: false,
    };
  }

  const restored = applySessionSelection(restoreBase, input.pendingOverrides);
  if (!restored) {
    return {
      clearElevatedPendingOnExternalLock: false,
    };
  }

  return {
    nextPendingOverrides: restored,
    clearElevatedPendingOnExternalLock: false,
    ...(restored.permissionMode !== undefined
      ? { unexpectedCloseRestoredPermissionMode: restored.permissionMode }
      : {}),
  };
}
