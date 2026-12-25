import * as assert from "assert";
import { imageSize } from "image-size";
import { decode, encode } from "jpeg-js";
import { PNG } from "pngjs";
import * as vscode from "vscode";

import { convertResponsesInputToVSCode } from "../../server/utils/openaiResponses";
import {
  imageBudget,
  payloadError,
  projectedBytes,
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
      await shrinkHistoryImages(messages, source.token, {
        budget: encodedTotal - 1,
      });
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
        { budget: 1 },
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
    const gif = Buffer.from(
      "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
      "base64",
    );
    const parts = [
      new vscode.LanguageModelDataPart(gif, "image/gif"),
      ...["image/png", "image/jpeg", "image/png"].map(
        (mime) => new vscode.LanguageModelDataPart(data, mime),
      ),
    ];
    const source = new vscode.CancellationTokenSource();
    try {
      await shrinkHistoryImages(
        [vscode.LanguageModelChatMessage.User(parts)],
        source.token,
        { budget: 1 },
      );
      assert.strictEqual(parts[0].data, gif);
      assert.ok(parts.slice(1).every((part) => part.data === data));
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
  test("counts promoted mixed tool text twice and reserves effective schemas", () => {
    const mib = 1024 * 1024;
    const image = {
      type: "input_image",
      image_url:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      detail: "auto",
    } as const;
    const messages = convertResponsesInputToVSCode([
      {
        type: "function_call",
        call_id: "mixed",
        name: "view",
        arguments: "{}",
      },
      {
        type: "function_call_output",
        call_id: "mixed",
        output: [
          { type: "input_text", text: "x".repeat(3 * mib) },
          image,
          image,
        ],
      },
    ]);
    const budget = imageBudget(messages);
    assert.ok(budget <= 14 * mib && budget > 13 * mib);
    const schema = [
      {
        name: "sample",
        description: "example",
        inputSchema: { type: "object", description: "x".repeat(mib) },
      },
    ];
    assert.ok(imageBudget(messages, schema) <= budget - mib);
  });

  test("does not serialize schemas for text or a single image", async () => {
    const tools = [
      {
        name: "probe",
        description: "test",
        toJSON() {
          throw Error("unexpected serialization");
        },
      },
    ];
    const source = new vscode.CancellationTokenSource();
    try {
      for (const part of [
        new vscode.LanguageModelTextPart("hello"),
        new vscode.LanguageModelDataPart(Buffer.alloc(1), "image/png"),
      ]) {
        assert.strictEqual(
          await shrinkHistoryImages(
            [vscode.LanguageModelChatMessage.User([part])],
            source.token,
            { tools },
          ),
          false,
        );
      }
    } finally {
      source.dispose();
    }
  });

  test("projects both rounded canvas steps for an ultrawide JPEG", () => {
    const jpeg = encode({
      width: 4096,
      height: 1024,
      data: Buffer.alloc(4096 * 1024 * 4),
    }).data;
    assert.strictEqual(projectedBytes(jpeg), 3072 * 768 * 4);
  });

  test("keeps EXIF-rotated JPEGs and fits portrait thumbnails by long side", async () => {
    const jpeg = encode({
      width: 800,
      height: 2400,
      data: Buffer.alloc(800 * 2400 * 4, 127),
    }).data;
    // Little-endian TIFF orientation 6 inside an EXIF APP1 segment.
    const exif = Buffer.from(
      "ffe1002245786966000049492a0008000000010012010300010000000600000000000000",
      "hex",
    );
    const rotated = Buffer.concat([
      jpeg.subarray(0, 2),
      exif,
      jpeg.subarray(2),
    ]);
    assert.strictEqual(imageSize(rotated).orientation, 6);
    const parts = [rotated, jpeg, jpeg].map(
      (data) => new vscode.LanguageModelDataPart(data, "image/png"),
    );
    const source = new vscode.CancellationTokenSource();
    try {
      await shrinkHistoryImages(
        [vscode.LanguageModelChatMessage.User(parts)],
        source.token,
        { budget: 0 },
      );
      assert.strictEqual(parts[0].data, rotated);
      const { width, height } = imageSize(parts[1].data);
      assert.deepStrictEqual([width, height], [256, 768]);
      assert.strictEqual(parts[2].data, jpeg);
    } finally {
      source.dispose();
    }
  });

  test("shares the decode limit across the first pass and retry", async () => {
    const original = encode({
      width: 1000,
      height: 800,
      data: Buffer.alloc(1000 * 800 * 4, 127),
    }).data;
    const parts = [original, original, original].map(
      (data) => new vscode.LanguageModelDataPart(data, "image/jpeg"),
    );
    const messages = [vscode.LanguageModelChatMessage.User(parts)];
    const source = new vscode.CancellationTokenSource();
    try {
      for (const work of [
        { pixels: 800000, bytes: 10000000 },
        { pixels: 10000000, bytes: original.length },
      ]) {
        parts[0].data = original;
        assert.ok(
          await shrinkHistoryImages(messages, source.token, {
            budget: 0,
            work,
          }),
        );
        assert.strictEqual(parts[1].data, original);
        assert.strictEqual(
          await shrinkHistoryImages(messages, source.token, {
            retry: true,
            work,
          }),
          false,
        );
      }
    } finally {
      source.dispose();
    }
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
        await shrinkHistoryImages(messages, source.token, { retry: true }),
        false,
      );
    } finally {
      source.dispose();
    }
  });
});
