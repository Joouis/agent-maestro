import { imageSize } from "image-size";
import { decode, encode } from "jpeg-js";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { PNG } from "pngjs";
import * as vscode from "vscode";

import { isThinkingPart } from "./languageModelThinking";

const MAX_ERROR_CAUSE_DEPTH = 5;
const PAYLOAD_TOO_LARGE_ERROR = {
  code: "request_too_large",
  message:
    "Upstream rejected the request (HTTP 413). Compact the conversation or reduce images and tool output.",
} as const;

// Match provider-level HTTP 413 / Copilot WebSocket `request_too_large` status
// prefixes without matching a 400 diagnostic body that quotes "HTTP 413".
const STATUS_413_PREFIX =
  /^(?:(?:[a-z0-9_.-]+error|error)\s*:\s*)*(?:(?:request failed(?: with status(?: code)?)?|server error|http(?:\/\d(?:\.\d)?)?(?:\s+status)?|status(?: code)?)\s*:?\s*413\b|request failed\s*:\s*request_too_large\b)/i;

function readExplicitStatus(error: object): number | undefined {
  for (const key of ["status", "statusCode"] as const) {
    if (key in error) {
      const value = (error as Record<string, unknown>)[key];
      if (typeof value === "number" && Number.isInteger(value)) {
        return value;
      }
    }
  }
  return undefined;
}

export function payloadError(error: unknown) {
  let matchedByMessage = false;
  try {
    let current: unknown = error;
    const visited = new Set<unknown>();

    for (
      let depth = 0;
      depth <= MAX_ERROR_CAUSE_DEPTH &&
      current !== null &&
      current !== undefined;
      depth++
    ) {
      if (typeof current === "string") {
        if (STATUS_413_PREFIX.test(current.trim())) {
          matchedByMessage = true;
        }
        break;
      }
      if (typeof current !== "object" || visited.has(current)) {
        break;
      }
      visited.add(current);

      const status = readExplicitStatus(current);
      if (status !== undefined) {
        if (status === 413) {
          return { ...PAYLOAD_TOO_LARGE_ERROR };
        }
        // An explicit non-413 HTTP status on the error/cause takes precedence
        // over quoted text in a diagnostic body.
        return undefined;
      }

      const record = current as { message?: unknown; cause?: unknown };
      if (
        typeof record.message === "string" &&
        STATUS_413_PREFIX.test(record.message.trim())
      ) {
        matchedByMessage = true;
      }
      current = record.cause;
    }
  } catch {
    /* Fall through to any status already matched before a throwing getter. */
  }

  return matchedByMessage ? { ...PAYLOAD_TOO_LARGE_ERROR } : undefined;
}

export function normalizeStreamError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }
  let message = "Internal server error";
  try {
    if (typeof error === "object" && error !== null) {
      if (
        "message" in error &&
        typeof (error as { message?: unknown }).message === "string"
      ) {
        message = (error as { message: string }).message;
      }
    } else if (error !== undefined && error !== null) {
      message = String(error);
    }
  } catch {
    /* Ignore throwing getters or toString implementations on non-Error values. */
  }
  return new Error(message, { cause: error });
}

const encoded = (length: number) => 4 * Math.ceil(length / 3);
const MiB = 1024 * 1024;
const MAX_DECODE_DIMENSION = 16_384;
const MAX_DECODE_PIXELS = 10_000_000;
const MAX_JPEG_SCANS = 4;

type CachedThumbnail = { data: Uint8Array; mime: string } | null;

// Bound cached thumbnail storage so long multi-screenshot conversations do not
// re-decode the same oldest images on every turn and exhaust the 32 MP budget.
const THUMBNAIL_CACHE_MAX_BYTES = 16 * MiB;
const THUMBNAIL_CACHE_MAX_ENTRIES = 256;
const thumbnailCache = new Map<string, CachedThumbnail>();
// Track cached (pass, byteLength) pairs so post-budget lookups can skip
// scanning/hashing images that cannot possibly hit the cache.
const cachedPassLengths = new Map<string, number>();
let thumbnailCacheBytes = 0;

