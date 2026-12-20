import * as net from "node:net";

const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const ENCODED_TRAVERSAL_OR_SEP_PATTERN = /%(?:2e|2f|5c)/i;
const RAW_SCHEME_PATTERN = /^([a-z][a-z0-9+.-]*):\/\//i;

export class EndpointUrlValidationError extends Error {
  readonly code: string;

  constructor(message: string, code = "invalid_endpoint_url") {
    super(message);
    this.name = "EndpointUrlValidationError";
    this.code = code;
  }
}

export class PeerSsrfError extends Error {
  readonly code = "endpoint_ip_blocked";

  constructor(message: string) {
    super(message);
    this.name = "PeerSsrfError";
  }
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

function isBlockedIpv4Uint32(addr: number): boolean {
  const a = (addr >>> 24) & 0xff;
  const b = (addr >>> 16) & 0xff;
  const c = (addr >>> 8) & 0xff;
  const d = addr & 0xff;

  // 0.0.0.0/8 (unspecified)
  if (a === 0) {
    return true;
  }
  // 169.254.0.0/16 (AWS/Azure/GCP IMDS & link-local)
  if (a === 169 && b === 254) {
    return true;
  }
  // 100.100.100.200/32 (Alibaba Cloud IMDS)
  if (a === 100 && b === 100 && c === 100 && d === 200) {
    return true;
  }
  // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 0) {
    return true;
  }
  // 192.88.99.0/24 (6to4 relay anycast)
  if (a === 192 && b === 88 && c === 99) {
    return true;
  }
  // 198.18.0.0/15 (benchmarking)
  if (a === 198 && (b === 18 || b === 19)) {
    return true;
  }
  // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved / broadcast)
  if (a >= 224) {
    return true;
  }

  return false;
}

/**
 * Parses a canonical or compressed IPv6 literal (without brackets or zone ID)
 * into an unsigned 128-bit BigInt. Returns `undefined` if malformed.
 */
export function parseIpv6ToBigInt(raw: string): bigint | undefined {
  if (!raw || raw.includes("%")) {
    return undefined;
  }
  const lower = raw.toLowerCase();
  if (net.isIPv6(lower) === false) {
    return undefined;
  }

  const doubleColonParts = lower.split("::");
  if (doubleColonParts.length > 2) {
    return undefined;
  }

  const parseSide = (side: string): number[] | undefined => {
    if (!side) {
      return [];
    }
    const tokens = side.split(":");
    const words: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.includes(".")) {
        // Dotted-quad IPv4 suffix is only valid as the final segment.
        if (i !== tokens.length - 1) {
          return undefined;
        }
        const ipv4 = parseIpv4ToUint32(token);
        if (ipv4 === undefined) {
          return undefined;
        }
        words.push((ipv4 >>> 16) & 0xffff, ipv4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) {
          return undefined;
        }
        words.push(parseInt(token, 16));
      }
    }
    return words;
  };

  const left = parseSide(doubleColonParts[0] ?? "");
  const right =
    doubleColonParts.length === 2 ? parseSide(doubleColonParts[1] ?? "") : [];
  if (!left || !right) {
    return undefined;
  }

  let groups: number[];
  if (doubleColonParts.length === 1) {
    if (left.length !== 8) {
      return undefined;
    }
    groups = left;
  } else {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) {
      return undefined;
    }
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  }

  if (groups.length !== 8) {
    return undefined;
  }

  let result = 0n;
  for (const word of groups) {
    result = (result << 16n) | BigInt(word & 0xffff);
  }
  return result;
}

function stripIpv6Brackets(host: string): string {
  if (host.startsWith("[") && host.endsWith("]")) {
    return host.slice(1, -1);
  }
  return host;
}

/**
 * Returns `true` if `ip` belongs to a forbidden SSRF/IMDS/unspecified/link-local
 * /multicast/reserved address range or cannot be parsed safely.
 *
 * Allowed: public unicast, RFC1918 LAN, Tailscale CGNAT (except 100.100.100.200),
 * standard ULA (except fd00:ec2::254), and loopback (127.0.0.0/8, ::1).
 */
