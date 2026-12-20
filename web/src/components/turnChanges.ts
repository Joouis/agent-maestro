import type { UnifiedEvent } from "../types";
import {
  type DiffFile,
  MAX_DIFF_FILES,
  MAX_DIFF_INPUT_CHARS,
  extractToolStepDiff,
  isEditTool,
  isShellPatch,
  normalizeToolName,
} from "../utils/diff";
import type { PairedToolStep, TranscriptBlock } from "./TranscriptItem";
import type { Prompt } from "./promptIndex";

export interface EditLink {
  seq: number;
  index?: number;
  path: string;
  oldPath?: string;
  action: string;
  counts?: [number, number];
}
export interface TurnChanges {
  files: Map<string, EditLink[]>;
  partial: boolean;
}
interface Evidence {
  links: EditLink[];
  partial: boolean;
}
type CacheEntry = { step: PairedToolStep; evidence: Evidence };
export type ChangeCache = Map<number, CacheEntry>;
const MAX_EDITS = 128;

function inspect(step: PairedToolStep): Evidence {
  const name = normalizeToolName(step.name);
  const empty: Evidence = { links: [], partial: false };
  const shell = step.toolKind === "command" && !isEditTool(name);
  if (!shell && !isEditTool(name)) return empty;
  let input = step.input;
  let oversized =
    typeof input === "string" && input.length > MAX_DIFF_INPUT_CHARS;
  if (typeof input === "string" && input.trimStart().startsWith("{")) {
    const raw = input;
    if (raw.length <= 2 * MAX_DIFF_INPUT_CHARS) {
      try {
        input = JSON.parse(raw);
      } catch {
        /* A truncated input may still contain a complete leading path. */
      }
    }
    if (typeof input === "string") {
      const prefix = raw
        .slice(0, 8192)
        .match(
          /^\s*\{\s*"(file_path|path|Path|TargetFile|AbsolutePath|notebook_path)"\s*:\s*("(?:[^"\\]|\\.)*")\s*[,}]/,
        );
      if (!prefix || name === "str_replace_editor")
        return { links: [], partial: true };
      try {
        input = { [prefix[1]]: JSON.parse(prefix[2]) };
      } catch {
        return { links: [], partial: true };
      }
      oversized = true;
    }
  }
  const data =
    input && typeof input === "object"
      ? (input as Record<string, unknown>)
      : {};
  if (
    name === "str_replace_editor" &&
    !["create", "insert", "str_replace"].includes(
      String(data.command).toLowerCase(),
    )
  )
    return empty;
  const result = step.output?.slice(0, 16384).trim() ?? "";
  let confirmed = step.exitCode === 0;
  if (result.startsWith("{")) {
    try {
      const parsed = JSON.parse(result);
      if (
        parsed.success === false ||
        parsed.failed === true ||
        parsed.error ||
        parsed.isError === true ||
        parsed.exitCode ||
        parsed.exit_code ||
        ["failed", "error", "cancelled"].includes(parsed.status)
      )
        return empty;
      confirmed ||=
        parsed.success === true ||
        parsed.exitCode === 0 ||
        parsed.exit_code === 0;
    } catch {
      return { links: [], partial: true };
    }
  }
  if (
    /^(?:error\b|failed\b|failure\b|fatal\b|patch rejected|apply_patch (?:verification )?failed)/i.test(
      result,
    )
  )
    return empty;
  if (
    (name === "apply_patch" || shell) &&
    !confirmed &&
    !/^(?:success\b|done\b|applied\b|patch applied\b|ok\b)/i.test(result)
  )
    return empty;
  const direct = [
    data.file_path,
    data.path,
    data.Path,
    data.TargetFile,
    data.AbsolutePath,
    data.notebook_path,
  ].find((s): s is string => typeof s === "string" && !!s.trim());

  const diff = oversized ? null : extractToolStepDiff({ ...step, input });
  const evidence: Evidence = {
    links: [],
    partial: !!diff?.truncated || oversized,
  };
  const real = (path: string) =>
    !!path.trim() &&
    path.length <= 4096 &&
    path !== "/dev/null" &&
    (path === direct ||
      !["file", "new file", "deleted file", "diff", "(unknown)"].includes(
        path,
      ));
  diff?.files.forEach((file: DiffFile, index) => {
    if (!real(file.path)) {
      evidence.partial = true;
      return;
    }
    const { path, oldPath, status, additions, deletions } = file;
    const exact =
      !diff.truncated &&
      !file.truncated &&
      // Snippet edits can describe a substring within a longer line.
      (status === "added" ||
        name === "apply_patch" ||
        shell ||
        typeof data.diff === "string" ||
        typeof data.patch === "string") &&
      file.hasExactDiffStats &&
      additions + deletions > 0;
    evidence.links.push({
      path,
      oldPath,
      action: status,
      seq: step.seq,
      index,
      counts: exact ? [additions, deletions] : undefined,
    });
    if (file.truncated) evidence.partial = true;
  });
  if (!evidence.links.length) {
    if (direct && real(direct))
      evidence.links.push({ path: direct, action: "edited", seq: step.seq });
    else if (name === "apply_patch" || shell) {
      const raw =
        typeof input === "string"
          ? input
          : (data.patch ?? data.input ?? data.command ?? data.cmd);
      if (typeof raw === "string") {
        let previous: EditLink | undefined;
        const prefix = raw.slice(0, MAX_DIFF_INPUT_CHARS);
        const headers =
          prefix.length < raw.length
            ? prefix.slice(0, prefix.lastIndexOf("\n") + 1)
            : prefix;
        for (const match of headers.matchAll(
          /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/gm,
        )) {
          const path = match[2].trim();
          if (match[1] === "Move to" && previous && real(path)) {
            previous.oldPath = previous.path;
            previous.path = path;
            previous.action = "renamed";
          } else {
            if (evidence.links.length >= MAX_DIFF_FILES) break;
            previous =
              real(path) && match[1] !== "Move to"
                ? { path, action: "edited", seq: step.seq }
                : undefined;
            if (previous) evidence.links.push(previous);
          }
        }
      }
    }
    evidence.partial = oversized || !evidence.links.length;
  }
  return evidence;
}

