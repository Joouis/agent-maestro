import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";

import type { ExternalReplyState } from "../driver";
import { type RecordedQuestion, readQuestions } from "../interactionSignals";
import {
  AgentControlError,
  type ReplyLookup,
  type ReplyStatus,
} from "../types";
import {
  type CodexAppServerClient,
  CodexRpcError,
  JSON_RPC_ERROR_TIMEOUT,
  JSON_RPC_ERROR_TRANSPORT_CLOSED,
} from "./codexAppServerClient";
import { assertSafeDescendantDir, openSafeRegularFile } from "./pathSafety";

const execute = promisify(execFile);
const limits = { timeout: 2000, maxBuffer: 4096 };

export function isInteractiveCodexCommand(args: string): boolean {
  // ps flattens argv. Keep ambiguous server invocations off the interactive path.
  if (
    /(?:^|\s)(?:app-server|exec-server|mcp-server|remote-control)(?:\s|$)/.test(
      args,
    )
  ) {
    return false;
  }
  const [exe, ...words] = args.trim().split(/\s+/);
  // A path or an option value can contain spaces. After an option, a later
  // batch command cannot reliably be distinguished from part of a prompt.
  const plainPrompt =
    path.basename(exe) === "codex" && !words[0]?.startsWith("-");
  const valueOption =
    /^(?:--config|-c|--model|-m|--profile|-p|--cd|-C|--sandbox|-s|--ask-for-approval|-a|--enable|--disable|--image|-i|--add-dir|--local-provider|--remote|--remote-auth-token-env)$/;
  for (let i = 0; i < words.length; i++) {
    if (valueOption.test(words[i])) {
      i++;
    } else if (["exec", "e", "review"].includes(words[i])) {
      return false;
    } else if (plainPrompt) {
      return true;
    }
  }
  return true;
}

export function isDesktopCodexWriter(exe: string, parent: string): boolean {
  const bundle = exe.match(
    /^(.*\/(?:ChatGPT|Codex)\.app\/Contents\/)Resources\//,
  )?.[1];
  if (!bundle || !parent.startsWith(bundle)) {
    return false;
  }
  return /^(?:MacOS\/(?:ChatGPT|Codex)|Frameworks\/.+\/Contents\/MacOS\/Codex[^/]*)$/.test(
    parent.slice(bundle.length),
  );
}

const RECENT_LINES_BYTES = 512 * 1024;
const QUESTION_SCAN_CHUNK_BYTES = 512 * 1024;
const QUESTION_SCAN_MAX_BYTES = 8 * 1024 * 1024;

async function recentLines(file: string) {
  const { fh, size } = await openSafeRegularFile(file, Number.MAX_SAFE_INTEGER);
  try {
    const count = Math.min(size, RECENT_LINES_BYTES);
    const buf = Buffer.alloc(count);
    if (
      !count ||
      (await fh.read(buf, 0, count, size - count)).bytesRead !== count
    ) {
      return [];
    }
    const lines = buf.toString("utf8").split("\n");
    if (size > count) {
      lines.shift();
    }
    return lines.reverse();
  } finally {
    await fh.close();
  }
}

/** Yield complete lines newest-first in bounded chunks up to `maxBytes` from EOF. */
async function* reverseLines(
  file: string,
  maxBytes: number = QUESTION_SCAN_MAX_BYTES,
  chunkBytes: number = QUESTION_SCAN_CHUNK_BYTES,
): AsyncGenerator<string> {
  const { fh, size } = await openSafeRegularFile(file, Number.MAX_SAFE_INTEGER);
  try {
    if (!size) {
      return;
    }
    const scanFloor = Math.max(0, size - maxBytes);
    let chunkEnd = size;
    let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    while (chunkEnd > scanFloor) {
      const chunkStart = Math.max(scanFloor, chunkEnd - chunkBytes);
      const chunkLen = chunkEnd - chunkStart;
      const chunkBuf = Buffer.allocUnsafe(chunkLen);
      const { bytesRead } = await fh.read(chunkBuf, 0, chunkLen, chunkStart);
      if (bytesRead !== chunkLen) {
        return;
      }
      const combined = carry.length
        ? Buffer.concat([chunkBuf, carry])
        : chunkBuf;
      let completeStart = 0;
      if (chunkStart > 0) {
        const firstNl = combined.indexOf(0x0a);
        if (firstNl >= 0) {
          carry = Buffer.from(combined.subarray(0, firstNl));
          completeStart = firstNl + 1;
        } else {
          carry = Buffer.from(combined);
          completeStart = combined.length;
        }
      } else {
        carry = Buffer.alloc(0);
      }
      if (completeStart < combined.length) {
        const lines = combined
          .subarray(completeStart)
          .toString("utf8")
          .split("\n");
        for (let i = lines.length - 1; i >= 0; i--) {
          yield lines[i];
        }
      }
      chunkEnd = chunkStart;
    }
  } finally {
    await fh.close();
  }
}

