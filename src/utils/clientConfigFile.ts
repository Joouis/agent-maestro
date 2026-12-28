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

export function writeClientFile(
  file: string,
  contents: string,
  privateFile: boolean,
): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!privateFile) {
    fs.writeFileSync(file, contents);
    return;
  }
  // Do not truncate the original or expose a key through its old permissions.
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) {
    throw new Error(`Expected a regular file at ${file}.`);
  }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, contents, { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
