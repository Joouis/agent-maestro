import { OpenAPIHono, createRoute } from "@hono/zod-openapi";
import type { Context } from "hono";

import { logger } from "../../utils/logger";
import {
  type ApiKeys,
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  SessionTokenStore,
  adminAccessMessage,
  checkAdminAccess,
  checkAdminRequest,
  readSessionCookie,
} from "../middleware/authMiddleware";
import { isDirectLocalRequest } from "../middleware/localRequest";
import { ErrorResponseSchema } from "../schemas/common";
import {
  AuthSessionLoginRequestSchema,
  AuthSessionResponseSchema,
  AuthStatusResponseSchema,
} from "../schemas/podium";

export interface AuthRoutesOptions {
  getApiKeys: () => ApiKeys;
  sessionStore: SessionTokenStore;
  onLogout: (token: string) => void;
}

function isSecureRequest(c: Context): boolean {
  const forwardedProto = c.req
    .header("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  if (forwardedProto) {
    return forwardedProto === "https";
  }
  try {
    return new URL(c.req.url).protocol === "https:";
  } catch {
    return false;
  }
}

function buildSessionCookieHeader(
  value: string,
  maxAgeSeconds: number,
  secure: boolean,
): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${value}`,
    "HttpOnly",
    "SameSite=Strict",
    "Path=/",
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

const authStatusRoute = createRoute({
  method: "get",
  path: "/auth/status",
  tags: ["Podium"],
  summary: "Get browser authentication status for Podium",
  responses: {
    200: {
      content: {
        "application/json": {
          schema: AuthStatusResponseSchema,
        },
      },
      description: "Authentication status retrieved",
    },
    503: {
      content: { "application/json": { schema: ErrorResponseSchema } },
      description: "Stored key unavailable",
    },
  },
});

const authSessionCreateRoute = createRoute({
  method: "post",
  path: "/auth/session",
  tags: ["Podium"],
  summary: "Exchange Admin API Key for an HttpOnly browser session cookie",
  request: {
    body: {
      content: {
        "application/json": {
          schema: AuthSessionLoginRequestSchema,
        },
      },
      required: true,
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: AuthSessionResponseSchema,
        },
      },
      description: "Browser session established",
    },
    401: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Invalid Admin API Key",
    },
    403: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Admin API Key required but not configured",
    },
    503: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "API key storage unavailable",
    },
  },
});

const authSessionDeleteRoute = createRoute({
  method: "delete",
  path: "/auth/session",
  tags: ["Podium"],
  summary: "Invalidate the current browser session cookie",
  responses: {
    200: {
      content: {
        "application/json": {
          schema: AuthSessionResponseSchema,
        },
      },
      description: "Browser session cleared",
    },
  },
});

export function registerAuthRoutes(
  app: OpenAPIHono,
  options: AuthRoutesOptions,
): void {
  const { getApiKeys, sessionStore } = options;

  app.openapi(authStatusRoute, (c) => {
    c.header("Cache-Control", "no-store");
    const keys = getApiKeys();
    const access = checkAdminRequest(c, keys, sessionStore);
    const adminKeyConfigured = keys.admin.status === "set";
    if (!access.ok && access.reason === "locked") {
      return c.json({ message: adminAccessMessage(access) }, 503);
    }
    const authRequired = adminKeyConfigured || !access.ok;

    return c.json(
      {
        authRequired,
        authenticated: access.ok,
        adminKeyConfigured,
      },
      200,
    );
  });

  app.openapi(authSessionCreateRoute, (c) => {
    const keys = getApiKeys();
    const { apiKey } = c.req.valid("json");

    const access = checkAdminAccess(
      keys,
      [apiKey],
      false,
      isDirectLocalRequest(c),
    );
    if (!access.ok) {
      if (access.status === 401) {
        logger.warn("Podium browser login failed: invalid Admin API Key");
        return c.json({ message: "Invalid Admin API Key" }, 401);
      }
      return c.json({ message: adminAccessMessage(access) }, access.status);
    }
    if (keys.admin.status !== "set") {
      return c.json({ authenticated: true }, 200);
    }

    // Two tabs may have loaded the login form before either signed in. Keep
    // their streams on one session so logout in either tab revokes both.
    const current = readSessionCookie((name) => c.req.header(name));
    const token =
      current && sessionStore.validate(current)
        ? current
        : sessionStore.create();
    const maxAgeSeconds = Math.floor(SESSION_TTL_MS / 1000);
    c.header(
      "Set-Cookie",
      buildSessionCookieHeader(token, maxAgeSeconds, isSecureRequest(c)),
    );
    return c.json({ authenticated: true }, 200);
  });

  app.openapi(authSessionDeleteRoute, (c) => {
    const token = readSessionCookie((name) => c.req.header(name));
    if (token) {
      sessionStore.revoke(token);
      options.onLogout(token);
    }
    c.header("Set-Cookie", buildSessionCookieHeader("", 0, isSecureRequest(c)));
    return c.json({ authenticated: false }, 200);
  });
}
