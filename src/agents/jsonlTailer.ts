import * as fs from "fs/promises";

import { logger } from "../utils/logger";

export interface JsonlTailResult {
  /** Complete newline-terminated lines newly read since the last call. */
  lines: string[];
  /**
   * Physical byte offset immediately after the terminating `\n` of each entry
   * in `lines`, matching the file coordinates used by `offset`.
   */
  lineEndOffsets?: number[];
  /** Number of oversized lines replaced with `"{}"` during this read call. */
  skippedLines?: number;
  /** True when the file shrank below the previous offset and reading restarted from 0. */
  truncated: boolean;
  /** File mtimeMs from the stat used for this read (0 if file does not exist). */
  mtimeMs: number;
  /** Current file size in bytes (0 if file does not exist). */
  size: number;
  /** File device ID from the stat used for this read (undefined if file does not exist). */
  dev?: number;
  /** File inode from the stat used for this read (undefined if file does not exist). */
  ino?: number;
  /** Exact bigint file device ID when opened via `openFile` with bigint stat. */
  devBigInt?: bigint;
  /** Exact bigint file inode when opened via `openFile` with bigint stat. */
  inoBigInt?: bigint;
}

export interface JsonlTailerOptions {
  /**
   * Maximum byte length of a single line (excluding the trailing `\r?\n`) kept
   * in memory. Oversized lines are discarded cleanly and emitted as `"{}"` so
   * downstream line counters and ordinals stay aligned without throwing V8's
   * `RangeError: Invalid string length`. Defaults to 32 MiB.
   */
  maxLineBytes?: number;
  /**
   * Maximum unread byte span read in a single `readNewLines()` call before
   * rejecting with `JsonlTailLimitError`. Prevents huge transcripts from
   * exhausting the extension host heap. Defaults to 256 MiB.
   */
  maxUnreadBytes?: number;
}

export class JsonlTailLimitError extends Error {
  readonly code = "JSONL_UNREAD_LIMIT";
  readonly filePath: string;
  readonly unreadBytes: number;
  readonly maxUnreadBytes: number;

  constructor(filePath: string, unreadBytes: number, maxUnreadBytes: number) {
    super(
      `JSONL unread span (${unreadBytes} bytes) exceeds limit (${maxUnreadBytes} bytes) for ${filePath}`,
    );
    this.name = "JsonlTailLimitError";
    this.filePath = filePath;
    this.unreadBytes = unreadBytes;
    this.maxUnreadBytes = maxUnreadBytes;
  }
}

const READ_CHUNK_BYTES = 64 * 1024;
const DEFAULT_MAX_LINE_BYTES = 32 * 1024 * 1024;
// Measured with mixed ASCII + CJK Copilot transcripts: 256 MiB peaks at ~930 MiB
// V8 heap / ~410 ms parse, whereas 512 MiB peaks at ~1.84 GiB heap / ~880 ms and
// risks OOMing the VS Code extension host under 1 GiB.
const DEFAULT_MAX_UNREAD_BYTES = 256 * 1024 * 1024;
const NEWLINE_BYTE = 0x0a;
const CR_BYTE = 0x0d;
/** Placeholder emitted for oversized lines so all normalizers ignore it while preserving line indices. */
const SKIPPED_RECORD = "{}";

function normalizePositiveLimit(
  value: number | undefined,
  fallback: number,
): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

/**
 * Byte-offset incremental reader for append-only JSONL files.
 *
 * Each `readNewLines()` opens the file, reads `[byteOffset, size)`, splits on
 * raw `0x0a` bytes per chunk (avoiding single-string V8 length limits on large
 * transcripts), and immediately closes the file descriptor in `finally` —
 * keeping open fd count near zero and avoiding file-locking conflicts on Windows.
 */
export class JsonlTailer {
  readonly filePath: string;
  private readonly maxLineBytes: number;
  private readonly maxUnreadBytes: number;
  private byteOffset = 0;
  private carryChunks: Buffer[] = [];
  private carryBytes = 0;
  private discarding = false;
  private skippedLineCount = 0;
  private loggedOversizedSkip = false;

  constructor(filePath: string, options?: JsonlTailerOptions) {
    this.filePath = filePath;
    this.maxLineBytes = normalizePositiveLimit(
      options?.maxLineBytes,
      DEFAULT_MAX_LINE_BYTES,
    );
    this.maxUnreadBytes = normalizePositiveLimit(
      options?.maxUnreadBytes,
      DEFAULT_MAX_UNREAD_BYTES,
    );
  }

  get hasPartialLine(): boolean {
    return this.discarding || this.carryBytes > 0;
  }

