import { imageSize } from "image-size";
import { lstat } from "node:fs/promises";
import * as path from "node:path";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import {
  codexVisibleProse,
  isVisualizationMessage,
  visualizationFromParagraph,
} from "../../agents/codexVisualization";
import {
  isSafeLinkTargetSyntax,
  isValidAbsoluteLocalSyntax,
  isWithinRoot,
  resolveLocalRealpath,
} from "../../agents/drivers/cwdValidation";
import {
  assertSafeDescendantDir,
  isPathWithinRoot,
  mapDescendantToCanonicalRoot,
  openSafeRegularFile,
  reverifyDirIdentity,
} from "../../agents/drivers/pathSafety";
import type { UnifiedEvent, UnifiedSession } from "../../agents/types";
import { EndpointOperationError } from "../endpoints/endpointManager";
import {
  MAX_PREVIEW_HTML_BYTES,
  MAX_PREVIEW_IMAGE_BYTES,
  MAX_PREVIEW_TEXT_BYTES,
  type SessionPreview,
  type SessionPreviewRequest,
} from "../schemas/podium";

const textExtensions = new Set(
  "md markdown mdx mdown html htm txt log csv tsv json jsonc jsonl yaml yml toml xml css less scss js jsx ts tsx mjs cjs mts cts vue svelte py rb go rs java kt kts swift c cpp cc cxx h hpp cs fs php lua dart scala r sql gql graphql proto sh zsh bash ps1 bat cmd diff patch ini cfg conf gradle tex rst properties dockerfile".split(
    " ",
  ),
);
const imageTypes = new Map<
  string,
  Extract<SessionPreview, { kind: "image" }>["mime"]
>([
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
] as const);
const denied = () =>
  new EndpointOperationError(
    403,
    "workspace_forbidden",
    "Podium cannot preview this path. Choose a regular local file that is not a link or a protected file.",
  );
const unsupported = (message: string) =>
  new EndpointOperationError(400, "preview_unsupported", message);

function checkPath(value: string) {
  if (value.trim() !== value || !isSafeLinkTargetSyntax(value)) {
    throw denied();
  }
  if (process.platform === "win32") {
    if (
      /^[\\/]/.test(value) ||
      value.replace(/^[a-z]:[\\/]/i, "").includes(":") ||
      value
        .split(/[\\/]/)
        .some(
          (part) =>
            /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part) ||
            (part !== "." && part !== ".." && /[. ]$/.test(part)),
        )
    ) {
      throw denied();
    }
  } else if (value.includes("\\") || /^[a-z][\w+.-]*:/i.test(value)) {
    throw denied();
  }
}

// Match react-markdown with the same GFM extensions used in MarkdownContent.
const markdown = unified().use(remarkParse).use(remarkGfm);

function referencesVisualization(text: string, target: string): boolean {
  const source = codexVisibleProse(text);
  return markdown
    .parse(source)
    .children.some(
      (node) =>
        node.type === "paragraph" &&
        visualizationFromParagraph(source, node.position)?.path === target,
    );
}

// Interactive previews never inherit the broader local/workspace file grants.
export async function readCodexVisualization(
  home: string | undefined,
  session: Pick<UnifiedSession, "agentId" | "nativeId">,
  request: Extract<SessionPreviewRequest, { kind: "visualization" }>,
  getEvents: () => Promise<UnifiedEvent[] | undefined>,
): Promise<SessionPreview> {
  const { path: target, messageId } = request;
  checkPath(target);
  if (
    !home ||
    session.agentId !== "codex" ||
    !isValidAbsoluteLocalSyntax(target) ||
    target.split(/[\\/]/).some((part) => part === ".." || part === ".")
  ) {
    throw denied();
  }
  const root = await resolveLocalRealpath(home).catch(() => undefined);
  if (
    !root ||
    !(isPathWithinRoot(home, target) || isPathWithinRoot(root, target))
  ) {
    throw denied();
  }
  const file = mapDescendantToCanonicalRoot(home, root, target);
  const parts = path.relative(root, file).split(path.sep);
  if (
    parts.length !== 6 ||
    parts[0] !== "visualizations" ||
    !/^\d{4}$/.test(parts[1]) ||
    !/^\d{2}$/.test(parts[2]) ||
    !/^\d{2}$/.test(parts[3]) ||
    parts[4] !== session.nativeId ||
    !/^.+\.html$/i.test(parts[5])
  ) {
    throw new EndpointOperationError(
      403,
      "workspace_forbidden",
      "Only visualizations in this Codex thread can be opened. For a fork, open the original conversation.",
    );
  }
  const events = await getEvents();
  const message = events?.find(
    (event) =>
      event.type === "assistant_text" &&
      event.id === messageId &&
      isVisualizationMessage(event),
  );
  if (
    message?.type !== "assistant_text" ||
    events?.some(
      (event) =>
        event.type === "tool_call" &&
        event.callId === messageId &&
        event.name === "request_user_input_async",
    ) ||
    !referencesVisualization(message.text, target)
  ) {
    throw new EndpointOperationError(
      403,
      "workspace_forbidden",
      "This answer no longer references the visualization. Refresh the conversation.",
    );
  }
  const preview = await previewFile(root, file);
  if (preview.kind !== "html") {
    throw denied();
  }
  return { ...preview, kind: "visualization" };
}

