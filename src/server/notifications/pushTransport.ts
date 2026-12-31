import { createHash } from "node:crypto";
import * as dns from "node:dns";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as tls from "node:tls";

import {
  type PeerDnsResolver,
  type ResolvedAddress,
} from "../endpoints/safePeerTransport";
import {
  type NormalizedEndpointUrl,
  hasApplicableEnvProxy,
  isLoopbackHostname,
  parseIpv6ToBigInt,
} from "../endpoints/urlSafety";

const CONTROL_CHAR_OR_SPACE_PATTERN = /[\x00-\x20\x7f]/;
const ENCODED_TRAVERSAL_OR_SEP_PATTERN = /%(?:2e|2f|5c)/i;
const RAW_SCHEME_PATTERN = /^([a-z][a-z0-9+.-]*):\/\//i;

const DEFAULT_PUSH_TIMEOUT_MS = 10_000;
const DEFAULT_PUSH_MAX_RESPONSE_BYTES = 16 * 1024;

export class PushEndpointValidationError extends Error {
  readonly code: "invalid_push_endpoint" | "push_ip_blocked";

  constructor(
    message: string,
    code: PushEndpointValidationError["code"] = "invalid_push_endpoint",
  ) {
    super(message);
    this.name = "PushEndpointValidationError";
    this.code = code;
  }
}

export class PushSsrfError extends Error {
  readonly code = "push_ip_blocked";

  constructor(message: string) {
    super(message);
    this.name = "PushSsrfError";
  }
}

export class PushTransportError extends Error {
  readonly code:
    | "timeout"
    | "response_too_large"
    | "aborted"
    | "ssrf_blocked"
    | "proxy_unsupported"
    | "network_error";
  readonly afterDispatch: boolean;
  readonly causeError?: unknown;

  constructor(
    code: PushTransportError["code"],
    message: string,
    options?: { afterDispatch?: boolean; cause?: unknown },
  ) {
    super(message);
    this.name = "PushTransportError";
    this.code = code;
    this.afterDispatch = Boolean(options?.afterDispatch);
    this.causeError = options?.cause;
  }
}

export interface NormalizedPushEndpointUrl {
  /** Canonical endpoint URL (scheme + host[:non-default-port] + path + verbatim query). */
  endpointUrl: string;
  /** SHA-256 hex digest of `endpointUrl` for idempotent upsert/lookup. */
  endpointHash: string;
  /** Origin (`scheme://host[:non-default-port]`) used as RFC 8292 VAPID `aud`. */
  audience: string;
  protocol: "http:" | "https:";
  /** Lowercased host without IPv6 brackets. */
  bareHostname: string;
  /** HTTP Host header value (includes non-default port and IPv6 brackets when applicable). */
  host: string;
  port: number;
  /** Verbatim pathname + query string (`parsed.pathname + parsed.search`). */
  requestPath: string;
  isLoopback: boolean;
}

export interface PushEndpointValidationOptions {
  /**
   * Programmatic test/harness-only override (never exposed via HTTP or VS Code settings)
   * allowing loopback `http://127.0.0.1:<port>` / `http://[::1]:<port>` / `http://localhost:<port>`
   * mock push gateways during automated testing.
   */
  allowLoopbackForTesting?: boolean;
}

export interface PushTransportOptions extends PushEndpointValidationOptions {
  dnsResolver?: PeerDnsResolver;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface WebPushHttpRequest {
  endpoint: string;
  headers: Record<string, string>;
  body: Buffer;
  signal?: AbortSignal;
}

export interface WebPushHttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
}

function stripIpv6Brackets(host: string): string {
  if (host.startsWith("[") && host.endsWith("]")) {
    return host.slice(1, -1);
  }
  return host;
}

function parseIpv4ToUint32(ip: string): number | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return undefined;
  }
  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) {
      return undefined;
    }
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) {
      return undefined;
    }
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

