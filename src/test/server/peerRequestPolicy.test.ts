import * as assert from "assert";
import { z } from "zod";

import type { StoredEndpointRecord } from "../../agents/types";
import { createEndpointRuntime } from "../../server/endpoints/endpointRuntime";
import {
  type PeerJsonRequest,
  resolvePeerRequestPolicy,
} from "../../server/endpoints/peerRequestPolicy";

suite("Peer Request Policy & Endpoint Runtime Factory", () => {
  test("resolvePeerRequestPolicy classifies GET, read-only POST, and mutations consistently", () => {
    const schema = z.object({ ok: z.boolean() });

    // Default GET request -> read + retryable on first rejected tunnel ticket
    const defaultGet: PeerJsonRequest<{ ok: boolean }> = {
      path: "/api/v1/sessions",
      schema,
    };
    assert.deepStrictEqual(resolvePeerRequestPolicy(defaultGet), {
      method: "GET",
      kind: "read",
      isMutation: false,
      canRetryOnRejectedTicket: true,
    });

    // Already-retried GET request -> must not retry a second time
    const retriedGet: PeerJsonRequest<{ ok: boolean }> = {
      path: "/api/v1/sessions",
      method: "GET",
      schema,
      rejected: {
        token: "tok",
        expiresAt: Date.now() + 60_000,
      },
    };
    assert.deepStrictEqual(resolvePeerRequestPolicy(retriedGet), {
      method: "GET",
      kind: "read",
      isMutation: false,
      canRetryOnRejectedTicket: false,
    });

    // Read-only POST (e.g. projects lookup, preview, task output, reply status):
    // uses read timeout/signal semantics (`isMutation: false`) without auto-replaying POST body.
    const readPost: PeerJsonRequest<{ ok: boolean }> = {
      path: "/api/v1/podium/projects",
      method: "POST",
      kind: "read",
      body: { ids: ["a"] },
      schema,
    };
    assert.deepStrictEqual(resolvePeerRequestPolicy(readPost), {
      method: "POST",
      kind: "read",
      isMutation: false,
      canRetryOnRejectedTicket: false,
    });

    // Explicit mutations across POST / PUT / PATCH / DELETE
    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      const mutationReq: PeerJsonRequest<{ ok: boolean }> = {
        path: "/api/v1/sessions/s1",
        method,
        kind: "mutation",
        schema,
      };
      assert.deepStrictEqual(resolvePeerRequestPolicy(mutationReq), {
        method,
        kind: "mutation",
        isMutation: true,
        canRetryOnRejectedTicket: false,
      });
    }

    // Compile-time guard: non-GET requests without explicit `kind` must fail type-checking.
    // @ts-expect-error non-GET peer requests must declare kind: "read" | "mutation"
    const missingKindPost: PeerJsonRequest<{ ok: boolean }> = {
      path: "/api/v1/sessions",
      method: "POST",
      schema,
    };
    // @ts-expect-error GET peer requests cannot declare kind: "mutation"
    const invalidGetMutation: PeerJsonRequest<{ ok: boolean }> = {
      path: "/api/v1/sessions",
      method: "GET",
      kind: "mutation",
      schema,
    };
    // @ts-expect-error implicit GET requests cannot declare kind: "mutation"
    const invalidImplicitGetMutation: PeerJsonRequest<{ ok: boolean }> = {
      path: "/api/v1/sessions",
      kind: "mutation",
      schema,
    };
    assert.ok(missingKindPost);
    assert.ok(invalidGetMutation);
    assert.ok(invalidImplicitGetMutation);

    // Direct resolver compile-time guards (discriminated union must not collapse via Pick)
    const compileCheckDirectResolver = () => {
      // @ts-expect-error direct resolvePeerRequestPolicy call requires kind on POST
      resolvePeerRequestPolicy({ method: "POST" });
      // @ts-expect-error direct resolvePeerRequestPolicy call rejects mutation on GET
      resolvePeerRequestPolicy({ method: "GET", kind: "mutation" });
      // @ts-expect-error direct resolvePeerRequestPolicy call rejects mutation on implicit GET
      resolvePeerRequestPolicy({ kind: "mutation" });
    };
    assert.strictEqual(typeof compileCheckDirectResolver, "function");
  });

  test("createEndpointRuntime initializes defaults and distinct mutable collections", () => {
    const baseRecord: StoredEndpointRecord = {
      id: "peer-1",
      name: "Workstation",
      baseUrl: "https://peer-1.example.test",
      enabled: true,
      hasApiKey: true,
      version: "3.3.0",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };

    const connecting = createEndpointRuntime(baseRecord, {
      version: baseRecord.version,
    });
    assert.strictEqual(connecting.status, "connecting");
    assert.strictEqual(connecting.generation, 1);
    assert.strictEqual(connecting.syncVersion, 0);
    assert.strictEqual(connecting.sseOpenEpoch, 0);
    assert.strictEqual(connecting.liveReadRecoveryAttempt, 0);
    assert.strictEqual(connecting.reconnectAttempt, 0);
    assert.strictEqual(connecting.responderRetryAttempt, 0);
    assert.strictEqual(connecting.sseConnected, false);
    assert.strictEqual(connecting.syncingSnapshot, false);
    assert.strictEqual(connecting.syncBufferBytes, 0);
    assert.strictEqual(connecting.activeSessionStreams, 0);
    assert.strictEqual(connecting.version, "3.3.0");
    assert.strictEqual(connecting.verifiedNodeId, undefined);

    const disabled = createEndpointRuntime({ ...baseRecord, enabled: false });
    assert.strictEqual(disabled.status, "disabled");
    assert.notStrictEqual(connecting.sessionsCache, disabled.sessionsCache);
    assert.notStrictEqual(connecting.syncBuffer, disabled.syncBuffer);
    assert.notStrictEqual(connecting.syncDeletedIds, disabled.syncDeletedIds);
    assert.notStrictEqual(
      connecting.sessionStreamControllers,
      disabled.sessionStreamControllers,
    );

    const verified = createEndpointRuntime(baseRecord, {
      status: "connected",
      latencyMs: 42,
      verifiedNodeId: "node-1",
      verifiedBaseUrl: baseRecord.baseUrl,
      verifiedTicket: {
        token: "t1",
        expiresAt: 123456,
      },
      version: "3.4.0",
    });
    assert.strictEqual(verified.status, "connected");
    assert.strictEqual(verified.latencyMs, 42);
    assert.strictEqual(verified.verifiedNodeId, "node-1");
    assert.strictEqual(verified.verifiedBaseUrl, baseRecord.baseUrl);
    assert.strictEqual(verified.verifiedTicket?.token, "t1");
    assert.strictEqual(verified.version, "3.4.0");
  });
});
