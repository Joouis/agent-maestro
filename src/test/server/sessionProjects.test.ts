import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import type { UnifiedSession } from "../../agents/types";
import { sessionProjects } from "../../server/utils/sessionProjects";

suite("Session project hints", () => {
  test("uses the owning checkout, honors worktrees and workspace fallback, and stops before a home repo", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "podium-projects-"));
    try {
      const loc = (s: string) => path.join(home, s);
      for (const dir of [
        ".git",
        "one/repo/.git",
        "two/repo/.git",
        "one/repo/src",
        "branch/lib",
        "notes/inner",
        "plain",
      ]) {
        await mkdir(loc(dir), { recursive: true });
      }
      await writeFile(
        loc("branch/.git"),
        "gitdir: ../one/repo/.git/worktrees/branch",
      );
      const ids = [
        "one/repo/src",
        "one/repo",
        "two/repo",
        "branch/lib",
        "notes/inner",
        "plain",
        "missing",
      ];
      const hints = await sessionProjects(
        { getSession: async (id) => ({ id, cwd: loc(id) }) as UnifiedSession },
        ids,
        [{ path: loc("notes") }],
        [],
        { homedir: () => home },
      );
      const map = new Map(hints.map((h) => [h.id, h.root]));
      assert.deepEqual(
        ids.map((id) => map.get(id)),
        [
          ...[
            "one/repo",
            "one/repo",
            "two/repo",
            "branch",
            "notes",
            "plain",
          ].map(loc),
          undefined,
        ],
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