/**
 * Strict public-unicast IPv4 policy for Web Push gateways.
 * Blocks unspecified, RFC1918 LAN, CGNAT/Tailscale/Alibaba IMDS, loopback,
 * link-local/AWS/Azure/GCP IMDS, TEST-NET documentation, benchmarking,
 * 6to4 relay, multicast, and reserved ranges.
 */
export function isBlockedPushIpv4Uint32(addr: number): boolean {
  const a = (addr >>> 24) & 0xff;
  const b = (addr >>> 16) & 0xff;
  const c = (addr >>> 8) & 0xff;

  // 0.0.0.0/8 (unspecified)
  if (a === 0) {
    return true;
  }
  // 10.0.0.0/8 (RFC1918 private LAN)
  if (a === 10) {
    return true;
  }
  // 100.64.0.0/10 (CGNAT / Tailscale / includes 100.100.100.200 Alibaba IMDS)
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  // 127.0.0.0/8 (loopback)
  if (a === 127) {
    return true;
  }
  // 169.254.0.0/16 (link-local & cloud IMDS)
  if (a === 169 && b === 254) {
    return true;
  }
  // 172.16.0.0/12 (RFC1918 private LAN)
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 0) {
    return true;
  }
  // 192.0.2.0/24 (TEST-NET-1 documentation)
  if (a === 192 && b === 0 && c === 2) {
    return true;
  }
  // 192.88.99.0/24 (6to4 relay anycast)
  if (a === 192 && b === 88 && c === 99) {
    return true;
  }
  // 192.168.0.0/16 (RFC1918 private LAN)
  if (a === 192 && b === 168) {
    return true;
  }
  // 198.18.0.0/15 (benchmarking)
  if (a === 198 && (b === 18 || b === 19)) {
    return true;
  }
  // 198.51.100.0/24 (TEST-NET-2 documentation)
  if (a === 198 && b === 51 && c === 100) {
    return true;
  }
  // 203.0.113.0/24 (TEST-NET-3 documentation)
  if (a === 203 && b === 0 && c === 113) {
    return true;
  }
  // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved / broadcast)
  if (a >= 224) {
    return true;
  }

  return false;
}

/**
 * Strict public-unicast IP predicate for outbound Web Push gateways.
 * Blocks ALL non-public IPv4 and IPv6 ranges (including loopback, RFC1918,
 * CGNAT, ULA, IMDS, documentation, benchmarking, discard, ORCHID, link-local,
 * deprecated site-local, multicast, and IPv4-mapped/NAT64/6to4 embeddings).
 */
