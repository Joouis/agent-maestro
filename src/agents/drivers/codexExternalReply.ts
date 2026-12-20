import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";

import type { ExternalReplyState } from "../driver";
import { readQuestions } from "../interactionSignals";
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

async function recentLines(file: string) {
  const { fh, size } = await openSafeRegularFile(file, Number.MAX_SAFE_INTEGER);
  try {
    const count = Math.min(size, 512 * 1024);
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

/** Recheck the open question on disk right before dispatch. Never resume the owner's thread. */
export async function pendingCodexQuestion(file: string, callId: string) {
  try {
    const finished = new Set<string>();
    for (const line of await recentLines(file)) {
      if (!line.trim()) {
        continue;
      }
      const record = JSON.parse(line);
      const ev = record?.payload;
      if (
        record?.type === "response_item" &&
        ev?.type === "function_call_output" &&
        ev.call_id === callId &&
        ev.output?.trim() !== '{"accepted":true}'
      ) {
        return;
      }
      if (record?.type !== "event_msg") {
        continue;
      }
      if (ev?.type === "task_complete" || ev?.type === "turn_aborted") {
        if (typeof ev.turn_id !== "string" || !ev.turn_id) {
          return;
        }
        finished.add(ev.turn_id);
        continue;
      }
      if (ev?.type === "task_started" || ev?.type === "user_message") {
        return;
      }
      if (ev?.type !== "item_completed") {
        continue;
      }
      const item = ev.item;
      if (item?.type === "UserMessage") {
        return;
      }
      if (item?.type !== "AgentMessage" || !item.questions?.length) {
        continue;
      }
      if (
        finished.has(ev.turn_id) ||
        item.id !== callId ||
        item.delivery !== "async" ||
        typeof ev.turn_id !== "string" ||
        !ev.turn_id
      ) {
        return;
      }
      const questions = readQuestions(
        "codex",
        "request_user_input_async",
        item,
      );
      return questions ? { turnId: ev.turn_id, questions } : undefined;
    }
  } catch {
    return;
  }
  return;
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
        blockedReason:
          "Codex hasn't reported this turn as finished. Podium will check again automatically.",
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
