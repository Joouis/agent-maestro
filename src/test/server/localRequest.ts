import type { OpenAPIHono } from "@hono/zod-openapi";

/** Hono's in-process app.request supplies neither a socket nor a Host header. */
export function localRequest(
  app: OpenAPIHono,
  path: string,
  init: RequestInit = {},
) {
  const url = new URL(path, "http://localhost");
  const headers = new Headers(init.headers);
  headers.set("host", url.host);
  return app.request(
    url.href,
    { ...init, headers },
    {
      incoming: { socket: { remoteAddress: "127.0.0.1" } },
    },
  );
}
