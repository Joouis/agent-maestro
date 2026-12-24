import * as fs from "node:fs";
import * as path from "node:path";

import { openSafeRegularFile } from "./pathSafety";

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const storageIdPattern = new RegExp("^" + uuid + "$", "i");
const revisionPattern = new RegExp(
  "-(" + uuid + ")_(" + uuid + ")[.]jsonl$",
  "i",
);

/** Desktop keeps the public thread ID and adds a storage ID after a revert. */
export function rolloutRevision(
  file: string,
): { threadId: string; storageId: string } | undefined {
  const match = revisionPattern.exec(path.basename(file));
  return match ? { threadId: match[1], storageId: match[2] } : undefined;
}

/** Only compare the native selection with discovered files. Never open a path supplied by the database. */
export function selectedRolloutName(
  home: string,
  threadId: string,
): string | undefined {
  if (!storageIdPattern.test(threadId)) {
    return;
  }
  const file = path.join(home, "state_5.sqlite");
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
      return;
    }
    const sqlite = process.getBuiltinModule?.("node:sqlite");
    if (!sqlite) {
      return;
    }
    const db = new sqlite.DatabaseSync(file, { readOnly: true });
    try {
      const row = db
        .prepare("SELECT rollout_path FROM threads WHERE id = ?")
        .get(threadId);
      if (typeof row?.rollout_path === "string") {
        // A POSIX host can be reading a Windows Codex home through WSL.
        const name = path.win32.basename(row.rollout_path);
        if (
          name.endsWith("-" + threadId + ".jsonl") ||
          rolloutRevision(name)?.threadId === threadId
        ) {
          return name;
        }
      }
    } finally {
      db.close();
    }
  } catch {
    // Older clients, standalone rollout copies and some extension hosts lack the index.
  }
  return;
}

function historyBase(
  line: string,
  threadId: string,
): { parent: string; bytes: number; ordinal: number } | undefined {
  const record = JSON.parse(line);
  const meta = record?.payload;
  if (
    record?.type !== "session_meta" ||
    (meta?.id ?? meta?.session_id) !== threadId
  ) {
    throw new Error("Mismatched Codex history owner");
  }
  const base = meta.history_base;
  if (base === undefined || base === null) {
    return;
  }
  const {
    thread_id: parent,
    end_byte_offset: bytes,
    end_ordinal_exclusive: ordinal,
  } = base;
  if (
    typeof parent !== "string" ||
    !storageIdPattern.test(parent) ||
    !Number.isSafeInteger(bytes) ||
    bytes <= 0 ||
    !Number.isSafeInteger(ordinal) ||
    ordinal <= 0
  ) {
    throw new Error("Invalid Codex history boundary");
  }
  return { parent, bytes, ordinal };
}

async function readPrefix(file: string, bytes: number): Promise<string[]> {
  const { fh, size } = await openSafeRegularFile(file, Number.MAX_SAFE_INTEGER);
  try {
    if (bytes > size) {
      throw new Error("Codex history boundary exceeds file size");
    }
    const stream = fh.createReadStream({
      start: 0,
      end: bytes - 1,
      encoding: "utf8",
      autoClose: false,
    });
    const lines: string[] = [];
    let partial = "";
    for await (const chunk of stream) {
      const records = (partial + chunk).split("\n");
      partial = records.pop() ?? "";
      lines.push(...records);
    }
    if (partial || stream.bytesRead !== bytes) {
      throw new Error("Incomplete Codex history record");
    }
    return lines;
  } finally {
    await fh.close();
  }
}

/** Ordinals span revisions, but byte offsets are relative to the referenced physical file. */
export async function retainedRolloutSegments(
  file: string,
  firstLine: string,
  paths: AsyncIterable<{ filePath: string }>,
): Promise<string[][]> {
  const revision = rolloutRevision(file);
  if (!revision) {
    return [];
  }
  const { threadId, storageId } = revision;
  let base = historyBase(firstLine, threadId);
  if (!base) {
    return [];
  }
  const segments: string[][] = [];
  const seen = new Set([storageId]);
  // Timestamps and suffixes need not sort in parent order. Keep only this
  // thread's candidates, stopping as soon as the entire chain is known.
  const available = new Map<string, string>();
  for await (const { filePath: candidate } of paths) {
    const name = path.basename(candidate);
    if (name.endsWith("-" + threadId + ".jsonl")) {
      available.set(threadId, candidate);
    } else {
      const other = rolloutRevision(name);
      if (other?.threadId !== threadId) {
        continue;
      }
      available.set(other.storageId, candidate);
    }
    while (base) {
      const { parent, bytes, ordinal } = base;
      if (seen.has(parent)) {
        throw new Error("Cyclic Codex history");
      }
      const previousFile = available.get(parent);
      if (!previousFile) {
        break;
      }
      seen.add(parent);
      const lines = await readPrefix(previousFile, bytes);
      base = historyBase(lines[0], threadId);
      if ((base?.ordinal ?? 0) + lines.length !== ordinal) {
        throw new Error("Mismatched Codex history ordinal");
      }
      segments.push(lines);
    }
    if (!base) {
      return segments.reverse();
    }
  }
  throw new Error("Missing Codex history predecessor");
}
