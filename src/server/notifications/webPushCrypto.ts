import {
  type KeyObject,
  createCipheriv,
  createECDH,
  createPrivateKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
} from "node:crypto";

export const MAX_WEB_PUSH_PLAINTEXT_BYTES = 3_072;
export const WEB_PUSH_RECORD_SIZE = 4_096;
export const DEFAULT_VAPID_SUBJECT =
  "mailto:agent-maestro-podium@users.noreply.github.com";

const PURE_BASE64URL_PATTERN = /^[A-Za-z0-9_-]+={0,2}$/;
const PURE_STANDARD_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export class WebPushCryptoError extends Error {
  readonly code:
    "invalid_push_keys" | "payload_too_large" | "invalid_vapid_key";

  constructor(code: WebPushCryptoError["code"], message: string) {
    super(message);
    this.name = "WebPushCryptoError";
    this.code = code;
  }
}

export interface VapidPrivateKeyJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
  d: string;
}

export interface StoredVapidKeypair {
  v: 1;
  /** 65-byte uncompressed P-256 public key encoded as unpadded base64url (87 chars). */
  publicKey: string;
  privateKeyJwk: VapidPrivateKeyJwk;
}

export interface LoadedVapidKeypair extends StoredVapidKeypair {
  privateKey: KeyObject;
}

export interface ValidatedPushKeys {
  /** Canonical unpadded base64url 65-byte uncompressed P-256 public key. */
  p256dh: string;
  /** Canonical unpadded base64url 16-byte auth secret. */
  auth: string;
  uaPublicBytes: Buffer;
  authBytes: Buffer;
}

export interface EncryptWebPushOptions {
  /** Deterministic test overrides for RFC 8291 vector verification. */
  salt?: Buffer;
  ephemeralPrivateKey?: Buffer;
}

export interface EncryptedWebPushPayload {
  body: Buffer;
  salt: Buffer;
  asPublic: Buffer;
}

function pad32(buf: Buffer): Buffer {
  if (buf.length === 32) {
    return buf;
  }
  if (buf.length > 32) {
    throw new WebPushCryptoError(
      "invalid_vapid_key",
      "EC coordinate exceeds 32 bytes",
    );
  }
  return Buffer.concat([Buffer.alloc(32 - buf.length), buf]);
}

/**
 * Strictly decodes either pure base64url OR pure standard base64 (never mixed
 * alphabets, never silent skipping of invalid characters, never `len % 4 === 1`).
 */
export function decodeStrictBase64OrUrl(
  raw: string,
  fieldLabel: string,
): Buffer {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new WebPushCryptoError(
      "invalid_push_keys",
      `Push subscription ${fieldLabel} key is empty`,
    );
  }
  const unpaddedLen = trimmed.replace(/=+$/, "").length;
  if (unpaddedLen % 4 === 1) {
    throw new WebPushCryptoError(
      "invalid_push_keys",
      `Push subscription ${fieldLabel} key has invalid base64 length`,
    );
  }
  let encoding: "base64url" | "base64";
  if (PURE_BASE64URL_PATTERN.test(trimmed)) {
    encoding = "base64url";
  } else if (PURE_STANDARD_BASE64_PATTERN.test(trimmed)) {
    encoding = "base64";
  } else {
    throw new WebPushCryptoError(
      "invalid_push_keys",
      `Push subscription ${fieldLabel} key contains invalid base64 characters`,
    );
  }
  const buf = Buffer.from(trimmed, encoding);
  // Reject non-canonical trailing bits / malformed padding by comparing canonical unpadded form.
  const canonical = buf.toString(encoding).replace(/=+$/, "");
  const normalizedInput = trimmed.replace(/=+$/, "");
  if (canonical !== normalizedInput) {
    throw new WebPushCryptoError(
      "invalid_push_keys",
      `Push subscription ${fieldLabel} key is not canonical base64`,
    );
  }
  return buf;
}

function decodeJwkCoord32(raw: unknown, field: string): Buffer {
  if (typeof raw !== "string" || !PURE_BASE64URL_PATTERN.test(raw)) {
    throw new WebPushCryptoError(
      "invalid_vapid_key",
      `Invalid VAPID JWK ${field} coordinate`,
    );
  }
  const buf = Buffer.from(raw, "base64url");
  if (buf.length === 0 || buf.length > 32) {
    throw new WebPushCryptoError(
      "invalid_vapid_key",
      `Invalid VAPID JWK ${field} length`,
    );
  }
  return pad32(buf);
}

