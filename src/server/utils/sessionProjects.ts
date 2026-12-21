import { lstat } from "node:fs/promises";
import * as path from "node:path";

import {
  type CwdValidationOptions,
  resolveLocalRealpath,
  resolveUnsafeRecentAnchors,
} from "../../agents/drivers/cwdValidation";
import type { SessionHub } from "../../agents/sessionHub";

/** Only the owner inspects paths. Never read Git configuration or follow a .git pointer. */
export async function sessionProjects(
  hub: Pick<SessionHub, "getSession">,
  ids: string[],
  workspaces: { path: string }[],
  homes: string[],
  options: CwdValidationOptions,
) {
  const api =
    (options.platform ?? process.platform) === "win32"
      ? path.win32
      : path.posix;
  const key = (p: string) =>
    api === path.win32 ? p.replace(/^[a-z]:/, (d) => d.toUpperCase()) : p;
  const anchors = await resolveUnsafeRecentAnchors(homes, options);
  const stops = new Set(
    [anchors.homeAnchor, ...anchors.agentHomeAnchors].map(
      (a) => a && key(a.anchorReal),
    ),
  );
  const folders = workspaces
    .map((w) => key(w.path))
    .sort((a, b) => b.length - a.length);
  const roots = new Map<string, Promise<string>>();
  const resolveRoot = async (cwd: string) => {
    const canonical = key(await resolveLocalRealpath(cwd, options));
    const workspace = folders.find((root) => {
      const relative = api.relative(root, canonical);
      return (
        relative !== ".." &&
        !relative.startsWith(".." + api.sep) &&
        !api.isAbsolute(relative)
      );
    });
    let current = canonical;
    for (let depth = 0; depth < 64; depth++) {
      const parent = api.dirname(current);
      if (parent === current || stops.has(current)) {
        break;
      }
      try {
        const marker = await lstat(api.join(current, ".git"));
        if (marker.isDirectory() || marker.isFile()) {
          return current;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          break;
        }
      }
      current = parent;
    }
    return workspace ?? canonical;
  };
  const results: { id: string; cwd: string; root: string }[] = [];
  const pending = [...new Set(ids)];
  // Limit simultaneous directory walks (Windows checks may launch a helper).
  while (pending.length) {
    await Promise.all(
      pending.splice(0, 4).map(async (id) => {
        try {
          const session = await hub.getSession(id);
          if (
            !session?.cwd ||
            session.id !== id ||
            session.source === "subagent"
          ) {
            return;
          }
          const { cwd } = session;
          let task = roots.get(cwd);
          if (!task) {
            task = resolveRoot(cwd);
            roots.set(cwd, task);
          }
          results.push({ id, cwd, root: await task });
        } catch {
          /* A vanished location falls back to the recorded cwd in this view. */
        }
      }),
    );
  }
  return results;
}
