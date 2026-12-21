import * as assert from "assert";
import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
} from "node:crypto";

import {
  MAX_WEB_PUSH_PLAINTEXT_BYTES,
  WebPushCryptoError,
  buildVapidAuthorizationHeader,
  decodeStrictBase64OrUrl,
  encryptWebPushPayload,
  generateVapidKeypair,
  importVapidKeypair,
  validatePushSubscriptionKeys,
} from "../../server/notifications/webPushCrypto";

/**
 * Independent RFC 8291 (`aes128gcm`) + RFC 8188 decryptor used to verify
 * that `encryptWebPushPayload` produces real standard-compliant ciphertexts.
 */
export function decryptWebPushPayload(
  encryptedBody: Buffer,
  uaPrivateKey: Buffer,
  authSecret: Buffer,
): Buffer {
  assert.ok(encryptedBody.length >= 21 + 65 + 17, "ciphertext too short");
  const salt = encryptedBody.subarray(0, 16);
  const recordSize = encryptedBody.readUInt32BE(16);
  assert.strictEqual(recordSize, 4096);
  const keyIdLen = encryptedBody.readUInt8(20);
  assert.strictEqual(keyIdLen, 65);
  const asPublic = encryptedBody.subarray(21, 21 + keyIdLen);
  const rest = encryptedBody.subarray(21 + keyIdLen);
  const ciphertext = rest.subarray(0, rest.length - 16);
  const authTag = rest.subarray(rest.length - 16);

  const uaEcdh = createECDH("prime256v1");
  uaEcdh.setPrivateKey(uaPrivateKey);
  const uaPublic = uaEcdh.getPublicKey(undefined, "uncompressed");
  const ecdhSecret = uaEcdh.computeSecret(asPublic);

  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "utf8"),
    uaPublic,
    asPublic,
  ]);
  const ikm = Buffer.from(
    hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32),
  );
  const cek = Buffer.from(
    hkdfSync(
      "sha256",
      ikm,
      salt,
      Buffer.from("Content-Encoding: aes128gcm\0", "utf8"),
      16,
    ),
  );
  const nonce = Buffer.from(
    hkdfSync(
      "sha256",
      ikm,
      salt,
      Buffer.from("Content-Encoding: nonce\0", "utf8"),
      12,
    ),
  );

  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(authTag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  // Strip trailing 0x00 padding and verify RFC 8188 final-record delimiter 0x02.
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0x00) {
    end--;
  }
  assert.ok(end >= 0 && padded[end] === 0x02, "expected 0x02 delimiter");
  return padded.subarray(0, end);
}