export interface PendingCodexQuestionPrompt {
  callId: string;
  turnId: string;
  questions: RecordedQuestion[];
}

export interface PendingCodexQuestions {
  turnId: string;
  finished: boolean;
  prompts: PendingCodexQuestionPrompt[];
}

/**
 * Recheck all unanswered async questions in the latest turn on disk right before dispatch.
 * Stops at the most recent user message or turn boundary. When `allowFinished` is true,
 * questions asked in a completed trailing turn remain eligible for a `turn/start` reply.
 */
export async function pendingCodexQuestions(
  file: string,
  options?: { allowFinished?: boolean },
): Promise<PendingCodexQuestions | undefined> {
  try {
    const allowFinished = options?.allowFinished ?? false;
    const completed = new Set<string>();
    const aborted = new Set<string>();
    const rejected = new Set<string>();
    const reversed: PendingCodexQuestionPrompt[] = [];
    let turnId: string | undefined;
    // Scan backward in bounded chunks up to QUESTION_SCAN_MAX_BYTES until the
    // trailing turn boundary so large tool outputs between async question calls
    // in the same turn don't drop earlier prompts from the verified set.
    for await (const line of reverseLines(file)) {
      if (!line.trim()) {
        continue;
      }
      if (
        !/"(?:message|function_call_output|task_complete|turn_aborted|task_started|user_message|UserMessage|questions)"/.test(
          line,
        )
      ) {
        continue;
      }
      const record = JSON.parse(line);
      const ev = record?.payload;
      if (record?.type === "response_item") {
        if (ev?.type === "message" && ev.role === "user") {
          break;
        }
        if (
          ev?.type === "function_call_output" &&
          typeof ev.call_id === "string"
        ) {
          const accepted =
            typeof ev.output === "string" &&
            ev.output.trim() === '{"accepted":true}';
          if (!accepted) {
            rejected.add(ev.call_id);
          }
        }
        continue;
      }
      if (record?.type !== "event_msg") {
        continue;
      }
      if (ev?.type === "task_complete" || ev?.type === "turn_aborted") {
        if (
          typeof ev.turn_id !== "string" ||
          !ev.turn_id ||
          ev.turn_id !== ev.turn_id.trim()
        ) {
          return;
        }
        if (ev.type === "turn_aborted" || ev.error) {
          aborted.add(ev.turn_id);
        } else {
          completed.add(ev.turn_id);
        }
        continue;
      }
      if (ev?.type === "task_started" || ev?.type === "user_message") {
        break;
      }
      if (ev?.type !== "item_completed") {
        continue;
      }
      const item = ev.item;
      if (item?.type === "UserMessage") {
        break;
      }
      if (item?.type !== "AgentMessage" || !item.questions?.length) {
        continue;
      }
      if (
        item.delivery !== "async" ||
        typeof item.id !== "string" ||
        !item.id ||
        typeof ev.turn_id !== "string" ||
        !ev.turn_id
      ) {
        continue;
      }
      if (rejected.has(item.id)) {
        continue;
      }
      if (aborted.has(ev.turn_id)) {
        return;
      }
      if (completed.has(ev.turn_id) && !allowFinished) {
        return;
      }
      if (turnId && ev.turn_id !== turnId) {
        break;
      }
      const questions = readQuestions(
        "codex",
        "request_user_input_async",
        item,
      );
      if (!questions) {
        continue;
      }
      turnId = ev.turn_id;
      reversed.push({ callId: item.id, turnId: ev.turn_id, questions });
    }
    if (!turnId || !reversed.length || aborted.has(turnId)) {
      return;
    }
    return {
      turnId,
      finished: completed.has(turnId),
      prompts: reversed.reverse(),
    };
  } catch {
    return;
  }
}