export function isBlockedPushIp(rawIp: string): boolean {
  const trimmed = stripIpv6Brackets(rawIp.trim());
  if (!trimmed || trimmed.includes("%")) {
    return true;
  }

  const ipv4 = parseIpv4ToUint32(trimmed);
  if (ipv4 !== undefined) {
    return isBlockedPushIpv4Uint32(ipv4);
  }

  const ipv6 = parseIpv6ToBigInt(trimmed);
  if (ipv6 === undefined) {
    return true;
  }

  const top96 = ipv6 >> 32n;
  const top64 = ipv6 >> 64n;
  const top48 = ipv6 >> 80n;
  const top32 = ipv6 >> 96n;
  const top28 = ipv6 >> 100n;
  const top20 = ipv6 >> 108n;
  const top16 = ipv6 >> 112n;
  const top10 = ipv6 >> 118n;
  const top8 = ipv6 >> 120n;
  const top7 = ipv6 >> 121n;

  // ::/96 (unspecified ::, loopback ::1, and IPv4-compatible ::a.b.c.d)
  if (top96 === 0n) {
    return true;
  }
  // ::ffff:0:0:0/96 (RFC 2765 IPv4-translated / SIIT — distinct from ::ffff:0:0/96 IPv4-mapped below)
  if (top96 === 0x0000_0000_0000_0000_ffff_0000n) {
    return true;
  }
  // 64:ff9b:1::/48 (RFC 8215 local-use NAT64)
  if (top48 === 0x0064_ff9b_0001n) {
    return true;
  }
  // 100::/64 (RFC 6666 discard-only)
  if (top64 === 0x0100_0000_0000_0000n) {
    return true;
  }
  // 2001::/32 (Teredo)
  if (top32 === 0x2001_0000n) {
    return true;
  }
  // 2001:2::/48 (RFC 5180 benchmarking)
  if (top48 === 0x2001_0002_0000n) {
    return true;
  }
  // 2001:10::/28 and 2001:20::/28 (ORCHID / ORCHIDv2)
  if (top28 === 0x2001_001n || top28 === 0x2001_002n) {
    return true;
  }
  // 2001:db8::/32 (RFC 3849 documentation)
  if (top32 === 0x2001_0db8n) {
    return true;
  }
  // 3fff::/20 (RFC 9637 documentation)
  if (top20 === 0x3fff_0n) {
    return true;
  }
  // fc00::/7 (IPv6 ULA — includes AWS IPv6 IMDS fd00:ec2::254)
  if (top7 === 0x7en) {
    return true;
  }
  // fe80::/10 (IPv6 link-local)
  if (top10 === 0x3fan) {
    return true;
  }
  // fec0::/10 (deprecated site-local)
  if (top10 === 0x3fbn) {
    return true;
  }
  // ff00::/8 (IPv6 multicast)
  if (top8 === 0xffn) {
    return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6) -> unwrap embedded IPv4 against push blocklist
  if (top96 === 0xffffn) {
    return isBlockedPushIpv4Uint32(Number(ipv6 & 0xffff_ffffn));
  }
  // 64:ff9b::/96 (well-known NAT64 prefix) -> unwrap embedded IPv4 against push blocklist
  if (top96 === 0x0064_ff9b_0000_0000_0000_0000n) {
    return isBlockedPushIpv4Uint32(Number(ipv6 & 0xffff_ffffn));
  }
  // 2002::/16 (6to4) -> unwrap embedded IPv4 in bits 16..47 against push blocklist
  if (top16 === 0x2002n) {
    const embedded = Number((ipv6 >> 80n) & 0xffff_ffffn);
    return isBlockedPushIpv4Uint32(embedded);
  }

  return false;
}

/** Returns true strictly for loopback IPv4 (`127.0.0.0/8`), `::1`, or `::ffff:127.x.x.x`. */
export function isLoopbackIpAddress(rawIp: string): boolean {
  const trimmed = stripIpv6Brackets(rawIp.trim());
  if (!trimmed || trimmed.includes("%")) {
    return false;
  }
  const ipv4 = parseIpv4ToUint32(trimmed);
  if (ipv4 !== undefined) {
    return ((ipv4 >>> 24) & 0xff) === 127;
  }
  const ipv6 = parseIpv6ToBigInt(trimmed);
  if (ipv6 === undefined) {
    return false;
  }
  if (ipv6 === 1n) {
    return true;
  }
  if (ipv6 >> 32n === 0xffffn) {
    const mapped = Number(ipv6 & 0xffff_ffffn);
    return ((mapped >>> 24) & 0xff) === 127;
  }
  return false;
}

function normalizeIpForComparison(rawIp: string): string | undefined {
  const trimmed = stripIpv6Brackets(rawIp.trim());
  if (!trimmed || trimmed.includes("%")) {
    return undefined;
  }
  const ipv4 = parseIpv4ToUint32(trimmed);
  if (ipv4 !== undefined) {
    return `v4:${ipv4}`;
  }
  const ipv6 = parseIpv6ToBigInt(trimmed);
  if (ipv6 === undefined) {
    return undefined;
  }
  // Normalize IPv4-mapped IPv6 sockets (e.g. `::ffff:127.0.0.1`) to their IPv4 identity.
  if (ipv6 >> 32n === 0xffffn) {
    return `v4:${Number(ipv6 & 0xffff_ffffn)}`;
  }
  return `v6:${ipv6.toString(16)}`;
}

