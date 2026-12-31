import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";

import { logger } from "../../utils/logger";
import { mimeForVscodeLm } from "./imageMime";
import {
  ModelInputPart,
  ThinkingPart,
  createModelMessage,
  isThinkingPart,
} from "./languageModelThinking";

export type ToolHistoryContent =
  vscode.LanguageModelTextPart | vscode.LanguageModelDataPart;
export type ToolHistoryPart =
  | { kind: "content"; parts: ToolHistoryContent[] }
  | { kind: "reasoning"; part: ThinkingPart }
  | {
      kind: "call";
      id?: unknown;
      name: string;
      toolType: string;
      input: object;
      value: unknown;
      allowMissingId?: boolean;
    }
  | {
      kind: "result";
      id?: unknown;
      name?: string;
      toolType?: string;
      parts: ToolHistoryContent[];
      value: unknown;
      allowMissingId?: boolean;
      isError?: boolean;
    };

export interface ToolHistoryMessage {
  role: "assistant" | "user";
  parts: ToolHistoryPart[];
  /** Instructions and independent request sections cannot share a call turn. */
  boundary?: boolean;
  /** Responses can split one assistant tool turn across multiple output items. */
  continuesAssistantTurn?: boolean;
}

export interface ToolHistoryDiagnostics {
  retainedPairs: number;
  missingResults: number;
  orphanedResults: number;
  duplicateCalls: number;
  duplicateResults: number;
  conflictGroups: number;
  remappedIds: number;
}

type Call = Extract<ToolHistoryPart, { kind: "call" }>;
type Result = Extract<ToolHistoryPart, { kind: "result" }>;
type Occurrence<T extends ToolHistoryPart = ToolHistoryPart> = {
  index: number;
  part: T;
};
type Group = {
  calls: Occurrence<Call>[];
  results: Occurrence<Result>[];
  conflict: boolean;
};
type Decision =
  | { kind: "call"; id: string; turn: number; call: Call }
  | {
      kind: "result";
      id: string;
      turn: number;
      toolType: string;
      result: Result;
    }
  | { kind: "context"; parts: ToolHistoryContent[] }
  | { kind: "drop" };

const validId = (id: unknown): id is string =>
  typeof id === "string" && id.length > 0;
const bounded = (value: unknown): string =>
  JSON.stringify(value)?.slice(0, 100) ?? "unknown";
const sameResult = (a: Result, b: Result): boolean =>
  a.name === b.name &&
  a.toolType === b.toolType &&
  isDeepStrictEqual(a.value, b.value);
const isReasoningOnlyAssistantMessage = (
  message: ToolHistoryMessage,
): boolean =>
  message.role === "assistant" &&
  message.parts.length > 0 &&
  message.parts.every((part) => part.kind === "reasoning");

// Copilot sends tool-result images unresized: VS Code's `_chat.resizeImage`
// returns a bare Uint8Array that Copilot's image service rejects, so it falls
// back to the original bytes, and `/chat/completions` rejects those above about
// 1.1 MiB. Gemini on that path also ignores tool-result images of any size.
// User images go through a resize that works, and Copilot's own `/responses`
// path already moves tool-result images into a user message, so all
// tool-result media is promoted the same way.
const hasMedia = (part: unknown): part is vscode.LanguageModelToolResultPart =>
  part instanceof vscode.LanguageModelToolResultPart &&
  part.content.some((item) => item instanceof vscode.LanguageModelDataPart);

