import type { Context, Next } from "hono";
import { cors } from "hono/cors";

import { constantTimeEqual } from "../../utils/crypto";
import { logger } from "../../utils/logger";
import { type ApiKeys, readAdminCredentials } from "./authMiddleware";

export function isOriginAllowed(origin: string, allowlist: string[]): boolean {
  return allowlist.includes("*") || allowlist.includes(origin);
}

function normalizeHeaderValue(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  const first = value.split(",")[0]?.trim();
  return first || undefined;
}

/**
 * Computes the effective origin of the incoming request, honoring reverse-proxy
 * headers (`X-Forwarded-Proto`, `X-Forwarded-Host`) used by VS Code Dev Tunnels
 * and falling back to the request URL scheme and `Host` header.
 */
export function getRequestOrigin(c: Context): string | undefined {
  let urlProto: string | undefined;
  let urlHost: string | undefined;
  try {
    const parsed = new URL(c.req.url);
    urlProto = parsed.protocol.replace(/:$/, "");
    urlHost = parsed.host;
  } catch {
    // Fall back to headers below.
  }

  const proto =
    normalizeHeaderValue(c.req.header("x-forwarded-proto")) ?? urlProto;
  const host =
    normalizeHeaderValue(c.req.header("x-forwarded-host")) ??
    normalizeHeaderValue(c.req.header("host")) ??
    urlHost;

  if (!proto || !host) {
    return undefined;
  }
  return `${proto.toLowerCase()}://${host.toLowerCase()}`;
}

function isTrustedSameOriginUrl(urlStr: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return false;
  }

  const protocol = parsed.protocol;
  const hostname = parsed.hostname.toLowerCase();

  if (
    (protocol === "http:" || protocol === "https:") &&
    (hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname === "127.0.0.1" ||
      hostname === "[::1]" ||
      hostname === "::1")
  ) {
    return true;
  }

  // VS Code Dev Tunnels / GitHub Codespaces reverse proxies always use HTTPS.
  if (
    protocol === "https:" &&
    ((hostname.endsWith(".devtunnels.ms") &&
      hostname.length > ".devtunnels.ms".length) ||
      (hostname.endsWith(".github.dev") &&
        hostname.length > ".github.dev".length))
  ) {
    return true;
  }

  return false;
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

export function isSameOrigin(origin: string, c: Context): boolean {
  const requestOrigin = getRequestOrigin(c);
  if (requestOrigin === undefined) {
    return false;
  }
  const normalizedOrigin = origin.toLowerCase();
  return (
    normalizedOrigin === requestOrigin && isTrustedSameOriginUrl(requestOrigin)
  );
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
