import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scrypt,
} from "node:crypto";
import { z } from "zod";

import type { TunnelAuthProvider } from "../../agents/types";

export const FLEET_BUNDLE_FORMAT = "agent-maestro-fleet-bundle";
export const FLEET_BUNDLE_VERSION = 1;
export const FLEET_BUNDLE_KDF = "scrypt";
export const FLEET_BUNDLE_CIPHER = "aes-256-gcm";
export const FLEET_BUNDLE_MAX_BYTES = 256 * 1024;
export const FLEET_PASSPHRASE_MIN_LENGTH = 12;

// Fixed v1 cryptographic parameters (enforced strictly on decrypt so untrusted
// files cannot escalate scrypt cost / memory usage).
export const FLEET_SCRYPT_N = 131_072; // 2^17
export const FLEET_SCRYPT_R = 8;
export const FLEET_SCRYPT_P = 1;
export const FLEET_SCRYPT_MAXMEM = 256 * 1024 * 1024;
const FLEET_KEY_BYTES = 32;
const FLEET_SALT_BYTES = 32;
const FLEET_IV_BYTES = 12;
const FLEET_TAG_BYTES = 16;

const TUNNEL_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}\.[a-z0-9]{1,32}$/;

const FleetBundleEndpointSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    baseUrl: z.string().trim().min(1).max(2048),
    nodeId: z.string().trim().min(1).max(128).optional(),
    enabled: z.boolean().optional(),
    privateTunnelId: z.string().regex(TUNNEL_ID_PATTERN).optional(),
    privateTunnelProvider: z.enum(["github"]).optional(),
    apiKey: z.string().min(1).max(4096).optional(),
  })
  .strict();

export const FleetBundlePayloadSchema = z
  .object({
    exportedAt: z.string().min(1).max(64),
    sourceNode: z
      .object({
        nodeId: z.string().trim().min(1).max(128),
        name: z.string().trim().min(1).max(60),
        baseUrl: z.string().trim().min(1).max(2048),
        privateTunnelId: z.string().regex(TUNNEL_ID_PATTERN).optional(),
        privateTunnelProvider: z.enum(["github"]).optional(),
        apiKey: z.string().min(1).max(4096).optional(),
      })
      .strict()
      .optional(),
    endpoints: z.array(FleetBundleEndpointSchema).max(32),
  })
  .strict();

export type FleetBundleEndpoint = z.infer<typeof FleetBundleEndpointSchema>;
export type FleetBundlePayload = z.infer<typeof FleetBundlePayloadSchema>;

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export const EncryptedFleetBundleEnvelopeSchema = z
  .object({
    format: z.literal(FLEET_BUNDLE_FORMAT),
    version: z.literal(FLEET_BUNDLE_VERSION),
    kdf: z.literal(FLEET_BUNDLE_KDF),
    cipher: z.literal(FLEET_BUNDLE_CIPHER),
    salt: z.string().regex(BASE64_PATTERN).max(128),
    iv: z.string().regex(BASE64_PATTERN).max(64),
    tag: z.string().regex(BASE64_PATTERN).max(64),
    ciphertext: z.string().regex(BASE64_PATTERN).min(1),
  })
  .strict();

export type EncryptedFleetBundleEnvelope = z.infer<
  typeof EncryptedFleetBundleEnvelopeSchema
>;

export class FleetBundleError extends Error {
  constructor(
    readonly code:
      | "bundle_too_large"
      | "invalid_bundle"
      | "weak_passphrase"
      | "decrypt_failed",
    message: string,
  ) {
    super(message);
    this.name = "FleetBundleError";
  }
}

export function generateFleetPassphrase(): string {
  // 24 random bytes -> 32 URL-safe base64 characters (~192 bits of entropy).
  return randomBytes(24).toString("base64url");
}

function buildEnvelopeAad(header: {
  format: string;
  version: number;
  kdf: string;
  cipher: string;
  salt: string;
  iv: string;
}): Buffer {
  return Buffer.from(
    JSON.stringify({
      format: header.format,
      version: header.version,
      kdf: header.kdf,
      cipher: header.cipher,
      salt: header.salt,
      iv: header.iv,
    }),
    "utf8",
  );
}

function deriveKey(passphrase: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      passphrase,
      salt,
      FLEET_KEY_BYTES,
      {
        N: FLEET_SCRYPT_N,
        r: FLEET_SCRYPT_R,
        p: FLEET_SCRYPT_P,
        maxmem: FLEET_SCRYPT_MAXMEM,
      },
      (err, derived) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(derived);
      },
    );
  });
}

function decodeExactBase64(value: string, expectedBytes: number): Buffer {
  const buf = Buffer.from(value, "base64");
  if (buf.length !== expectedBytes || buf.toString("base64") !== value) {
    throw new FleetBundleError(
      "invalid_bundle",
      "Fleet bundle header contains malformed cryptographic parameters.",
    );
  }
  return buf;
}