export function isBlockedPeerIp(rawIp: string): boolean {
  const trimmed = stripIpv6Brackets(rawIp.trim());
  if (!trimmed || trimmed.includes("%")) {
    return true;
  }

  const ipv4 = parseIpv4ToUint32(trimmed);
  if (ipv4 !== undefined) {
    return isBlockedIpv4Uint32(ipv4);
  }

  const ipv6 = parseIpv6ToBigInt(trimmed);
  if (ipv6 === undefined) {
    return true;
  }

  // ::1/128 (IPv6 loopback) is explicitly allowed (SSH tunnels / local E2E).
  if (ipv6 === 1n) {
    return false;
  }

  const top96 = ipv6 >> 32n;
  const top48 = ipv6 >> 80n;
  const top32 = ipv6 >> 96n;
  const top16 = ipv6 >> 112n;
  const top10 = ipv6 >> 118n;
  const top8 = ipv6 >> 120n;

  // ::/96 (unspecified :: and IPv4-compatible ::a.b.c.d; ::1 handled above)
  if (top96 === 0n) {
    return true;
  }
  // ::ffff:0:0:0/96 (IPv4-translated / SIIT)
  if (top96 === 0x0000_0000_0000_0000_ffff_0000n) {
    return true;
  }
  // 64:ff9b:1::/48 (RFC 8215 local-use NAT64 with variable IPv4 offset)
  if (top48 === 0x0064_ff9b_0001n) {
    return true;
  }
  // 2001::/32 (Teredo tunneling)
  if (top32 === 0x2001_0000n) {
    return true;
  }
  // fe80::/10 (IPv6 link-local)
  if (top10 === 0x3fan) {
    return true;
  }
  // ff00::/8 (IPv6 multicast)
  if (top8 === 0xffn) {
    return true;
  }
  // fd00:ec2::254/128 (AWS IPv6 IMDS)
  if (ipv6 === 0xfd00_0ec2_0000_0000_0000_0000_0000_0254n) {
    return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6) -> unwrap embedded IPv4
  if (top96 === 0xffffn) {
    return isBlockedIpv4Uint32(Number(ipv6 & 0xffff_ffffn));
  }
  // 64:ff9b::/96 (well-known NAT64 prefix) -> unwrap embedded IPv4
  if (top96 === 0x0064_ff9b_0000_0000_0000_0000n) {
    return isBlockedIpv4Uint32(Number(ipv6 & 0xffff_ffffn));
  }
  // 2002::/16 (6to4) -> unwrap embedded IPv4 in bits 16..47
  if (top16 === 0x2002n) {
    const embedded = Number((ipv6 >> 80n) & 0xffff_ffffn);
    return isBlockedIpv4Uint32(embedded);
  }

  return false;
}

export interface NormalizedEndpointUrl {
  /** Normalized base URL: `scheme://host[:port][basePath]` with no trailing slash. */
  baseUrl: string;
  protocol: "http:" | "https:";
  /** Lowercased host without IPv6 brackets (e.g. `127.0.0.1`, `::1`, `my-box.devtunnels.ms`). */
  bareHostname: string;
  /** Host header value (includes non-default port and IPv6 brackets when applicable). */
  host: string;
  port: number;
  /** Base pathname (`""` for root or `"/prefix"` with no trailing slash). */
  basePath: string;
  /** True when the hostname is a direct loopback literal or `localhost`. */
  isLoopback: boolean;
}

export function isLoopbackHostname(bareHostname: string): boolean {
  const lower = stripIpv6Brackets(bareHostname)
    .toLowerCase()
    .replace(/\.+$/, "");
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower === "::1"
  ) {
    return true;
  }
  const ipv4 = parseIpv4ToUint32(lower);
  if (ipv4 !== undefined) {
    return ((ipv4 >>> 24) & 0xff) === 127;
  }
  const ipv6 = parseIpv6ToBigInt(lower);
  if (ipv6 !== undefined) {
    if (ipv6 === 1n) {
      return true;
    }
    if (ipv6 >> 32n === 0xffffn) {
      const mapped = Number(ipv6 & 0xffff_ffffn);
      return ((mapped >>> 24) & 0xff) === 127;
    }
  }
  return false;
}

