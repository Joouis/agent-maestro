import { isDeepStrictEqual, parseEnv } from "util";

import {
  type CompanionSettings,
  readClientFile,
  writeClientFile,
} from "./clientConfigFile";

export function parseDotEnv(
  content: string,
): Record<string, string | undefined> {
  return { ...parseEnv(content) };
}

// dotenv treats # as a comment and expands backslash escapes in double quotes.
export function quoteEnvKey(value: string): string {
  if (/^[A-Za-z0-9_./+=-]+$/.test(value)) {
    return value;
  }
  if (!value.includes("'")) {
    return `'${value}'`;
  }
  if (!/["`$]|\\[nr]|\\$/.test(value)) {
    return `"${value}"`;
  }
  throw new Error(
    "This key cannot be represented safely in a Gemini .env file. Generate a new LLM API key.",
  );
}

/**
 * Updates or creates a .env file with the specified key-value pairs.
 *
 * @param path - The path to the .env file
 * @param updates - Record of key-value pairs to update or add
 * @param preserveKeys - Keys that should NOT be overwritten if they already exist in the file (their existing values will be preserved)
 * @param privateFile - Restrict the file to its owner when it contains a user credential.
 * @param companion - Additional settings saved with the credentials.
 * @returns Promise that resolves when the file has been written
 * @throws Error if file cannot be read or written (except ENOENT which creates a new file)
 *
 * @remarks
 * - If the file doesn't exist, it will be created
 * - Existing comments and blank lines are preserved
 * - Keys in `updates` but not in `preserveKeys` will be updated or added
 * - Keys in both `updates` and `preserveKeys` will only be added if they don't exist
 */
export async function updateEnvFile(
  path: string,
  updates: Record<string, string>,
  preserveKeys?: string[],
  privateFile = false,
  companion?: CompanionSettings,
): Promise<void> {
  const content = readClientFile(path);
  const lines = content?.split(/\r?\n/) ?? [];
  const keys = Object.keys(updates);
  const updated = new Set<string>();

  // Modify existing key lines
  const newLines = lines.map((line) => {
    const match = line.match(/^\s*(?:export\s+)?([^#=\s]+)\s*=/);
    if (!match) {
      return line;
    } // keep comments/blank lines

    const key = match[1];
    if (Object.prototype.hasOwnProperty.call(updates, key)) {
      if (preserveKeys?.includes(key)) {
        updated.add(key);
        return line;
      }
      // Parsed values alone cannot reveal an earlier, shadowed multiline assignment.
      if (privateFile && updated.has(key)) {
        throw new Error(
          `Cannot safely update ${path}. Check duplicate or multiline assignments for ${key} and run Configure again.`,
        );
      }
      updated.add(key);
      return `${key}=${updates[key]}`;
    }

    return line;
  });

  // Append missing keys
  for (const key of keys) {
    if (!updated.has(key)) {
      newLines.push(`${key}=${updates[key]}`);
    }
  }

  const result = newLines.join("\n");
  // A line that looks like an assignment can belong to a quoted multiline value.
  const expected = parseDotEnv(content ?? "");
  for (const key of keys) {
    if (!preserveKeys?.includes(key) || !Object.hasOwn(expected, key)) {
      expected[key] = parseDotEnv(`${key}=${updates[key]}`)[key];
    }
  }
  if (!isDeepStrictEqual(parseDotEnv(result), expected)) {
    throw new Error(
      `Cannot safely update ${path}. Check multiline values and quoting, then run Configure again.`,
    );
  }
  writeClientFile(path, result, privateFile, companion);
}
