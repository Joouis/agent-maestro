import { describe, expect, it } from "vitest";

import { MAX_QR_PAYLOAD_LENGTH, parsePairingQrPayload } from "./qrPayload";

describe("parsePairingQrPayload", () => {
  it("normalizes VS Code Dev Tunnel origins and /podium links", () => {
    expect(
      parsePairingQrPayload("  https://ABC-23333.USW2.devtunnels.ms/podium/  "),
    ).toEqual({
      ok: true,
      url: "https://abc-23333.usw2.devtunnels.ms",
    });
    expect(
      parsePairingQrPayload("https://box1-23333.euw.devtunnels.ms"),
    ).toEqual({
      ok: true,
      url: "https://box1-23333.euw.devtunnels.ms",
    });
  });

  it("accepts plain HTTP/HTTPS LAN, Tailscale, and loopback URLs", () => {
    expect(parsePairingQrPayload("http://192.168.1.50:23333/")).toEqual({
      ok: true,
      url: "http://192.168.1.50:23333",
    });
    expect(
      parsePairingQrPayload("https://devbox.tail123.ts.net:23333"),
    ).toEqual({
      ok: true,
      url: "https://devbox.tail123.ts.net:23333",
    });
  });

  it("rejects empty, oversized, and control-character payloads (including surrounding newlines)", () => {
    expect(parsePairingQrPayload("   ").ok).toBe(false);
    expect(
      parsePairingQrPayload(
        "https://example.com/" + "a".repeat(MAX_QR_PAYLOAD_LENGTH),
      ).ok,
    ).toBe(false);
    expect(
      parsePairingQrPayload(
        " " + "https://example.com/" + "a".repeat(MAX_QR_PAYLOAD_LENGTH - 10),
      ).ok,
    ).toBe(false);
    expect(
      parsePairingQrPayload("https://example.com\nhttps://evil.test").ok,
    ).toBe(false);
    expect(parsePairingQrPayload("https://192.168.1.50:23333\n").ok).toBe(
      false,
    );
    expect(parsePairingQrPayload("\r\nhttps://192.168.1.50:23333").ok).toBe(
      false,
    );
  });

  it("rejects non-HTTP(S) schemes, malformed scheme prefixes, backslashes, traversal segments, embedded credentials, queries, fragments, and invalid devtunnels paths", () => {
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "https:example.com",
      "http:/192.168.1.50:23333",
      "https://user:pass@192.168.1.50:23333",
      "https://evil.test\\@192.168.1.50:23333",
      "http://192.168.1.50:23333\\podium",
      "https://192.168.1.50:23333/a/../b",
      "https://192.168.1.50:23333/./a",
      "https://192.168.1.50:23333/%2e%2e/x",
      "https://192.168.1.50:23333/%2f/x",
      "https://192.168.1.50:23333/%5c/x",
      "http://[fe80::1%25eth0]:23333",
      "https://abc-23333.usw2.devtunnels.ms/podium?token=secret",
      "https://abc-23333.usw2.devtunnels.ms/podium#hash",
      "https://192.168.1.50:23333/?foo=bar",
      "https://192.168.1.50:23333/#frag",
      "https://abc-23333.usw2.devtunnels.ms/other-path",
      "https://devtunnels.ms",
      "not a url",
    ]) {
      const res = parsePairingQrPayload(bad);
      expect(res.ok, `expected "${bad}" to be rejected`).toBe(false);
    }
  });
});
