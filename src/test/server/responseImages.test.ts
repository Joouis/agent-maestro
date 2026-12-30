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

  test("skips interlaced PNGs before calling pngjs decode", async () => {
    const image = new PNG({ width: 1024, height: 20 });
    image.data.fill(255);
    const valid = PNG.sync.write(image);
    // Flip the IHDR interlace byte (offset 28) to Adam7 (1). Even with an
    // invalid CRC, pngjs would only fail after parsing IHDR; the guard must
    // reject it before PNG.sync.read is invoked at all.
    const interlaced = Buffer.from(valid);
    interlaced[28] = 1;
    const parts = [interlaced, valid].map(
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
      assert.strictEqual(
        await shrinkHistoryImages(
          [vscode.LanguageModelChatMessage.User(parts)],
          source.token,
          { budget: 1 },
        ),
        false,
      );
      assert.strictEqual(decoded, false);
      assert.strictEqual(parts[0].data, interlaced);
    } finally {
      PNG.sync.read = read;
      source.dispose();
    }
  });

  test("skips progressive JPEGs without rejecting 0xFF 0xC2 inside metadata segments", async () => {
    const baseline = encode(
      { width: 1000, height: 800, data: Buffer.alloc(1000 * 800 * 4, 127) },
      90,
    ).data;
    // Locate the SOF0 marker (0xFF 0xC0) by walking JPEG segments and swap it
    // to SOF2 (0xFF 0xC2) to produce a progressive header that would otherwise
    // enter jpeg-js.
    const progressive = Buffer.from(baseline);
    let sofOffset = -1;
    for (let offset = 2; offset + 4 <= progressive.length;) {
      assert.strictEqual(progressive[offset], 0xff);
      const marker = progressive[offset + 1];
      if (marker === 0xc0) {
        sofOffset = offset + 1;
        break;
      }
      offset += 2 + progressive.readUInt16BE(offset + 2);
    }
    assert.ok(sofOffset > 0);
    progressive[sofOffset] = 0xc2;

    // Insert a COM segment (0xFF 0xFE) whose payload contains raw bytes 0xFF 0xC2.
    const comWithSof2Bytes = Buffer.from([0xff, 0xfe, 0x00, 0x04, 0xff, 0xc2]);
    const baselineWithMetadata = Buffer.concat([
      baseline.subarray(0, 2),
      comWithSof2Bytes,
      baseline.subarray(2),
    ]);

    const parts = [progressive, baselineWithMetadata, baseline].map(
      (data) => new vscode.LanguageModelDataPart(data, "image/jpeg"),
    );
    const source = new vscode.CancellationTokenSource();
    try {
      assert.strictEqual(
        await shrinkHistoryImages(
          [vscode.LanguageModelChatMessage.User(parts)],
          source.token,
          { budget: 0 },
        ),
        true,
      );
      assert.strictEqual(parts[0].data, progressive);
      assert.notStrictEqual(parts[1].data, baselineWithMetadata);
      assert.deepStrictEqual(
        [imageSize(parts[1].data).width, imageSize(parts[1].data).height],
        [720, 576],
      );
      assert.strictEqual(parts[2].data, baseline);
    } finally {
      source.dispose();
    }
  });

  test("area averaging preserves thin 1px strokes at >3x downscale", async () => {
    const width = 2400;
    const height = 60;
    const image = new PNG({ width, height });
    image.data.fill(255);
    // Draw a single 1px black horizontal line at y = 30.
    for (let x = 0; x < width; x++) {
      const idx = 4 * (30 * width + x);
      image.data[idx] = 0;
      image.data[idx + 1] = 0;
      image.data[idx + 2] = 0;
    }
    const original = PNG.sync.write(image, { filterType: 0, deflateLevel: 1 });
    const parts = [original, original].map(
      (data) => new vscode.LanguageModelDataPart(data, "image/png"),
    );
    const source = new vscode.CancellationTokenSource();
    try {
      assert.strictEqual(
        await shrinkHistoryImages(
          [vscode.LanguageModelChatMessage.User(parts)],
          source.token,
          { budget: 0 },
        ),
        true,
      );
      const resized = PNG.sync.read(Buffer.from(parts[0].data));
      assert.strictEqual(resized.width, 768);
      // Every column should darken the row covering y = 30 instead of skipping it.
      let minChannel = 255;
      for (let y = 0; y < resized.height; y++) {
        minChannel = Math.min(
          minChannel,
          resized.data[4 * (y * resized.width + 100)],
        );
      }
      assert.ok(
        minChannel < 220,
        `expected 1px dark line to darken resized row, got min channel ${minChannel}`,
      );
    } finally {
      source.dispose();
    }
  });

  test("skipped images do not consume the compressed byte work budget", async () => {
    const alreadySmall = encode(
      { width: 400, height: 300, data: Buffer.alloc(400 * 300 * 4, 127) },
      95,
    ).data;
    const reducible = encode(
      { width: 1000, height: 800, data: Buffer.alloc(1000 * 800 * 4, 127) },
      95,
    ).data;
    const parts = [alreadySmall, reducible, reducible].map(
      (data) => new vscode.LanguageModelDataPart(data, "image/jpeg"),
    );
    const work = { pixels: 10_000_000, bytes: reducible.length };
    const source = new vscode.CancellationTokenSource();
    try {
      assert.strictEqual(
        await shrinkHistoryImages(
          [vscode.LanguageModelChatMessage.User(parts)],
          source.token,
          { budget: 0, work },
        ),
        true,
      );
      assert.strictEqual(parts[0].data, alreadySmall);
      assert.notStrictEqual(parts[1].data, reducible);
      assert.deepStrictEqual(
        [imageSize(parts[1].data).width, imageSize(parts[1].data).height],
        [720, 576],
      );
      assert.strictEqual(work.bytes, 0);
    } finally {
      source.dispose();
    }
  });
});
