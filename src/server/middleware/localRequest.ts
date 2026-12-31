import type { Context } from "hono";

const LOOPBACK_REMOTE_ADDRESSES = new Set([
  "127.0.0.1",
  "::1",
  "::ffff:127.0.0.1",
]);
const STRICT_LOOPBACK_HOST_PATTERN =
  /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;

export function isLoopbackRemoteAddress(
  remoteAddress: string | undefined,
): boolean {
  if (!remoteAddress) {
    return false;
  }
  return LOOPBACK_REMOTE_ADDRESSES.has(remoteAddress.trim().toLowerCase());
}

export function hasProxyForwardingHeader(headers: Headers): boolean {
  for (const [name] of headers.entries()) {
    const lower = name.toLowerCase();
    if (
      lower.startsWith("x-forwarded-") ||
      lower === "forwarded" ||
      lower === "x-real-ip" ||
      lower === "via"
    ) {
      return true;
    }
  }
  return false;
}

export function isStrictLoopbackHostHeader(host: string | undefined): boolean {
  if (!host) {
    return false;
  }
  const trimmed = host.trim();
  if (!STRICT_LOOPBACK_HOST_PATTERN.test(trimmed)) {
    return false;
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx !== -1 && !(trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    const portNum = Number(trimmed.slice(colonIdx + 1));
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return false;
    }
  }
  return true;
}

export function getIncomingRemoteAddress(c: Context): string | undefined {
  const env = c.env as
    { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return env?.incoming?.socket?.remoteAddress;
}

// A tunnel can connect from loopback. Missing connection metadata never proves locality.
export function isDirectLocalRequest(c: Context): boolean {
  if (
    !isLoopbackRemoteAddress(getIncomingRemoteAddress(c)) ||
    !isStrictLoopbackHostHeader(c.req.header("host")) ||
    hasProxyForwardingHeader(c.req.raw.headers) ||
    c.req.header("x-am-peer-hop") !== undefined
  ) {
    return false;
  }
  const origin = c.req.header("origin");
  return origin === undefined || origin === new URL(c.req.url).origin;
}