/** The owner controls outside access. The session CWD alone never grants it. */
export async function readSessionPreview(
  cwd: string,
  request: Exclude<SessionPreviewRequest, { kind: "visualization" }>,
  workspaces: readonly { path: string }[],
  access?: { allowOutside: boolean; directLocal?: boolean; host: string },
): Promise<SessionPreview> {
  checkPath(request.path);
  if (request.relativeTo) {
    checkPath(request.relativeTo);
  }
  let target = request.path;
  if (!path.isAbsolute(target)) {
    const base = request.relativeTo ? path.dirname(request.relativeTo) : cwd;
    if (!isValidAbsoluteLocalSyntax(base)) {
      throw denied();
    }
    // A document path comes from the client. Resolve it lexically until the
    // target is authorized, without inspecting arbitrary parent directories.
    const dir = request.relativeTo
      ? base
      : await resolveLocalRealpath(cwd).catch(() => undefined);
    if (!dir) {
      throw denied();
    }
    target = path.resolve(dir, target);
  }
  checkPreviewType(target);
  if (access?.allowOutside === true) {
    return previewFromParent(target);
  }
  for (const workspace of workspaces) {
    if (!isValidAbsoluteLocalSyntax(workspace.path)) {
      continue;
    }
    const root = await resolveLocalRealpath(workspace.path).catch(
      () => undefined,
    );
    if (!root) {
      continue;
    }
    if (
      !isPathWithinRoot(root, target) &&
      !isPathWithinRoot(workspace.path, target)
    ) {
      continue;
    }
    const file = mapDescendantToCanonicalRoot(workspace.path, root, target);
    return previewFile(root, file);
  }
  // Keep workspace link checks for matching paths. Only unmatched paths get the local exception.
  if (access?.directLocal === true) {
    return previewFromParent(target);
  }
  throw new EndpointOperationError(
    403,
    "preview_outside_workspace",
    `Previews outside the workspace are disabled on ${access?.host ?? "the session computer"}. Enable agent-maestro.allowOutsideWorkspaceAccess in VS Code on that computer, then refresh the preview.`,
  );
}

async function previewFromParent(target: string): Promise<SessionPreview> {
  const parent = await resolveLocalRealpath(path.dirname(target)).catch(
    () => undefined,
  );
  if (!parent) {
    throw denied();
  }
  return previewFile(parent, path.join(parent, path.basename(target)));
}

function checkPreviewType(file: string) {
  if (
    file
      .split(/[\\/]/)
      .some((name) => /^(?:\.git|\.ssh|\.gnupg|\.env(?:\..*)?)$/i.test(name))
  ) {
    throw denied();
  }
  const ext = path.extname(file).slice(1).toLowerCase();
  const image = imageTypes.get(ext);
  if (
    !image &&
    !textExtensions.has(ext) &&
    !/^(?:readme|license|makefile|dockerfile)$/i.test(path.basename(file))
  ) {
    throw unsupported("This file type cannot be previewed.");
  }
  return { image, ext };
}

async function previewFile(
  root: string,
  file: string,
): Promise<SessionPreview> {
  const { image, ext } = checkPreviewType(file);
  const html = ext === "html" || ext === "htm";
  const max = image
    ? MAX_PREVIEW_IMAGE_BYTES
    : html
      ? MAX_PREVIEW_HTML_BYTES
      : MAX_PREVIEW_TEXT_BYTES;
  try {
    const parent = path.dirname(file);
    const identity = await assertSafeDescendantDir(root, parent);
    if (!(await isWithinRoot(root, identity.canonicalDir))) {
      throw denied();
    }
    const stat = await lstat(file);
    if (!stat.isFile()) {
      throw denied();
    }
    if (stat.nlink !== 1) {
      throw new EndpointOperationError(
        403,
        "workspace_forbidden",
        "Podium cannot preview a hard-linked file. Open a separate copy instead.",
      );
    }
    if (stat.size > max) {
      throw unsupported(
        image
          ? "Image exceeds 4 MiB."
          : html
            ? "HTML exceeds 4 MiB. Reduce embedded images or fonts to preview it."
            : "File exceeds 512 KiB.",
      );
    }
    const { fh, size } = await openSafeRegularFile(file, max);
    try {
      await reverifyDirIdentity(root, parent, identity);
      const bytes = Buffer.alloc(size);
      let read = 0;
      while (read < size) {
        const part = await fh.read(bytes, read, size - read, read);
        if (!part.bytesRead) {
          throw unsupported("File changed. Reload the preview.");
        }
        read += part.bytesRead;
      }
      if (image) {
        let meta;
        try {
          meta = imageSize(bytes);
        } catch {
          throw unsupported("Invalid image.");
        }
        if (
          !meta.width ||
          !meta.height ||
          !meta.type ||
          imageTypes.get(meta.type) !== image ||
          meta.width * meta.height > 16_000_000
        ) {
          throw unsupported("Invalid image or image exceeds 16 megapixels.");
        }
        return {
          kind: "image",
          path: file,
          mime: image,
          content: bytes.toString("base64"),
        };
      }
      if (bytes.includes(0)) {
        throw unsupported("Only UTF-8 text is supported.");
      }
      let content: string;
      try {
        content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw unsupported("Only UTF-8 text is supported.");
      }
      return {
        kind: ["md", "markdown", "mdown"].includes(ext)
          ? "markdown"
          : html
            ? "html"
            : "text",
        path: file,
        content,
      };
    } finally {
      await fh.close();
    }
  } catch (error) {
    if (error instanceof EndpointOperationError) {
      throw error;
    }
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new EndpointOperationError(
        404,
        "preview_not_found",
        "File not found. It may have moved or been deleted.",
      );
    }
    throw denied();
  }
}
