import { imageSize } from "image-size";
import { decode, encode } from "jpeg-js";
import { setImmediate } from "node:timers/promises";
import { PNG } from "pngjs";
import * as vscode from "vscode";

export function payloadError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (
    !(
      typeof error === "object" &&
      error &&
      "status" in error &&
      error.status === 413
    ) &&
    !/\b(?:request failed(?: with status)?|server error|http(?:\/\d(?:\.\d)?)?)\s*:?\s*413\b/i.test(
      message,
    )
  ) {
    return undefined;
  }
  return {
    code: "request_too_large",
    message:
      "Upstream rejected the request (HTTP 413). Compact the conversation or reduce images and tool output.",
  };
}

const encoded = (length: number) => 4 * Math.ceil(length / 3);
const MiB = 1024 * 1024;

// Account for history, tool arguments/results, instructions and tool schemas once.
export function imageBudget(request: unknown): number {
  const text = JSON.stringify(request, (key, value) =>
    key === "image_url" &&
    typeof value === "string" &&
    value.startsWith("data:image/")
      ? ""
      : value,
  );
  return Math.max(0, Math.min(16 * MiB, 20 * MiB - Buffer.byteLength(text)));
}

function projectedBytes(data: Uint8Array): number {
  const original = encoded(data.byteLength);
  if (data[0] !== 0xff || data[1] !== 0xd8) {
    return original;
  }
  try {
    const { width, height } = imageSize(data);
    // VS Code converts large JPEGs to PNG. Reserve RGB bytes at its resized dimensions.
    if (width > 768 && height > 768) {
      const scale = Math.min(
        768 / Math.min(width, height),
        2048 / Math.max(width, height),
      );
      return Math.max(
        original,
        encoded(Math.ceil(width * scale) * Math.ceil(height * scale) * 3),
      );
    }
  } catch {
    /* Leave unrecognized data alone. */
  }
  return original;
}

// pngjs uses the last IHDR it reads. Only decode a single, bounded frame
// whose dimensions match the first header used for the pixel budget.
function hasSinglePngHeader(source: Buffer): boolean {
  if (
    source.length < 33 ||
    source.toString("hex", 0, 8) !== "89504e470d0a1a0a"
  ) {
    return false;
  }
  // Each chunk has a length, a four-byte type, its payload and a CRC.
  let offset = 8;
  let hasData = false;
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

function thumbnail(bytes: Uint8Array, retry: boolean) {
  const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const jpeg = source[0] === 0xff && source[1] === 0xd8;
  if (!jpeg && !hasSinglePngHeader(source)) {
    return;
  }
  const { width, height } = imageSize(source);
  // Bound decoder allocations and skip interlaced or animated PNGs.
  if (
    !width ||
    !height ||
    width * height > 10_000_000 ||
    (!jpeg && (source[24] !== 8 || source[28] !== 0))
  ) {
    return;
  }
  const scale = retry
    ? Math.min(512 / width, 384 / height)
    : Math.min(768 / width, 576 / height);
  if (scale >= 1) {
    return;
  }
  const image = jpeg
    ? decode(source, {
        maxResolutionInMP: 10,
        maxMemoryUsageInMB: 128,
        tolerantDecoding: false,
      })
    : PNG.sync.read(source);
  if (image.width !== width || image.height !== height) {
    return;
  }
  const out = new PNG({
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  });
  for (let y = 0; y < out.height; y++) {
    const row = Math.floor((y * height) / out.height) * width;
    for (let x = 0; x < out.width; x++) {
      const offset = 4 * (row + Math.floor((x * width) / out.width));
      out.data.writeUInt32LE(
        image.data.readUInt32LE(offset),
        4 * (y * out.width + x),
      );
    }
  }
  if (jpeg) {
    return { data: encode(out, retry ? 65 : 82).data, mime: "image/jpeg" };
  }
  return {
    mime: "image/png",
    data: PNG.sync.write(out, {
      deflateStrategy: 0,
      deflateLevel: 3,
      filterType: 0,
    }),
  };
}

// Mutate only the per-request VS Code parts. The client's history stays intact.
export async function shrinkHistoryImages(
  messages: vscode.LanguageModelChatMessage[],
  token: vscode.CancellationToken,
  budget = 16 * MiB,
  retry = false,
): Promise<boolean> {
  const images: vscode.LanguageModelDataPart[] = [];
  let size = 0;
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
          size += projectedBytes(item.data);
        }
      }
    }
  }
  for (const part of images.slice(0, -1)) {
    if (size <= budget || token.isCancellationRequested) {
      break;
    }
    if (part.mimeType !== "image/png" && part.mimeType !== "image/jpeg") {
      continue;
    }
    try {
      const small = thumbnail(part.data, retry);
      if (small && encoded(small.data.length) < projectedBytes(part.data)) {
        size -= projectedBytes(part.data) - encoded(small.data.length);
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
