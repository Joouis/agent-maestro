import * as assert from "node:assert";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import type { UnifiedEvent } from "../../agents/types";
import {
  MAX_PREVIEW_HTML_BYTES,
  MAX_PREVIEW_IMAGE_BYTES,
  MAX_PREVIEW_TEXT_BYTES,
  SessionPreviewSchema,
} from "../../server/schemas/podium";
import {
  readCodexVisualization,
  readSessionPreview,
} from "../../server/utils/sessionPreview";

suite("Workspace file previews", () => {
  let base: string, root: string, cwd: string;
  setup(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), "podium-preview-"));
    root = path.join(base, "repo");
    cwd = path.join(root, "app");
    await fs.mkdir(cwd, { recursive: true });
    await fs.mkdir(path.join(root, "docs"));
  });
  teardown(async () => fs.rm(base, { recursive: true, force: true }));
  const open = (file: string, relativeTo?: string) =>
    readSessionPreview(cwd, { ownerNodeId: "test", path: file, relativeTo }, [
      { path: base + "-missing" },
      { path: root },
    ]);
  test("resolves current content against cwd and nested relative links against their Markdown file", async () => {
    const name = path.join(root, "docs", "开发 notes.md");
    await fs.writeFile(name, "# Hello");
    const doc = await open("../docs/开发 notes.md");
    assert.strictEqual(doc.kind, "markdown");
    assert.strictEqual(doc.content, "# Hello");
    await fs.writeFile(name, "# Changed");
    assert.strictEqual((await open(name)).content, "# Changed");
    await fs.writeFile(path.join(root, "docs", "report.html"), "<b>Hi</b>");
    assert.strictEqual((await open("report.html", doc.path)).kind, "html");
    await fs.writeFile(path.join(cwd, "main.ts"), "const x=1");
    assert.strictEqual((await open("main.ts")).kind, "text");
  });
  test("unset and disabled access both explain the setting on the owner", async () => {
    const request = { ownerNodeId: "test", path: "../../other.md" };
    const folder = [{ path: root }];
    const off = { allowOutside: false, host: "Work Mac" };
    await assert.rejects(readSessionPreview(cwd, request, folder), {
      status: 403,
      code: "preview_outside_workspace",
    });
    for (const roots of [folder, []]) {
      await assert.rejects(readSessionPreview(cwd, request, roots, off), {
        status: 403,
        code: "preview_outside_workspace",
        message:
          /Work Mac.*agent-maestro\.allowOutsideWorkspaceAccess.*VS Code/i,
      });
    }
    await assert.rejects(
      readSessionPreview(
        cwd,
        { ...request, path: "../../.env.dev.md" },
        folder,
        off,
      ),
      { code: "workspace_forbidden" },
    );
    await assert.rejects(
      readSessionPreview(
        cwd,
        { ...request, path: "../../other.zip" },
        folder,
        off,
      ),
      { code: "preview_unsupported" },
    );
  });
  test("the file can be in any open workspace folder even if the session is elsewhere", async () => {
    const doc = path.join(root, "docs", "notes.md");
    await fs.writeFile(doc, "# Shared");
    const openFolders = [{ path: cwd }, { path: path.join(root, "docs") }];
    for (const [baseDir, file] of [
      [base, doc],
      [cwd, "../docs/notes.md"],
    ]) {
      assert.strictEqual(
        (
          await readSessionPreview(
            baseDir,
            { ownerNodeId: "x", path: file },
            openFolders,
          )
        ).content,
        "# Shared",
      );
    }
  });

  test("an explicit opt-in on the owner permits outside reports without opening a folder and keeps file checks", async () => {
    const report = path.join(base, "report.md");
    await fs.writeFile(report, "# Report");
    const preview = (file: string) =>
      readSessionPreview(cwd, { path: file, ownerNodeId: "test" }, [], {
        host: "Work Mac",
        allowOutside: true,
      });
    assert.strictEqual((await preview(report)).content, "# Report");
    assert.strictEqual((await preview("../../report.md")).content, "# Report");
    await assert.rejects(preview("../../.env.local.md"), {
      code: "workspace_forbidden",
    });
    await assert.rejects(preview("../../data.zip"), {
      code: "preview_unsupported",
    });
    await assert.rejects(preview("//server/report.md"), {
      code: "workspace_forbidden",
    });
    if (process.platform !== "win32") {
      const link = path.join(base, "link.md");
      await fs.symlink(report, link);
      await assert.rejects(preview(link), { code: "workspace_forbidden" });
    }
  });

  test("rejects unowned paths, links and non-files", async () => {
    const outside = path.join(base, "other.md");
    await fs.writeFile(outside, "outside");
    await fs.mkdir(path.join(cwd, "not-file.md"));
    for (const file of ["../../other.md", outside]) {
      await assert.rejects(open(file), { code: "preview_outside_workspace" });
    }
    for (const file of [
      "not-file.md",
      "//host/f.md",
      "https://example.test/file.md",
      "file:///file.md",
      "\\\\share\\f.md",
      "../.git/config.json",
      "../.env.local.md",
    ]) {
      await assert.rejects(open(file), { code: "workspace_forbidden" });
    }
    await assert.rejects(open("other.md", path.join(base, "a.md")), {
      code: "preview_outside_workspace",
    });
    await fs.symlink(
      base,
      path.join(cwd, "alias"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await assert.rejects(open("alias/other.md"), {
      code: "workspace_forbidden",
    });
    if (process.platform !== "win32") {
      await fs.symlink(outside, path.join(cwd, "linked.md"));
      await assert.rejects(open("linked.md"), { code: "workspace_forbidden" });
    }
  });
  test("explains hard links and keeps protected paths out of access prompts", async () => {
    const original = path.join(cwd, "original.md");
    await fs.writeFile(original, "one file");
    await fs.link(original, path.join(cwd, "other.md"));
    await assert.rejects(open("other.md"), {
      code: "workspace_forbidden",
      message: /hard-linked/,
    });
    await assert.rejects(open(path.join(base, ".git") + "/notes.md"), {
      code: "workspace_forbidden",
    });
  });
  test("requires a standalone visualization shared in the same thread's final answer", async () => {
    const dir = path.join(base, "visualizations", "2026", "12", "23", "thread");
    const file = path.join(dir, "chart.html");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(file, "<button>Chart</button>");
    const marker = (path: string) =>
      `\uE200visualize\uE202${JSON.stringify({ path })}\uE201`;
    const answer = {
      type: "assistant_text",
      id: "answer",
      seq: 1,
      ts: "",
      phase: "final",
      text: marker(file),
    } as const;
    const read = (
      event: UnifiedEvent | UnifiedEvent[],
      target = file,
      nativeId = "thread",
    ) =>
      readCodexVisualization(
        base,
        { agentId: "codex", nativeId },
        {
          kind: "visualization",
          messageId: answer.id,
          path: target,
          ownerNodeId: "owner",
        },
        async () => (Array.isArray(event) ? event : [event]),
      );
    const forbidden = { code: "workspace_forbidden" };
    for (const event of [
      { ...answer, id: "other" },
      { ...answer, type: "user_message" },
      { ...answer, phase: "commentary" },
      { ...answer, delta: true },
      { ...answer, text: `~~~\n\n${answer.text}\n\n~~~` },
      { ...answer, text: `Example\n${answer.text}` },
      { ...answer, text: `> ${answer.text}` },
      { ...answer, text: `- Example\n\n  ${answer.text}` },
      { ...answer, text: `    ${answer.text}` },
      { ...answer, text: `Name | Link\n--- | ---\n${answer.text}` },
      { ...answer, text: `${answer.text}\n---` },
      { ...answer, text: `Intro\n2. ~~~\n   ~~~\n${answer.text}\n~~~` },
      { ...answer, text: `<!--\n\n${answer.text}\n\n-->` },
      { ...answer, text: `<pre>\n\n${answer.text}\n\n</pre>` },
    ] as const) {
      await assert.rejects(read(event), forbidden);
    }
    const shared = await read([
      { ...answer, delta: true },
      {
        ...answer,
        seq: 2,
        text: '::browser-complete{title="Checked"}\n' + answer.text,
      },
    ]);
    assert.strictEqual(shared.kind, "visualization");
    await read({
      ...answer,
      text: `Summary\n***\n   ${answer.text}\n- - -\nMore`,
    });
    await read({
      ...answer,
      text: "~~~text\nexample\n~~~\n" + answer.text + "\n- ~~~js\n  ~~~",
    });
    await assert.rejects(read(answer, file, "fork"), forbidden);
    await assert.rejects(
      read(answer, path.join(dir, "private.html")),
      forbidden,
    );
    const outside = path.join(root, "chart.html");
    await fs.writeFile(outside, "unrelated");
    await assert.rejects(
      read({ ...answer, text: marker(outside) }, outside),
      forbidden,
    );
    await fs.link(file, path.join(dir, "alias.html"));
    await assert.rejects(read(answer), {
      ...forbidden,
      message: /hard-linked/,
    });
  });

  test("allows complete HTML reports up to 4 MiB without raising other text limits", async () => {
    const content =
      '<img src="data:image/png;base64,' +
      "A".repeat(MAX_PREVIEW_TEXT_BYTES) +
      '">';
    for (const name of ["report.html", "report.HTM"]) {
      await fs.writeFile(path.join(cwd, name), content);
      const preview = await open(name);
      assert.strictEqual(preview.kind, "html");
      assert.strictEqual(preview.content, content);
      assert.ok(SessionPreviewSchema.safeParse(preview).success);
      for (const kind of ["markdown", "text"]) {
        assert.ok(
          !SessionPreviewSchema.safeParse({ ...preview, kind }).success,
        );
      }
    }

    const file = path.join(cwd, "limit.html");
    const limit = "é".repeat(MAX_PREVIEW_HTML_BYTES / 2);
    await fs.writeFile(file, limit);
    const preview = await open(file);
    assert.strictEqual(preview.content, limit);
    assert.ok(SessionPreviewSchema.safeParse(preview).success);
    await fs.appendFile(file, "x");
    await assert.rejects(open(file), {
      code: "preview_unsupported",
      message: /HTML exceeds 4 MiB/,
    });
    assert.ok(
      !SessionPreviewSchema.safeParse({ ...preview, content: limit + "x" })
        .success,
    );
  });

  test("enforces size, encoding and image limits", async () => {
    const put = (name: string, data: Buffer) =>
      fs.writeFile(path.join(cwd, name), data);
    await put("limit.md", Buffer.alloc(MAX_PREVIEW_TEXT_BYTES + 1));
    await put("limit.jpg", Buffer.alloc(MAX_PREVIEW_IMAGE_BYTES + 1));
    await put("invalid.ts", Buffer.from([255]));
    await put("null.ts", Buffer.alloc(2));
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    await put("sample.png", png);
    await put("invalid.jpg", png);
    await put("broken.png", Buffer.from("invalid"));
    await assert.rejects(open("broken.png"), {
      code: "preview_unsupported",
      message: /Invalid image/,
    });
    const pic = await open("sample.png");
    assert.ok(pic.kind === "image");
    assert.strictEqual(pic.mime, "image/png");
    assert.strictEqual(pic.content, png.toString("base64"));
    png.writeUInt32BE(17_000_000, 16);
    await put("big.png", png);
    for (const file of [
      "limit.md",
      "limit.jpg",
      "null.ts",
      "invalid.ts",
      "invalid.jpg",
      "big.png",
      "archive.zip",
    ]) {
      await assert.rejects(open(file), { code: "preview_unsupported" });
    }
    await assert.rejects(open("missing.md"), { code: "preview_not_found" });
  });
});