/** Analyze a complete request snapshot; no decisions depend on another request. */
export function normalizeToolHistory(messages: readonly ToolHistoryMessage[]): {
  decisions: Map<number, Decision>;
  diagnostics: ToolHistoryDiagnostics;
} {
  const decisions = new Map<number, Decision>();
  const diagnostics: ToolHistoryDiagnostics = {
    retainedPairs: 0,
    missingResults: 0,
    orphanedResults: 0,
    duplicateCalls: 0,
    duplicateResults: 0,
    conflictGroups: 0,
    remappedIds: 0,
  };
  const reservedIds = new Set<string>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (
        (part.kind === "call" || part.kind === "result") &&
        validId(part.id)
      ) {
        reservedIds.add(part.id);
      }
    }
  }
  const usedIds = new Set<string>();
  let turn = 0;
  let calls: Occurrence<Call>[] = [];
  let results: Occurrence<Result>[] = [];
  let phase: "calls" | "results" | undefined;

  const resultContext = (entry: Occurrence<Result>, conflict = false) => {
    const { part } = entry;
    decisions.set(entry.index, {
      kind: "context",
      parts: [
        new vscode.LanguageModelTextPart(
          conflict
            ? "[Conflicting tool history: result for " +
                bounded(part.name) +
                " (call " +
                bounded(part.id) +
                "); pairing is uncertain.]"
            : "[Tool result without a matching tool call: " +
                bounded(part.id) +
                "; tool " +
                bounded(part.name) +
                "]",
        ),
        ...(part.isError
          ? [new vscode.LanguageModelTextPart("[Tool reported an error]")]
          : []),
        ...part.parts,
      ],
    });
  };

  const finalizeTurn = () => {
    if (!calls.length && !results.length) {
      phase = undefined;
      return;
    }
    const groups: Group[] = [];
    for (const entry of calls) {
      const call = entry.part;
      let group = validId(call.id)
        ? groups.find(
            (g) =>
              g.calls[0].part.id === call.id &&
              g.calls[0].part.toolType === call.toolType,
          )
        : undefined;
      if (!group) {
        group = {
          calls: [],
          results: [],
          conflict:
            !call.name ||
            (!validId(call.id) &&
              !(call.id === undefined && call.allowMissingId)),
        };
        groups.push(group);
      } else if (
        group.calls[0].part.name !== call.name ||
        !isDeepStrictEqual(group.calls[0].part.value, call.value)
      ) {
        group.conflict = true;
      }
      group.calls.push(entry);
    }

    const orphans: Occurrence<Result>[] = [];
    // Explicit results reserve their calls before positional results consume FIFO slots.
    for (const entry of results.filter((r) => r.part.id !== undefined)) {
      const result = entry.part;
      const matches = validId(result.id)
        ? groups.filter(
            (g) =>
              g.calls[0].part.id === result.id &&
              (result.toolType === undefined ||
                g.calls[0].part.toolType === result.toolType),
          )
        : [];
      if (!matches.length) {
        orphans.push(entry);
        continue;
      }
      if (matches.length > 1) {
        matches.forEach((g) => {
          g.conflict = true;
        });
      }
      const group = matches[0];
      if (
        result.name !== undefined &&
        result.name !== group.calls[0].part.name
      ) {
        group.conflict = true;
      }
      group.results.push(entry);
    }
    for (const entry of results.filter((r) => r.part.id === undefined)) {
      const group =
        entry.part.allowMissingId && entry.part.name
          ? groups.find(
              (g) =>
                !g.conflict &&
                !g.results.length &&
                g.calls[0].part.name === entry.part.name &&
                (entry.part.toolType === undefined ||
                  g.calls[0].part.toolType === entry.part.toolType),
            )
          : undefined;
      if (group) {
        group.results.push(entry);
      } else {
        orphans.push(entry);
      }
    }

    const missing: Occurrence<Call>[] = [];
    for (const [groupIndex, group] of groups.entries()) {
      group.results.sort((a, b) => a.index - b.index);
      const firstCall = group.calls[0];
      const firstResult = group.results[0];
      if (
        firstResult &&
        group.results.some(
          (r) => !isDeepStrictEqual(r.part.value, firstResult.part.value),
        )
      ) {
        group.conflict = true;
      }
      group.calls.forEach((c) => decisions.set(c.index, { kind: "drop" }));
      if (group.conflict) {
        diagnostics.conflictGroups++;
        for (const entry of group.calls) {
          decisions.set(entry.index, {
            kind: "context",
            parts: [
              new vscode.LanguageModelTextPart(
                "[Conflicting tool history: " +
                  bounded(entry.part.name) +
                  " (" +
                  bounded(entry.part.toolType) +
                  ", call " +
                  bounded(entry.part.id) +
                  "); pairing is uncertain. Arguments omitted.]",
              ),
            ],
          });
        }
        group.results.forEach((r) => resultContext(r, true));
        continue;
      }
      diagnostics.duplicateCalls += group.calls.length - 1;
      if (!firstResult) {
        missing.push(firstCall);
        diagnostics.missingResults++;
        continue;
      }
      let upstreamId = validId(firstCall.part.id) ? firstCall.part.id : "";
      if (!upstreamId || usedIds.has(upstreamId)) {
        const prefix = "am_history_" + turn + "_" + groupIndex;
        upstreamId = prefix;
        let suffix = 0;
        while (reservedIds.has(upstreamId) || usedIds.has(upstreamId)) {
          upstreamId = prefix + "_" + ++suffix;
        }
        diagnostics.remappedIds++;
      }
      usedIds.add(upstreamId);
      decisions.set(firstCall.index, {
        kind: "call",
        id: upstreamId,
        turn,
        call: firstCall.part,
      });
      decisions.set(firstResult.index, {
        kind: "result",
        id: upstreamId,
        turn,
        toolType: firstCall.part.toolType,
        result: firstResult.part,
      });
      group.results
        .slice(1)
        .forEach((r) => decisions.set(r.index, { kind: "drop" }));
      diagnostics.duplicateResults += group.results.length - 1;
      diagnostics.retainedPairs++;
    }
    if (missing.length) {
      const names = new Map<string, number>();
      for (const c of missing) {
        names.set(c.part.name, (names.get(c.part.name) ?? 0) + 1);
      }
      const label = [...names]
        .slice(0, 5)
        .map(([name, count]) => bounded(name) + " (" + count + ")")
        .join(", ");
      decisions.set(missing[0].index, {
        kind: "context",
        parts: [
          new vscode.LanguageModelTextPart(
            "[Incomplete tool history: " +
              missing.length +
              " call(s) have no recorded result: " +
              label +
              (names.size > 5 ? ", ..." : "") +
              ". Execution status is unknown; verify before retrying.]",
          ),
        ],
      });
    }
    const keptOrphans: Result[] = [];
    for (const entry of orphans.sort((a, b) => a.index - b.index)) {
      if (
        validId(entry.part.id) &&
        keptOrphans.some(
          (r) => r.id === entry.part.id && sameResult(r, entry.part),
        )
      ) {
        decisions.set(entry.index, { kind: "drop" });
        diagnostics.duplicateResults++;
      } else {
        resultContext(entry);
        keptOrphans.push(entry.part);
        diagnostics.orphanedResults++;
      }
    }
    calls = [];
    results = [];
    phase = undefined;
    turn++;
  };

  let index = 0;
  for (const message of messages) {
    const hasCalls =
      message.role === "assistant" &&
      message.parts.some((p) => p.kind === "call");
    const hasResults =
      message.role === "user" && message.parts.some((p) => p.kind === "result");
    const reasoningOnly = isReasoningOnlyAssistantMessage(message);
    if (
      message.boundary ||
      (!hasCalls &&
        !hasResults &&
        !reasoningOnly &&
        !(message.continuesAssistantTurn && phase === "calls")) ||
      (hasCalls && phase === "results")
    ) {
      finalizeTurn();
    }
    if (hasCalls) {
      phase = "calls";
    }
    if (hasResults) {
      phase = "results";
    }
    for (const part of message.parts) {
      if (part.kind === "call") {
        calls.push({ index, part });
      } else if (part.kind === "result") {
        results.push({ index, part });
      }
      index++;
    }
    if (message.boundary) {
      finalizeTurn();
    }
  }
  finalizeTurn();

  const pending = new Map<string, { turn: number; toolType: string }>();
  const emittedIds = new Set<string>();
  for (let i = 0; i < index; i++) {
    const decision = decisions.get(i);
    if (decision?.kind === "call") {
      if (emittedIds.has(decision.id)) {
        throw new Error("Duplicate normalized tool call ID");
      }
      emittedIds.add(decision.id);
      pending.set(decision.id, {
        turn: decision.turn,
        toolType: decision.call.toolType,
      });
    } else if (decision?.kind === "result") {
      const call = pending.get(decision.id);
      if (call?.turn !== decision.turn || call.toolType !== decision.toolType) {
        throw new Error("Unpaired normalized tool result");
      }
      pending.delete(decision.id);
    }
  }
  if (pending.size) {
    throw new Error("Unpaired normalized tool call");
  }
  return { decisions, diagnostics };
}