function passLengthKey(retry: boolean, byteLength: number): string {
  return `${retry ? "r" : "i"}:${byteLength}`;
}

function thumbnailCacheKey(bytes: Uint8Array, retry: boolean): string {
  const hash = createHash("sha256").update(bytes).digest("base64url");
  return `${passLengthKey(retry, bytes.byteLength)}:${hash}`;
}

function decrementPassLength(key: string): void {
  const lengthKey = key.slice(0, key.lastIndexOf(":"));
  const next = (cachedPassLengths.get(lengthKey) ?? 0) - 1;
  if (next <= 0) {
    cachedPassLengths.delete(lengthKey);
  } else {
    cachedPassLengths.set(lengthKey, next);
  }
}

function incrementPassLength(key: string): void {
  const lengthKey = key.slice(0, key.lastIndexOf(":"));
  cachedPassLengths.set(lengthKey, (cachedPassLengths.get(lengthKey) ?? 0) + 1);
}

function hasPossibleCachedThumbnail(
  byteLength: number,
  retry: boolean,
): boolean {
  return cachedPassLengths.has(passLengthKey(retry, byteLength));
}

function getCachedThumbnail(key: string): CachedThumbnail | undefined {
  if (!thumbnailCache.has(key)) {
    return undefined;
  }
  const value = thumbnailCache.get(key)!;
  thumbnailCache.delete(key);
  thumbnailCache.set(key, value);
  return value;
}

function setCachedThumbnail(key: string, value: CachedThumbnail): void {
  const entryBytes = value ? value.data.byteLength : 0;
  if (entryBytes > THUMBNAIL_CACHE_MAX_BYTES) {
    return;
  }
  const existing = thumbnailCache.get(key);
  if (existing !== undefined) {
    thumbnailCacheBytes -= existing ? existing.data.byteLength : 0;
    thumbnailCache.delete(key);
    decrementPassLength(key);
  }
  while (
    thumbnailCache.size > 0 &&
    (thumbnailCache.size >= THUMBNAIL_CACHE_MAX_ENTRIES ||
      thumbnailCacheBytes + entryBytes > THUMBNAIL_CACHE_MAX_BYTES)
  ) {
    const oldestKey = thumbnailCache.keys().next().value!;
    const oldest = thumbnailCache.get(oldestKey)!;
    thumbnailCacheBytes -= oldest ? oldest.data.byteLength : 0;
    thumbnailCache.delete(oldestKey);
    decrementPassLength(oldestKey);
  }
  thumbnailCache.set(key, value);
  incrementPassLength(key);
  thumbnailCacheBytes += entryBytes;
}

export function clearImageThumbnailCache(): void {
  thumbnailCache.clear();
  cachedPassLengths.clear();
  thumbnailCacheBytes = 0;
}

// A mixed result contributes text to both the formal result and a promoted message.
export function imageBudget(
  messages: readonly vscode.LanguageModelChatMessage[],
  tools?: readonly vscode.LanguageModelChatTool[],
): number {
  let text = tools?.length ? Buffer.byteLength(JSON.stringify(tools) ?? "") : 0;
  for (const message of messages) {
    for (const part of message.content) {
      if (part instanceof vscode.LanguageModelTextPart) {
        text += Buffer.byteLength(part.value);
      } else if (part instanceof vscode.LanguageModelToolCallPart) {
        text +=
          Buffer.byteLength(part.name) +
          Buffer.byteLength(JSON.stringify(part.input) ?? "");
      } else if (part instanceof vscode.LanguageModelToolResultPart) {
        for (const item of part.content) {
          if (item instanceof vscode.LanguageModelTextPart) {
            text += Buffer.byteLength(item.value);
          }
        }
      } else if (isThinkingPart(part)) {
        text += Buffer.byteLength(
          JSON.stringify({
            id: part.id,
            value: part.value,
            metadata: part.metadata,
          }) ?? "",
        );
      }
      if (text >= 20 * MiB) {
        return 0;
      }
    }
  }
  return Math.min(16 * MiB, 20 * MiB - text);
}

