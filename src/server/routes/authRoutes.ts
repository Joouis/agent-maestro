import { OpenAPIHono, createRoute } from "@hono/zod-openapi";
import type { Context } from "hono";

import { constantTimeEqual } from "../../utils/crypto";
import { logger } from "../../utils/logger";
import {
  type ApiKeys,
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  SessionTokenStore,
  checkAdminAccess,
  readAdminCredentials,
  readSessionCookie,
} from "../middleware/authMiddleware";
import { ErrorResponseSchema } from "../schemas/common";
import {
  AuthSessionLoginRequestSchema,
  AuthSessionResponseSchema,
  AuthStatusResponseSchema,
} from "../schemas/podium";

export interface AuthRoutesOptions {
  getApiKeys: () => ApiKeys;
  sessionStore: SessionTokenStore;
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
      description: "Admin API Key is not configured while LLM key is set",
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
    const keys = getApiKeys();
    const headerReader = (name: string) => c.req.header(name);
    const cookieToken = readSessionCookie(headerReader);
    const hasValidCookie =
      keys.admin.status === "set" && sessionStore.validate(cookieToken);
    const access = checkAdminAccess(
      keys,
      readAdminCredentials(headerReader),
      hasValidCookie,
    );
    const adminKeyConfigured = keys.admin.status === "set";
    const authRequired =
      keys.admin.status !== "unset" || keys.llm.status !== "unset";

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

    if (keys.admin.status === "locked") {
      return c.json(
        {
          message:
            "API key could not be loaded from secret storage. Set the key again in VS Code to restore access.",
        },
        503,
      );
    }

    if (keys.admin.status === "unset") {
      if (keys.llm.status === "locked") {
        return c.json(
          {
            message:
              "API key could not be loaded from secret storage. Set the key again in VS Code to restore access.",
          },
          503,
        );
      }
      if (keys.llm.status === "set") {
        return c.json(
          {
            message:
              "This route requires an Admin API Key. Run 'Agent Maestro: Set Admin API Key' in VS Code.",
          },
          403,
        );
      }
      // Keyless mode: already authorized without issuing a cookie.
      return c.json({ authenticated: true }, 200);
    }

    if (!constantTimeEqual(apiKey, keys.admin.value)) {
      logger.warn("Podium browser login failed: invalid Admin API Key");
      return c.json({ message: "Invalid Admin API Key" }, 401);
    }

    const token = sessionStore.create();
    const maxAgeSeconds = Math.floor(SESSION_TTL_MS / 1000);
    c.header(
      "Set-Cookie",
      buildSessionCookieHeader(token, maxAgeSeconds, isSecureRequest(c)),
    );
    return c.json({ authenticated: true }, 200);
  });

  app.openapi(authSessionDeleteRoute, (c) => {
    const token = readSessionCookie((name) => c.req.header(name));
    sessionStore.revoke(token);
    c.header("Set-Cookie", buildSessionCookieHeader("", 0, isSecureRequest(c)));
    return c.json({ authenticated: false }, 200);
  });
}
