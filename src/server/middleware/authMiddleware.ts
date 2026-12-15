import { randomBytes } from "crypto";
import type { Context, Next } from "hono";

import { constantTimeEqual } from "../../utils/crypto";
import { logger } from "../../utils/logger";
import { isDirectLocalRequest } from "./localRequest";

export const SESSION_COOKIE_NAME = "am_session";
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

interface SessionRecord {
  expiresAt: number;
}

/**
 * In-memory browser session store for `HttpOnly` cookie auth (used by Podium's
 * browser requests and `EventSource` streams, which cannot send `Authorization`
 * headers). Cleared immediately whenever the Admin API Key changes or is unset.
 */
export class SessionTokenStore {
  private readonly tokens = new Map<string, SessionRecord>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(ttlMs = SESSION_TTL_MS, now: () => number = Date.now) {
    this.ttlMs = ttlMs;
    this.now = now;
  }

  create(): string {
    this.pruneExpired();
    const token = randomBytes(32).toString("base64url");
    this.tokens.set(token, { expiresAt: this.now() + this.ttlMs });
    return token;
  }

  validate(token: string | undefined): boolean {
    if (!token) {
      return false;
    }
    const record = this.tokens.get(token);
    if (!record) {
      return false;
    }
    const current = this.now();
    if (record.expiresAt <= current) {
      this.tokens.delete(token);
      return false;
    }
    // Sliding TTL keeps an active browser tab signed in.
    record.expiresAt = current + this.ttlMs;
    return true;
  }

  revoke(token: string | undefined): void {
    if (token) {
      this.tokens.delete(token);
    }
  }

  clear(): void {
    this.tokens.clear();
  }

  get size(): number {
    this.pruneExpired();
    return this.tokens.size;
  }

  private pruneExpired(): void {
    const current = this.now();
    for (const [token, record] of this.tokens) {
      if (record.expiresAt <= current) {
        this.tokens.delete(token);
      }
    }
  }
}

export function parseCookieHeader(
  cookieHeader: string | undefined,
  name: string,
): string | undefined {
  if (!cookieHeader) {
    return undefined;
  }
  for (const part of cookieHeader.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex === -1) {
      continue;
    }
    const key = part.slice(0, eqIndex).trim();
    if (key === name) {
      return part.slice(eqIndex + 1).trim();
    }
  }
  return undefined;
}

/**
 * `locked` means the key exists in secret storage but could not be read.
 * Routes the key would grant must fail closed instead of treating it as unset.
 */
export type ApiKeyState =
  { status: "unset" } | { status: "set"; value: string } | { status: "locked" };

export interface ApiKeys {
  llm: ApiKeyState;
  admin: ApiKeyState;
}

type AccessResult =
  | { ok: true }
  | {
      ok: false;
      status: 401 | 403 | 503;
      reason: "missing" | "invalid" | "forbidden" | "locked";
    };

type HeaderReader = (name: string) => string | undefined;

const ALLOW: AccessResult = { ok: true };

function matches(provided: (string | undefined)[], key: ApiKeyState): boolean {
  if (key.status !== "set") {
    return false;
  }
  return provided.some(
    (value) => value !== undefined && constantTimeEqual(value, key.value),
  );
}

function rejectCredentials(provided: (string | undefined)[]): AccessResult {
  return {
    ok: false,
    status: 401,
    reason: provided.some((value) => value !== undefined)
      ? "invalid"
      : "missing",
  };
}

/**
 * LLM routes accept either key. A locked key fails closed because the Admin
 * key grants every route and the LLM key grants these routes.
 */
export function checkLlmAccess(
  keys: ApiKeys,
  provided: (string | undefined)[],
  directLocal = false,
): AccessResult {
  if (keys.llm.status === "locked" || keys.admin.status === "locked") {
    return { ok: false, status: 503, reason: "locked" };
  }
  if (keys.llm.status === "unset") {
    if (directLocal) {
      return ALLOW;
    }
    if (keys.admin.status === "unset") {
      return { ok: false, status: 403, reason: "forbidden" };
    }
  }
  if (matches(provided, keys.llm) || matches(provided, keys.admin)) {
    return ALLOW;
  }
  return rejectCredentials(provided);
}

/**
 * Control routes (`/api/v1/*`, `/openapi.json`) accept only the Admin key.
 * Without an Admin key, only direct local callers have control access.
 */
export function checkAdminAccess(
  keys: ApiKeys,
  provided: (string | undefined)[],
  hasValidSessionCookie = false,
  directLocal = false,
): AccessResult {
  if (keys.admin.status === "locked") {
    return { ok: false, status: 503, reason: "locked" };
  }
  if (keys.admin.status === "set") {
    if (hasValidSessionCookie || matches(provided, keys.admin)) {
      return ALLOW;
    }
    return rejectCredentials(provided);
  }
  if (keys.llm.status === "locked") {
    return { ok: false, status: 503, reason: "locked" };
  }
  if (!directLocal) {
    return { ok: false, status: 403, reason: "forbidden" };
  }
  return ALLOW;
}

function readBearerToken(
  authorization: string | undefined,
): string | undefined {
  return authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : undefined;
}