export function createImageWorkBudget() {
  return { pixels: 32_000_000, bytes: 32 * MiB };
}
type ImageWorkBudget = ReturnType<typeof createImageWorkBudget>;

const isPngSignature = (data: Uint8Array): boolean =>
  data.byteLength >= 8 &&
  data[0] === 0x89 &&
  data[1] === 0x50 &&
  data[2] === 0x4e &&
  data[3] === 0x47 &&
  data[4] === 0x0d &&
  data[5] === 0x0a &&
  data[6] === 0x1a &&
  data[7] === 0x0a;

export function projectedBytes(data: Uint8Array): number {
  const original = encoded(data.byteLength);
  if (isPngSignature(data)) {
    return original;
  }
  try {
    const { width, height } = imageSize(data);
    // VS Code converts any large non-PNG image (>768 on both sides) to PNG.
    // Reserve RGB bytes at its resized dimensions.
    if (width && height && width > 768 && height > 768) {
      // The second pass can enlarge a panorama after the first pass.
      let long = Math.max(width, height);
      let short = Math.min(width, height);
      if (long > 2048) {
        short = Math.round((short * 2048) / long);
        long = 2048;
      }
      if (short > 0) {
        long = Math.round((long * 768) / short);
        return Math.max(original, encoded(long * 768 * 3));
      }
    }
  } catch {
    /* Leave unrecognized data alone. */
  }
  return original;
}

// pngjs uses the last IHDR it reads and allocates a JS array per 3 bytes in
// every PLTE chunk without enforcing the 256-entry PNG limit. Only decode a
// single, bounded frame whose chunks respect these limits.
function hasSinglePngHeader(source: Buffer): boolean {
  if (source.length < 33 || !isPngSignature(source)) {
    return false;
  }
  // Each chunk has a length, a four-byte type, its payload and a CRC.
  let offset = 8;
  let hasData = false;
  let hasPalette = false;
  while (source.length - offset >= 12) {
    const length = source.readUInt32BE(offset);
    if (length > source.length - offset - 12) {
      return false;
    }
    const type = source.toString("latin1", offset + 4, offset + 8);
    if (offset === 8) {
      if (type !== "IHDR" || length !== 13) {
        return false;
      }
    } else if (type === "IHDR" || type === "acTL") {
      return false;
    } else if (type === "PLTE") {
      if (hasPalette || length === 0 || length > 768 || length % 3 !== 0) {
        return false;
      }
      hasPalette = true;
    }
    offset += 12 + length;
    if (type === "IDAT") {
      hasData = true;
    }
    if (type === "IEND") {
      return hasData && length === 0 && offset === source.length;
    }
  }
  return false;
}

function isExactDqtSegment(
  source: Buffer,
  start: number,
  end: number,
): boolean {
  let cursor = start;
  if (cursor >= end) {
    return false;
  }
  while (cursor < end) {
    const spec = source[cursor++];
    const precision = spec >> 4;
    if (precision !== 0 && precision !== 1) {
      return false;
    }
    cursor += precision === 0 ? 64 : 128;
    if (cursor > end) {
      return false;
    }
  }
  return cursor === end;
}

function isExactDhtSegment(
  source: Buffer,
  start: number,
  end: number,
): boolean {
  let cursor = start;
  if (cursor >= end) {
    return false;
  }
  while (cursor < end) {
    if (cursor + 17 > end) {
      return false;
    }
    cursor++; // table class & id
    let sum = 0;
    for (let i = 0; i < 16; i++) {
      sum += source[cursor++];
    }
    cursor += sum;
    if (cursor > end) {
      return false;
    }
  }
  return cursor === end;
}