/**
 * Strictly validates and normalizes an Agent Maestro endpoint base URL.
 *
 * Pre-parse checks run BEFORE WHATWG `new URL()` canonicalization so literal or
 * percent-encoded dot segments (`..`, `%2e%2e`), backslashes, and control chars
 * can never silently resolve to a different service path. Eager IP-literal checks
 * also block forbidden numeric destinations before Node's `net.connect` skips `lookup`.
 */
export function normalizeAndValidateEndpointUrl(
  rawInput: string,
): NormalizedEndpointUrl {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new EndpointUrlValidationError("Endpoint URL is required");
  }
  if (trimmed.length > 2048) {
    throw new EndpointUrlValidationError("Endpoint URL is too long");
  }
  if (CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new EndpointUrlValidationError(
      "Endpoint URL cannot contain control characters",
    );
  }
  if (trimmed.includes("\\")) {
    throw new EndpointUrlValidationError(
      "Endpoint URL cannot contain backslashes",
    );
  }
  if (trimmed.includes("?") || trimmed.includes("#")) {
    throw new EndpointUrlValidationError(
      "Endpoint URL cannot include query strings or fragments",
    );
  }

  const schemeMatch = RAW_SCHEME_PATTERN.exec(trimmed);
  if (!schemeMatch) {
    throw new EndpointUrlValidationError(
      "Endpoint URL must start with http:// or https://",
    );
  }
  const rawScheme = schemeMatch[1]!.toLowerCase();
  if (rawScheme !== "http" && rawScheme !== "https") {
    throw new EndpointUrlValidationError(
      "Endpoint URL must use http:// or https://",
    );
  }

  // Inspect raw authority & raw path BEFORE WHATWG URL collapses dot segments.
  const afterScheme = trimmed.slice(schemeMatch[0].length);
  const firstSlash = afterScheme.indexOf("/");
  const rawAuthority =
    firstSlash === -1 ? afterScheme : afterScheme.slice(0, firstSlash);
  const rawPath = firstSlash === -1 ? "" : afterScheme.slice(firstSlash);

  if (!rawAuthority) {
    throw new EndpointUrlValidationError("Endpoint URL is missing a host");
  }
  if (rawAuthority.includes("@")) {
    throw new EndpointUrlValidationError(
      "Endpoint URL cannot contain embedded credentials",
    );
  }
  if (rawAuthority.includes("%")) {
    throw new EndpointUrlValidationError(
      "Endpoint URL host cannot contain percent-encoding or IPv6 zone IDs",
    );
  }
  if (rawPath) {
    if (ENCODED_TRAVERSAL_OR_SEP_PATTERN.test(rawPath)) {
      throw new EndpointUrlValidationError(
        "Endpoint URL path cannot contain encoded dot segments or path separators",
      );
    }
    const rawSegments = rawPath.split("/");
    for (const seg of rawSegments) {
      if (seg === "." || seg === "..") {
        throw new EndpointUrlValidationError(
          "Endpoint URL path cannot contain '.' or '..' segments",
        );
      }
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new EndpointUrlValidationError("Invalid endpoint URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new EndpointUrlValidationError(
      "Endpoint URL must use http:// or https://",
    );
  }
  if (parsed.username || parsed.password) {
    throw new EndpointUrlValidationError(
      "Endpoint URL cannot contain embedded credentials",
    );
  }
  if (parsed.search || parsed.hash) {
    throw new EndpointUrlValidationError(
      "Endpoint URL cannot include query strings or fragments",
    );
  }
  if (!parsed.hostname) {
    throw new EndpointUrlValidationError("Endpoint URL is missing a host");
  }
  if (parsed.hostname.includes("%")) {
    throw new EndpointUrlValidationError(
      "Endpoint URL host cannot contain zone IDs or percent-encoding",
    );
  }

  const bareHostname = stripIpv6Brackets(parsed.hostname.toLowerCase());
  // Eagerly check IP literals because Node's `net.connect` skips custom `lookup`
  // whenever `net.isIP(host) !== 0`.
  if (net.isIP(bareHostname) !== 0 && isBlockedPeerIp(bareHostname)) {
    throw new PeerSsrfError(
      "Endpoint IP address is in a blocked range and cannot be contacted",
    );
  }

  const defaultPort = parsed.protocol === "https:" ? 443 : 80;
  const port = parsed.port ? Number(parsed.port) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new EndpointUrlValidationError("Endpoint URL has an invalid port");
  }

  const formattedHost = bareHostname.includes(":")
    ? `[${bareHostname}]`
    : bareHostname;
  const host =
    port === defaultPort ? formattedHost : `${formattedHost}:${port}`;

  // Normalize pathname: strip trailing slashes, represent root as "".
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  const basePath = normalizedPath === "/" ? "" : normalizedPath;

  const baseUrl = `${parsed.protocol}//${host}${basePath}`;

  return {
    baseUrl,
    protocol: parsed.protocol,
    bareHostname,
    host,
    port,
    basePath,
    isLoopback: isLoopbackHostname(bareHostname),
  };
}