/** Generates a fresh RFC 8292 P-256 VAPID keypair ready for SecretStorage persistence. */
export function generateVapidKeypair(): LoadedVapidKeypair {
  const { privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const exported = privateKey.export({ format: "jwk" }) as {
    kty?: string;
    crv?: string;
    x?: string;
    y?: string;
    d?: string;
  };
  const x = decodeJwkCoord32(exported.x, "x");
  const y = decodeJwkCoord32(exported.y, "y");
  const d = decodeJwkCoord32(exported.d, "d");
  const uncompressedPub = Buffer.concat([Buffer.from([0x04]), x, y]);
  const stored: StoredVapidKeypair = {
    v: 1,
    publicKey: uncompressedPub.toString("base64url"),
    privateKeyJwk: {
      kty: "EC",
      crv: "P-256",
      x: x.toString("base64url"),
      y: y.toString("base64url"),
      d: d.toString("base64url"),
    },
  };
  return importVapidKeypair(stored);
}

/** Validates and imports a persisted VAPID keypair envelope from SecretStorage. */
export function importVapidKeypair(raw: unknown): LoadedVapidKeypair {
  if (!raw || typeof raw !== "object") {
    throw new WebPushCryptoError(
      "invalid_vapid_key",
      "Stored VAPID keypair is malformed",
    );
  }
  const candidate = raw as Partial<StoredVapidKeypair>;
  if (
    candidate.v !== 1 ||
    typeof candidate.publicKey !== "string" ||
    !candidate.privateKeyJwk ||
    typeof candidate.privateKeyJwk !== "object"
  ) {
    throw new WebPushCryptoError(
      "invalid_vapid_key",
      "Stored VAPID keypair envelope is invalid",
    );
  }
  const jwk = candidate.privateKeyJwk;
  if (jwk.kty !== "EC" || jwk.crv !== "P-256") {
    throw new WebPushCryptoError(
      "invalid_vapid_key",
      "Stored VAPID keypair must be EC P-256",
    );
  }
  const x = decodeJwkCoord32(jwk.x, "x");
  const y = decodeJwkCoord32(jwk.y, "y");
  const d = decodeJwkCoord32(jwk.d, "d");
  const normalizedJwk: VapidPrivateKeyJwk = {
    kty: "EC",
    crv: "P-256",
    x: x.toString("base64url"),
    y: y.toString("base64url"),
    d: d.toString("base64url"),
  };
  const derivedPub = Buffer.concat([Buffer.from([0x04]), x, y]).toString(
    "base64url",
  );
  if (derivedPub !== candidate.publicKey) {
    throw new WebPushCryptoError(
      "invalid_vapid_key",
      "Stored VAPID publicKey does not match privateKeyJwk",
    );
  }
  // Cryptographically verify that private scalar `d` actually derives `(x, y)` on P-256.
  try {
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(d);
    const publicFromScalar = ecdh
      .getPublicKey(undefined, "uncompressed")
      .toString("base64url");
    if (publicFromScalar !== derivedPub) {
      throw new WebPushCryptoError(
        "invalid_vapid_key",
        "Stored VAPID private scalar does not match public coordinates",
      );
    }
  } catch (err) {
    if (err instanceof WebPushCryptoError) {
      throw err;
    }
    throw new WebPushCryptoError(
      "invalid_vapid_key",
      "Stored VAPID private scalar is invalid for P-256",
    );
  }
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey({
      key: { ...normalizedJwk },
      format: "jwk",
    });
  } catch (err) {
    throw new WebPushCryptoError(
      "invalid_vapid_key",
      `Failed to import VAPID private key: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return {
    v: 1,
    publicKey: derivedPub,
    privateKeyJwk: normalizedJwk,
    privateKey,
  };
}

/**
 * Validates subscriber `p256dh` (65-byte uncompressed on-curve P-256 public key)
 * and `auth` (16-byte authentication secret), rejecting invalid encodings,
 * off-curve/infinity points, and server self-keys.
 */
export function validatePushSubscriptionKeys(
  p256dhRaw: string,
  authRaw: string,
  ownVapidPublicKey?: string,
): ValidatedPushKeys {
  const uaPublicBytes = decodeStrictBase64OrUrl(p256dhRaw, "p256dh");
  const authBytes = decodeStrictBase64OrUrl(authRaw, "auth");

  if (uaPublicBytes.length !== 65 || uaPublicBytes[0] !== 0x04) {
    throw new WebPushCryptoError(
      "invalid_push_keys",
      "Push subscription p256dh key must be a 65-byte uncompressed P-256 public key",
    );
  }
  if (authBytes.length !== 16) {
    throw new WebPushCryptoError(
      "invalid_push_keys",
      "Push subscription auth key must be 16 bytes",
    );
  }

  const canonicalP256dh = uaPublicBytes.toString("base64url");
  if (ownVapidPublicKey && canonicalP256dh === ownVapidPublicKey) {
    throw new WebPushCryptoError(
      "invalid_push_keys",
      "Push subscription p256dh key cannot match server VAPID public key",
    );
  }

  // Verify the point lies on prime256v1 (prime order, cofactor h=1) and is not infinity.
  try {
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    ecdh.computeSecret(uaPublicBytes);
  } catch {
    throw new WebPushCryptoError(
      "invalid_push_keys",
      "Push subscription p256dh key is not a valid P-256 curve point",
    );
  }

  return {
    p256dh: canonicalP256dh,
    auth: authBytes.toString("base64url"),
    uaPublicBytes,
    authBytes,
  };
}

/**
 * Builds an RFC 8292 ES256 VAPID `Authorization` header (`vapid t=<jwt>, k=<pub>`).
 */
export function buildVapidAuthorizationHeader(params: {
  audience: string;
  vapid: LoadedVapidKeypair;
  subject?: string;
  nowMs?: number;
  ttlSeconds?: number;
}): { authorization: string; expiresAtMs: number } {
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const ttlSec = Math.max(60, Math.min(params.ttlSeconds ?? 3600, 12 * 3600));
  const exp = nowSec + ttlSec;

  const headerB64 = Buffer.from(
    JSON.stringify({ typ: "JWT", alg: "ES256" }),
    "utf8",
  ).toString("base64url");
  const claimsB64 = Buffer.from(
    JSON.stringify({
      aud: params.audience,
      exp,
      sub: params.subject ?? DEFAULT_VAPID_SUBJECT,
    }),
    "utf8",
  ).toString("base64url");

  const signingInput = `${headerB64}.${claimsB64}`;
  const signature = sign("sha256", Buffer.from(signingInput, "utf8"), {
    key: params.vapid.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  const jwt = `${signingInput}.${signature.toString("base64url")}`;
  return {
    authorization: `vapid t=${jwt}, k=${params.vapid.publicKey}`,
    expiresAtMs: exp * 1000,
  };
}

/**
 * Encrypts a UTF-8 push payload using RFC 8291 (`aes128gcm`) and RFC 8188 framing.
 */
export function encryptWebPushPayload(
  plaintext: string | Buffer,
  uaPublicBytes: Buffer,
  authBytes: Buffer,
  options: EncryptWebPushOptions = {},
): EncryptedWebPushPayload {
  const plaintextBytes =
    typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : plaintext;

  if (plaintextBytes.byteLength > MAX_WEB_PUSH_PLAINTEXT_BYTES) {
    throw new WebPushCryptoError(
      "payload_too_large",
      `Push payload exceeds ${MAX_WEB_PUSH_PLAINTEXT_BYTES} byte limit`,
    );
  }
  if (plaintextBytes.byteLength + 1 + 16 > WEB_PUSH_RECORD_SIZE) {
    throw new WebPushCryptoError(
      "payload_too_large",
      "Push payload exceeds single RFC 8188 record size",
    );
  }

  const salt = options.salt ?? randomBytes(16);
  if (salt.length !== 16) {
    throw new WebPushCryptoError(
      "invalid_push_keys",
      "Encryption salt must be 16 bytes",
    );
  }

  const ecdh = createECDH("prime256v1");
  if (options.ephemeralPrivateKey) {
    ecdh.setPrivateKey(options.ephemeralPrivateKey);
  } else {
    ecdh.generateKeys();
  }
  const asPublic = ecdh.getPublicKey(undefined, "uncompressed");

  let ecdhSecret: Buffer;
  try {
    ecdhSecret = ecdh.computeSecret(uaPublicBytes);
  } catch {
    throw new WebPushCryptoError(
      "invalid_push_keys",
      "Push subscription p256dh key is not a valid P-256 curve point",
    );
  }

  // RFC 8291 §3.3: IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_public || as_public, L=32)
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "utf8"),
    uaPublicBytes,
    asPublic,
  ]);
  const ikm = Buffer.from(
    hkdfSync("sha256", ecdhSecret, authBytes, keyInfo, 32),
  );

  // RFC 8291 §3.4: CEK (16 bytes) and NONCE (12 bytes)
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

  // RFC 8188 final-record delimiter 0x02 with zero extra padding.
  const paddedRecord = Buffer.concat([plaintextBytes, Buffer.from([0x02])]);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([
    cipher.update(paddedRecord),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  // RFC 8188 §2.1 header: salt (16) || rs (uint32be) || idlen (uint8=65) || asPublic (65)
  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(WEB_PUSH_RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);

  return {
    body: Buffer.concat([header, ciphertext, authTag]),
    salt,
    asPublic,
  };
}