/** Lines are newest first. A delayed task_complete can belong to a different turn. */
function latestCompletion(
  lines: string[],
): { id: string; index: number } | "unfinished" | undefined {
  const completions = new Map<string, number>();
  const aborted = new Set<string>();
  for (const [index, line] of lines.entries()) {
    if (!/"(?:task_started|task_complete|turn_aborted)"/.test(line)) {
      continue;
    }
    const record = JSON.parse(line);
    if (record?.type !== "event_msg") {
      continue;
    }
    const event = record.payload;
    const id = event?.turn_id;
    if (event?.type === "turn_aborted") {
      if (typeof id !== "string" || !id || id !== id.trim()) {
        return;
      }
      aborted.add(id);
      continue;
    }
    if (event?.type === "task_started" || event?.type === "task_complete") {
      if (typeof id !== "string" || !id || id !== id.trim()) {
        return;
      }
      if (event.type === "task_started") {
        if (aborted.has(id)) {
          return;
        }
        const end = completions.get(id);
        if (end !== undefined) {
          return { id, index: end };
        }
        // A partial record could be the missing completion.
        for (let i = 0; i < index; i++) {
          if (lines[i].trim()) {
            JSON.parse(lines[i]);
          }
        }
        return "unfinished";
      }
      if (!completions.has(id)) {
        completions.set(id, index);
      }
    }
  }
  // A long turn may have started before the bounded tail.
  if (completions.size === 1) {
    const [[id, index]] = completions;
    if (aborted.has(id)) {
      return;
    }
    return { id, index };
  }
  return;
}

/** Require an explicit terminal signal even if an old running turn has aged out of display status. */
export async function probeRolloutCompletion(
  file: string,
): Promise<ExternalReplyState> {
  try {
    const lines = await recentLines(file);
    const end = latestCompletion(lines);
    if (end === "unfinished") {
      return {
        blockedReason: "Codex may still be working.",
        showLastUpdate: true,
      };
    }
    if (!end) {
      return;
    }
    // Check the whole suffix after the matching completion, including activity
    // that an out-of-order completion from an older turn could otherwise hide.
    const metadata = new Set<string>();
    for (let i = end.index - 1; i >= 0; i--) {
      if (!lines[i].trim()) {
        continue;
      }
      const record = JSON.parse(lines[i]);
      if (record?.type === "turn_context") {
        return;
      }
      if (record?.type === "response_item") {
        const item = record.payload;
        const id = item?.call_id;
        // Desktop appends paired untrusted_input records for UI state after a turn.
        // Only recognize complete pairs in this suffix. Never read their contents.
        if (
          item?.type === "function_call" &&
          item.name === "untrusted_input" &&
          typeof id === "string" &&
          id.trim() &&
          !metadata.has(id)
        ) {
          metadata.add(id);
          continue;
        }
        if (item?.type === "function_call_output" && metadata.delete(id)) {
          continue;
        }
        return;
      }
      if (record?.type !== "event_msg") {
        continue;
      }
      const event = record.payload;
      if (event?.type === "item_completed") {
        // Desktop shutdown can finish logging old commands. Only a different,
        // explicit turn ID is eligible, subject to the native latest-turn check.
        const id = event.turn_id;
        if (
          event.item?.type !== "CommandExecution" ||
          !["completed", "failed"].includes(event.item.status) ||
          typeof id !== "string" ||
          !id ||
          id !== id.trim() ||
          id === end.id
        ) {
          return;
        }
      }
      if (
        event?.type === "user_message" ||
        event?.type === "agent_message" ||
        event?.type === "item_started" ||
        (event?.type === "thread_goal_updated" &&
          event.origin !== "automatic" &&
          event.goal?.status === "active")
      ) {
        return;
      }
    }
    return metadata.size ? undefined : end.id;
  } catch {
    return;
  }
}