/**
 * Validates and normalizes a Web Push subscription endpoint URL.
 * Preserves opaque gateway query strings verbatim while blocking non-HTTPS
 * schemes (unless programmatic `allowLoopbackForTesting` + loopback host),
 * embedded credentials, fragments, control chars, dot-segment path traversal,
 * and blocked IP literals.
 */
export function normalizeAndValidatePushEndpointUrl(
  rawInput: string,
  options: PushEndpointValidationOptions = {},
): NormalizedPushEndpointUrl {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new PushEndpointValidationError("Push endpoint URL is required");
  }
  if (trimmed.length > 2048) {
    throw new PushEndpointValidationError("Push endpoint URL is too long");
  }
  if (CONTROL_CHAR_OR_SPACE_PATTERN.test(trimmed)) {
    throw new PushEndpointValidationError(
      "Push endpoint URL cannot contain whitespace or control characters",
    );
  }
  if (trimmed.includes("\\")) {
    throw new PushEndpointValidationError(
      "Push endpoint URL cannot contain backslashes",
    );
  }
  if (trimmed.includes("#")) {
    throw new PushEndpointValidationError(
      "Push endpoint URL cannot contain URL fragments",
    );
  }

  const schemeMatch = RAW_SCHEME_PATTERN.exec(trimmed);
  if (!schemeMatch) {
    throw new PushEndpointValidationError(
      "Push endpoint URL must start with https://",
    );
  }
  const rawScheme = schemeMatch[1]!.toLowerCase();
  if (rawScheme !== "https" && rawScheme !== "http") {
    throw new PushEndpointValidationError(
      "Push endpoint URL must use https://",
    );
  }

  // Split after scheme at the earliest of `/` or `?` so `https://push.example?token=1`
  // isolates `rawAuthority` cleanly and never runs path checks against query tokens.
  const afterScheme = trimmed.slice(schemeMatch[0].length);
  const slashIdx = afterScheme.indexOf("/");
  const queryIdx = afterScheme.indexOf("?");
  let authorityEnd = afterScheme.length;
  if (slashIdx !== -1 && slashIdx < authorityEnd) {
    authorityEnd = slashIdx;
  }
  if (queryIdx !== -1 && queryIdx < authorityEnd) {
    authorityEnd = queryIdx;
  }
  const rawAuthority = afterScheme.slice(0, authorityEnd);
  const rawPath =
    slashIdx !== -1 && (queryIdx === -1 || slashIdx < queryIdx)
      ? queryIdx === -1
        ? afterScheme.slice(slashIdx)
        : afterScheme.slice(slashIdx, queryIdx)
      : "";

  if (!rawAuthority) {
    throw new PushEndpointValidationError(
      "Push endpoint URL is missing a host",
    );
  }
  if (rawAuthority.includes("@")) {
    throw new PushEndpointValidationError(
      "Push endpoint URL cannot contain embedded credentials",
    );
  }
  if (rawAuthority.includes("%")) {
    throw new PushEndpointValidationError(
      "Push endpoint URL host cannot contain percent-encoding or IPv6 zone IDs",
    );
  }
  if (rawPath) {
    if (ENCODED_TRAVERSAL_OR_SEP_PATTERN.test(rawPath)) {
      throw new PushEndpointValidationError(
        "Push endpoint URL path cannot contain encoded dot segments or path separators",
      );
    }
    for (const seg of rawPath.split("/")) {
      if (seg === "." || seg === "..") {
        throw new PushEndpointValidationError(
          "Push endpoint URL path cannot contain '.' or '..' segments",
        );
      }
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PushEndpointValidationError("Invalid push endpoint URL");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new PushEndpointValidationError(
      "Push endpoint URL must use https://",
    );
  }
  if (parsed.username || parsed.password) {
    throw new PushEndpointValidationError(
      "Push endpoint URL cannot contain embedded credentials",
    );
  }
  if (parsed.hash) {
    throw new PushEndpointValidationError(
      "Push endpoint URL cannot contain URL fragments",
    );
  }
  if (!parsed.hostname || parsed.hostname.includes("%")) {
    throw new PushEndpointValidationError(
      "Push endpoint URL has an invalid host",
    );
  }

  const bareHostname = stripIpv6Brackets(parsed.hostname.toLowerCase());
  if (bareHostname.length === 0 || bareHostname.length > 255) {
    throw new PushEndpointValidationError(
      "Push endpoint URL hostname is invalid or exceeds 255 characters",
    );
  }
  const loopbackHost = isLoopbackHostname(bareHostname);
  const allowLoopback = Boolean(options.allowLoopbackForTesting);

  if (parsed.protocol === "http:") {
    if (!allowLoopback || !loopbackHost) {
      throw new PushEndpointValidationError(
        "Push endpoint URL must use https://",
      );
    }
  }

  // Eager IP-literal guard because `net.connect` skips custom DNS lookup for IP literals.
  if (net.isIP(bareHostname) !== 0) {
    const allowedLiteral = allowLoopback
      ? isLoopbackIpAddress(bareHostname) || !isBlockedPushIp(bareHostname)
      : !isBlockedPushIp(bareHostname);
    if (!allowedLiteral) {
      throw new PushEndpointValidationError(
        "Push endpoint IP address is in a blocked range",
        "push_ip_blocked",
      );
    }
  } else if (loopbackHost && !allowLoopback) {
    throw new PushEndpointValidationError(
      "Push endpoint cannot target localhost or loopback",
      "push_ip_blocked",
    );
  }

  const defaultPort = parsed.protocol === "https:" ? 443 : 80;
  const port = parsed.port ? Number(parsed.port) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new PushEndpointValidationError(
      "Push endpoint URL has an invalid port",
    );
  }

  const formattedHost = bareHostname.includes(":")
    ? `[${bareHostname}]`
    : bareHostname;
  const host =
    port === defaultPort ? formattedHost : `${formattedHost}:${port}`;
  const audience = `${parsed.protocol}//${host}`;
  const requestPath = `${parsed.pathname || "/"}${parsed.search}`;
  const endpointUrl = `${audience}${requestPath}`;
  const endpointHash = createHash("sha256")
    .update(endpointUrl, "utf8")
    .digest("hex");

  return {
    endpointUrl,
    endpointHash,
    audience,
    protocol: parsed.protocol,
    bareHostname,
    host,
    port,
    requestPath,
    isLoopback: loopbackHost,
  };
}