// Validate the full JPEG structure through EOI using the exact segment lengths
// jpeg-js consumes: jpeg-js ignores declared lengths on DRI/DNL/SOF/SOS and
// can overrun partial DQT/DHT tables, so mismatched lengths would let hidden
// frames or scans bypass validation.
function isSingleBaselineJpeg(source: Buffer): boolean {
  if (source.length < 4 || source[0] !== 0xff || source[1] !== 0xd8) {
    return false;
  }
  let offset = 2;
  let frames = 0;
  let scans = 0;
  while (offset < source.length) {
    if (source[offset] !== 0xff) {
      return false;
    }
    while (offset < source.length && source[offset] === 0xff) {
      offset++;
    }
    if (offset >= source.length) {
      return false;
    }
    const marker = source[offset++];
    if (marker === 0x00 || marker === 0xd8) {
      return false;
    }
    if (marker === 0xd9) {
      // jpeg-js stops parsing at the first EOI, so trailing padding or
      // camera/MPF metadata after EOI is never decoded.
      return frames === 1 && scans >= 1;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 2 > source.length) {
      return false;
    }
    const length = source.readUInt16BE(offset);
    const segmentEnd = offset + length;
    if (length < 2 || segmentEnd > source.length) {
      return false;
    }

    if (marker === 0xc0 || marker === 0xc1) {
      if (length < 8) {
        return false;
      }
      const componentsCount = source[offset + 7];
      if (
        componentsCount < 1 ||
        componentsCount > 4 ||
        length !== 8 + 3 * componentsCount
      ) {
        return false;
      }
      frames++;
      if (frames > 1) {
        return false;
      }
      offset = segmentEnd;
      continue;
    }

    if (marker === 0xc4) {
      if (!isExactDhtSegment(source, offset + 2, segmentEnd)) {
        return false;
      }
      offset = segmentEnd;
      continue;
    }

    if (marker === 0xdb) {
      if (!isExactDqtSegment(source, offset + 2, segmentEnd)) {
        return false;
      }
      offset = segmentEnd;
      continue;
    }

    if (marker === 0xdd || marker === 0xdc) {
      if (length !== 4) {
        return false;
      }
      offset = segmentEnd;
      continue;
    }

    if (marker === 0xda) {
      if (frames !== 1 || length < 6) {
        return false;
      }
      const selectorsCount = source[offset + 2];
      if (
        selectorsCount < 1 ||
        selectorsCount > 4 ||
        length !== 6 + 2 * selectorsCount
      ) {
        return false;
      }
      scans++;
      if (scans > MAX_JPEG_SCANS) {
        return false;
      }
      offset = segmentEnd;
      // Advance across entropy-coded scan data (0xFF00 byte stuffing and
      // 0xFFD0..0xFFD7 restart markers) to the next marker.
      let foundNextMarker = false;
      while (offset < source.length) {
        const ff = source.indexOf(0xff, offset);
        if (ff === -1) {
          return false;
        }
        let next = ff + 1;
        while (next < source.length && source[next] === 0xff) {
          next++;
        }
        if (next >= source.length) {
          return false;
        }
        const scanMarker = source[next];
        if (scanMarker === 0x00 || (scanMarker >= 0xd0 && scanMarker <= 0xd7)) {
          const after = next + 1;
          // Block jpeg-js's malformed-APP0/APP1 recovery jump (00 E0 / 00 E1 +
          // 16-bit offset landing on 0xFF) right after a scan boundary, which
          // could skip past EOI or into a segment payload containing hidden
          // frames/scans.
          if (
            after + 4 <= source.length &&
            source[after] === 0x00 &&
            (source[after + 1] === 0xe0 || source[after + 1] === 0xe1)
          ) {
            const jumpTarget = after + 2 + source.readUInt16BE(after + 2);
            if (jumpTarget < source.length && source[jumpTarget] === 0xff) {
              return false;
            }
          }
          offset = after;
          continue;
        }
        offset = ff;
        foundNextMarker = true;
        break;
      }
      if (!foundNextMarker) {
        return false;
      }
      continue;
    }

    // Only allow APP0..APP15 (0xE0..0xEF) and COM (0xFE), which jpeg-js reads
    // strictly by their declared length. Reject all other markers (including
    // SOF2..SOF15 and unknown markers that trigger jpeg-js recovery heuristics).
    if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) {
      offset = segmentEnd;
      continue;
    }
    return false;
  }
  return false;
}

