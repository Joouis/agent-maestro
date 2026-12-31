import * as fs from "fs/promises";
import { StringDecoder } from "string_decoder";

export interface JsonlTailResult {
  /** Complete newline-terminated lines newly read since the last call. */
  lines: string[];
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
}

const READ_CHUNK_BYTES = 64 * 1024;

/**
 * Byte-offset incremental reader for append-only JSONL files.
 *
 * Each `readNewLines()` opens the file, reads `[byteOffset, size)`, and
 * immediately closes the file descriptor in `finally` — keeping open fd count
 * near zero and avoiding file-locking conflicts on Windows.
 */
export class JsonlTailer {
  readonly filePath: string;
  private byteOffset = 0;
  private partialLine = "";
  private decoder = new StringDecoder("utf8");

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  get hasPartialLine(): boolean {
    return this.partialLine.length > 0;
  }

  get offset(): number {
    return this.byteOffset;
  }

  reset(): void {
    this.byteOffset = 0;
    this.partialLine = "";
    this.decoder = new StringDecoder("utf8");
  }

  /**
   * Reads any complete lines appended since the last call.
   *
   * Multi-byte UTF-8 sequences split across writes are preserved via
   * `StringDecoder`, and incomplete trailing lines without `\n` stay buffered
   * in `partialLine` until the terminating newline is written.
   */
  async readNewLines(): Promise<JsonlTailResult> {
    let stat;
    try {
      stat = await fs.stat(this.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { lines: [], truncated: false, mtimeMs: 0, size: 0 };
      }
      throw error;
    }

    let truncated = false;
    if (stat.size < this.byteOffset) {
      this.reset();
      truncated = true;
    }

    if (stat.size === this.byteOffset) {
      return {
        lines: [],
        truncated,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        dev: stat.dev,
        ino: stat.ino,
      };
    }

    const totalToRead = stat.size - this.byteOffset;
    const handle = await fs.open(this.filePath, "r");
    let text = "";
    let bytesReadTotal = 0;

    try {
      let remaining = totalToRead;
      let position = this.byteOffset;
      const chunkBuf = Buffer.allocUnsafe(
        Math.min(READ_CHUNK_BYTES, totalToRead),
      );

      while (remaining > 0) {
        const toRead = Math.min(chunkBuf.length, remaining);
        const { bytesRead } = await handle.read(chunkBuf, 0, toRead, position);
        if (bytesRead <= 0) {
          break;
        }
        text += this.decoder.write(chunkBuf.subarray(0, bytesRead));
        position += bytesRead;
        bytesReadTotal += bytesRead;
        remaining -= bytesRead;
      }
    } finally {
      await handle.close();
    }

    this.byteOffset += bytesReadTotal;

    const combined = this.partialLine + text;
    const parts = combined.split("\n");
    this.partialLine = parts.pop() ?? "";

    const lines: string[] = [];
    for (const raw of parts) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line.length > 0) {
        lines.push(line);
      }
    }

    return {
      lines,
      truncated,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      dev: stat.dev,
      ino: stat.ino,
    };
  }
}
