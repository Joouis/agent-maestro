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

function thumbnail(bytes: Uint8Array): Buffer | undefined {
  const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    source.length < 33 ||
    source.toString("hex", 0, 8) !== "89504e470d0a1a0a"
  ) {
    return;
  }
  const width = source.readUInt32BE(16),
    height = source.readUInt32BE(20);
  // Bound decoder allocations and skip interlaced or animated PNGs.
  if (
    !width ||
    !height ||
    width * height > 10_000_000 ||
    source[24] !== 8 ||
    source[28] !== 0 ||
    source.includes("acTL")
  ) {
    return;
  }
  const scale = Math.min(768 / width, 576 / height);
  if (scale >= 1) {
    return;
  }
  const image = PNG.sync.read(source);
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
  return PNG.sync.write(out, {
    deflateStrategy: 0,
    deflateLevel: 3,
    filterType: 0,
  });
}

// Mutate only the per-request VS Code parts. The client's history stays intact.
export async function shrinkHistoryImages(
  messages: vscode.LanguageModelChatMessage[],
  token: vscode.CancellationToken,
  budget = 16 * 1024 * 1024,
): Promise<void> {
  const images: vscode.LanguageModelDataPart[] = [];
  let size = 0;
  const encoded = (length: number) => 4 * Math.ceil(length / 3);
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
          size += encoded(item.data.byteLength);
        }
      }
    }
  }
  for (const part of images.slice(0, -1)) {
    if (size <= budget || token.isCancellationRequested) {
      break;
    }
    if (part.mimeType !== "image/png") {
      continue;
    }
    try {
      const small = thumbnail(part.data);
      if (small && small.length < part.data.byteLength) {
        size -= encoded(part.data.byteLength) - encoded(small.length);
        part.data = small;
      }
    } catch {
      /* Keep the original if the PNG decoder cannot process it. */
    }
    await setImmediate();
  }
}