suite("Web Push Crypto (RFC 8291 & RFC 8292)", () => {
  test("matches RFC 8291 Appendix A exact test vector byte-for-byte", () => {
    // RFC 8291 Section 5 / Appendix A official test vector:
    // Plaintext: "When I grow up, I want to be a watermelon"
    const plaintext = "When I grow up, I want to be a watermelon";
    const uaPrivate = Buffer.from(
      "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
      "base64url",
    );
    const uaPublic = Buffer.from(
      "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      "base64url",
    );
    const asPrivate = Buffer.from(
      "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
      "base64url",
    );
    const authSecret = Buffer.from("BTBZMqHH6r4Tts7J_aSIgg", "base64url");
    const salt = Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url");

    const encrypted = encryptWebPushPayload(plaintext, uaPublic, authSecret, {
      salt,
      ephemeralPrivateKey: asPrivate,
    });

    // Exact expected output from RFC 8291 Section 5 (base64url):
    const expectedBody = Buffer.from(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
      "base64url",
    );
    assert.ok(
      encrypted.body.equals(expectedBody),
      `Expected RFC 8291 body ${expectedBody.toString("base64url")}, got ${encrypted.body.toString("base64url")}`,
    );

    const decrypted = decryptWebPushPayload(
      encrypted.body,
      uaPrivate,
      authSecret,
    );
    assert.strictEqual(decrypted.toString("utf8"), plaintext);
  });

  test("encrypts and decrypts random P-256 subscription keys", () => {
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const uaPublic = ua.getPublicKey(undefined, "uncompressed");
    const uaPrivate = ua.getPrivateKey();
    const authSecret = randomBytes(16);

    const validated = validatePushSubscriptionKeys(
      uaPublic.toString("base64url"),
      authSecret.toString("base64url"),
    );
    assert.strictEqual(validated.p256dh, uaPublic.toString("base64url"));
    assert.strictEqual(validated.auth, authSecret.toString("base64url"));

    const payloadJson = JSON.stringify({
      v: 1,
      kind: "approval",
      agentId: "codex",
      isRemote: false,
      sessionId: "codex:abc-123",
      url: "/podium?session=codex%3Aabc-123",
      tag: "am:approval:0123456789abcdef",
      ts: 1700000000000,
    });

    const encrypted = encryptWebPushPayload(
      payloadJson,
      validated.uaPublicBytes,
      validated.authBytes,
    );
    const decrypted = decryptWebPushPayload(
      encrypted.body,
      uaPrivate,
      authSecret,
    );
    assert.strictEqual(decrypted.toString("utf8"), payloadJson);
  });

  test("accepts pure standard base64 and canonicalizes to unpadded base64url", () => {
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const uaPublic = ua.getPublicKey(undefined, "uncompressed");
    const authSecret = randomBytes(16);

    const validated = validatePushSubscriptionKeys(
      uaPublic.toString("base64"),
      authSecret.toString("base64"),
    );
    assert.strictEqual(validated.p256dh, uaPublic.toString("base64url"));
    assert.strictEqual(validated.auth, authSecret.toString("base64url"));
  });

  test("rejects mixed base64/base64url alphabets, invalid chars, and bad lengths", () => {
    assert.throws(
      () => decodeStrictBase64OrUrl("abc+def_ghi=", "p256dh"),
      (err: unknown) =>
        err instanceof WebPushCryptoError && err.code === "invalid_push_keys",
    );
    assert.throws(
      () => decodeStrictBase64OrUrl("abc!defg", "auth"),
      (err: unknown) =>
        err instanceof WebPushCryptoError && err.code === "invalid_push_keys",
    );
    // len % 4 === 1 is impossible in valid base64
    assert.throws(
      () => decodeStrictBase64OrUrl("abcde", "auth"),
      (err: unknown) =>
        err instanceof WebPushCryptoError && err.code === "invalid_push_keys",
    );
    // Misplaced padding
    assert.throws(
      () => decodeStrictBase64OrUrl("ab=cd", "auth"),
      (err: unknown) =>
        err instanceof WebPushCryptoError && err.code === "invalid_push_keys",
    );
  });

  test("rejects off-curve points, compressed keys, wrong auth length, and server own VAPID key", () => {
    const validAuth = randomBytes(16).toString("base64url");
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const validPub = ua.getPublicKey(undefined, "uncompressed");

    // Wrong auth length (15 bytes)
    assert.throws(
      () =>
        validatePushSubscriptionKeys(
          validPub.toString("base64url"),
          randomBytes(15).toString("base64url"),
        ),
      (err: unknown) =>
        err instanceof WebPushCryptoError && err.code === "invalid_push_keys",
    );

    // Compressed 33-byte key
    assert.throws(
      () =>
        validatePushSubscriptionKeys(
          ua.getPublicKey(undefined, "compressed").toString("base64url"),
          validAuth,
        ),
      (err: unknown) =>
        err instanceof WebPushCryptoError && err.code === "invalid_push_keys",
    );

    // 65-byte buffer with 0x04 prefix but off-curve all-zeros point
    const offCurve = Buffer.alloc(65, 0);
    offCurve[0] = 0x04;
    assert.throws(
      () =>
        validatePushSubscriptionKeys(offCurve.toString("base64url"), validAuth),
      (err: unknown) =>
        err instanceof WebPushCryptoError && err.code === "invalid_push_keys",
    );

    // Server's own VAPID public key must be rejected
    const vapid = generateVapidKeypair();
    assert.throws(
      () =>
        validatePushSubscriptionKeys(
          vapid.publicKey,
          validAuth,
          vapid.publicKey,
        ),
      (err: unknown) =>
        err instanceof WebPushCryptoError && err.code === "invalid_push_keys",
    );
  });

  test("rejects plaintext exceeding MAX_WEB_PUSH_PLAINTEXT_BYTES", () => {
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const oversize = Buffer.alloc(MAX_WEB_PUSH_PLAINTEXT_BYTES + 1, 0x61);
    assert.throws(
      () =>
        encryptWebPushPayload(
          oversize,
          ua.getPublicKey(undefined, "uncompressed"),
          randomBytes(16),
        ),
      (err: unknown) =>
        err instanceof WebPushCryptoError && err.code === "payload_too_large",
    );
  });

  test("generates, reloads, and verifies ES256 VAPID JWT signatures", () => {
    const stored = generateVapidKeypair();
    assert.strictEqual(stored.v, 1);
    assert.strictEqual(stored.publicKey.length, 87);

    const loaded = importVapidKeypair(stored);
    assert.strictEqual(loaded.publicKey, stored.publicKey);

    const nowMs = 1_750_000_000_000;
    const { authorization, expiresAtMs } = buildVapidAuthorizationHeader({
      audience: "https://fcm.googleapis.com",
      vapid: loaded,
      nowMs,
      ttlSeconds: 3600,
    });

    assert.strictEqual(expiresAtMs, (Math.floor(nowMs / 1000) + 3600) * 1000);
    const match =
      /^vapid t=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+), k=([A-Za-z0-9_-]+)$/.exec(
        authorization,
      );
    assert.ok(match, `unexpected VAPID header: ${authorization}`);
    assert.strictEqual(match[2], loaded.publicKey);

    const [headerB64, claimsB64, sigB64] = match[1].split(".");
    const header = JSON.parse(
      Buffer.from(headerB64, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    const claims = JSON.parse(
      Buffer.from(claimsB64, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    assert.deepStrictEqual(header, { typ: "JWT", alg: "ES256" });
    assert.strictEqual(claims.aud, "https://fcm.googleapis.com");
    assert.strictEqual(claims.exp, Math.floor(nowMs / 1000) + 3600);
    assert.ok(String(claims.sub).startsWith("mailto:"));

    const pubKeyObj = createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: loaded.privateKeyJwk.x,
        y: loaded.privateKeyJwk.y,
      },
      format: "jwk",
    });
    const verified = verify(
      "sha256",
      Buffer.from(`${headerB64}.${claimsB64}`, "utf8"),
      { key: pubKeyObj, dsaEncoding: "ieee-p1363" },
      Buffer.from(sigB64, "base64url"),
    );
    assert.strictEqual(verified, true);
  });

  test("rejects corrupted VAPID keypair payloads including mismatched private scalar d", () => {
    const stored = generateVapidKeypair();
    const tamperedPub = {
      ...stored,
      publicKey: "A".repeat(87),
    };
    assert.throws(
      () => importVapidKeypair(tamperedPub),
      (err: unknown) =>
        err instanceof WebPushCryptoError && err.code === "invalid_vapid_key",
    );

    // Mismatched scalar `d` with matching `(x, y)` and `publicKey` must be rejected
    const other = generateVapidKeypair();
    const tamperedScalar = {
      ...stored,
      privateKeyJwk: {
        ...stored.privateKeyJwk,
        d: other.privateKeyJwk.d,
      },
    };
    assert.throws(
      () => importVapidKeypair(tamperedScalar),
      (err: unknown) =>
        err instanceof WebPushCryptoError && err.code === "invalid_vapid_key",
    );
  });
});
