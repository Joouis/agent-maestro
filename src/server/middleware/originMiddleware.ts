import type { Context, Next } from "hono";
import { cors } from "hono/cors";

import { constantTimeEqual } from "../../utils/crypto";
import { logger } from "../../utils/logger";
import { type ApiKeys, readAdminCredentials } from "./authMiddleware";

export function isOriginAllowed(origin: string, allowlist: string[]): boolean {
  if (allowlist.includes("*")) {
    return true;
  }
  if (allowlist.includes(origin)) {
    return true;
  }
  const canonical = parseCanonicalOriginUrl(origin)?.origin;
  if (!canonical) {
    return false;
  }
  return allowlist.some(
    (entry) =>
      entry === canonical ||
      parseCanonicalOriginUrl(entry)?.origin === canonical,
  );
}

function normalizeHeaderValue(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  const first = value.split(",")[0]?.trim();
  return first || undefined;
}

/**
 * Parses and canonicalizes an authority-only `http:` / `https:` origin string,
 * rejecting userinfo, paths, query strings, fragments, or malformed host headers.
 * Strips an explicit default port (`:80` for `http:`, `:443` for `https:`) so
 * reverse-proxy headers like `X-Forwarded-Host: foo.devtunnels.ms:443` match
 * canonical browser `Origin` (`https://foo.devtunnels.ms`).
 */
function parseCanonicalOriginUrl(urlStr: string): URL | null {
  const lower = urlStr.toLowerCase();
  const schemeSep = lower.indexOf("://");
  if (schemeSep === -1) {
    return null;
  }
  const scheme = lower.slice(0, schemeSep);
  if (scheme !== "http" && scheme !== "https") {
    return null;
  }
  const authority = lower.slice(schemeSep + 3);
  if (
    !authority ||
    authority.includes("/") ||
    authority.includes("?") ||
    authority.includes("#") ||
    authority.includes("@") ||
    /\s/.test(authority)
  ) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(lower);
  } catch {
    return null;
  }

  if (
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    return null;
  }

  const defaultPort = parsed.protocol === "https:" ? ":443" : ":80";
  const expectedWithoutDefault = parsed.origin.toLowerCase();
  const expectedWithDefault =
    parsed.port === "" ? `${expectedWithoutDefault}${defaultPort}` : null;
  if (lower !== expectedWithoutDefault && lower !== expectedWithDefault) {
    return null;
  }
  return parsed;
}

/**
 * Computes the effective canonical origin of the incoming request, honoring
 * reverse-proxy headers (`X-Forwarded-Proto`, `X-Forwarded-Host`) used by
 * VS Code Dev Tunnels and falling back to the request URL scheme and `Host`.
 */
export function getRequestOrigin(c: Context): string | undefined {
  const { proto, rawHost, forwardedHost } = getRequestHostParts(c);
  const host = forwardedHost ?? rawHost;
  if (!proto || !host) {
    return undefined;
  }
  return parseCanonicalOriginUrl(`${proto}://${host}`)?.origin;
}

function isLoopbackOriginUrl(urlStr: string): boolean {
  const parsed = parseCanonicalOriginUrl(urlStr);
  if (!parsed) {
    return false;
  }

  const hostname = parsed.hostname.toLowerCase();
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "::1"
  );
}

function isTrustedTunnelOriginUrl(urlStr: string): boolean {
  const parsed = parseCanonicalOriginUrl(urlStr);
  if (!parsed) {
    return false;
  }

  const hostname = parsed.hostname.toLowerCase();
  // VS Code Dev Tunnels / GitHub Codespaces reverse proxies always use HTTPS.
  return (
    parsed.protocol === "https:" &&
    ((hostname.endsWith(".devtunnels.ms") &&
      hostname.length > ".devtunnels.ms".length) ||
      (hostname.endsWith(".github.dev") &&
        hostname.length > ".github.dev".length))
  );
}

function isTrustedSameOriginUrl(urlStr: string): boolean {
  return isLoopbackOriginUrl(urlStr) || isTrustedTunnelOriginUrl(urlStr);
}

function isHostGuardedPath(reqPath: string): boolean {
  return (
    reqPath === "/api/v1" ||
    reqPath.startsWith("/api/v1/") ||
    reqPath === "/podium" ||
    reqPath.startsWith("/podium/")
  );
}

function isOriginTrustedOrAllowed(
  origin: string,
  allowlist: string[],
): boolean {
  return isTrustedSameOriginUrl(origin) || isOriginAllowed(origin, allowlist);
}