/** Keep only file metadata in the memo. Large line arrays belong to an expanded tool. */
function cached(step: PairedToolStep, cache: ChangeCache) {
  const item = cache.get(step.seq);
  const old = item?.step;
  if (
    item &&
    old &&
    old.name === step.name &&
    old.callId === step.callId &&
    old.toolKind === step.toolKind &&
    old.input === step.input &&
    old.output === step.output &&
    old.exitCode === step.exitCode
  )
    return item.evidence;
  const evidence = inspect(step);
  cache.set(step.seq, { step, evidence });
  return evidence;
}
export function collectChanges(
  events: UnifiedEvent[],
  blocks: TranscriptBlock[],
  prompts: Prompt[],
  settled: boolean,
  cache: ChangeCache = new Map(),
) {
  const footers = new Map<TranscriptBlock, TurnChanges>();
  const failed = new Set<string>();
  const terminal = new Set<number>();
  // A driver can flush a buffered prompt after a tool already appeared.
  const native = new Map<string, number>();
  const callTurns = new Map<string, string>();
  const tagged = new Set<number>();
  const inferred = new Map<string, number>();
  const ambiguous = new Set<string>();
  const seenCalls = new Set<string>();
  let prompt = 0;
  let started: string | undefined;
  for (const ev of events) {
    if (ev.type === "turn_status") {
      if (ev.status === "running") started = ev.turnId;
      else if (!ev.turnId || ev.turnId === started) started = undefined;
    }
    if (ev.type === "user_message") {
      const current = prompts[prompt++].turn;
      const owner = ev.turnId ?? started;
      started = undefined;
      if (owner) {
        native.set(owner, current);
        tagged.add(current);
      }
    }
    if (ev.type === "tool_call" && ev.turnId && !callTurns.has(ev.callId))
      callTurns.set(ev.callId, ev.turnId);
    if (
      (ev.type === "tool_call" && ev.status === "error") ||
      (ev.type === "tool_result" && (ev.isError || !!ev.exitCode))
    )
      failed.add(ev.callId);
  }
  const resolveOwner = (id: string | undefined, current: number) =>
    id
      ? (native.get(id) ?? (!tagged.has(current) ? current : undefined))
      : current;
  let turn = 0;
  prompt = 0;
  for (const ev of events) {
    if (ev.type === "user_message") turn = prompts[prompt++].turn;
    // Some drivers tag calls but omit the native ID on the user message.
    if (ev.type === "tool_call" && !seenCalls.has(ev.callId)) {
      seenCalls.add(ev.callId);
      const id = callTurns.get(ev.callId);
      if (id && turn && !tagged.has(turn) && !native.has(id)) {
        if (inferred.has(id) && inferred.get(id) !== turn) ambiguous.add(id);
        inferred.set(id, turn);
      }
    }
    if (ev.type !== "turn_status" || (ev.turnId && ambiguous.has(ev.turnId)))
      continue;
    const owner =
      (ev.turnId ? inferred.get(ev.turnId) : undefined) ??
      resolveOwner(ev.turnId, turn);
    if (!owner) continue;
    if (ev.status === "idle" || ev.status === "error") terminal.add(owner);
    else terminal.delete(owner);
  }
  const last = turn;
  turn = 0;
  prompt = 0;
  const incomplete = new Set<number>();
  const ends = new Map<number, TranscriptBlock>();
  const byTurn = new Map<
    number,
    TurnChanges & { inspected: number; links: number }
  >();
  for (const block of blocks) {
    if (block.kind === "user_message") turn = prompts[prompt++].turn;
    if (!turn) continue;
    ends.set(turn, block);
    if (block.kind !== "work_log") continue;
    for (const step of block.steps) {
      if (
        step.kind !== "tool" ||
        step.status !== "done" ||
        step.output === undefined ||
        step.isError ||
        step.exitCode ||
        failed.has(step.callId)
      )
        continue;
      if (
        !isEditTool(step.name) &&
        !(step.toolKind === "command" && isShellPatch(step))
      )
        continue;
      const owner = resolveOwner(callTurns.get(step.callId), turn);
      if (!owner) {
        incomplete.add(turn);
        continue;
      }
      if (owner === last && !settled && !terminal.has(owner)) continue;
      let changes = byTurn.get(owner);
      if (!changes) {
        changes = { files: new Map(), partial: false, inspected: 0, links: 0 };
        byTurn.set(owner, changes);
      }
      if (changes.inspected >= MAX_EDITS) {
        changes.partial = true;
        continue;
      }
      const evidence = cached(step, cache);
      if (!evidence.links.length && !evidence.partial) continue;
      changes.inspected++;
      changes.partial ||= evidence.partial;
      for (const link of evidence.links) {
        const previous = changes.files.get(link.path);
        if (
          changes.links >= MAX_EDITS ||
          (!previous && changes.files.size >= MAX_DIFF_FILES)
        ) {
          changes.partial = true;
          break;
        }
        if (previous) previous.push(link);
        else changes.files.set(link.path, [link]);
        changes.links++;
      }
    }
  }
  for (const [owner, changes] of byTurn) {
    if (incomplete.has(owner)) changes.partial = true;
    const end = ends.get(owner);
    if (end && changes.files.size) footers.set(end, changes);
  }
  return footers;
}
