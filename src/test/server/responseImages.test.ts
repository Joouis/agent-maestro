import * as assert from "assert";
import { imageSize } from "image-size";
import { decode, encode } from "jpeg-js";
import { PNG } from "pngjs";
import * as vscode from "vscode";

import { convertResponsesInputToVSCode } from "../../server/utils/openaiResponses";
import {
  clearImageThumbnailCache,
  imageBudget,
  payloadError,
  projectedBytes,
  shrinkHistoryImages,
} from "../../server/utils/responseImages";

suite("Copilot Responses image budget", () => {
  setup(() => {
    clearImageThumbnailCache();
  });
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
  test("classifies explicit, prefixed, and wrapped 413 errors without misclassifying 400 quotes", () => {
    assert.strictEqual(
      payloadError(new Error("failed to parse request at column 413")),
      undefined,
    );
    assert.strictEqual(
      payloadError(
        new Error(
          'Request Failed: 400 {"error":{"message":"user wrote HTTP 413 in tool output"}}',
        ),
      ),
      undefined,
    );
    assert.strictEqual(
      payloadError(
        Object.assign(new Error("Request Failed: 413"), { status: 400 }),
      ),
      undefined,
    );
    assert.strictEqual(
      payloadError({ status: 413 })?.code,
      "request_too_large",
    );
    assert.strictEqual(
      payloadError({ statusCode: 413 })?.code,
      "request_too_large",
    );
    assert.strictEqual(
      payloadError(new Error("Request failed with status code 413"))?.code,
      "request_too_large",
    );
    assert.strictEqual(
      payloadError(
        new Error("Request Failed: request_too_large Payload exceeds limit"),
      )?.code,
      "request_too_large",
    );
    assert.strictEqual(
      payloadError(
        new Error(
          'Request Failed: 400 {"error":"quoted Request Failed: request_too_large"}',
        ),
      ),
      undefined,
    );
    assert.strictEqual(
      payloadError(
        new Error("LanguageModelError: provider rejected request", {
          cause: new Error("Request Failed: 413 Payload Too Large"),
        }),
      )?.code,
      "request_too_large",
    );
    assert.strictEqual(
      payloadError(new Error("outer", { cause: { status: 413 } }))?.code,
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
    const makeJpeg = (fill: number) =>
      encode(
        { width: 1000, height: 800, data: Buffer.alloc(1000 * 800 * 4, fill) },
        90,
      ).data;
    const first = makeJpeg(120);
    const second = makeJpeg(140);
    const latest = makeJpeg(160);
    const source = new vscode.CancellationTokenSource();
    try {
      for (const work of [
        { pixels: 800000, bytes: 10000000 },
        { pixels: 10000000, bytes: first.length },
      ]) {
        clearImageThumbnailCache();
        const parts = [first, second, latest].map(
          (data) => new vscode.LanguageModelDataPart(data, "image/jpeg"),
        );
        const messages = [vscode.LanguageModelChatMessage.User(parts)];
        assert.ok(
          await shrinkHistoryImages(messages, source.token, {
            budget: 0,
            work,
          }),
        );
        assert.strictEqual(parts[1].data, second);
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

  test("skips PNGs with oversized/duplicate PLTE, extreme single dimensions, or EXIF rotation before decoding", async () => {
    const image = new PNG({ width: 1024, height: 20 });
    image.data.fill(255);
    const valid = PNG.sync.write(image);

    const makeChunk = (type: string, payload: Buffer) => {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(payload.length, 0);
      header.write(type, 4, 4, "latin1");
      return Buffer.concat([header, payload, Buffer.alloc(4)]);
    };

    const insertAfterIhdr = (chunk: Buffer) =>
      Buffer.concat([valid.subarray(0, 33), chunk, valid.subarray(33)]);

    // Oversized PLTE (> 768 bytes)
    const oversizedPlte = insertAfterIhdr(
      makeChunk("PLTE", Buffer.alloc(771, 1)),
    );
    // Duplicate valid PLTE chunks
    const validPlte = makeChunk("PLTE", Buffer.alloc(6, 2));
    const duplicatePlte = insertAfterIhdr(
      Buffer.concat([validPlte, validPlte]),
    );
    // 1 x 20_000 PNG: within 10 MP pixel count, exceeds 16_384 single-dimension cap
    const extremeHeight = Buffer.from(valid);
    extremeHeight.writeUInt32BE(1, 16);
    extremeHeight.writeUInt32BE(20_000, 20);
    // Rotated PNG carrying an eXIf chunk with TIFF orientation 6
    const exifPayload = Buffer.from(
      "49492a0008000000010012010300010000000600000000000000",
      "hex",
    );
    const rotatedPng = insertAfterIhdr(makeChunk("eXIf", exifPayload));
    assert.strictEqual(imageSize(rotatedPng).orientation, 6);

    const parts = [
      oversizedPlte,
      duplicatePlte,
      extremeHeight,
      rotatedPng,
      valid,
    ].map((data) => new vscode.LanguageModelDataPart(data, "image/png"));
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
          { budget: 0 },
        ),
        false,
      );
      assert.strictEqual(decoded, false);
      assert.strictEqual(parts[0].data, oversizedPlte);
      assert.strictEqual(parts[1].data, duplicatePlte);
      assert.strictEqual(parts[2].data, extremeHeight);
      assert.strictEqual(parts[3].data, rotatedPng);
    } finally {
      PNG.sync.read = read;
      source.dispose();
    }
  });

  test("rejects JPEGs with post-SOS frames or excessive SOS scans before decoding", async () => {
    const baseline = encode(
      { width: 1000, height: 800, data: Buffer.alloc(1000 * 800 * 4, 127) },
      90,
    ).data;
    const withoutEoi = baseline.subarray(0, baseline.length - 2);
    const eoi = baseline.subarray(baseline.length - 2);

    // Append a trailing SOF2 (progressive) + SOS right before EOI.
    const trailingSof2 = Buffer.concat([
      withoutEoi,
      Buffer.from([0xff, 0xc2, 0x00, 0x0b, 8, 0, 16, 0, 16, 1, 1, 0x11, 0]),
      Buffer.from([0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 63, 0, 0x00]),
      eoi,
    ]);

    // Append 5 extra SOS scans (total 6 > MAX_JPEG_SCANS = 4) before EOI.
    const tinyScan = Buffer.from([
      0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 63, 0, 0x00,
    ]);
    const excessiveScans = Buffer.concat([
      withoutEoi,
      tinyScan,
      tinyScan,
      tinyScan,
      tinyScan,
      tinyScan,
      eoi,
    ]);

    // Hidden SOF2 + SOS smuggled inside an oversized DRI segment (length != 4):
    // jpeg-js consumes only 4 bytes of DRI and then parses the hidden frame.
    const hiddenPayload = Buffer.concat([
      Buffer.from([0x00, 0x00]), // DRI resetInterval
      Buffer.from([0xff, 0xc2, 0x00, 0x0b, 8, 0, 16, 0, 16, 1, 1, 0x11, 0]),
      Buffer.from([0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 63, 0, 0x00]),
    ]);
    const oversizedDriHeader = Buffer.alloc(4);
    oversizedDriHeader[0] = 0xff;
    oversizedDriHeader[1] = 0xdd;
    oversizedDriHeader.writeUInt16BE(2 + hiddenPayload.length, 2);
    const hiddenInDri = Buffer.concat([
      baseline.subarray(0, 2),
      oversizedDriHeader,
      hiddenPayload,
      baseline.subarray(2),
    ]);

    // Hidden bytes smuggled inside an oversized SOS header (length != 6 + 2*n).
    const oversizedSos = Buffer.from(baseline);
    let sosPos = -1;
    for (let o = 2; o + 4 <= oversizedSos.length;) {
      const m = oversizedSos[o + 1];
      if (m === 0xda) {
        sosPos = o;
        break;
      }
      o += 2 + oversizedSos.readUInt16BE(o + 2);
    }
    assert.ok(sosPos > 0);
    const declaredSosLen = oversizedSos.readUInt16BE(sosPos + 2);
    const smuggledSos = Buffer.concat([
      oversizedSos.subarray(0, sosPos + 2),
      Buffer.from([
        ((declaredSosLen + 4) >> 8) & 0xff,
        (declaredSosLen + 4) & 0xff,
      ]),
      oversizedSos.subarray(sosPos + 4, sosPos + 2 + declaredSosLen),
      Buffer.from([0xff, 0xc2, 0x00, 0x02]),
      oversizedSos.subarray(sosPos + 2 + declaredSosLen),
    ]);

    // Malformed DQT whose declared length truncates an 8-bit 64-byte table
    // (jpeg-js would overrun into subsequent bytes).
    const overrunDqt = Buffer.concat([
      baseline.subarray(0, 2),
      Buffer.from([0xff, 0xdb, 0x00, 0x06, 0x00, 0x01, 0x02, 0x03]),
      baseline.subarray(2),
    ]);

    // Malformed DHT whose declared length cuts short the symbol values.
    const overrunDht = Buffer.concat([
      baseline.subarray(0, 2),
      Buffer.from([
        0xff, 0xc4, 0x00, 0x13, 0x00, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0,
      ]),
      baseline.subarray(2),
    ]);

    // Crafted RST0 + malformed APP0 recovery jump (`00 E0 <len>`) right before
    // EOI that jumps across EOI to a hidden SOF2/SOS payload in jpeg-js.
    const postEoiHidden = Buffer.concat([
      Buffer.from([0xff, 0xc2, 0x00, 0x0b, 8, 0, 16, 0, 16, 1, 1, 0x11, 0]),
      Buffer.from([0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 63, 0, 0x00]),
      eoi,
    ]);
    // After `00 E0 00 04`, jumpTarget is `after + 2 + 4` = right past EOI at `0xFF` of SOF2.
    const app0RecoveryJump = Buffer.concat([
      withoutEoi,
      Buffer.from([0xff, 0xd0, 0x00, 0xe0, 0x00, 0x04]),
      eoi,
      postEoiHidden,
    ]);

    // Valid baseline JPEG with trailing zero padding after EOI must still resize.
    const paddedBaseline = Buffer.concat([baseline, Buffer.alloc(16, 0)]);

    const parts = [
      trailingSof2,
      excessiveScans,
      hiddenInDri,
      smuggledSos,
      overrunDqt,
      overrunDht,
      app0RecoveryJump,
      paddedBaseline,
      baseline,
    ].map((data) => new vscode.LanguageModelDataPart(data, "image/jpeg"));
    const work = { pixels: 10_000_000, bytes: 10_000_000 };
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
      assert.strictEqual(parts[0].data, trailingSof2);
      assert.strictEqual(parts[1].data, excessiveScans);
      assert.strictEqual(parts[2].data, hiddenInDri);
      assert.strictEqual(parts[3].data, smuggledSos);
      assert.strictEqual(parts[4].data, overrunDqt);
      assert.strictEqual(parts[5].data, overrunDht);
      assert.strictEqual(parts[6].data, app0RecoveryJump);
      assert.notStrictEqual(parts[7].data, paddedBaseline);
      assert.deepStrictEqual(
        [imageSize(parts[7].data).width, imageSize(parts[7].data).height],
        [720, 576],
      );
      // Only the single valid padded baseline JPEG should have consumed budget.
      assert.strictEqual(work.pixels, 10_000_000 - 1000 * 800);
      assert.strictEqual(work.bytes, 10_000_000 - paddedBaseline.byteLength);
    } finally {
      source.dispose();
    }
  });

  test("caches deterministic decode failures so corrupted history does not drain budget every turn", async () => {
    const validPng = PNG.sync.write(
      Object.assign(new PNG({ width: 1000, height: 800 }), {}),
      { filterType: 0, deflateLevel: 1 },
    );
    // Corrupt the IDAT payload bytes so hasSinglePngHeader + imageSize pass
    // while PNG.sync.read deterministically throws on zlib/CRC failure.
    const corruptPng = Buffer.from(validPng);
    let idatOffset = 8;
    while (idatOffset + 12 <= corruptPng.length) {
      const len = corruptPng.readUInt32BE(idatOffset);
      const type = corruptPng.toString(
        "latin1",
        idatOffset + 4,
        idatOffset + 8,
      );
      if (type === "IDAT") {
        corruptPng[idatOffset + 8] ^= 0xff;
        corruptPng[idatOffset + 9] ^= 0xff;
        break;
      }
      idatOffset += 12 + len;
    }
    const goodJpeg = encode(
      { width: 1000, height: 800, data: Buffer.alloc(1000 * 800 * 4, 80) },
      90,
    ).data;
    const latest = encode(
      { width: 1000, height: 800, data: Buffer.alloc(1000 * 800 * 4, 180) },
      90,
    ).data;
    const source = new vscode.CancellationTokenSource();
    try {
      // Turn 1: corruptPng consumes the single 800k-pixel slot and caches null.
      const turn1 = [corruptPng, goodJpeg, latest].map(
        (data, i) =>
          new vscode.LanguageModelDataPart(
            data,
            i === 0 ? "image/png" : "image/jpeg",
          ),
      );
      assert.strictEqual(
        await shrinkHistoryImages(
          [vscode.LanguageModelChatMessage.User(turn1)],
          source.token,
          { budget: 0, work: { pixels: 800_000, bytes: 10_000_000 } },
        ),
        false,
      );
      assert.strictEqual(turn1[1].data, goodJpeg);

      // Turn 2: corruptPng hits the negative cache (0 budget spent), allowing
      // goodJpeg to be decoded and shrunk within the same 800k-pixel budget.
      const turn2 = [corruptPng, goodJpeg, latest].map(
        (data, i) =>
          new vscode.LanguageModelDataPart(
            data,
            i === 0 ? "image/png" : "image/jpeg",
          ),
      );
      assert.strictEqual(
        await shrinkHistoryImages(
          [vscode.LanguageModelChatMessage.User(turn2)],
          source.token,
          { budget: 0, work: { pixels: 800_000, bytes: 10_000_000 } },
        ),
        true,
      );
      assert.strictEqual(turn2[0].data, corruptPng);
      assert.notStrictEqual(turn2[1].data, goodJpeg);
      assert.strictEqual(turn2[2].data, latest);
    } finally {
      source.dispose();
    }
  });

  test("projects PNG re-encode expansion for large non-PNG formats such as WebP", () => {
    // Minimal valid VP8X lossless-header WebP announcing 1920x1080 dimensions.
    const webp = Buffer.alloc(30);
    webp.write("RIFF", 0, "ascii");
    webp.writeUInt32LE(22, 4);
    webp.write("WEBP", 8, "ascii");
    webp.write("VP8X", 12, "ascii");
    webp.writeUInt32LE(10, 16);
    // width - 1 = 1919 (24-bit LE at offset 24), height - 1 = 1079 (at offset 27)
    webp.writeUIntLE(1919, 24, 3);
    webp.writeUIntLE(1079, 27, 3);
    assert.deepStrictEqual(
      [imageSize(webp).width, imageSize(webp).height],
      [1920, 1080],
    );
    const expectedLong = Math.round((1920 * 768) / 1080);
    assert.strictEqual(projectedBytes(webp), expectedLong * 768 * 4);
  });

  test("reuses cached thumbnails across turns so long histories advance past one decode budget", async () => {
    const makeImage = (seed: number) =>
      encode(
        { width: 1000, height: 800, data: Buffer.alloc(1000 * 800 * 4, seed) },
        90,
      ).data;
    const img1 = makeImage(40);
    const img2 = makeImage(90);
    const img3 = makeImage(140);
    const latest = makeImage(200);
    const source = new vscode.CancellationTokenSource();
    try {
      // Turn 1: budget only allows decoding 1 fresh 800k-pixel image.
      const turn1Parts = [img1, img2, latest].map(
        (data) => new vscode.LanguageModelDataPart(data, "image/jpeg"),
      );
      assert.strictEqual(
        await shrinkHistoryImages(
          [vscode.LanguageModelChatMessage.User(turn1Parts)],
          source.token,
          { budget: 0, work: { pixels: 800_000, bytes: 10_000_000 } },
        ),
        true,
      );
      assert.notStrictEqual(turn1Parts[0].data, img1);
      assert.strictEqual(turn1Parts[1].data, img2);

      // Turn 2: client resends original img1, img2 plus new img3 and latest.
      // img1 hits cache (0 budget spent), so img2 now gets decoded and shrunk!
      const turn2Parts = [img1, img2, img3, latest].map(
        (data) => new vscode.LanguageModelDataPart(data, "image/jpeg"),
      );
      assert.strictEqual(
        await shrinkHistoryImages(
          [vscode.LanguageModelChatMessage.User(turn2Parts)],
          source.token,
          { budget: 0, work: { pixels: 800_000, bytes: 10_000_000 } },
        ),
        true,
      );
      assert.notStrictEqual(turn2Parts[0].data, img1);
      assert.notStrictEqual(turn2Parts[1].data, img2);
      assert.strictEqual(turn2Parts[2].data, img3);
      assert.strictEqual(turn2Parts[3].data, latest);
    } finally {
      source.dispose();
    }
  });
});
