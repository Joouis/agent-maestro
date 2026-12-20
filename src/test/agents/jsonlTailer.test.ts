import * as assert from "assert";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import { JsonlTailer } from "../../agents/jsonlTailer";

suite("JsonlTailer Test Suite", () => {
  let tmpDir: string;

  setup(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "am-tailer-"));
  });

  teardown(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test("reads complete lines incrementally and buffers incomplete trailing lines", async () => {
    const filePath = path.join(tmpDir, "rollout.jsonl");
    await fs.writeFile(filePath, '{"a":1}\n{"b":', "utf8");

    const tailer = new JsonlTailer(filePath);
    const first = await tailer.readNewLines();
    assert.strictEqual(first.truncated, false);
    assert.deepStrictEqual(first.lines, ['{"a":1}']);

    // Re-reading without new bytes yields nothing.
    const idle = await tailer.readNewLines();
    assert.deepStrictEqual(idle.lines, []);

    // Complete the buffered line and add a second line with CRLF.
    await fs.appendFile(filePath, '2}\r\n{"c":3}\n', "utf8");
    const second = await tailer.readNewLines();
    assert.strictEqual(second.truncated, false);
    assert.deepStrictEqual(second.lines, ['{"b":2}', '{"c":3}']);
  });

  test("handles multi-byte UTF-8 characters split across writes", async () => {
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
    assert.strictEqual(res.size, 0);

    // Verify fd is closed after read so unlink succeeds cleanly.
    await fs.writeFile(missing, '{"ok":1}\n', "utf8");
    const read = await tailer.readNewLines();
    assert.deepStrictEqual(read.lines, ['{"ok":1}']);
    await fs.unlink(missing);
  });
});
