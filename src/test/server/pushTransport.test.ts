import * as assert from "assert";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

import {
  PushEndpointValidationError,
  PushTransportError,
  isBlockedPushIp,
  isBlockedPushIpv4Uint32,
  normalizeAndValidatePushEndpointUrl,
  sendWebPushRequest,
} from "../../server/notifications/pushTransport";

suite("Web Push Transport & Strict SSRF Defense", () => {
  test("blocks all non-public IPv4 ranges and allows public IPv4", () => {
    const blockedV4 = [
      "0.0.0.0",
      "0.12.34.56",
      "10.0.0.1",
      "10.255.255.254",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.254",
      "192.0.0.1",
      "192.0.2.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.19.255.254",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
    ];
    for (const ip of blockedV4) {
      assert.strictEqual(isBlockedPushIp(ip), true, `expected ${ip} blocked`);
    }

    const publicV4 = [
      "1.1.1.1",
      "8.8.8.8",
      "142.250.190.78",
      "172.15.255.255",
      "172.32.0.1",
      "192.167.255.255",
      "192.169.0.1",
      "100.63.255.255",
      "100.128.0.1",
    ];
    for (const ip of publicV4) {
      assert.strictEqual(isBlockedPushIp(ip), false, `expected ${ip} allowed`);
    }

    assert.strictEqual(isBlockedPushIpv4Uint32(0x0a000001), true);
    assert.strictEqual(isBlockedPushIpv4Uint32(0x08080808), false);
  });

  test("blocks non-public IPv6 ranges and embedded IPv4 addresses via strict push predicate", () => {
    const blockedV6 = [
      "::",
      "::1",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "fec0::1",
      "ff02::1",
      "100::1",
      "2001:db8::1",
      "2001:0002::1",
      "2001:2::42",
      "2001:10::1",
      "2001:20::1",
      "3fff::1",
      "3fff:0fff:ffff::1",
      // Embedded IPv4 in IPv6 (must use push predicate, NOT permissive LAN predicate!)
      "::ffff:10.0.0.1",
      "::ffff:127.0.0.1",
      "::ffff:192.168.1.10",
      "::ffff:169.254.169.254",
      "::ffff:0a00:0001",
      "64:ff9b::127.0.0.1",
      "64:ff9b::7f00:1",
      "64:ff9b::0a00:0001",
      "64:ff9b:1::8.8.8.8",
      "2002:0a00:0001::1",
      "2002:7f00:0001::1",
      "2002:c0a8:0101::1",
      "2001:0000::1",
      "fe80::1%eth0",
    ];
    for (const ip of blockedV6) {
      assert.strictEqual(isBlockedPushIp(ip), true, `expected ${ip} blocked`);
    }

    const publicV6 = [
      "2607:f8b0:4005:80b::200e",
      "2606:4700:4700::1111",
      "::ffff:8.8.8.8",
      "64:ff9b::8.8.8.8",
      "2002:0808:0808::1",
    ];
    for (const ip of publicV6) {
      assert.strictEqual(isBlockedPushIp(ip), false, `expected ${ip} allowed`);
    }
  });

  test("normalizes valid HTTPS push endpoints and preserves query string verbatim", () => {
    const withQuery = normalizeAndValidatePushEndpointUrl(
      "https://WNS2-BL2P.notify.windows.com/?token=AwYAAA%2Babc%3D&foo=bar",
    );
    assert.strictEqual(
      withQuery.audience,
      "https://wns2-bl2p.notify.windows.com",
    );
    assert.strictEqual(
      withQuery.requestPath,
      "/?token=AwYAAA%2Babc%3D&foo=bar",
    );
    assert.strictEqual(
      withQuery.endpointUrl,
      "https://wns2-bl2p.notify.windows.com/?token=AwYAAA%2Babc%3D&foo=bar",
    );

    // Authority followed directly by ?query with no /
    const noSlashQuery = normalizeAndValidatePushEndpointUrl(
      "https://push.example.com?token=123&sig=abc",
    );
    assert.strictEqual(noSlashQuery.audience, "https://push.example.com");
    assert.strictEqual(noSlashQuery.requestPath, "/?token=123&sig=abc");
    assert.strictEqual(
      noSlashQuery.endpointUrl,
      "https://push.example.com/?token=123&sig=abc",
    );

    // Explicit default port stripped from audience
    const defaultPort = normalizeAndValidatePushEndpointUrl(
      "https://fcm.googleapis.com:443/fcm/send/abc",
    );
    assert.strictEqual(defaultPort.audience, "https://fcm.googleapis.com");
    assert.strictEqual(
      defaultPort.endpointUrl,
      "https://fcm.googleapis.com/fcm/send/abc",
    );
  });

  test("rejects non-HTTPS, credentials, fragments, traversal, private IPs, and localhost", () => {
    const invalidUrls = [
      "http://fcm.googleapis.com/fcm/send/abc",
      "https://user:pass@fcm.googleapis.com/fcm/send/abc",
      "https://fcm.googleapis.com/fcm/send/abc#frag",
      "https://fcm.googleapis.com/fcm/../admin",
      "https://fcm.googleapis.com/fcm/%2e%2e/admin",
      "https://fcm.googleapis.com/fcm\\admin",
      "https://127.0.0.1/push",
      "https://localhost/push",
      "https://10.0.0.1/push",
      "https://169.254.169.254/latest/meta-data/",
      "https://[::1]/push",
      "https://[::ffff:10.0.0.1]/push",
      "https://0x7f000001/push",
      "https://2130706433/push",
      "https://fcm.googleapis.com/push\r\nEvil: 1",
    ];
    for (const url of invalidUrls) {
      assert.throws(
        () => normalizeAndValidatePushEndpointUrl(url),
        (err: unknown) => err instanceof PushEndpointValidationError,
        `expected ${url} to be rejected`,
      );
    }

    // Loopback HTTP allowed ONLY with programmatic allowLoopbackForTesting
    const loopback = normalizeAndValidatePushEndpointUrl(
      "http://127.0.0.1:45678/push?id=1",
      { allowLoopbackForTesting: true },
    );
    assert.strictEqual(loopback.protocol, "http:");
    assert.strictEqual(loopback.isLoopback, true);
    assert.strictEqual(loopback.requestPath, "/push?id=1");
  });

  test("blocks multi-record DNS rebinding if ANY resolved record is private/blocked", async () => {
    await assert.rejects(
      () =>
        sendWebPushRequest(
          {
            endpoint: "https://rebind.example.com/push",
            body: Buffer.from("abc"),
            headers: { "Content-Encoding": "aes128gcm" },
          },
          {
            dnsResolver: async () => [
              { address: "93.184.216.34", family: 4 },
              { address: "10.0.0.5", family: 4 },
            ],
          },
        ),
      (err: unknown) =>
        err instanceof PushTransportError && err.code === "ssrf_blocked",
    );
  });

  test("delivers HTTP POST to loopback receiver, does NOT follow redirects, and enforces body/timeout caps", async () => {
    let lastReqHeaders: http.IncomingHttpHeaders | undefined;
    let lastReqPath: string | undefined;
    let lastReqBody = Buffer.alloc(0);

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        lastReqHeaders = req.headers;
        lastReqPath = req.url;
        lastReqBody = Buffer.concat(chunks);

        if (req.url?.startsWith("/ok")) {
          res.writeHead(201, { "Content-Type": "text/plain" });
          res.end("created");
          return;
        }
        if (req.url?.startsWith("/redirect")) {
          res.writeHead(302, { Location: "/ok" });
          res.end("redirected");
          return;
        }
        if (req.url?.startsWith("/huge")) {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("x".repeat(32 * 1024));
          return;
        }
        if (req.url?.startsWith("/slow")) {
          // Hold open past test timeout
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200);
              res.end("late");
            }
          }, 2000).unref();
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const port = (server.address() as AddressInfo).port;

    try {
      // 1. Successful delivery with headers & query preserved
      const body = Buffer.from([1, 2, 3, 4, 5]);
      const okResp = await sendWebPushRequest(
        {
          endpoint: `http://127.0.0.1:${port}/ok?token=a%2Bb`,
          body,
          headers: {
            "Content-Encoding": "aes128gcm",
            TTL: "120",
            Urgency: "high",
            Authorization: "vapid t=test, k=pub",
          },
        },
        { allowLoopbackForTesting: true },
      );
      assert.strictEqual(okResp.status, 201);
      assert.strictEqual(lastReqPath, "/ok?token=a%2Bb");
      assert.strictEqual(lastReqHeaders?.["content-encoding"], "aes128gcm");
      assert.strictEqual(lastReqHeaders?.ttl, "120");
      assert.strictEqual(lastReqHeaders?.urgency, "high");
      assert.ok(lastReqBody.equals(body));

      // 2. Redirects MUST NOT be followed — 302 returned directly
      const redirResp = await sendWebPushRequest(
        {
          endpoint: `http://127.0.0.1:${port}/redirect`,
          body,
          headers: { "Content-Encoding": "aes128gcm" },
        },
        { allowLoopbackForTesting: true },
      );
      assert.strictEqual(redirResp.status, 302);

      // 3. Oversized response body rejected
      await assert.rejects(
        () =>
          sendWebPushRequest(
            {
              endpoint: `http://127.0.0.1:${port}/huge`,
              body,
              headers: { "Content-Encoding": "aes128gcm" },
            },
            { allowLoopbackForTesting: true, maxResponseBytes: 1024 },
          ),
        (err: unknown) =>
          err instanceof PushTransportError &&
          err.code === "response_too_large",
      );

      // 4. Slow response rejected on full-response deadline
      await assert.rejects(
        () =>
          sendWebPushRequest(
            {
              endpoint: `http://127.0.0.1:${port}/slow`,
              body,
              headers: { "Content-Encoding": "aes128gcm" },
            },
            { allowLoopbackForTesting: true, timeoutMs: 120 },
          ),
        (err: unknown) =>
          err instanceof PushTransportError && err.code === "timeout",
      );

      // 5. Same loopback URL rejected when allowLoopbackForTesting is false
      await assert.rejects(
        () =>
          sendWebPushRequest({
            endpoint: `http://127.0.0.1:${port}/ok`,
            body,
            headers: { "Content-Encoding": "aes128gcm" },
          }),
        (err: unknown) =>
          err instanceof PushEndpointValidationError &&
          err.code === "invalid_push_endpoint",
      );
      await assert.rejects(
        () =>
          sendWebPushRequest({
            endpoint: `https://127.0.0.1:${port}/ok`,
            body,
            headers: { "Content-Encoding": "aes128gcm" },
          }),
        (err: unknown) =>
          err instanceof PushTransportError && err.code === "ssrf_blocked",
      );

      // 6. Single overall deadline spans DNS + HTTP (DNS taking 120ms + slow HTTP fails within <210ms, strictly < 120+160)
      const slowStart = Date.now();
      await assert.rejects(
        () =>
          sendWebPushRequest(
            {
              endpoint: `http://localhost:${port}/slow`,
              body,
              headers: { "Content-Encoding": "aes128gcm" },
            },
            {
              allowLoopbackForTesting: true,
              timeoutMs: 160,
              dnsResolver: async () => {
                await new Promise((r) => setTimeout(r, 120));
                return [{ address: "127.0.0.1", family: 4 }];
              },
            },
          ),
        (err: unknown) =>
          err instanceof PushTransportError && err.code === "timeout",
      );
      assert.ok(
        Date.now() - slowStart < 230,
        "Expected single shared timeout across DNS + HTTP (not 120ms + 160ms = 280ms)",
      );

      // 7. Returns proxy_unsupported hint when HTTPS_PROXY is configured and direct DNS/dial fails
      await assert.rejects(
        () =>
          sendWebPushRequest(
            {
              endpoint: "https://fcm.googleapis.com/fcm/send/proxy-test",
              body,
              headers: { "Content-Encoding": "aes128gcm" },
            },
            {
              env: { HTTPS_PROXY: "http://proxy.corp.local:8080" },
              dnsResolver: async () => {
                throw new Error("ENOTFOUND");
              },
            },
          ),
        (err: unknown) =>
          err instanceof PushTransportError && err.code === "proxy_unsupported",
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