const DEV_TUNNEL_AUTH_HOSTS = new Set([
  "login.microsoftonline.com",
  "login.live.com",
  "github.com",
]);

export function isDevTunnelHostname(bareHostname: string): boolean {
  const lower = stripIpv6Brackets(bareHostname).toLowerCase();
  return (
    lower.endsWith(".devtunnels.ms") && lower.length > ".devtunnels.ms".length
  );
}

export function isDevTunnelAuthRedirectLocation(
  locationHeader: string | undefined,
  baseUrl: string,
): boolean {
  if (!locationHeader) {
    return false;
  }
  try {
    const resolved = new URL(locationHeader, baseUrl);
    const host = stripIpv6Brackets(resolved.hostname).toLowerCase();
    return (
      resolved.protocol === "https:" &&
      (DEV_TUNNEL_AUTH_HOSTS.has(host) ||
        (host === "global.rel.tunnels.api.visualstudio.com" &&
          resolved.pathname.startsWith("/auth/")) ||
        (isDevTunnelHostname(host) &&
          /^\/(?:auth|login|signin)(?:\/|$)/i.test(resolved.pathname)))
    );
  } catch {
    return false;
  }
}

/**
 * Returns true if the current process environment defines an HTTP/HTTPS proxy
 * that would normally apply to `targetUrl` (ignoring hosts listed in `NO_PROXY`).
 */
export function hasApplicableEnvProxy(
  targetUrl: NormalizedEndpointUrl,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (targetUrl.isLoopback) {
    return false;
  }
  const proxyVar =
    targetUrl.protocol === "https:"
      ? (env.HTTPS_PROXY ?? env.https_proxy ?? env.ALL_PROXY ?? env.all_proxy)
      : (env.HTTP_PROXY ?? env.http_proxy ?? env.ALL_PROXY ?? env.all_proxy);
  if (!proxyVar?.trim()) {
    return false;
  }

  const noProxyRaw = env.NO_PROXY ?? env.no_proxy;
  if (noProxyRaw) {
    const entries = noProxyRaw
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    for (const rawEntry of entries) {
      if (rawEntry === "*") {
        return false;
      }
      // Strip optional :port suffix (handling bracketed IPv6 like [::1]:8080)
      let entryHost = rawEntry;
      let entryPort: number | undefined;
      if (rawEntry.startsWith("[")) {
        const closeIdx = rawEntry.indexOf("]");
        if (closeIdx !== -1) {
          entryHost = rawEntry.slice(1, closeIdx);
          const rest = rawEntry.slice(closeIdx + 1);
          if (rest.startsWith(":")) {
            const p = Number(rest.slice(1));
            if (Number.isInteger(p)) {
              entryPort = p;
            }
          }
        }
      } else {
        const lastColon = rawEntry.lastIndexOf(":");
        if (lastColon !== -1 && rawEntry.indexOf(":") === lastColon) {
          const p = Number(rawEntry.slice(lastColon + 1));
          if (Number.isInteger(p)) {
            entryHost = rawEntry.slice(0, lastColon);
            entryPort = p;
          }
        }
      }
      if (entryPort !== undefined && entryPort !== targetUrl.port) {
        continue;
      }
      const normalized = entryHost.startsWith(".")
        ? entryHost
        : `.${entryHost}`;
      if (
        targetUrl.bareHostname === entryHost ||
        targetUrl.bareHostname.endsWith(normalized)
      ) {
        return false;
      }
    }
  }

  return true;
}
