import * as assert from "node:assert/strict";

import { computeAcpCloseConfigRecovery } from "../../agents/drivers/acpConfigRecovery";

suite("AcpConfigRecovery", () => {
  test("returns no-op on graceful idle release even when replayed and confirmed permissions exist", () => {
    const result = computeAcpCloseConfigRecovery({
      replayed: {
        model: "claude-opus-4",
        effort: "high",
        permissionMode: "plan",
      },
      confirmedLivePermission: "plan",
      pendingOverrides: { effort: "low" },
      idleRelease: true,
    });

    assert.deepEqual(result, {
      clearElevatedPendingOnExternalLock: false,
    });
  });

  test("externalLock merges replayed config beneath newer pendingOverrides, ignores confirmedLivePermission, and requests elevated clear", () => {
    const result = computeAcpCloseConfigRecovery({
      replayed: {
        model: "model-a",
        effort: "high",
        permissionMode: "bypassPermissions",
      },
      confirmedLivePermission: "plan",
      pendingOverrides: { effort: "low" },
      externalLock: true,
    });

    assert.deepEqual(result, {
      nextPendingOverrides: {
        model: "model-a",
        effort: "low",
        permissionMode: "bypassPermissions",
      },
      clearElevatedPendingOnExternalLock: true,
    });
  });

  test("externalLock lets newer pending model clear stale replayed effort and override permissionMode while omitting unexpectedCloseRestoredPermissionMode", () => {
    const result = computeAcpCloseConfigRecovery({
      replayed: {
        model: "model-a",
        effort: "high",
        permissionMode: "bypassPermissions",
      },
      pendingOverrides: {
        model: "model-b",
        permissionMode: "plan",
      },
      externalLock: true,
    });

    assert.deepEqual(result, {
      nextPendingOverrides: {
        model: "model-b",
        permissionMode: "plan",
      },
      clearElevatedPendingOnExternalLock: true,
    });
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        result,
        "unexpectedCloseRestoredPermissionMode",
      ),
      false,
    );
  });

  test("externalLock without replayed config leaves pendingOverrides untouched while still requesting elevated clear", () => {
    const result = computeAcpCloseConfigRecovery({
      confirmedLivePermission: "off",
      pendingOverrides: { permissionMode: "on", model: "gpt-5" },
      externalLock: true,
    });

    assert.deepEqual(result, {
      clearElevatedPendingOnExternalLock: true,
    });
  });

  test("externalLock takes precedence over idleRelease if both flags are set", () => {
    const result = computeAcpCloseConfigRecovery({
      replayed: { model: "m1", permissionMode: "plan" },
      externalLock: true,
      idleRelease: true,
    });

    assert.deepEqual(result, {
      nextPendingOverrides: { model: "m1", permissionMode: "plan" },
      clearElevatedPendingOnExternalLock: true,
    });
  });

  test("unexpected close combines replayed config and confirmedLivePermission with newer pendingOverrides winning", () => {
    const result = computeAcpCloseConfigRecovery({
      replayed: { model: "model-a", effort: "high", permissionMode: "default" },
      confirmedLivePermission: "plan",
      pendingOverrides: { effort: "medium" },
    });

    assert.deepEqual(result, {
      nextPendingOverrides: {
        model: "model-a",
        effort: "medium",
        permissionMode: "plan",
      },
      clearElevatedPendingOnExternalLock: false,
      unexpectedCloseRestoredPermissionMode: "plan",
    });
  });

  test("unexpected close lets newer pending model clear stale replayed effort via applySessionSelection", () => {
    const result = computeAcpCloseConfigRecovery({
      replayed: { model: "model-a", effort: "high", permissionMode: "plan" },
      pendingOverrides: { model: "model-b" },
    });

    assert.deepEqual(result, {
      nextPendingOverrides: {
        model: "model-b",
        permissionMode: "plan",
      },
      clearElevatedPendingOnExternalLock: false,
      unexpectedCloseRestoredPermissionMode: "plan",
    });
  });

  test("unexpected close surfaces pendingOverrides permissionMode when restoreBase came from replayed model only", () => {
    const result = computeAcpCloseConfigRecovery({
      replayed: { model: "model-a" },
      pendingOverrides: { permissionMode: "bypassPermissions" },
    });

    assert.deepEqual(result, {
      nextPendingOverrides: {
        model: "model-a",
        permissionMode: "bypassPermissions",
      },
      clearElevatedPendingOnExternalLock: false,
      unexpectedCloseRestoredPermissionMode: "bypassPermissions",
    });
  });

  test("unexpected close restores confirmedLivePermission alone (e.g. ambiguous permission timeout) and lets newer pending permission win", () => {
    const onlyConfirmed = computeAcpCloseConfigRecovery({
      confirmedLivePermission: "off",
    });
    assert.deepEqual(onlyConfirmed, {
      nextPendingOverrides: { permissionMode: "off" },
      clearElevatedPendingOnExternalLock: false,
      unexpectedCloseRestoredPermissionMode: "off",
    });

    const overriddenByPending = computeAcpCloseConfigRecovery({
      confirmedLivePermission: "off",
      pendingOverrides: { permissionMode: "auto" },
    });
    assert.deepEqual(overriddenByPending, {
      nextPendingOverrides: { permissionMode: "auto" },
      clearElevatedPendingOnExternalLock: false,
      unexpectedCloseRestoredPermissionMode: "auto",
    });
  });

  test("unexpected close with replayed model/effort only omits unexpectedCloseRestoredPermissionMode", () => {
    const result = computeAcpCloseConfigRecovery({
      replayed: { model: "model-a", effort: "high" },
    });

    assert.deepEqual(result, {
      nextPendingOverrides: { model: "model-a", effort: "high" },
      clearElevatedPendingOnExternalLock: false,
    });
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        result,
        "unexpectedCloseRestoredPermissionMode",
      ),
      false,
    );
  });

  test("unexpected close with nothing to restore returns undefined nextPendingOverrides without touching pendingOverrides", () => {
    const result = computeAcpCloseConfigRecovery({
      pendingOverrides: { model: "model-a" },
    });

    assert.deepEqual(result, {
      clearElevatedPendingOnExternalLock: false,
    });
  });

  test("normalizes empty replayed objects as absent across externalLock and unexpected close", () => {
    assert.deepEqual(
      computeAcpCloseConfigRecovery({
        replayed: {},
        externalLock: true,
      }),
      {
        clearElevatedPendingOnExternalLock: true,
      },
    );

    assert.deepEqual(
      computeAcpCloseConfigRecovery({
        replayed: {},
        pendingOverrides: { model: "model-a" },
        externalLock: true,
      }),
      {
        clearElevatedPendingOnExternalLock: true,
      },
    );

    assert.deepEqual(
      computeAcpCloseConfigRecovery({
        replayed: {},
        pendingOverrides: { model: "model-a" },
      }),
      {
        clearElevatedPendingOnExternalLock: false,
      },
    );

    assert.deepEqual(
      computeAcpCloseConfigRecovery({
        replayed: {},
        confirmedLivePermission: "plan",
      }),
      {
        nextPendingOverrides: { permissionMode: "plan" },
        clearElevatedPendingOnExternalLock: false,
        unexpectedCloseRestoredPermissionMode: "plan",
      },
    );
  });
});