export async function encryptFleetBundle(
  payload: FleetBundlePayload,
  passphrase: string,
): Promise<string> {
  if (passphrase.length < FLEET_PASSPHRASE_MIN_LENGTH) {
    throw new FleetBundleError(
      "weak_passphrase",
      `Passphrase must be at least ${FLEET_PASSPHRASE_MIN_LENGTH} characters.`,
    );
  }
  const validated = FleetBundlePayloadSchema.parse(payload);
  const plaintext = Buffer.from(JSON.stringify(validated), "utf8");
  if (plaintext.byteLength > FLEET_BUNDLE_MAX_BYTES) {
    throw new FleetBundleError(
      "bundle_too_large",
      `Fleet bundle exceeds the ${FLEET_BUNDLE_MAX_BYTES} byte limit.`,
    );
  }

  const saltBuf = randomBytes(FLEET_SALT_BYTES);
  const ivBuf = randomBytes(FLEET_IV_BYTES);
  const salt = saltBuf.toString("base64");
  const iv = ivBuf.toString("base64");
  const key = await deriveKey(passphrase, saltBuf);
  try {
    const aad = buildEnvelopeAad({
      format: FLEET_BUNDLE_FORMAT,
      version: FLEET_BUNDLE_VERSION,
      kdf: FLEET_BUNDLE_KDF,
      cipher: FLEET_BUNDLE_CIPHER,
      salt,
      iv,
    });
    const cipher = createCipheriv(FLEET_BUNDLE_CIPHER, key, ivBuf);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([
      cipher.update(plaintext),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    const envelope: EncryptedFleetBundleEnvelope = {
      format: FLEET_BUNDLE_FORMAT,
      version: FLEET_BUNDLE_VERSION,
      kdf: FLEET_BUNDLE_KDF,
      cipher: FLEET_BUNDLE_CIPHER,
      salt,
      iv,
      tag: tag.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
    const serialized = `${JSON.stringify(envelope, null, 2)}\n`;
    if (Buffer.byteLength(serialized, "utf8") > FLEET_BUNDLE_MAX_BYTES) {
      throw new FleetBundleError(
        "bundle_too_large",
        `Encrypted fleet bundle exceeds the ${FLEET_BUNDLE_MAX_BYTES} byte limit.`,
      );
    }
    return serialized;
  } finally {
    key.fill(0);
    plaintext.fill(0);
  }
}

export async function decryptFleetBundle(
  rawText: string,
  passphrase: string,
): Promise<FleetBundlePayload> {
  if (Buffer.byteLength(rawText, "utf8") > FLEET_BUNDLE_MAX_BYTES) {
    throw new FleetBundleError(
      "bundle_too_large",
      `Fleet bundle file exceeds the ${FLEET_BUNDLE_MAX_BYTES} byte limit.`,
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new FleetBundleError(
      "invalid_bundle",
      "Fleet bundle file is not valid JSON.",
    );
  }
  const envelopeRes = EncryptedFleetBundleEnvelopeSchema.safeParse(parsedJson);
  if (!envelopeRes.success) {
    throw new FleetBundleError(
      "invalid_bundle",
      "Unsupported or corrupted Agent Maestro fleet bundle format.",
    );
  }
  const envelope = envelopeRes.data;
  const saltBuf = decodeExactBase64(envelope.salt, FLEET_SALT_BYTES);
  const ivBuf = decodeExactBase64(envelope.iv, FLEET_IV_BYTES);
  const tagBuf = decodeExactBase64(envelope.tag, FLEET_TAG_BYTES);
  const ciphertextBuf = Buffer.from(envelope.ciphertext, "base64");
  if (ciphertextBuf.toString("base64") !== envelope.ciphertext) {
    throw new FleetBundleError(
      "invalid_bundle",
      "Fleet bundle ciphertext is malformed.",
    );
  }

  const key = await deriveKey(passphrase, saltBuf);
  let plaintext: Buffer | undefined;
  try {
    const aad = buildEnvelopeAad(envelope);
    const decipher = createDecipheriv(FLEET_BUNDLE_CIPHER, key, ivBuf);
    decipher.setAAD(aad);
    decipher.setAuthTag(tagBuf);
    try {
      plaintext = Buffer.concat([
        decipher.update(ciphertextBuf),
        decipher.final(),
      ]);
    } catch {
      throw new FleetBundleError(
        "decrypt_failed",
        "Could not decrypt fleet bundle. Check the passphrase or verify the file was not modified.",
      );
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(plaintext.toString("utf8"));
    } catch {
      throw new FleetBundleError(
        "invalid_bundle",
        "Decrypted fleet bundle payload is not valid JSON.",
      );
    }
    const payloadRes = FleetBundlePayloadSchema.safeParse(decoded);
    if (!payloadRes.success) {
      throw new FleetBundleError(
        "invalid_bundle",
        "Decrypted fleet bundle payload failed schema validation.",
      );
    }
    return payloadRes.data;
  } finally {
    key.fill(0);
    plaintext?.fill(0);
  }
}

export interface FleetImportEntryInput {
  name: string;
  baseUrl: string;
  nodeId?: string;
  enabled?: boolean;
  privateTunnelId?: string;
  privateTunnelProvider?: TunnelAuthProvider;
  apiKey?: string;
}
