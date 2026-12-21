import { imageSize } from "image-size";
import { decode, encode } from "jpeg-js";
import { setImmediate } from "node:timers/promises";
import { PNG } from "pngjs";
import * as vscode from "vscode";

import { isThinkingPart } from "./languageModelThinking";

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

// A mixed result contributes text to both the formal result and a promoted message.
export function imageBudget(
  messages: readonly vscode.LanguageModelChatMessage[],
  tools?: readonly vscode.LanguageModelChatTool[],
): number {
  let text = tools?.length ? Buffer.byteLength(JSON.stringify(tools)) : 0;
  for (const message of messages) {
    for (const part of message.content) {
      if (part instanceof vscode.LanguageModelTextPart) {
        text += Buffer.byteLength(part.value);
      } else if (part instanceof vscode.LanguageModelToolCallPart) {
        text +=
          Buffer.byteLength(part.name) +
          Buffer.byteLength(JSON.stringify(part.input));
      } else if (part instanceof vscode.LanguageModelToolResultPart) {
        for (const item of part.content) {
          if (item instanceof vscode.LanguageModelTextPart) {
            text += Buffer.byteLength(item.value);
          }
        }
      } else if (isThinkingPart(part)) {
        text += Buffer.byteLength(JSON.stringify(part));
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

export function projectedBytes(data: Uint8Array): number {
  const original = encoded(data.byteLength);
  if (data[0] !== 0xff || data[1] !== 0xd8) {
    return original;
  }
  try {
    const { width, height } = imageSize(data);
    // VS Code converts large JPEGs to PNG. Reserve RGB bytes at its resized dimensions.
    if (width > 768 && height > 768) {
      // The second pass can enlarge a panorama after the first pass.
      let long = Math.max(width, height);
      let short = Math.min(width, height);
      if (long > 2048) {
        short = Math.round((short * 2048) / long);
        long = 2048;
      }
      long = Math.round((long * 768) / short);
      return Math.max(original, encoded(long * 768 * 3));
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

function thumbnail(bytes: Uint8Array, retry: boolean, work: ImageWorkBudget) {
  if (bytes.byteLength > work.bytes) {
    return;
  }
  work.bytes -= bytes.byteLength;
  const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const jpeg = source[0] === 0xff && source[1] === 0xd8;
  if (!jpeg && !hasSinglePngHeader(source)) {
    return;
  }
  const { width, height, orientation } = imageSize(source);
  // Bound decoder allocations and skip interlaced or animated PNGs.
  if (
    (jpeg && orientation !== undefined && orientation !== 1) ||
    !width ||
    !height ||
    width * height > 10_000_000 ||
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
  // Charge failed decodes too, and share this allowance with the retry.
  work.pixels -= width * height;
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
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const out = jpeg
    ? { width: w, height: h, data: Buffer.alloc(w * h * 4) }
    : new PNG({ width: w, height: h });
  // Bilinear sampling at pixel centers keeps fine UI strokes visible.
  const pixels = image.data;
  for (let y = 0; y < h; y++) {
    const sy = ((y + 0.5) * height) / h - 0.5;
    const top = Math.floor(sy),
      fy = sy - top;
    const bottom = Math.min(top + 1, height - 1);
    for (let x = 0; x < w; x++) {
      const sx = ((x + 0.5) * width) / w - 0.5;
      const left = Math.floor(sx),
        fx = sx - left;
      const right = Math.min(left + 1, width - 1);
      const a = 4 * (top * width + left),
        b = 4 * (top * width + right);
      const c = 4 * (bottom * width + left),
        d = 4 * (bottom * width + right);
      for (let channel = 0; channel < 4; channel++) {
        const upper = pixels[a + channel] * (1 - fx) + pixels[b + channel] * fx;
        const lower = pixels[c + channel] * (1 - fx) + pixels[d + channel] * fx;
        out.data[4 * (y * w + x) + channel] = Math.round(
          upper * (1 - fy) + lower * fy,
        );
      }
    }
  }
  if (!(out instanceof PNG)) {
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
      work.pixels <= 0 ||
      work.bytes <= 0 ||
      token.isCancellationRequested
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