const defaultDnsResolver: PeerDnsResolver = async (hostname) => {
  const results = await dns.promises.lookup(hostname, {
    all: true,
    verbatim: true,
  });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
};

function isAllowedResolvedAddress(
  address: string,
  target: NormalizedPushEndpointUrl,
  allowLoopbackForTesting: boolean,
): boolean {
  if (allowLoopbackForTesting && target.isLoopback) {
    return isLoopbackIpAddress(address);
  }
  return !isBlockedPushIp(address);
}

type PatchedHttpModule = typeof http & {
  __vscodeOriginal?: { request?: typeof http.request };
};
type PatchedHttpsModule = typeof https & {
  __vscodeOriginal?: { request?: typeof https.request };
};

function getUnpatchedRequestFn(
  protocol: "http:" | "https:",
): typeof http.request | typeof https.request {
  if (protocol === "https:") {
    const mod = https as PatchedHttpsModule;
    return mod.__vscodeOriginal?.request ?? https.request;
  }
  const mod = http as PatchedHttpModule;
  return mod.__vscodeOriginal?.request ?? http.request;
}

function toProxyCheckTarget(
  target: NormalizedPushEndpointUrl,
): NormalizedEndpointUrl {
  return {
    baseUrl: target.audience,
    protocol: target.protocol,
    bareHostname: target.bareHostname,
    host: target.host,
    port: target.port,
    basePath: "",
    isLoopback: target.isLoopback,
  };
}