/** Credentials accepted on control routes. */
export function readAdminCredentials(
  header: HeaderReader,
): (string | undefined)[] {
  return [readBearerToken(header("authorization")), header("x-api-key")];
}

export function readSessionCookie(header: HeaderReader): string | undefined {
  return parseCookieHeader(header("cookie"), SESSION_COOKIE_NAME);
}

const LOCKED_MESSAGE =
  "API key could not be loaded from secret storage. Set the key again in VS Code to restore access.";
const REMOTE_LLM_MESSAGE =
  "Remote model access requires an API key. Set an LLM API Key in VS Code on the host.";
const FORBIDDEN_MESSAGE =
  "This route requires an Admin API Key. Run 'Agent Maestro: Set Admin API Key' in VS Code.";

// A concrete shape keeps c.json's recursive JSON typing from overflowing.
type LlmErrorBody = (result: Extract<AccessResult, { ok: false }>) => {
  type?: string;
  error: Record<string, string | number>;
};

function createLlmAuthMiddleware(
  label: string,
  readCredentials: (header: HeaderReader) => (string | undefined)[],
  errorBody: LlmErrorBody,
  getKeys: () => ApiKeys,
): (c: Context, next: Next) => Promise<Response | void> {
  return async (c: Context, next: Next) => {
    const result = checkLlmAccess(
      getKeys(),
      readCredentials((name) => c.req.header(name)),
      isDirectLocalRequest(c),
    );
    if (result.ok) {
      return next();
    }
    logger.warn(`${label} API authentication failed: ${result.reason}`);
    return c.json(errorBody(result), result.status);
  };
}

/** Validates `x-api-key` on Anthropic routes. */
export function createAnthropicAuthMiddleware(getKeys: () => ApiKeys) {
  return createLlmAuthMiddleware(
    "Anthropic",
    (header) => [header("x-api-key")],
    (result) => ({
      type: "error",
      error:
        result.status === 503
          ? { type: "api_error", message: LOCKED_MESSAGE }
          : result.status === 403
            ? { type: "permission_error", message: REMOTE_LLM_MESSAGE }
            : { type: "authentication_error", message: "Invalid API key" },
    }),
    getKeys,
  );
}

/** Validates `Authorization: Bearer <key>` on OpenAI routes. */
export function createOpenAIAuthMiddleware(getKeys: () => ApiKeys) {
  return createLlmAuthMiddleware(
    "OpenAI",
    (header) => [readBearerToken(header("authorization"))],
    (result) => ({
      error:
        result.status === 503
          ? {
              message: LOCKED_MESSAGE,
              type: "server_error",
              code: "api_key_unavailable",
            }
          : result.status === 403
            ? {
                message: REMOTE_LLM_MESSAGE,
                type: "invalid_request_error",
                code: "permission_denied",
              }
            : {
                message: "Incorrect API key provided",
                type: "invalid_request_error",
                code: "invalid_api_key",
              },
    }),
    getKeys,
  );
}

/** Validates `x-goog-api-key` on Gemini routes. */
export function createGeminiAuthMiddleware(getKeys: () => ApiKeys) {
  return createLlmAuthMiddleware(
    "Gemini",
    (header) => [header("x-goog-api-key")],
    (result) => ({
      error:
        result.status === 503
          ? { code: 503, message: LOCKED_MESSAGE, status: "UNAVAILABLE" }
          : result.status === 403
            ? {
                code: 403,
                message: REMOTE_LLM_MESSAGE,
                status: "PERMISSION_DENIED",
              }
            : {
                code: 401,
                message: "API key not valid. Please pass a valid API key.",
                status: "UNAUTHENTICATED",
              },
    }),
    getKeys,
  );
}

export function adminAccessMessage(
  result: Extract<AccessResult, { ok: false }>,
): string {
  switch (result.reason) {
    case "locked":
      return LOCKED_MESSAGE;
    case "forbidden":
      return FORBIDDEN_MESSAGE;
    default:
      return "Invalid or missing Admin API Key";
  }
}

export function checkAdminRequest(
  c: Context,
  keys: ApiKeys,
  sessionStore?: SessionTokenStore,
): AccessResult {
  const header: HeaderReader = (name) => c.req.header(name);
  const signedIn =
    keys.admin.status === "set" &&
    sessionStore?.validate(readSessionCookie(header));
  return checkAdminAccess(
    keys,
    readAdminCredentials(header),
    signedIn,
    isDirectLocalRequest(c),
  );
}

/** Validates the Admin key or browser session cookie on `/api/v1/*` and `/openapi.json`. */
export function createAdminAuthMiddleware(
  getKeys: () => ApiKeys,
  sessionStore?: SessionTokenStore,
  exemptPaths: string[] = [],
): (c: Context, next: Next) => Promise<Response | void> {
  return async (c: Context, next: Next) => {
    if (exemptPaths.includes(c.req.path)) {
      return next();
    }
    const result = checkAdminRequest(c, getKeys(), sessionStore);
    if (result.ok) {
      return next();
    }
    logger.warn(`Admin API authentication failed: ${result.reason}`);
    return c.json({ message: adminAccessMessage(result) }, result.status);
  };
}