export type CodexWriterProbeResult =
  | { status: "locked"; writer?: string }
  | { status: "unlocked" }
  | { status: "unknown" };

export interface CodexWriterProbeDeps {
  platform?: NodeJS.Platform;
  getuid?: () => number | undefined;
  /** PID of an idle Podium-managed child currently owned by this driver (excluded during pre-teardown check). */
  ignorePid?: number;
  execute?: (
    file: string,
    args: readonly string[],
    options: { timeout: number; maxBuffer: number },
  ) => Promise<{ stdout: string; stderr: string }>;
}

/**
 * Fail-closed external writer probe for destructive Codex session deletion on macOS.
 * Only confirmed absence of the lock file/directory (`ENOENT`) or confirmed absence of
 * any open `codex` writer (`lsof` exit 1 with empty stdout/stderr, or empty stdout) returns
 * `"unlocked"`. All other filesystem, `lsof`, or `ps` errors and unrecognized `lsof` output
 * return `"unknown"`.
 */
export async function probeCodexWriterForDelete(
  home: string,
  id: string,
  deps?: CodexWriterProbeDeps,
): Promise<CodexWriterProbeResult> {
  const platform = deps?.platform ?? process.platform;
  if (platform !== "darwin") {
    return { status: "unlocked" };
  }
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) {
    return { status: "unlocked" };
  }
  const execFn = deps?.execute ?? execute;
  const uid = deps?.getuid ? deps.getuid() : process.getuid?.();
  const ignorePidStr =
    deps?.ignorePid !== undefined ? String(deps.ignorePid) : undefined;

  let root: string;
  try {
    root = await realpath(home);
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT"
      ? { status: "unlocked" }
      : { status: "unknown" };
  }

  const dir = path.join(root, "thread-writer-locks");
  try {
    await assertSafeDescendantDir(root, dir, platform);
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT"
      ? { status: "unlocked" }
      : { status: "unknown" };
  }

  const lock = path.join(dir, id + ".lock");
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(lock);
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT"
      ? { status: "unlocked" }
      : { status: "unknown" };
  }
  if (!st.isFile() || (uid !== undefined && st.uid !== uid)) {
    return { status: "unknown" };
  }

  let lsofStdout = "";
  try {
    const res = await execFn("/usr/sbin/lsof", ["-nP", "-Fpcfa", lock], limits);
    lsofStdout = res.stdout;
  } catch (error) {
    const err = error as {
      code?: unknown;
      stdout?: unknown;
      stderr?: unknown;
      killed?: boolean;
      signal?: unknown;
    };
    const stdoutStr = typeof err.stdout === "string" ? err.stdout.trim() : "";
    const stderrStr = typeof err.stderr === "string" ? err.stderr.trim() : "";
    // On macOS, `lsof <file>` exits 1 with empty stdout/stderr when no process holds the file open.
    if (
      err.code === 1 &&
      !err.killed &&
      !err.signal &&
      !stdoutStr &&
      !stderrStr
    ) {
      return { status: "unlocked" };
    }
    return { status: "unknown" };
  }

  if (!lsofStdout.trim()) {
    return { status: "unlocked" };
  }

  // Strictly parse `-Fpcfa` field records (`p<pid>`, `c<cmd>`, `f<fd>`, `a<access>`).
  // Track access mode per descriptor so a PID with both `f7/aw` and `f8/ar` cannot
  // have its write descriptor masked by a later read descriptor. Any unrecognized
  // line or descriptor without a valid access mode fails closed as `"unknown"`.
  const holders: Array<{
    pid: string;
    command?: string;
    descriptors: Array<{ fd: string; access?: string }>;
  }> = [];
  let current:
    | {
        pid: string;
        command?: string;
        descriptors: Array<{ fd: string; access?: string }>;
      }
    | undefined;
  let currentFd: { fd: string; access?: string } | undefined;
  for (const rawLine of lsofStdout.split(/\r?\n/)) {
    if (!rawLine) {
      continue;
    }
    const tag = rawLine[0];
    const value = rawLine.slice(1);
    if (tag === "p" && /^[0-9]+$/.test(value)) {
      current = { pid: value, descriptors: [] };
      currentFd = undefined;
      holders.push(current);
    } else if (tag === "c" && current) {
      current.command = value;
    } else if (tag === "f" && current) {
      currentFd = { fd: value };
      current.descriptors.push(currentFd);
    } else if (tag === "a" && current && currentFd) {
      currentFd.access = value;
    } else {
      return { status: "unknown" };
    }
  }
  if (holders.length === 0) {
    return { status: "unknown" };
  }

  const externalHolders = holders.filter((h) => h.pid !== ignorePidStr);
  if (externalHolders.length === 0) {
    return { status: "unlocked" };
  }
  // Every external holder must have at least one descriptor and every descriptor
  // must declare a recognized access mode (`w`/`u` = writer, `r`/` ` = read-only).
  const writeHolders: Array<{ pid: string; command?: string }> = [];
  for (const holder of externalHolders) {
    if (holder.descriptors.length === 0) {
      return { status: "unknown" };
    }
    let hasWriteDescriptor = false;
    for (const desc of holder.descriptors) {
      if (!desc.access) {
        return { status: "unknown" };
      }
      if (desc.access === "w" || desc.access === "u") {
        hasWriteDescriptor = true;
      } else if (desc.access !== "r" && desc.access !== " ") {
        return { status: "unknown" };
      }
    }
    if (hasWriteDescriptor) {
      writeHolders.push(holder);
    }
  }
  if (writeHolders.length === 0) {
    return { status: "unlocked" };
  }
  if (writeHolders.length !== 1 || writeHolders[0].command !== "codex") {
    return { status: "unknown" };
  }

  const pid = writeHolders[0].pid;
  try {
    const ps = await execFn(
      "/bin/ps",
      ["-p", pid, "-o", "ppid=,comm="],
      limits,
    );
    const [, parentPid, exe] = ps.stdout.trim().match(/^(\d+)\s+(.+)$/) ?? [];
    if (!exe || path.basename(exe) !== "codex") {
      return { status: "unknown" };
    }
    // For npm/wrapper-launched Codex on macOS, Podium's spawned child (`ignorePid`)
    // is the launcher whose direct child is the native `codex` binary holding `.lock`.
    if (ignorePidStr !== undefined && parentPid === ignorePidStr) {
      return { status: "unlocked" };
    }
    return { status: "locked" };
  } catch {
    return { status: "unknown" };
  }
}