/**
 * Dispatches a Web Push HTTP POST over a pre-resolved, IP-pinned direct socket
 * that bypasses VS Code's `proxyResolver.ts` HTTP patch, verifies EVERY resolved
 * DNS record before dialing, asserts `socket.remoteAddress === pinned.address`
 * BEFORE HTTP bytes can be written, disables redirects, and enforces a strict
 * full-response deadline and response byte cap.
 */
export async function sendWebPushRequest(
  input: WebPushHttpRequest,
  options: PushTransportOptions = {},
): Promise<WebPushHttpResponse> {
  const allowLoopback = Boolean(options.allowLoopbackForTesting);
  const timeoutMs = options.timeoutMs ?? DEFAULT_PUSH_TIMEOUT_MS;
  const maxResponseBytes =
    options.maxResponseBytes ?? DEFAULT_PUSH_MAX_RESPONSE_BYTES;
  const resolver = options.dnsResolver ?? defaultDnsResolver;

  let target: NormalizedPushEndpointUrl;
  try {
    target = normalizeAndValidatePushEndpointUrl(input.endpoint, {
      allowLoopbackForTesting: allowLoopback,
    });
  } catch (err) {
    if (
      err instanceof PushEndpointValidationError &&
      err.code === "push_ip_blocked"
    ) {
      throw new PushTransportError("ssrf_blocked", err.message, {
        afterDispatch: false,
        cause: err,
      });
    }
    throw err;
  }

  if (input.signal?.aborted) {
    throw new PushTransportError("aborted", "Push request was aborted", {
      afterDispatch: false,
    });
  }

  // Single overall deadline covering DNS resolution, TCP/TLS connect, write,
  // response headers, and full response body read.
  const deadlineAt = Date.now() + timeoutMs;

  // Step 1: Resolve & validate EVERY candidate IP address before opening any socket.
  let pinned: ResolvedAddress;
  if (net.isIP(target.bareHostname) !== 0) {
    if (!isAllowedResolvedAddress(target.bareHostname, target, allowLoopback)) {
      throw new PushTransportError(
        "ssrf_blocked",
        "Push endpoint IP address is in a blocked range",
        { afterDispatch: false },
      );
    }
    pinned = {
      address: target.bareHostname,
      family: net.isIPv6(target.bareHostname) ? 6 : 4,
    };
  } else {
    let addresses: ResolvedAddress[];
    let dnsTimer: NodeJS.Timeout | undefined;
    let onDnsAbort: (() => void) | undefined;
    try {
      const dnsRemainingMs = Math.max(1, deadlineAt - Date.now());
      addresses = await Promise.race([
        resolver(target.bareHostname),
        new Promise<never>((_, reject) => {
          dnsTimer = setTimeout(() => {
            reject(
              new PushTransportError(
                "timeout",
                `Push DNS resolution timed out after ${timeoutMs}ms`,
                { afterDispatch: false },
              ),
            );
          }, dnsRemainingMs);
          dnsTimer.unref?.();
          onDnsAbort = () => {
            reject(
              new PushTransportError("aborted", "Push request was aborted", {
                afterDispatch: false,
              }),
            );
          };
          input.signal?.addEventListener("abort", onDnsAbort, { once: true });
        }),
      ]);
    } catch (err) {
      if (err instanceof PushTransportError) {
        throw err;
      }
      if (hasApplicableEnvProxy(toProxyCheckTarget(target), options.env)) {
        throw new PushTransportError(
          "proxy_unsupported",
          "Could not reach push gateway directly. HTTP_PROXY/HTTPS_PROXY tunneling is not supported for Web Push delivery.",
          { afterDispatch: false, cause: err },
        );
      }
      throw new PushTransportError(
        "network_error",
        err instanceof Error ? err.message : "Push DNS lookup failed",
        { afterDispatch: false, cause: err },
      );
    } finally {
      if (dnsTimer) {
        clearTimeout(dnsTimer);
        dnsTimer = undefined;
      }
      if (onDnsAbort) {
        input.signal?.removeEventListener("abort", onDnsAbort);
        onDnsAbort = undefined;
      }
    }

    if (!addresses || addresses.length === 0) {
      throw new PushTransportError(
        "network_error",
        "Push gateway DNS lookup returned no addresses",
        { afterDispatch: false },
      );
    }
    for (const entry of addresses) {
      if (!isAllowedResolvedAddress(entry.address, target, allowLoopback)) {
        throw new PushTransportError(
          "ssrf_blocked",
          "Resolved push gateway IP address is in a blocked range",
          { afterDispatch: false },
        );
      }
    }
    pinned = addresses[0]!;
  }

  const normalizedPinnedIp = normalizeIpForComparison(pinned.address);
  if (!normalizedPinnedIp) {
    throw new PushTransportError(
      "ssrf_blocked",
      "Invalid resolved push gateway IP address",
      { afterDispatch: false },
    );
  }

  const tlsServername =
    target.protocol === "https:" && net.isIP(target.bareHostname) === 0
      ? target.bareHostname
      : undefined;

  // Step 2: Build a dedicated per-request direct Agent that dials `pinned.address`
  // literally and verifies `socket.remoteAddress` via `prependOnceListener` BEFORE
  // ClientRequest can write any HTTP bytes onto the socket.
  const verifyConnectedSocket = (socket: net.Socket): void => {
    const actualRaw = socket.remoteAddress;
    const actualNorm = actualRaw
      ? normalizeIpForComparison(actualRaw)
      : undefined;
    if (
      !actualRaw ||
      !actualNorm ||
      actualNorm !== normalizedPinnedIp ||
      !isAllowedResolvedAddress(actualRaw, target, allowLoopback)
    ) {
      socket.destroy(
        new PushSsrfError(
          "Connected push gateway socket address did not match validated target IP",
        ),
      );
    }
  };

  const directAgent =
    target.protocol === "https:"
      ? new https.Agent({ keepAlive: false })
      : new http.Agent({ keepAlive: false });

  (
    directAgent as http.Agent & {
      createConnection: (
        _opts: net.NetConnectOpts,
        cb?: (err: Error | null, socket?: net.Socket) => void,
      ) => net.Socket;
    }
  ).createConnection = () => {
    if (target.protocol === "https:") {
      // Dial directly via `tls.connect` with explicit `host: pinned.address` so:
      // 1. IP-literal endpoints verify TLS certificates against `pinned.address` (never falling back to `"localhost"`).
      // 2. Hostname endpoints send SNI (`servername`) and verify against `servername`.
      // 3. `prependOnceListener("connect")` runs before TLS bytes can proceed and propagates `PushSsrfError` directly.
      const tlsOpts: tls.ConnectionOptions & { family?: number } = {
        host: pinned.address,
        port: target.port,
        family: pinned.family,
        servername: tlsServername,
        rejectUnauthorized: true,
      };
      const socket = tls.connect(tlsOpts);
      socket.prependOnceListener("connect", () =>
        verifyConnectedSocket(socket),
      );
      socket.prependOnceListener("secureConnect", () =>
        verifyConnectedSocket(socket),
      );
      return socket;
    }
    const socket = net.connect({
      host: pinned.address,
      port: target.port,
      family: pinned.family,
    });
    socket.prependOnceListener("connect", () => verifyConnectedSocket(socket));
    return socket;
  };

  const headers: Record<string, string> = {
    ...input.headers,
    Host: target.host,
    "Content-Length": String(input.body.byteLength),
  };

  const httpRemainingMs = deadlineAt - Date.now();
  if (httpRemainingMs <= 0) {
    throw new PushTransportError(
      "timeout",
      `Push request timed out after ${timeoutMs}ms`,
      { afterDispatch: false },
    );
  }

  return await new Promise<WebPushHttpResponse>((resolve, reject) => {
    let settled = false;
    let transportReady = false;
    let finished = false;
    let dispatched = false;
    let req: http.ClientRequest | undefined;
    let timer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      input.signal?.removeEventListener("abort", onAbort);
      directAgent.destroy();
    };

    const fail = (err: PushTransportError) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (req && !req.destroyed) {
        req.destroy();
      }
      reject(err);
    };

    const succeed = (res: WebPushHttpResponse) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(res);
    };

    const onAbort = () => {
      fail(
        new PushTransportError("aborted", "Push request was aborted", {
          afterDispatch: dispatched,
        }),
      );
    };

    if (input.signal?.aborted) {
      fail(
        new PushTransportError("aborted", "Push request was aborted", {
          afterDispatch: false,
        }),
      );
      return;
    }

    input.signal?.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(() => {
      fail(
        new PushTransportError(
          "timeout",
          `Push request timed out after ${timeoutMs}ms`,
          { afterDispatch: dispatched },
        ),
      );
    }, httpRemainingMs);
    timer.unref?.();

    const requestFn = getUnpatchedRequestFn(target.protocol);
    const reqOptions: https.RequestOptions = {
      protocol: target.protocol,
      hostname: target.bareHostname,
      port: target.port,
      path: target.requestPath,
      method: "POST",
      headers,
      agent: directAgent,
    };

    try {
      req = requestFn(reqOptions, (res) => {
        dispatched = true;
        let totalBytes = 0;

        res.on("data", (chunk: Buffer | string) => {
          const byteLen =
            typeof chunk === "string"
              ? Buffer.byteLength(chunk, "utf8")
              : chunk.byteLength;
          totalBytes += byteLen;
          if (totalBytes > maxResponseBytes) {
            fail(
              new PushTransportError(
                "response_too_large",
                `Push gateway response exceeded ${maxResponseBytes} byte limit`,
                { afterDispatch: true },
              ),
            );
            res.destroy();
          }
        });

        res.on("aborted", () => {
          fail(
            new PushTransportError(
              "network_error",
              "Push gateway closed connection before completing response",
              { afterDispatch: true },
            ),
          );
        });

        res.on("error", (err) => {
          fail(
            new PushTransportError(
              "network_error",
              err.message || "Push gateway response stream error",
              { afterDispatch: true, cause: err },
            ),
          );
        });

        res.on("end", () => {
          if (settled) {
            return;
          }
          if (!res.complete) {
            fail(
              new PushTransportError(
                "network_error",
                "Push gateway connection terminated mid-response",
                { afterDispatch: true },
              ),
            );
            return;
          }
          succeed({
            status: res.statusCode ?? 0,
            headers: res.headers,
          });
        });
      });
    } catch (err) {
      fail(
        err instanceof PushSsrfError
          ? new PushTransportError("ssrf_blocked", err.message, {
              afterDispatch: false,
              cause: err,
            })
          : new PushTransportError(
              "network_error",
              err instanceof Error ? err.message : String(err),
              { afterDispatch: false, cause: err },
            ),
      );
      return;
    }

    req.on("socket", (socket) => {
      const readyEvent =
        target.protocol === "https:" ? "secureConnect" : "connect";
      socket.once(readyEvent, () => {
        transportReady = true;
        if (finished) {
          dispatched = true;
        }
      });
    });

    req.on("finish", () => {
      finished = true;
      if (transportReady) {
        dispatched = true;
      }
    });

    req.on("error", (err) => {
      if (err instanceof PushSsrfError) {
        fail(
          new PushTransportError("ssrf_blocked", err.message, {
            afterDispatch: false,
            cause: err,
          }),
        );
        return;
      }
      if (
        !dispatched &&
        hasApplicableEnvProxy(toProxyCheckTarget(target), options.env)
      ) {
        fail(
          new PushTransportError(
            "proxy_unsupported",
            "Could not reach push gateway directly. HTTP_PROXY/HTTPS_PROXY tunneling is not supported for Web Push delivery.",
            { afterDispatch: false, cause: err },
          ),
        );
        return;
      }
      fail(
        new PushTransportError(
          "network_error",
          err.message || "Push gateway network error",
          { afterDispatch: dispatched, cause: err },
        ),
      );
    });

    req.end(input.body);
  });
}
