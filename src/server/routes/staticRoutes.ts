import type { OpenAPIHono } from "@hono/zod-openapi";
import * as fs from "fs/promises";
import * as path from "path";

import { getMimeType } from "../utils/mimeTypes";

export interface StaticRoutesOptions {
  /** Absolute path to the built SPA directory (typically `<extensionPath>/dist/web`). */
  webDistDir: string;
}

function isWithinDir(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function formatContentType(filePath: string): string {
  const mime = getMimeType(filePath);
  if (
    mime.startsWith("text/") ||
    mime === "application/javascript" ||
    mime === "application/json" ||
    mime === "image/svg+xml"
  ) {
    return `${mime}; charset=utf-8`;
  }
  return mime;
}

const MISSING_UI_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Agent Maestro Podium</title></head>
<body style="font-family: system-ui, sans-serif; padding: 2rem; max-width: 36rem;">
  <h1>Podium Web UI is not built yet</h1>
  <p>Run <code>pnpm build</code> to build <code>dist/web/</code>, or use <code>pnpm --dir web dev</code> during development.</p>
</body>
</html>`;

export function registerStaticRoutes(
  app: OpenAPIHono,
  options: StaticRoutesOptions,
): void {
  const resolvedRoot = path.resolve(options.webDistDir);

  app.get("/", (c) => c.redirect("/podium", 302));

  const servePodium = async (subPath: string) => {
    const indexPath = path.join(resolvedRoot, "index.html");

    // Strip leading slashes and resolve relative to dist/web.
    const normalizedSubPath = subPath.replace(/^\/+/, "");
    let targetPath = indexPath;
    let isHashedAsset = false;

    if (normalizedSubPath.length > 0) {
      const candidate = path.resolve(resolvedRoot, normalizedSubPath);
      if (isWithinDir(resolvedRoot, candidate)) {
        try {
          const stat = await fs.stat(candidate);
          if (stat.isFile()) {
            targetPath = candidate;
            isHashedAsset = normalizedSubPath.startsWith("assets/");
          }
        } catch {
          // Fall back to SPA index.html for client-side routes like /podium/sessions/...
          // If the request explicitly looks like a missing asset file, return 404.
          if (normalizedSubPath.startsWith("assets/")) {
            return new Response("Not Found", { status: 404 });
          }
        }
      } else {
        return new Response("Forbidden", { status: 403 });
      }
    }

    try {
      const data = await fs.readFile(targetPath);
      const headers = new Headers({
        "Content-Type": formatContentType(targetPath),
        "Cache-Control": isHashedAsset
          ? "public, max-age=31536000, immutable"
          : "no-cache",
      });
      return new Response(new Uint8Array(data), { status: 200, headers });
    } catch {
      return new Response(MISSING_UI_HTML, {
        status: 503,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
  };

  app.get("/podium", () => servePodium(""));
  app.get("/podium/*", (c) => {
    const rawPath = c.req.path.slice("/podium".length);
    return servePodium(rawPath);
  });
}
