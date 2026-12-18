import * as assert from "assert";
import { PNG } from "pngjs";
import * as vscode from "vscode";

import {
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
});