/** Only inspect the selected thread's native writer file. A stale file is not a live owner. */
export async function codexWriter(
  home: string,
  id: string,
): Promise<string | undefined> {
  if (
    process.platform !== "darwin" ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)
  ) {
    return;
  }
  try {
    const root = await realpath(home);
    const dir = path.join(root, "thread-writer-locks");
    await assertSafeDescendantDir(root, dir);
    const lock = path.join(dir, id + ".lock");
    const st = await lstat(lock);
    if (!st.isFile() || st.uid !== process.getuid?.()) {
      return;
    }
    const { stdout } = await execute(
      "/usr/sbin/lsof",
      ["-nP", "-Fpcfa", lock],
      limits,
    );
    const writers = [...stdout.matchAll(/^p([0-9]+)$/gm)];
    if (
      writers.length !== 1 ||
      !/^ccodex$/m.test(stdout) ||
      !/^a[wu]$/m.test(stdout)
    ) {
      return;
    }
    const pid = writers[0][1];
    const ps = await execute(
      "/bin/ps",
      ["-p", pid, "-o", "ppid=,comm="],
      limits,
    );
    const [, parentPid, exe] = ps.stdout.trim().match(/^(\d+)\s+(.+)$/) ?? [];
    if (!exe || path.basename(exe) !== "codex") {
      return;
    }
    if (
      exe.includes("/ChatGPT.app/Contents/Resources/codex-cli/") ||
      exe.includes("/Codex.app/Contents/Resources/")
    ) {
      const parent = await execute(
        "/bin/ps",
        ["-p", parentPid, "-o", "comm="],
        limits,
      );
      return isDesktopCodexWriter(exe, parent.stdout.trim())
        ? "desktop:" + pid
        : undefined;
    }
    const tty = await execute("/bin/ps", ["-p", pid, "-o", "tty="], limits);
    if (/^tty/.test(tty.stdout.trim())) {
      const invocation = await execute("/bin/ps", ["-p", pid, "-o", "args="], {
        ...limits,
        maxBuffer: 65536,
      });
      if (isInteractiveCodexCommand(invocation.stdout)) {
        return "cli:" + pid;
      }
    }
  } catch {
    /* unsupported environment or lock disappeared */
  }
  return;
}