function downsampleRgba(
  src: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  dst: Uint8Array,
  dstWidth: number,
  dstHeight: number,
) {
  // Exact fractional box/area averaging preserves thin 1px UI lines at >2x
  // downscale ratios and weights RGB by alpha to avoid dark fringes on PNGs.
  const xRatio = srcWidth / dstWidth;
  const yRatio = srcHeight / dstHeight;
  for (let y = 0; y < dstHeight; y++) {
    const sy0 = y * yRatio;
    const sy1 = Math.min(srcHeight, (y + 1) * yRatio);
    const iy0 = Math.floor(sy0);
    const iy1 = Math.min(srcHeight - 1, Math.ceil(sy1) - 1);
    for (let x = 0; x < dstWidth; x++) {
      const sx0 = x * xRatio;
      const sx1 = Math.min(srcWidth, (x + 1) * xRatio);
      const ix0 = Math.floor(sx0);
      const ix1 = Math.min(srcWidth - 1, Math.ceil(sx1) - 1);
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let area = 0;
      for (let sy = iy0; sy <= iy1; sy++) {
        const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0);
        const row = sy * srcWidth;
        for (let sx = ix0; sx <= ix1; sx++) {
          const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0);
          const weight = wx * wy;
          const index = 4 * (row + sx);
          const alpha = src[index + 3] / 255;
          const premul = weight * alpha;
          r += src[index] * premul;
          g += src[index + 1] * premul;
          b += src[index + 2] * premul;
          a += premul;
          area += weight;
        }
      }
      const out = 4 * (y * dstWidth + x);
      if (a > 0) {
        dst[out] = Math.round(r / a);
        dst[out + 1] = Math.round(g / a);
        dst[out + 2] = Math.round(b / a);
        dst[out + 3] = Math.round((a / area) * 255);
      } else {
        dst[out] = 0;
        dst[out + 1] = 0;
        dst[out + 2] = 0;
        dst[out + 3] = 0;
      }
    }
  }
}