function getRequestHostParts(c: Context): {
  urlProto?: string;
  proto?: string;
  rawHost?: string;
  forwardedHost?: string;
} {
  let urlProto: string | undefined;
  let urlHost: string | undefined;
  try {
    const parsed = new URL(c.req.url);
    urlProto = parsed.protocol.replace(/:$/, "");
    urlHost = parsed.host;
  } catch {
    // Fall back to headers below.
  }

  const forwardedProto = normalizeHeaderValue(
    c.req.header("x-forwarded-proto"),
  );
  const proto = (forwardedProto ?? urlProto)?.toLowerCase();
  const rawHost = (
    normalizeHeaderValue(c.req.header("host")) ?? urlHost
  )?.toLowerCase();
  const forwardedHost = normalizeHeaderValue(
    c.req.header("x-forwarded-host"),
  )?.toLowerCase();

  return { urlProto, proto, rawHost, forwardedHost };
}

function isForwardedHostAbsentOrTrusted(
  c: Context,
  allowlist: string[],
): boolean {
  const { proto, forwardedHost } = getRequestHostParts(c);
  if (!forwardedHost) {
    return true;
  }
  if (!proto) {
    return false;
  }
  return isOriginTrustedOrAllowed(`${proto}://${forwardedHost}`, allowlist);
}

/**
 * Validates both the real `Host` header (which browser JS cannot spoof) and any
 * `X-Forwarded-Host` header against trusted local/tunnel hosts or the explicit
 * CORS allowlist, blocking DNS rebinding even on `Origin`-less same-origin GETs.
 */
export function isRequestHostTrusted(c: Context, allowlist: string[]): boolean {
  const { urlProto, proto, rawHost, forwardedHost } = getRequestHostParts(c);

  if (!proto || !rawHost) {
    return false;
  }

  const rawHostAllowed =
    isOriginTrustedOrAllowed(`${proto}://${rawHost}`, allowlist) ||
    (urlProto !== undefined &&
      isOriginTrustedOrAllowed(
        `${urlProto.toLowerCase()}://${rawHost}`,
        allowlist,
      ));
  if (!rawHostAllowed) {
    return false;
  }

  if (forwardedHost) {
    if (!isOriginTrustedOrAllowed(`${proto}://${forwardedHost}`, allowlist)) {
      return false;
    }
  }

  return true;
}

export type NonBrowserAdminHostResult = "allow" | "unauthorized" | "reject";

function evaluateNonBrowserAdminHostAccess(
  c: Context,
  allowlist: string[],
  getApiKeys?: () => ApiKeys,
): NonBrowserAdminHostResult {
  if (!getApiKeys) {
    return "reject";
  }
  if (!c.req.path.startsWith("/api/v1/")) {
    return "reject";
  }
  if (!isForwardedHostAbsentOrTrusted(c, allowlist)) {
    return "reject";
  }
  // Never bypass Host checks for browser requests carrying Origin, Cookie, or Sec-Fetch-* headers.
  if (
    c.req.header("origin") !== undefined ||
    c.req.header("cookie") !== undefined ||
    c.req.header("sec-fetch-mode") !== undefined ||
    c.req.header("sec-fetch-site") !== undefined ||
    c.req.header("sec-fetch-dest") !== undefined
  ) {
    return "reject";
  }

  const keys = getApiKeys();
  if (keys.admin.status !== "set" || keys.admin.value.length === 0) {
    return "reject";
  }
  const adminKeyValue = keys.admin.value;

  const provided = readAdminCredentials((name) => c.req.header(name));
  const nonEmpty = provided.filter(
    (value): value is string => value !== undefined && value.length > 0,
  );
  if (nonEmpty.length === 0) {
    return "reject";
  }
  if (nonEmpty.some((value) => constantTimeEqual(value, adminKeyValue))) {
    return "allow";
  }
  return "unauthorized";
}

/**
 * Detects a same-origin browser request whose `Origin` header was rewritten by
 * VS Code Dev Tunnels / Codespaces to the local loopback `Host` (`http://localhost:<port>`).
 * Requires positive `Sec-Fetch-Site: same-origin` (or `none`) so a cross-site page
 * running on a remote machine's own `localhost:<port>` cannot exploit the rewrite.
 */
export function isRewrittenTunnelSameOrigin(
  origin: string,
  c: Context,
): boolean {
  const { urlProto, proto, rawHost, forwardedHost } = getRequestHostParts(c);
  if (!forwardedHost || proto !== "https" || !urlProto || !rawHost) {
    return false;
  }

  const secFetchSite = normalizeHeaderValue(
    c.req.header("sec-fetch-site"),
  )?.toLowerCase();
  if (secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }

  const forwardedOrigin = `${proto}://${forwardedHost}`;
  const localHostOrigin = `${urlProto.toLowerCase()}://${rawHost}`;
  const canonicalLocal = parseCanonicalOriginUrl(localHostOrigin)?.origin;
  const canonicalOrigin = parseCanonicalOriginUrl(origin)?.origin;
  return (
    canonicalLocal !== undefined &&
    canonicalOrigin === canonicalLocal &&
    isTrustedTunnelOriginUrl(forwardedOrigin) &&
    isLoopbackOriginUrl(localHostOrigin)
  );
}

