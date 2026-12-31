import * as assert from "assert";

import {
  FLEET_BUNDLE_CIPHER,
  FLEET_BUNDLE_FORMAT,
  FLEET_BUNDLE_KDF,
  FLEET_BUNDLE_MAX_BYTES,
  FLEET_BUNDLE_VERSION,
  FleetBundleError,
  type FleetBundlePayload,
  decryptFleetBundle,
  encryptFleetBundle,
  generateFleetPassphrase,
} from "../../server/endpoints/fleetBundle";

suite("Fleet Bundle Encryption Test Suite", function () {
  // Five sequential scrypt (N=2^17) derivations take ~1.4s on Apple Silicon
  // and >2s on GitHub Actions Linux runners.
  this.timeout(20_000);
  const samplePayload: FleetBundlePayload = {
    exportedAt: "2026-12-31T00:00:00.000Z",
    sourceNode: {
      nodeId: "11111111-1111-4111-8111-111111111111",
      name: "Cloud Devbox",
      baseUrl: "https://devbox-23333.usw2.devtunnels.ms",
      privateTunnelId: "devbox1.usw2",
      privateTunnelProvider: "github",
      apiKey: "primary-admin-key-1234567890",
    },
    endpoints: [
      {
        name: "MacBook Pro",
        baseUrl: "https://mac-23333.usw2.devtunnels.ms",
        nodeId: "22222222-2222-4222-8222-222222222222",
        enabled: true,
        privateTunnelId: "mac1.usw2",
        privateTunnelProvider: "github",
        apiKey: "remote-admin-key-abcdef123456",
      },
    ],
  };

  test("round-trips encrypted payload with generated high-entropy passphrase and enforces AAD integrity", async () => {
    const passphrase = generateFleetPassphrase();
    assert.ok(passphrase.length >= 24);

    const encrypted = await encryptFleetBundle(samplePayload, passphrase);
    const envelope = JSON.parse(encrypted) as Record<string, unknown>;
    assert.strictEqual(envelope.format, FLEET_BUNDLE_FORMAT);
    assert.strictEqual(envelope.version, FLEET_BUNDLE_VERSION);
    assert.strictEqual(envelope.kdf, FLEET_BUNDLE_KDF);
    assert.strictEqual(envelope.cipher, FLEET_BUNDLE_CIPHER);
    assert.ok(!encrypted.includes("primary-admin-key-1234567890"));
    assert.ok(!encrypted.includes("remote-admin-key-abcdef123456"));

    const decrypted = await decryptFleetBundle(encrypted, passphrase);
    assert.deepStrictEqual(decrypted, samplePayload);

    // Wrong passphrase -> decrypt_failed
    await assert.rejects(
      () => decryptFleetBundle(encrypted, "wrong-passphrase-1234567890"),
      (err: unknown) =>
        err instanceof FleetBundleError && err.code === "decrypt_failed",
    );

    // Tampered IV / AAD header field -> decrypt_failed
    const tamperedIv = {
      ...envelope,
      iv: Buffer.alloc(12, 7).toString("base64"),
    };
    await assert.rejects(
      () => decryptFleetBundle(JSON.stringify(tamperedIv), passphrase),
      (err: unknown) =>
        err instanceof FleetBundleError && err.code === "decrypt_failed",
    );

    // Tampered ciphertext -> decrypt_failed
    const ctBuf = Buffer.from(String(envelope.ciphertext), "base64");
    ctBuf[0] = (ctBuf[0]! ^ 0xff) & 0xff;
    const tamperedCt = { ...envelope, ciphertext: ctBuf.toString("base64") };
    await assert.rejects(
      () => decryptFleetBundle(JSON.stringify(tamperedCt), passphrase),
      (err: unknown) =>
        err instanceof FleetBundleError && err.code === "decrypt_failed",
    );
  });

  test("rejects weak passphrase, unknown KDF/cost overrides, malformed headers, and oversized bundles", async () => {
    await assert.rejects(
      () => encryptFleetBundle(samplePayload, "short-11-ch"),
      (err: unknown) =>
        err instanceof FleetBundleError && err.code === "weak_passphrase",
    );

    // Strict schema rejects injected KDF parameters (no N/r/p DoS escalation).
    const passphrase = generateFleetPassphrase();
    const encrypted = await encryptFleetBundle(samplePayload, passphrase);
    const withExtraKdf = { ...JSON.parse(encrypted), N: 16_777_216 };
    await assert.rejects(
      () => decryptFleetBundle(JSON.stringify(withExtraKdf), passphrase),
      (err: unknown) =>
        err instanceof FleetBundleError && err.code === "invalid_bundle",
    );

    // Oversized bundle > 256 KiB rejected before parsing/KDF.
    const huge = "x".repeat(FLEET_BUNDLE_MAX_BYTES + 1);
    await assert.rejects(
      () => decryptFleetBundle(huge, passphrase),
      (err: unknown) =>
        err instanceof FleetBundleError && err.code === "bundle_too_large",
    );
  });
});