/** Render a plan for the upstream request without rewriting the source history. */
export function toolHistoryToVSCode(
  messages: readonly ToolHistoryMessage[],
  adapter: string,
): vscode.LanguageModelChatMessage[] {
  const { decisions, diagnostics } = normalizeToolHistory(messages);
  const output: vscode.LanguageModelChatMessage[] = [];
  let index = 0;
  let previousHadResults = false;
  let previousHadCalls = false;
  let previousHadChatCompletionsReasoning = false;
  for (const message of messages) {
    const hasCalls =
      message.role === "assistant" &&
      message.parts.some((part) => part.kind === "call");
    const reasoningOnly = isReasoningOnlyAssistantMessage(message);
    const hasChatCompletionsReasoning =
      message.role === "assistant" &&
      message.parts.some(
        (part) =>
          part.kind === "reasoning" &&
          part.part.metadata?.vscode_thinking_origin_api === "chatCompletions",
      );
    const hasResults =
      message.role === "user" &&
      message.parts.some((part) => part.kind === "result");
    const parts: ModelInputPart[] = [];
    for (const part of message.parts) {
      const decision = decisions.get(index++);
      if (part.kind === "content") {
        parts.push(...part.parts);
      } else if (part.kind === "reasoning") {
        parts.push(part.part);
      } else if (decision?.kind === "context") {
        parts.push(...decision.parts);
      } else if (decision?.kind === "call") {
        parts.push(
          new vscode.LanguageModelToolCallPart(
            decision.id,
            decision.call.name,
            decision.call.input,
          ),
        );
      } else if (decision?.kind === "result") {
        parts.push(
          new vscode.LanguageModelToolResultPart(
            decision.id,
            decision.result.parts,
          ),
        );
      }
    }
    if (parts.length) {
      // Keep a result turn together when an orphan/conflict becomes text.
      // Otherwise that text-only message can split a surviving call/result pair.
      // Do not merge a second chatCompletions reasoning carrier onto an already
      // chatCompletions-signed assistant message: Copilot's serializer keeps
      // only one reasoning_opaque / reasoning_text pair per message.
      const canMergeAssistant =
        !(hasChatCompletionsReasoning && previousHadChatCompletionsReasoning) &&
        ((hasCalls &&
          (previousHadCalls || previousHadChatCompletionsReasoning)) ||
          (reasoningOnly && previousHadCalls));
      if (
        ((hasResults && previousHadResults) || canMergeAssistant) &&
        !message.boundary
      ) {
        const previous = output.at(-1)!;
        const content: ModelInputPart[] = previous.content;
        content.push(...parts);
        if (parts.some(isThinkingPart)) {
          output[output.length - 1] = createModelMessage(
            previous.role,
            content,
          );
        }
        previousHadResults = hasResults;
        previousHadCalls = hasCalls || reasoningOnly || previousHadCalls;
        previousHadChatCompletionsReasoning =
          hasChatCompletionsReasoning || previousHadChatCompletionsReasoning;
      } else {
        output.push(
          createModelMessage(
            message.role === "assistant"
              ? vscode.LanguageModelChatMessageRole.Assistant
              : vscode.LanguageModelChatMessageRole.User,
            parts,
          ),
        );
        previousHadResults = hasResults && !message.boundary;
        previousHadCalls = (hasCalls || reasoningOnly) && !message.boundary;
        previousHadChatCompletionsReasoning =
          hasChatCompletionsReasoning && !message.boundary;
      }
    } else {
      previousHadResults = hasResults && !message.boundary;
      previousHadCalls = (hasCalls || reasoningOnly) && !message.boundary;
      previousHadChatCompletionsReasoning =
        (hasChatCompletionsReasoning ||
          (previousHadChatCompletionsReasoning &&
            (hasCalls || reasoningOnly))) &&
        !message.boundary;
    }
  }
  const { retainedPairs: _pairs, ...recoveries } = diagnostics;
  // Copilot rejects ordinary content interleaved between parallel tool results.
  // Keep formal parts contiguous unless reasoning makes their original positions
  // significant. Responses keeps ordinary assistant text in separate messages.
  // Messages with tool-result media are grouped by the promotion pass below,
  // which needs the original order to keep promoted media in place.
  for (const message of output) {
    if (message.content.some(hasMedia)) {
      continue;
    }
    const tools = message.content.filter(
      (part) =>
        part instanceof vscode.LanguageModelToolCallPart ||
        part instanceof vscode.LanguageModelToolResultPart,
    );
    if (tools.length > 1 && !message.content.some(isThinkingPart)) {
      const context = message.content.filter(
        (part) =>
          !(part instanceof vscode.LanguageModelToolCallPart) &&
          !(part instanceof vscode.LanguageModelToolResultPart),
      );
      message.content.splice(0, message.content.length, ...tools, ...context);
    }
  }
  const safeOutput: vscode.LanguageModelChatMessage[] = [];
  for (const message of output) {
    if (!message.content.some(hasMedia)) {
      safeOutput.push(message);
      continue;
    }
    // Formal results stay first so pairing holds. Promoted groups and the
    // turn's ordinary content follow in their original order, so references
    // like "the first image" still point at the same image.
    const formal: ModelInputPart[] = [];
    const following: ModelInputPart[][] = [];
    let ordinary: ModelInputPart[] = [];
    const flushOrdinary = () => {
      if (ordinary.length) {
        following.push(ordinary);
        ordinary = [];
      }
    };
    for (const part of message.content as ModelInputPart[]) {
      if (hasMedia(part)) {
        const text = part.content.filter(
          (item): item is vscode.LanguageModelTextPart =>
            item instanceof vscode.LanguageModelTextPart,
        );
        formal.push(
          new vscode.LanguageModelToolResultPart(part.callId, [
            ...text,
            new vscode.LanguageModelTextPart(
              "[Large binary tool result is attached in the following user message.]",
            ),
          ]),
        );
        flushOrdinary();
        const promoted: ModelInputPart[] = [
          new vscode.LanguageModelTextPart(
            "[Content promoted from tool result " + part.callId + ".]",
          ),
        ];
        let bytes = 0;
        for (const item of part.content) {
          if (item instanceof vscode.LanguageModelDataPart) {
            bytes += item.data.byteLength;
            promoted.push(
              new vscode.LanguageModelDataPart(
                item.data,
                mimeForVscodeLm(Buffer.from(item.data), item.mimeType),
              ),
            );
          } else if (item instanceof vscode.LanguageModelTextPart) {
            promoted.push(item);
          }
        }
        following.push(promoted);
        logger.debug(
          `${adapter} promoted ${bytes} bytes of tool-result media to user content`,
        );
      } else if (
        part instanceof vscode.LanguageModelToolCallPart ||
        part instanceof vscode.LanguageModelToolResultPart
      ) {
        formal.push(part);
      } else {
        ordinary.push(part);
      }
    }
    flushOrdinary();
    safeOutput.push(createModelMessage(message.role, formal));
    for (const parts of following) {
      safeOutput.push(
        createModelMessage(vscode.LanguageModelChatMessageRole.User, parts),
      );
    }
  }
  if (Object.values(recoveries).some((count) => count > 0)) {
    logger.warn(
      adapter + " tool history normalization: " + JSON.stringify(diagnostics),
    );
  }
  return safeOutput;
}

