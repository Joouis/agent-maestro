import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import { JsonlTailLimitError, JsonlTailer } from "../../agents/jsonlTailer";

suite("JsonlTailer Test Suite", () => {
  let tmpDir: string;

  setup(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-tailer-"));
  });

  teardown(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("reads complete lines incrementally, tracks exact lineEndOffsets, and buffers incomplete trailing lines", async () => {
    const filePath = path.join(tmpDir, "rollout.jsonl");
    await fs.writeFile(filePath, '{"a":1}\n{"b":', "utf8");

    const tailer = new JsonlTailer(filePath);
    const first = await tailer.readNewLines();
    assert.strictEqual(first.truncated, false);
    assert.deepStrictEqual(first.lines, ['{"a":1}']);
    assert.deepStrictEqual(first.lineEndOffsets, [8]);
    assert.strictEqual(tailer.hasPartialLine, true);

    // Re-reading without new bytes yields nothing.
    const idle = await tailer.readNewLines();
    assert.deepStrictEqual(idle.lines, []);
    assert.deepStrictEqual(idle.lineEndOffsets, []);

    // Complete the buffered line and add a second line with CRLF.
    await fs.appendFile(filePath, '2}\r\n{"c":3}\n', "utf8");
    const second = await tailer.readNewLines();
    assert.strictEqual(second.truncated, false);
    assert.deepStrictEqual(second.lines, ['{"b":2}', '{"c":3}']);
    assert.deepStrictEqual(second.lineEndOffsets, [17, 25]);
    assert.strictEqual(tailer.offset, 25);
    assert.strictEqual(tailer.hasPartialLine, false);
  });

  test("handles multi-byte UTF-8 characters split across writes and across 64 KiB read chunks", async () => {
    const filePath = path.join(tmpDir, "utf8.jsonl");
    const payload = Buffer.from('{"msg":"你好世界"}\n', "utf8");
    // Split directly inside the 3-byte UTF-8 sequence for "你".
    const splitAt = payload.indexOf(0xe4) + 1;
    await fs.writeFile(filePath, payload.subarray(0, splitAt));

    const tailer = new JsonlTailer(filePath);
    const first = await tailer.readNewLines();
    assert.deepStrictEqual(first.lines, []);

    await fs.appendFile(filePath, payload.subarray(splitAt));
    const second = await tailer.readNewLines();
    assert.deepStrictEqual(second.lines, ['{"msg":"你好世界"}']);
    assert.deepStrictEqual(second.lineEndOffsets, [payload.length]);

    // Also verify UTF-8 (split inside a 3-byte char at byte 65,536) and CRLF
    // (split with `\r` at byte 65,535 and `\n` at byte 65,536) crossing the
    // 64 KiB internal read buffer boundary.
    const utf8BoundaryPath = path.join(tmpDir, "utf8-chunk-boundary.jsonl");
    const utf8Prefix = '{"pad":"';
    const utf8Pad = "x".repeat(65_535 - utf8Prefix.length);
    // "中" starts at byte 65,535 so bytes 65,535 (0xE4) and 65,536-65,537 (0xB8 0xAD) split across chunks.
    const utf8Line = `${utf8Prefix}${utf8Pad}中文"}`;
    const utf8Buf = Buffer.from(`${utf8Line}\n{"next":1}\n`, "utf8");
    await fs.writeFile(utf8BoundaryPath, utf8Buf);
    const utf8BoundaryTailer = new JsonlTailer(utf8BoundaryPath);
    const utf8Res = await utf8BoundaryTailer.readNewLines();
    assert.deepStrictEqual(utf8Res.lines, [utf8Line, '{"next":1}']);
    assert.strictEqual(utf8Res.lineEndOffsets?.[1], utf8Buf.length);

    const crlfBoundaryPath = path.join(tmpDir, "crlf-chunk-boundary.jsonl");
    const crlfPrefix = '{"pad":"';
    // Payload ends at byte 65,535, `\r` sits at byte 65,535 (end of chunk 1), `\n` at byte 65,536 (start of chunk 2).
    const crlfPad = "y".repeat(65_535 - crlfPrefix.length - 2);
    const crlfLine = `${crlfPrefix}${crlfPad}"}`;
    assert.strictEqual(Buffer.byteLength(crlfLine, "utf8"), 65_535);
    const crlfBuf = Buffer.from(`${crlfLine}\r\n{"next":2}\n`, "utf8");
    await fs.writeFile(crlfBoundaryPath, crlfBuf);
    const crlfBoundaryTailer = new JsonlTailer(crlfBoundaryPath);
    const crlfRes = await crlfBoundaryTailer.readNewLines();
    assert.deepStrictEqual(crlfRes.lines, [crlfLine, '{"next":2}']);
    assert.strictEqual(crlfRes.lineEndOffsets?.[1], crlfBuf.length);
  });

  test("skips oversized lines as '{}' while preserving byte offset, hasPartialLine, hasSkippedLines, exact lineEndOffsets, and exact maxLineBytes+CRLF boundary", async () => {
    // Exact maxLineBytes payload followed by CRLF must NOT be dropped as oversized.
    const exactPath = path.join(tmpDir, "exact-crlf.jsonl");
    const exactLine = `{"k":"${"z".repeat(56)}"}`;
    assert.strictEqual(Buffer.byteLength(exactLine, "utf8"), 64);
    await fs.writeFile(exactPath, `${exactLine}\r\n`, "utf8");
    const exactTailer = new JsonlTailer(exactPath, { maxLineBytes: 64 });
    const exactRes = await exactTailer.readNewLines();
    assert.deepStrictEqual(exactRes.lines, [exactLine]);
    assert.strictEqual(exactRes.skippedLines, 0);
    assert.strictEqual(exactTailer.hasSkippedLines, false);

    // Exact maxLineBytes + 1 followed by LF IS skipped.
    const overByOnePath = path.join(tmpDir, "over-by-one.jsonl");
    const overLine = `{"k":"${"z".repeat(57)}"}`;
    assert.strictEqual(Buffer.byteLength(overLine, "utf8"), 65);
    await fs.writeFile(overByOnePath, `${overLine}\n`, "utf8");
    const overTailer = new JsonlTailer(overByOnePath, { maxLineBytes: 64 });
    const overRes = await overTailer.readNewLines();
    assert.deepStrictEqual(overRes.lines, ["{}"]);
    assert.strictEqual(overRes.skippedLines, 1);
    assert.strictEqual(overTailer.hasSkippedLines, true);

    const filePath = path.join(tmpDir, "oversized.jsonl");
    const hugeLine = `{"blob":"${"A".repeat(200)}"}`;
    // Write an initial normal line + an unterminated oversized line first.
    const part1 = `{"n":1}\n${hugeLine.slice(0, 120)}`;
    await fs.writeFile(filePath, part1, "utf8");

    const tailer = new JsonlTailer(filePath, { maxLineBytes: 64 });
    const first = await tailer.readNewLines();
    assert.deepStrictEqual(first.lines, ['{"n":1}']);
    assert.deepStrictEqual(first.lineEndOffsets, [8]);
    assert.strictEqual(tailer.hasPartialLine, true);
    assert.strictEqual(tailer.hasSkippedLines, false);
    assert.strictEqual(tailer.offset, Buffer.byteLength(part1, "utf8"));

    // Finish the oversized line and append a normal line afterwards.
    const part2 = `${hugeLine.slice(120)}\n{"n":3}\n`;
    await fs.appendFile(filePath, part2, "utf8");
    const second = await tailer.readNewLines();
    assert.deepStrictEqual(second.lines, ["{}", '{"n":3}']);
    assert.strictEqual(second.skippedLines, 1);
    assert.strictEqual(tailer.hasSkippedLines, true);
    const expectedHugeEnd = 8 + Buffer.byteLength(hugeLine, "utf8") + 1;
    const expectedTotal =
      expectedHugeEnd + Buffer.byteLength('{"n":3}\n', "utf8");
    assert.deepStrictEqual(second.lineEndOffsets, [
      expectedHugeEnd,
      expectedTotal,
    ]);
    assert.strictEqual(tailer.offset, expectedTotal);
    assert.strictEqual(tailer.hasPartialLine, false);

    // Truncating while discarding an unterminated oversized line resets cleanly.
    const truncPath = path.join(tmpDir, "oversized-trunc.jsonl");
    await fs.writeFile(truncPath, "B".repeat(120), "utf8");
    const truncTailer = new JsonlTailer(truncPath, { maxLineBytes: 32 });
    const r1 = await truncTailer.readNewLines();
    assert.deepStrictEqual(r1.lines, []);
    assert.strictEqual(truncTailer.hasPartialLine, true);
    await fs.writeFile(truncPath, '{"ok":true}\n', "utf8");
    const r2 = await truncTailer.readNewLines();
    assert.strictEqual(r2.truncated, true);
    assert.deepStrictEqual(r2.lines, ['{"ok":true}']);
    assert.strictEqual(truncTailer.hasPartialLine, false);
    assert.strictEqual(truncTailer.hasSkippedLines, false);
  });

  test("rejects unread spans exceeding maxUnreadBytes without mutating state", async () => {
    const filePath = path.join(tmpDir, "huge-span.jsonl");
    await fs.writeFile(filePath, '{"a":1}\n', "utf8");

    const tailer = new JsonlTailer(filePath, { maxUnreadBytes: 32 });
    const first = await tailer.readNewLines();
    assert.deepStrictEqual(first.lines, ['{"a":1}']);
    const offsetBefore = tailer.offset;

    await fs.appendFile(filePath, `${"x".repeat(40)}\n`, "utf8");
    await assert.rejects(
      () => tailer.readNewLines(),
      (err: unknown) =>
        err instanceof JsonlTailLimitError &&
        err.code === "JSONL_UNREAD_LIMIT" &&
        err.maxUnreadBytes === 32,
    );
    assert.strictEqual(tailer.offset, offsetBefore);
    assert.strictEqual(tailer.hasPartialLine, false);
  });

  test("commits state atomically on mid-read failure after a successful chunk via openFile so a subsequent retry loses no lines", async () => {
    const filePath = path.join(tmpDir, "retry.jsonl");
    // Span two 64 KiB read chunks so read #1 succeeds and read #2 fails.
    const chunk1Line = `{"a":"${"x".repeat(65_540)}"}`;
    const chunk2Line = '{"b":2}';
    const content = `${chunk1Line}\n${chunk2Line}\n`;
    await fs.writeFile(filePath, content, "utf8");

    const tailer = new JsonlTailer(filePath);
    let failOnce = true;

    const openWithInjectedReadFailure = async (target: string) => {
      const fh = await fs.open(target, "r");
      const st = await fh.stat({ bigint: true });
      const origRead = fh.read.bind(fh);
      let reads = 0;
      const wrappedFh = new Proxy(fh, {
        get(obj, prop, receiver) {
          if (prop === "read") {
            return async (...args: Parameters<typeof origRead>) => {
              reads += 1;
              if (failOnce && reads === 2) {
                failOnce = false;
                throw new Error("Simulated transient I/O error");
              }
              return origRead(...args);
            };
          }
          const value = Reflect.get(obj, prop, receiver);
          return typeof value === "function" ? value.bind(obj) : value;
        },
      });
      return {
        fh: wrappedFh,
        size: Number(st.size),
        mtimeMs: Number(st.mtimeMs),
        dev: st.dev,
        ino: st.ino,
      };
    };

    await assert.rejects(
      () => tailer.readNewLines({ openFile: openWithInjectedReadFailure }),
      /Simulated transient I\/O error/,
    );
    assert.strictEqual(tailer.offset, 0);
    assert.strictEqual(tailer.hasPartialLine, false);

    const retry = await tailer.readNewLines({
      openFile: openWithInjectedReadFailure,
    });
    assert.deepStrictEqual(retry.lines, [chunk1Line, chunk2Line]);
    assert.strictEqual(tailer.offset, Buffer.byteLength(content, "utf8"));
  });

  test("resets offset and signals truncation when file shrinks", async () => {
    const filePath = path.join(tmpDir, "truncate.jsonl");
    await fs.writeFile(
      filePath,
      '{"line":1,"pad":"xxxxxxxxxxxxxxxxxxxx"}\n{"line":2}\n',
      "utf8",
    );

    const tailer = new JsonlTailer(filePath);
    const first = await tailer.readNewLines();
    assert.strictEqual(first.lines.length, 2);
    assert.ok(tailer.offset > 20);

    // Rewrite with shorter content.
    await fs.writeFile(filePath, '{"fresh":true}\n', "utf8");
    const second = await tailer.readNewLines();
    assert.strictEqual(second.truncated, true);
    assert.deepStrictEqual(second.lines, ['{"fresh":true}']);
  });

  test("returns empty result when file does not exist and allows unlinking after read", async () => {
    const missing = path.join(tmpDir, "missing.jsonl");
    const tailer = new JsonlTailer(missing);
    const res = await tailer.readNewLines();
    assert.deepStrictEqual(res.lines, []);
    assert.deepStrictEqual(res.lineEndOffsets, []);
    assert.strictEqual(res.size, 0);

    // Verify fd is closed after read so unlink succeeds cleanly.
    await fs.writeFile(missing, '{"ok":1}\n', "utf8");
    const read = await tailer.readNewLines();
    assert.deepStrictEqual(read.lines, ['{"ok":1}']);
    await fs.unlink(missing);
  });
});