/**
 * Resolves the browser origin to persist with a Web Push enrollment:
 * - For a verified Dev Tunnel rewritten same-origin request, uses the public
 *   forwarded HTTPS origin (`https://*.devtunnels.ms`) matching `window.location.origin`.
 * - Otherwise preserves the accepted browser `Origin` header (supporting CORS-allowlisted
 *   frontends and Vite dev proxy) and falls back to `getRequestOrigin(c)` only when absent.
 */
export function getEffectiveBrowserOrigin(c: Context): string | undefined {
  const origin = normalizeHeaderValue(c.req.header("origin"));
  if (origin && isRewrittenTunnelSameOrigin(origin, c)) {
    return getRequestOrigin(c);
  }
  if (origin) {
    return parseCanonicalOriginUrl(origin)?.origin ?? origin;
  }
  return getRequestOrigin(c);
}

export function isSameOrigin(
  origin: string,
  c: Context,
  explicitOrigins: readonly string[] = [],
): boolean {
  const requestOrigin = getRequestOrigin(c);
  if (requestOrigin === undefined) {
    return false;
  }
  const canonicalOrigin =
    parseCanonicalOriginUrl(origin)?.origin ?? origin.toLowerCase();
  if (
    canonicalOrigin === requestOrigin &&
    (isTrustedSameOriginUrl(requestOrigin) ||
      explicitOrigins.some(
        (entry) => parseCanonicalOriginUrl(entry)?.origin === requestOrigin,
      ))
  ) {
    return true;
  }

  // VS Code Dev Tunnels forwards `X-Forwarded-Proto: https` + `X-Forwarded-Host: *.devtunnels.ms`
  // while rewriting same-origin `Origin` to the local loopback `Host`.
  return isRewrittenTunnelSameOrigin(canonicalOrigin, c);
}

/**
 * Rejects browser requests from origins outside the allowlist before any
 * handler runs, and validates `Host` on `/api/v1/*` and `/podium*` even when
 * `Origin` is absent (blocking DNS rebinding on same-origin `GET` / `EventSource`
 * without affecting LAN CLI calls to LLM proxy routes). Same-origin requests
 * from trusted local/tunnel hosts pass through so built-in web UI routes work
 * without manual CORS configuration.
 */
export function createOriginGuardMiddleware(
  getAllowlist: () => string[],
  exemptPaths: string[],
  options?: { getApiKeys?: () => ApiKeys },
): (c: Context, next: Next) => Promise<Response | void> {
  return async (c: Context, next: Next) => {
    if (exemptPaths.includes(c.req.path)) {
      return next();
    }

    const allowlist = getAllowlist();
    if (isHostGuardedPath(c.req.path) && !isRequestHostTrusted(c, allowlist)) {
      const adminBypass = evaluateNonBrowserAdminHostAccess(
        c,
        allowlist,
        options?.getApiKeys,
      );
      if (adminBypass === "unauthorized") {
        logger.warn(
          `Rejected non-browser Admin API request to ${c.req.path} with invalid key on non-loopback Host: ${c.req.header("host") ?? "unknown"}`,
        );
        return c.json({ message: "Invalid or missing Admin API Key" }, 401);
      }
      if (adminBypass !== "allow") {
        logger.warn(
          `Rejected request to ${c.req.path} with untrusted Host: ${c.req.header("host") ?? "unknown"}`,
        );
        return c.json(
          { message: "Host not allowed", code: "host_not_allowed" },
          403,
        );
      }
    }

    const origin = c.req.header("origin");
    if (
      origin === undefined ||
      isSameOrigin(origin, c) ||
      isOriginAllowed(origin, allowlist)
    ) {
      return next();
    }
    logger.warn(`Rejected request from disallowed origin: ${origin}`);
    return c.json({ message: "Origin not allowed" }, 403);
  };
}

/**
 * Emits CORS headers only for allowlisted origins; never wildcard or
 * credentials. Preflight echoes the requested headers: SDKs send many of
 * their own (`anthropic-version`, `x-stainless-*`, `x-goog-api-client`), and
 * restricting them adds no security once the origin is allowed and the key
 * is checked.
 */
export function createCorsMiddleware(getAllowlist: () => string[]) {
  return cors({
    origin: (origin) =>
      isOriginAllowed(origin, getAllowlist()) ? origin : null,
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  });
}