/** Gemini pairs function responses positionally after Copilot translates the VS Code messages. */
export function orderGeminiToolResults(
  messages: readonly vscode.LanguageModelChatMessage[],
): vscode.LanguageModelChatMessage[] {
  const output: vscode.LanguageModelChatMessage[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    output.push(message);
    if (message.role !== vscode.LanguageModelChatMessageRole.Assistant) {
      continue;
    }
    const calls = message.content.filter(
      (part) => part instanceof vscode.LanguageModelToolCallPart,
    );
    if (calls.length === 0) {
      continue;
    }
    // Responses may emit commentary and more calls as separate assistant items
    // before receiving any results. Gemini counts calls in a single model turn.
    let replyStart = index + 1;
    while (
      messages[replyStart]?.role ===
        vscode.LanguageModelChatMessageRole.Assistant &&
      messages[replyStart].name === message.name
    ) {
      calls.push(
        ...messages[replyStart].content.filter(
          (part) => part instanceof vscode.LanguageModelToolCallPart,
        ),
      );
      replyStart++;
    }
    const skipAssistantRun = () => {
      for (let i = index + 1; i < replyStart; i++) {
        output.push(messages[i]);
      }
      index = replyStart - 1;
    };
    if (calls.length < 2) {
      skipAssistantRun();
      continue;
    }
    const first = messages[replyStart];
    if (!first) {
      skipAssistantRun();
      continue;
    }
    const results: vscode.LanguageModelToolResultPart[] = [];
    const context: ModelInputPart[] = [];
    let end = replyStart;
    for (; end < messages.length && results.length < calls.length; end++) {
      const next = messages[end];
      if (
        next.role !== vscode.LanguageModelChatMessageRole.User ||
        next.name !== first.name ||
        !next.content.some(
          (part) => part instanceof vscode.LanguageModelToolResultPart,
        )
      ) {
        break;
      }
      for (const part of next.content) {
        if (part instanceof vscode.LanguageModelToolResultPart) {
          results.push(part);
        } else {
          context.push(part);
        }
      }
    }
    // The shared history normalizer handles missing, duplicate and orphaned IDs.
    // Only reassemble a complete batch; never infer or synthesize a result.
    if (results.length !== calls.length) {
      skipAssistantRun();
      continue;
    }
    const byId = new Map(results.map((result) => [result.callId, result]));
    const ordered = calls.map((call) => {
      const result = byId.get(call.callId);
      byId.delete(call.callId);
      return result;
    });
    if (!ordered.every((part) => part !== undefined)) {
      skipAssistantRun();
      continue;
    }
    if (
      replyStart === index + 1 &&
      end === replyStart + 1 &&
      ordered.every((part, i) => part === results[i])
    ) {
      continue;
    }
    if (replyStart > index + 1) {
      const assistant = createModelMessage(
        message.role,
        messages.slice(index, replyStart).flatMap((item) => item.content),
      );
      assistant.name = message.name;
      output[output.length - 1] = assistant;
    }
    const reply = createModelMessage(first.role, [...ordered, ...context]);
    reply.name = first.name;
    output.push(reply);
    index = end - 1;
  }
  return output;
}