export async function completedThreadState(
  client: CodexAppServerClient,
  threadId: string,
  writer: string,
  completedId: string,
  questionId?: string,
): Promise<ExternalReplyState> {
  const turns = await client.request<{
    data: { id: string; status: string }[];
  }>("thread/turns/list", { threadId, limit: 1, sortDirection: "desc" });
  const turn = turns?.data?.[0];
  if (!questionId && turn?.id === completedId && turn.status === "inProgress") {
    return {
      blockedReason:
        "Codex is still working. Wait for the current turn to finish.",
    };
  }
  // A separate app server reports an externally running Desktop turn as interrupted.
  // Accept that snapshot only with an independently verified writer, turn and open question.
  if (
    !turn?.id ||
    turn.id !== completedId ||
    (questionId
      ? !writer.startsWith("desktop:") ||
        !["interrupted", "inProgress"].includes(turn.status)
      : turn.status !== "completed" && turn.status !== "failed")
  ) {
    return;
  }
  const queue = await client.request<{
    data: unknown[];
    nextCursor?: string | null;
  }>("thread/queue/list", { threadId, limit: 1 });
  if (!Array.isArray(queue?.data)) {
    return;
  }
  if (queue.data.length || queue.nextCursor) {
    return {
      blockedReason:
        "Codex has a queued message. Wait for it to appear before sending another.",
    };
  }
  return JSON.stringify(
    questionId ? [writer, turn.id, questionId] : [writer, turn.id],
  );
}

// A native edit preserves the client ID. Only an intact single text part can
// confirm delivery, even when a richer message renders as the same words.
export function matchesCodexReply(parts: unknown, text: string): boolean {
  return (
    Array.isArray(parts) &&
    parts.length === 1 &&
    parts[0]?.type === "text" &&
    parts[0].text === text
  );
}

export async function lookupCodexReply(
  client: CodexAppServerClient,
  threadId: string,
  { clientRequestId, text }: ReplyLookup,
): Promise<ReplyStatus> {
  const queue = await client.request<{
    data: { clientUserMessageId: string; input: unknown }[];
  }>("thread/queue/list", { threadId, limit: 10 });
  const queued = queue.data.find(
    (item) => item.clientUserMessageId === clientRequestId,
  );
  if (queued) {
    return matchesCodexReply(queued.input, text) ? "queued" : "edited";
  }

  const turns = await client.request<{
    data: { items: { type: string; clientId?: string; content?: unknown }[] }[];
  }>("thread/turns/list", {
    threadId,
    limit: 5,
    sortDirection: "desc",
    itemsView: "full",
  });
  for (const turn of turns.data) {
    const found = turn.items?.find(
      (item) =>
        item.type === "userMessage" && item.clientId === clientRequestId,
    );
    if (found) {
      return matchesCodexReply(found.content, text) ? "delivered" : "edited";
    }
  }
  return "unknown";
}

export async function submitCodexReply(
  client: CodexAppServerClient,
  threadId: string,
  text: string,
  clientUserMessageId: string,
): Promise<string> {
  try {
    const result = await client.request<{ queuedSubmission: { id: string } }>(
      "thread/queue/add",
      {
        threadId,
        clientUserMessageId,
        input: [{ type: "text", text, text_elements: [] }],
      },
    );
    const id = result?.queuedSubmission?.id;
    if (typeof id === "string" && id.length) {
      return id;
    }
  } catch (err) {
    if (
      err instanceof CodexRpcError &&
      ![JSON_RPC_ERROR_TIMEOUT, JSON_RPC_ERROR_TRANSPORT_CLOSED].includes(
        err.code,
      )
    ) {
      throw new AgentControlError(
        "unsupported",
        "Codex rejected the external reply",
      );
    }
  }
  throw new AgentControlError(
    "delivery_unconfirmed",
    "Codex did not confirm the queued reply.",
  );
}