  /** True if any oversized line was skipped since construction or the last full reset. */
  get hasSkippedLines(): boolean {
    return this.skippedLineCount > 0;
  }

  /** Total oversized lines replaced with `"{}"` since construction or the last full reset. */
  get skippedLineTotal(): number {
    return this.skippedLineCount;
  }

  get offset(): number {
    return this.byteOffset;
  }

  reset(): void {
    this.byteOffset = 0;
    this.carryChunks = [];
    this.carryBytes = 0;
    this.discarding = false;
    this.skippedLineCount = 0;
    this.loggedOversizedSkip = false;
  }

  private async consume(
    fh: fs.FileHandle,
    size: number,
    resetBeforeRead: boolean,
  ): Promise<{
    lines: string[];
    lineEndOffsets: number[];
    skippedLines: number;
  }> {
    const startOffset = resetBeforeRead ? 0 : this.byteOffset;
    const totalToRead = size - startOffset;
    if (totalToRead <= 0) {
      if (resetBeforeRead) {
        this.reset();
      }
      return { lines: [], lineEndOffsets: [], skippedLines: 0 };
    }
    if (totalToRead > this.maxUnreadBytes) {
      throw new JsonlTailLimitError(
        this.filePath,
        totalToRead,
        this.maxUnreadBytes,
      );
    }

    // Work on local copies and commit only after the read loop completes so a
    // mid-read I/O error never leaves partial/corrupted state behind.
    let carryChunks = resetBeforeRead ? [] : this.carryChunks.slice();
    let carryBytes = resetBeforeRead ? 0 : this.carryBytes;
    let discarding = resetBeforeRead ? false : this.discarding;
    let skippedLines = 0;
    let firstSkipOffset: number | undefined;

    // Allow +1 byte while buffering so a `maxLineBytes`-byte payload followed
    // by `\r\n` does not trip the limit before `flushLine` strips the `\r`.
    const maxBufferedBytes = this.maxLineBytes + 1;

    const enterDiscarding = () => {
      carryChunks = [];
      carryBytes = 0;
      discarding = true;
    };

    const appendPart = (part: Buffer) => {
      if (part.length === 0 || discarding) {
        return;
      }
      if (carryBytes + part.length > maxBufferedBytes) {
        enterDiscarding();
        return;
      }
      // Copy because `chunkBuf` is overwritten on the next `fh.read()`.
      carryChunks.push(Buffer.from(part));
      carryBytes += part.length;
    };

    const lines: string[] = [];
    const lineEndOffsets: number[] = [];

    const recordSkipped = (lineEndOffset: number) => {
      skippedLines += 1;
      if (firstSkipOffset === undefined) {
        firstSkipOffset = lineEndOffset;
      }
      lines.push(SKIPPED_RECORD);
      lineEndOffsets.push(lineEndOffset);
      carryChunks = [];
      carryBytes = 0;
      discarding = false;
    };

    const flushLine = (lineEndOffset: number) => {
      if (discarding) {
        recordSkipped(lineEndOffset);
        return;
      }
      if (carryBytes === 0) {
        return;
      }
      let buf =
        carryChunks.length === 1
          ? carryChunks[0]
          : Buffer.concat(carryChunks, carryBytes);
      if (buf.length > 0 && buf[buf.length - 1] === CR_BYTE) {
        buf = buf.subarray(0, buf.length - 1);
      }
      carryChunks = [];
      carryBytes = 0;
      if (buf.length > this.maxLineBytes) {
        recordSkipped(lineEndOffset);
        return;
      }
      if (buf.length > 0) {
        lines.push(buf.toString("utf8"));
        lineEndOffsets.push(lineEndOffset);
      }
    };

    let remaining = totalToRead;
    let position = startOffset;
    const chunkBuf = Buffer.allocUnsafe(
      Math.min(READ_CHUNK_BYTES, totalToRead),
    );

    while (remaining > 0) {
      const toRead = Math.min(chunkBuf.length, remaining);
      const { bytesRead } = await fh.read(chunkBuf, 0, toRead, position);
      if (bytesRead <= 0) {
        break;
      }
      const chunkStart = position;
      let cursor = 0;
      while (cursor < bytesRead) {
        const nlIdx = chunkBuf.indexOf(NEWLINE_BYTE, cursor);
        if (nlIdx === -1 || nlIdx >= bytesRead) {
          appendPart(chunkBuf.subarray(cursor, bytesRead));
          break;
        }
        const lineEndOffset = chunkStart + nlIdx + 1;
        // Fast path: complete line sits inside `chunkBuf` with no carried prefix,
        // avoiding a short-lived `Buffer.from()` allocation per line.
        if (!discarding && carryBytes === 0) {
          let end = nlIdx;
          if (end > cursor && chunkBuf[end - 1] === CR_BYTE) {
            end -= 1;
          }
          const payloadLen = end - cursor;
          if (payloadLen > this.maxLineBytes) {
            recordSkipped(lineEndOffset);
          } else if (payloadLen > 0) {
            lines.push(chunkBuf.toString("utf8", cursor, end));
            lineEndOffsets.push(lineEndOffset);
          }
        } else {
          appendPart(chunkBuf.subarray(cursor, nlIdx));
          flushLine(lineEndOffset);
        }
        cursor = nlIdx + 1;
      }
      position += bytesRead;
      remaining -= bytesRead;
    }

    // Commit atomically after successful read.
    this.byteOffset = position;
    this.carryChunks = carryChunks;
    this.carryBytes = carryBytes;
    this.discarding = discarding;
    if (resetBeforeRead) {
      this.skippedLineCount = skippedLines;
      this.loggedOversizedSkip = false;
    } else {
      this.skippedLineCount += skippedLines;
    }
    if (skippedLines > 0 && !this.loggedOversizedSkip) {
      this.loggedOversizedSkip = true;
      logger.warn(
        `JsonlTailer skipped ${skippedLines} oversized ${skippedLines === 1 ? "line" : "lines"} (> ${this.maxLineBytes} bytes, first ending at offset ${firstSkipOffset ?? position}) in ${this.filePath}`,
      );
    }

    return { lines, lineEndOffsets, skippedLines };
  }