function thumbnail(bytes: Uint8Array, retry: boolean, work: ImageWorkBudget) {
  const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let cacheKey: string | undefined;
  if (hasPossibleCachedThumbnail(source.byteLength, retry)) {
    cacheKey = thumbnailCacheKey(source, retry);
    const cached = getCachedThumbnail(cacheKey);
    if (cached !== undefined) {
      return cached ?? undefined;
    }
  }
  if (work.pixels <= 0 || source.byteLength > work.bytes) {
    return;
  }
  const jpeg = source[0] === 0xff && source[1] === 0xd8;
  if (!jpeg && (source.length < 33 || !isPngSignature(source))) {
    return;
  }
  const { width, height, orientation } = imageSize(source);
  // Bound decoder allocations (including pngjs per-row scanline objects),
  // skip EXIF-rotated images for both JPEG and PNG, and skip interlaced or
  // non-8-bit PNGs before running the full structural walk.
  if (
    (orientation !== undefined && orientation !== 1) ||
    !width ||
    !height ||
    width > MAX_DECODE_DIMENSION ||
    height > MAX_DECODE_DIMENSION ||
    width * height > MAX_DECODE_PIXELS ||
    (!jpeg && (source[24] !== 8 || source[28] !== 0))
  ) {
    return;
  }
  const scale = Math.min(
    (retry ? 512 : 768) / Math.max(width, height),
    (retry ? 384 : 576) / Math.min(width, height),
  );
  if (scale >= 1 || width * height > work.pixels) {
    return;
  }
  if (jpeg ? !isSingleBaselineJpeg(source) : !hasSinglePngHeader(source)) {
    return;
  }
  // Charge failed decodes too, and share this allowance with the retry.
  work.bytes -= source.byteLength;
  work.pixels -= width * height;
  cacheKey ??= thumbnailCacheKey(source, retry);
  let image: { width: number; height: number; data: Uint8Array };
  try {
    image = jpeg
      ? decode(source, {
          maxResolutionInMP: 10,
          maxMemoryUsageInMB: 256,
          tolerantDecoding: false,
        })
      : PNG.sync.read(source);
  } catch (error) {
    setCachedThumbnail(cacheKey, null);
    throw error;
  }
  if (image.width !== width || image.height !== height) {
    setCachedThumbnail(cacheKey, null);
    return;
  }
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const out = jpeg
    ? { width: w, height: h, data: Buffer.alloc(w * h * 4) }
    : new PNG({ width: w, height: h });
  downsampleRgba(image.data, width, height, out.data, w, h);
  const result = !(out instanceof PNG)
    ? { data: encode(out, retry ? 65 : 82).data, mime: "image/jpeg" }
    : {
        mime: "image/png",
        data: PNG.sync.write(out, {
          deflateStrategy: 0,
          deflateLevel: 3,
          filterType: 0,
        }),
      };
  setCachedThumbnail(cacheKey, result);
  return result;
}

// Mutate only the per-request VS Code parts. The client's history stays intact.
export async function shrinkHistoryImages(
  messages: vscode.LanguageModelChatMessage[],
  token: vscode.CancellationToken,
  {
    tools,
    budget,
    retry = false,
    work = createImageWorkBudget(),
  }: {
    tools?: readonly vscode.LanguageModelChatTool[];
    budget?: number;
    retry?: boolean;
    work?: ImageWorkBudget;
  } = {},
): Promise<boolean> {
  const images: vscode.LanguageModelDataPart[] = [];

  let changed = false;
  for (const message of messages) {
    for (const part of message.content) {
      for (const item of part instanceof vscode.LanguageModelToolResultPart
        ? part.content
        : [part]) {
        if (
          item instanceof vscode.LanguageModelDataPart &&
          item.mimeType.startsWith("image/")
        ) {
          images.push(item);
        }
      }
    }
  }
  if (images.length < 2 || token.isCancellationRequested) {
    return false;
  }
  const canResize = (part: vscode.LanguageModelDataPart) =>
    part.mimeType === "image/png" || part.mimeType === "image/jpeg";
  if (
    !images.some((part, index) => index < images.length - 1 && canResize(part))
  ) {
    return false;
  }
  const limit = retry ? 0 : (budget ?? imageBudget(messages, tools));
  const estimates = images.map((part) => projectedBytes(part.data));
  let size = estimates.reduce((sum, bytes) => sum + bytes, 0);
  for (const [index, part] of images.entries()) {
    if (index === images.length - 1) {
      break;
    }
    if (!canResize(part)) {
      continue;
    }
    if (
      size <= limit ||
      token.isCancellationRequested ||
      ((work.pixels <= 0 || work.bytes <= 0) && thumbnailCache.size === 0)
    ) {
      break;
    }
    try {
      const small = thumbnail(part.data, retry, work);
      const previous = estimates[index];
      if (small && encoded(small.data.length) < previous) {
        size -= previous - encoded(small.data.length);
        part.data = small.data;
        part.mimeType = small.mime;
        changed = true;
      }
    } catch {
      /* Keep the original if the decoder cannot process it. */
    }
    await setImmediate();
  }
  return changed;
}
