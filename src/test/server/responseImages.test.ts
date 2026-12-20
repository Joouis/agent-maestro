import * as assert from "assert";
import { decode, encode } from "jpeg-js";
import { PNG } from "pngjs";
import * as vscode from "vscode";

import {
  imageBudget,
  payloadError,
  shrinkHistoryImages,
} from "../../server/utils/responseImages";

suite("Copilot Responses image budget", () => {
  test("reduces older tool screenshots only when over budget and preserves latest input", async () => {
    const image = new PNG({ width: 1920, height: 1080 });
    image.data.fill(255);
    const original = PNG.sync.write(image, { filterType: 0, deflateLevel: 1 });
    const older = new vscode.LanguageModelDataPart(original, "image/png");
    const middle = new vscode.LanguageModelDataPart(original, "image/png");
    const latest = new vscode.LanguageModelDataPart(original, "image/png");
    const tool = new vscode.LanguageModelToolResultPart("call", [older]);
    const messages = [
      vscode.LanguageModelChatMessage.User([tool]),
      vscode.LanguageModelChatMessage.User([middle, latest]),
    ];
    const source = new vscode.CancellationTokenSource();
    try {
      await shrinkHistoryImages(messages, source.token);
      assert.strictEqual(older.data, original);
      const encodedTotal = 3 * 4 * Math.ceil(original.length / 3);
      await shrinkHistoryImages(messages, source.token, encodedTotal - 1);
      assert.ok(older.data.length < original.length);
      assert.strictEqual(PNG.sync.read(Buffer.from(older.data)).width, 768);
      assert.strictEqual(middle.data, original);
      assert.strictEqual(latest.data, original);
      assert.strictEqual(tool.callId, "call");
    } finally {
      source.dispose();
    }
  });
  test("skips inconsistent PNG chunks before decoding", async () => {
    const image = new PNG({ width: 1024, height: 20 });
    image.data.fill(255);
    const valid = PNG.sync.write(image);
    const duplicate = Buffer.concat([valid.subarray(0, 33), valid.subarray(8)]);
    const incomplete = valid.subarray(0, valid.length - 1);
    const originals = [duplicate, incomplete, valid];
    const parts = originals.map(
      (data) => new vscode.LanguageModelDataPart(data, "image/png"),
    );
    const source = new vscode.CancellationTokenSource();
    const read = PNG.sync.read;
    let decoded = false;
    try {
      PNG.sync.read = (...args) => {
        decoded = true;
        return read(...args);
      };
      await shrinkHistoryImages(
        [vscode.LanguageModelChatMessage.User(parts)],
        source.token,
        1,
      );
      assert.strictEqual(decoded, false);
      for (const [index, part] of parts.entries()) {
        assert.strictEqual(part.data, originals[index]);
      }
    } finally {
      PNG.sync.read = read;
      source.dispose();
    }
  });
  test("keeps malformed PNGs and unsupported formats", async () => {
    const data = Buffer.from("unknown");
    const parts = ["image/png", "image/jpeg", "image/png"].map(
      (mime) => new vscode.LanguageModelDataPart(data, mime),
    );
    const source = new vscode.CancellationTokenSource();
    try {
      await shrinkHistoryImages(
        [vscode.LanguageModelChatMessage.User(parts)],
        source.token,
        1,
      );
      assert.ok(parts.every((part) => part.data === data));
    } finally {
      source.dispose();
    }
  });
  test("does not classify arbitrary parse errors as oversized", () => {
    assert.strictEqual(
      payloadError(new Error("failed to parse request at column 413")),
      undefined,
    );
    assert.strictEqual(
      payloadError({ status: 413 })?.code,
      "request_too_large",
    );
  });
  test("reserves room for tool output separately from image bytes", () => {
    const text = "x".repeat(5 * 1024 * 1024);
    assert.ok(imageBudget({ output: text }) < 16 * 1024 * 1024);
    assert.strictEqual(
      imageBudget({ image_url: "data:image/png;base64," + text }),
      16 * 1024 * 1024,
    );
  });
  test("accounts for JPEG expansion under a PNG MIME label", async () => {
    const original = encode(
      { width: 1664, height: 1109, data: Buffer.alloc(1664 * 1109 * 4, 125) },
      80,
    ).data;
    const parts = Array.from(
      { length: 6 },
      () => new vscode.LanguageModelDataPart(original, "image/png"),
    );
    const source = new vscode.CancellationTokenSource();
    try {
      assert.ok(original.length * 6 < 1024 * 1024);
      const messages = [
        vscode.LanguageModelChatMessage.User([
          new vscode.LanguageModelToolResultPart("tool", parts),
        ]),
      ];
      assert.ok(await shrinkHistoryImages(messages, source.token));
      assert.strictEqual(parts[0].mimeType, "image/jpeg");
      assert.strictEqual(decode(parts[0].data).width, 768);
      assert.strictEqual(parts.at(-1)?.data, original);
      source.cancel();
      assert.strictEqual(
        await shrinkHistoryImages(messages, source.token, 0, true),
        false,
      );
    } finally {
      source.dispose();
    }
  });
});