  /**
   * Reads any complete lines appended since the last call.
   *
   * Multi-byte UTF-8 sequences split across chunks or writes are preserved as
   * raw bytes until the terminating `\n` arrives (`0x0a` never appears inside
   * a multi-byte UTF-8 sequence). Incomplete trailing lines without `\n` stay
   * buffered until completed.
   */
  async readNewLines(options?: {
    openFile?: (filePath: string) => Promise<{
      fh: fs.FileHandle;
      size: number;
      mtimeMs: number;
      dev?: bigint | number;
      ino?: bigint | number;
    }>;
    expectedFileId?: { dev: bigint | number; ino: bigint | number };
  }): Promise<JsonlTailResult> {
    if (options?.openFile) {
      let opened;
      try {
        opened = await options.openFile(this.filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return {
            lines: [],
            lineEndOffsets: [],
            skippedLines: 0,
            truncated: false,
            mtimeMs: 0,
            size: 0,
          };
        }
        throw error;
      }
      const { fh, size, mtimeMs, dev, ino } = opened;
      try {
        const fileReplaced =
          options.expectedFileId !== undefined &&
          dev !== undefined &&
          ino !== undefined &&
          (dev !== options.expectedFileId.dev ||
            ino !== options.expectedFileId.ino);
        const truncated = fileReplaced || size < this.byteOffset;
        const idFields = {
          ...(dev !== undefined
            ? {
                dev: Number(dev),
                ...(typeof dev === "bigint" ? { devBigInt: dev } : {}),
              }
            : {}),
          ...(ino !== undefined
            ? {
                ino: Number(ino),
                ...(typeof ino === "bigint" ? { inoBigInt: ino } : {}),
              }
            : {}),
        };
        const { lines, lineEndOffsets, skippedLines } = await this.consume(
          fh,
          size,
          truncated,
        );
        return {
          lines,
          lineEndOffsets,
          skippedLines,
          truncated,
          mtimeMs,
          size,
          ...idFields,
        };
      } finally {
        await fh.close().catch(() => undefined);
      }
    }

    let stat;
    try {
      stat = await fs.stat(this.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return {
          lines: [],
          lineEndOffsets: [],
          skippedLines: 0,
          truncated: false,
          mtimeMs: 0,
          size: 0,
        };
      }
      throw error;
    }

    const truncated = stat.size < this.byteOffset;
    if (!truncated && stat.size === this.byteOffset) {
      return {
        lines: [],
        lineEndOffsets: [],
        skippedLines: 0,
        truncated: false,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        dev: stat.dev,
        ino: stat.ino,
      };
    }

    if (truncated && stat.size === 0) {
      this.reset();
      return {
        lines: [],
        lineEndOffsets: [],
        skippedLines: 0,
        truncated: true,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        dev: stat.dev,
        ino: stat.ino,
      };
    }

    const handle = await fs.open(this.filePath, "r");
    try {
      const { lines, lineEndOffsets, skippedLines } = await this.consume(
        handle,
        stat.size,
        truncated,
      );
      return {
        lines,
        lineEndOffsets,
        skippedLines,
        truncated,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        dev: stat.dev,
        ino: stat.ino,
      };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
}
