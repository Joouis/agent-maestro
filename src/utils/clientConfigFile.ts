import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";

export function readClientFile(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

// Resolve existing ancestors even on first setup, before the client directory exists.
function resolveDirectory(directory: string): string {
  const absolute = path.resolve(directory);
  let ancestor = absolute;
  while (!fs.existsSync(ancestor) && ancestor !== path.dirname(ancestor)) {
    if (fs.lstatSync(ancestor, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(
        `Repair the broken link at ${ancestor} and run Configure again.`,
      );
    }
    ancestor = path.dirname(ancestor);
  }
  return path.join(
    fs.realpathSync.native(ancestor),
    path.relative(ancestor, absolute),
  );
}

export function resolvePersonalSettings(
  file: string,
  workspaces: readonly string[],
): string {
  const directory = path.dirname(file);
  const personal = resolveDirectory(directory);
  for (const root of workspaces) {
    if (!fs.existsSync(root)) {
      continue;
    }
    const relative = path.relative(fs.realpathSync.native(root), personal);
    const inside =
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative);
    // A project's settings directory may itself link out to the user's directory.
    const shared = path.join(root, path.basename(directory));
    if (
      inside ||
      (fs.existsSync(shared) &&
        path.relative(personal, fs.realpathSync.native(shared)) === "")
    ) {
      throw new Error(
        `Personal and project settings share ${personal}. If your home directory is open as a workspace, open another folder. Otherwise, use a private directory outside the workspace. Then run Configure again.`,
      );
    }
  }
  return path.join(personal, path.basename(file));
}

export interface CompanionSettings {
  file: string;
  contents: string;
}

function saveCompanion(settings: CompanionSettings): () => void {
  // A dotfiles manager can link preferences independently of the private key file.
  const file = fs.existsSync(settings.file)
    ? fs.realpathSync(settings.file)
    : settings.file;
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) {
    throw new Error(`Expected a regular settings file at ${file}.`);
  }
  const previous = readClientFile(file);
  const replace = (contents: string) => {
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, contents, {
        flag: "wx",
        mode: 0o600,
      });
      if (stat && process.platform !== "win32") {
        fs.chmodSync(temp, stat.mode & 0o777);
      }
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  };
  replace(settings.contents);
  return () => {
    if (readClientFile(file) !== settings.contents) {
      return;
    }
    if (previous === undefined) {
      fs.unlinkSync(file);
    } else {
      replace(previous);
    }
  };
}

export function writeClientFile(
  file: string,
  contents: string,
  privateFile: boolean,
  companion?: CompanionSettings,
): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!privateFile) {
    fs.writeFileSync(file, contents);
    if (companion) {
      fs.writeFileSync(companion.file, companion.contents);
    }
    return;
  }
  // Commit credentials last so a failed companion update cannot orphan a key.
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) {
    throw new Error(
      `Use a regular file at ${file} before saving credentials. Symbolic links are not supported for key writes.`,
    );
  }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, contents, { flag: "wx", mode: 0o600 });
    if (
      companion &&
      stat &&
      fs.existsSync(companion.file) &&
      path.relative(fs.realpathSync(file), fs.realpathSync(companion.file)) ===
        ""
    ) {
      throw new Error(
        "Credentials and companion settings must use separate files.",
      );
    }
    const rollback = companion && saveCompanion(companion);
    try {
      fs.renameSync(temporary, file);
    } catch (error) {
      try {
        rollback?.();
      } catch (failure) {
        throw new AggregateError(
          [error, failure],
          `Failed to install ${file} and restore ${companion?.file}. Check both files before retrying.`,
        );
      }
      throw error;
    }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
