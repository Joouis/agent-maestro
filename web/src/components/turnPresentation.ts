import { codexVisibleProse } from "../../../src/agents/codexVisualization";
import {
  type AgentId,
  type PendingInteraction,
  type SessionTask,
  type SessionTaskSnapshot,
  type TurnCompletion,
  type TurnOutcome,
  type UnifiedEvent,
  isPassiveAgentNotice,
  isTurnOpener,
} from "../types";
import type { TranscriptBlock, WorkLogBlock } from "./TranscriptItem";
import { recordedQuestions } from "./recordedInteractions";

type Opener = Extract<UnifiedEvent, { type: "user_message" | "agent_notice" }>;
export interface Turn {
  opener: Opener;
  key: string;
  id?: string;
  lastWork: number;
  lastText?: number;
  candidate?: boolean;
  bounded?: boolean;
  uncertain?: boolean;
  waiting?: boolean;
  completion?: TurnCompletion;
  notice?: TurnOutcome;
  reconciling?: boolean;
  pending: Set<number>;
  partial: number[];
  active?: boolean;
}
export interface TurnEvidence {
  generation?: string;
  activeTurnId?: string;
  outcomes?: readonly TurnOutcome[];
  replayComplete?: boolean;
  connected?: boolean;
  taskSnapshot?: SessionTaskSnapshot | null;
}

function isTerminalTaskState(state: SessionTask["state"]): boolean {
  return state === "completed" || state === "failed" || state === "cancelled";
}
export function requestId(agent: AgentId | undefined, id?: string) {
  return agent !== "copilot" || id?.startsWith("copilot-interaction:")
    ? id
    : undefined;
}
export function visibleProse(text: string, agent?: AgentId) {
  return agent === "codex" ? codexVisibleProse(text) : text;
}

/** Attribute calls before classifying prose. A paired result never opens a new range. */
export function indexTurns(
  events: UnifiedEvent[],
  agent?: AgentId,
  running = false,
  pending: PendingInteraction[] = [],
  evidence: TurnEvidence = {},
) {
  const bySeq = new Map(events.map((e) => [e.seq, e]));
  const questions = agent ? recordedQuestions(events, agent) : undefined;
  const owners = new Map<number, Turn>();
  const turns: Turn[] = [];
  const native = new Map<string, Turn>();
  const paired = new Map<number, number>();
  const exposed = new Set<number>();
  const commentary = new Set<number>();
  const calls = new Map<
    string,
    Extract<UnifiedEvent, { type: "tool_call" }> | null
  >();
  const delayed = new Map<number, string>();
  const unresolved = new Set<number>();
  const copilotSteps = new Set<Turn>();
  const openAgy = new Set<string>();
  const taskById = new Map<string, SessionTask>();
  const taskByOriginCallId = new Map<string, SessionTask>();
  if (evidence.taskSnapshot) {
    for (const task of evidence.taskSnapshot.tasks) {
      taskById.set(task.id, task);
      if (task.originCallId && !taskByOriginCallId.has(task.originCallId)) {
        taskByOriginCallId.set(task.originCallId, task);
      }
    }
  }
  let overlap = false;
  let current: Turn | undefined;
  let start: { id?: string } | undefined;
  let previous: Turn | undefined;
  let prose: number[] = [];
  let lastProse = false;
  const boundary = () => {
    prose = [];
    lastProse = false;
  };
  for (const e of events) {
    const id = requestId(agent, e.turnId);
    let owner = id ? native.get(id) : start ? undefined : current;
    if (agent === "copilot" && e.type === "turn_status") {
      if (e.sessionEnded) {
        copilotSteps.clear();
        native.clear();
        calls.clear();
        delayed.clear();
        current = undefined;
        boundary();
        continue;
      }
      if (id && owner) {
        if (e.status === "running") copilotSteps.add(owner);
        else copilotSteps.delete(owner);
      }
    }
    if (isPassiveAgentNotice(e)) {
      continue;
    }
    if (isTurnOpener(e)) {
      const accepted = id ?? start?.id;
      start = undefined;
      boundary();
      if (openAgy.size && !evidence.generation) overlap = true;
      if (!current || !accepted || accepted !== current.id) {
        if (current) current.bounded = true;
        current = {
          opener: e,
          key: JSON.stringify([e.id, e.seq]),
          id: accepted,
          lastWork: e.seq,
          pending: new Set(),
          partial: [],
        };
        if (accepted) {
          const other = native.get(accepted);
          if (other) other.uncertain = current.uncertain = true;
          native.set(accepted, current);
        }
        turns.push(current);
      }
      owner = current;
    } else if (
      e.type === "turn_status" &&
      e.status === "running" &&
      (agent === "codex" || !agent) &&
      (!id || !owner)
    ) {
      start = { id };
      owner = undefined;
    } else if (
      id &&
      !owner &&
      !start &&
      current &&
      !current.id &&
      agent !== "copilot" &&
      e.type !== "tool_result" &&
      (e.type !== "turn_status" ||
        (!e.completion && !e.error && e.status === "idle"))
    ) {
      current.id = id;
      native.set(id, current);
      owner = current;
    }
    if (e.type === "tool_call" || e.type === "tool_result") {
      const call = calls.get(e.callId);
      const original = call && owners.get(call.seq);
      const incompatible =
        call &&
        ((id && requestId(agent, call.turnId) && id !== call.turnId) ||
          (owner &&
            original &&
            owner !== original &&
            (id || e.type === "tool_call")));
      if (e.type === "tool_result") {
        if (
          !call ||
          incompatible ||
          (overlap && e.callId.startsWith("agy-step-") && openAgy.has(e.callId))
        ) {
          exposed.add(e.seq);
          if (call && incompatible) exposed.add(call.seq);
          continue;
        }
        paired.set(e.seq, call.seq);
        openAgy.delete(e.callId);
        unresolved.delete(call.seq);
        if (original) owners.set(e.seq, original);
        const refId = e.task?.taskId ?? call.task?.taskId;
        const resolveResultTask = (): {
          task?: SessionTask;
          superseded: boolean;
        } => {
          const byOrigin = taskByOriginCallId.get(e.callId);
          if (byOrigin) return { task: byOrigin, superseded: false };
          if (!refId) return { superseded: false };
          const byId = taskById.get(refId);
          if (byId) {
            if (!byId.originCallId || byId.originCallId === e.callId) {
              return { task: byId, superseded: false };
            }
            // Task ID was reused by a newer launch call: do not keep this
            // earlier superseded invocation permanently exposed.
            return { superseded: true };
          }
          return { superseded: false };
        };
        const { task: resolvedTask, superseded } = resolveResultTask();
        // Keep unresolved (`running` / `unknown`) background shells, timers,
        // and subagents outside turn folding; once confirmed terminal in
        // `SessionTaskSnapshot` (or superseded by a newer reuse of the same
        // task ID), let them fold cleanly with their turn.
        if (resolvedTask) {
          if (!isTerminalTaskState(resolvedTask.state)) {
            exposed.add(call.seq);
          }
        } else {
          const taskRef = e.task ?? call.task;
          const isCompletedInlineShell =
            !e.backgrounded &&
            taskRef?.kind === "shell" &&
            (e.exitCode !== undefined ||
              e.isError === true ||
              call.status === "done" ||
              call.status === "error");
          if (
            !superseded &&
            !isCompletedInlineShell &&
            (e.backgrounded ||
              Boolean(taskRef) ||
              (agent === "antigravity" && e.backgrounded !== false))
          ) {
            exposed.add(call.seq);
          }
        }
        if (e.approval || questions?.has(e.callId)) boundary();
        continue;
      }
      if (
        call &&
        !incompatible &&
        call.name === e.name &&
        (e.status !== "running" || unresolved.has(call.seq))
      ) {
        paired.set(e.seq, call.seq);
        if (id && !owner) delayed.set(call.seq, id);
        if (e.status !== "running") unresolved.delete(call.seq);
        continue;
      }
      if (id && !owner) delayed.set(e.seq, id);
      if (call !== undefined) {
        if (call) exposed.add(call.seq);
        exposed.add(e.seq);
        calls.set(e.callId, null);
      } else calls.set(e.callId, e);
      if (agent === "antigravity" && e.callId.startsWith("agy-step-"))
        openAgy.add(e.callId);
      if (e.status === "running") unresolved.add(e.seq);
    }
    // Bare records among identified Copilot steps can belong to either queued request.
    if (
      agent === "copilot" &&
      !id &&
      current?.id &&
      !(e.type === "turn_status" && e.status === "idle") &&
      !isTurnOpener(e)
    ) {
      owner = undefined;
      current.uncertain = true;
    }
    if (owner) owners.set(e.seq, owner);
    if (owner !== previous) boundary();
    previous = owner;
    if (e.type === "turn_status" && e.status !== "running") {
      boundary();
      if (owner && !(agent === "copilot" && !id && owner.id)) {
        if (
          e.completion &&
          !(
            e.completion.outcome === "completed" &&
            (e.error || e.status !== "idle")
          ) &&
          (!owner.completion || owner.completion.outcome === "completed")
        )
          owner.completion = e.completion;
        owner.candidate = e.status === "idle";
      }
      if (id === start?.id && (id || e.completion)) start = undefined;
      continue;
    }
    if (owner) {
      owner.lastWork = e.seq;
      owner.completion = undefined;
      owner.candidate = false;
    }
    if (
      (e.type === "tool_call" &&
        (questions?.has(e.callId) || e.meta?.permission)) ||
      (e.type === "assistant_text" && questions?.has(e.id))
    ) {
      boundary();
      continue;
    }
    if (e.type === "assistant_text") {
      if (!visibleProse(e.text, agent).trim()) continue;
      if (e.phase === "commentary") commentary.add(e.seq);
      if (e.phase === undefined) prose.push(e.seq);
      if (owner) {
        owner.lastText = e.seq;
        if (agent === "claude" && e.phase === "final") owner.candidate = true;
        if (e.phase !== "commentary" || agent !== "codex") {
          if (!lastProse) owner.partial = [];
          owner.partial.push(e.seq);
        }
      }
      lastProse = true;
    } else if (
      e.type === "tool_call" ||
      (e.type === "assistant_thinking" && e.text.trim())
    ) {
      for (const seq of prose) commentary.add(seq);
      boundary();
    }
  }
  // A legacy Codex batch can flush its prompt after a tagged tool.
  for (const [seq, id] of delayed) {
    const target = native.get(id);
    if (!target || target.opener.seq < seq) continue;
    owners.set(seq, target);
  }
  // A result or status update can also precede the opener.
  for (const seq of unresolved) owners.get(seq)?.pending.add(seq);
  for (const fact of evidence.outcomes ?? []) {
    const t = owners.get(fact.opener.seq);
    if (
      !t ||
      fact.generation !== evidence.generation ||
      fact.opener.id !== t.opener.id ||
      fact.opener.seq !== t.opener.seq
    )
      continue;
    const anchor = fact.content;
    const content = anchor && bySeq.get(anchor.seq);
    const matched = anchor
      ? content?.type === "assistant_text" &&
        content.seq === anchor.seq &&
        content.id === anchor.id &&
        owners.get(content.seq) === t &&
        t.lastText === anchor.seq
      : !t.lastText;
    const success = fact.completion.outcome === "completed";
    if (
      success &&
      (!anchor ||
        !matched ||
        t.lastWork > anchor.seq ||
        (t.completion && t.completion.outcome !== "completed"))
    )
      continue;
    t.notice = fact;
    if (fact.phase === "confirmed" && matched) t.completion = fact.completion;
    else if (t.completion?.outcome === "completed" && !success) {
      // A correction can relabel a disclosure that was already visible.
      // It cannot create a new fold until all referenced rows arrive.
      t.reconciling = true;
    } else if (!t.completion) t.reconciling = true;
  }
  // A queued prompt moves the transcript cursor, but an earlier request can
  // still own an active model step or a tool that outlived its step.
  if (running && agent === "copilot") {
    let latest: Turn | undefined;
    for (const t of native.values()) {
      if (
        t.completion ||
        t.reconciling ||
        (!copilotSteps.has(t) && !t.pending.size)
      )
        continue;
      t.active = true;
      if (!latest || t.lastWork > latest.lastWork) latest = t;
    }
    current = latest ?? current;
  }
  for (const p of pending) {
    if (p.origin) continue;
    const t = p.turnId && native.get(p.turnId);
    if (t) t.waiting = true;
    else
      for (const candidate of turns)
        if (
          candidate === current ||
          (!candidate.completion && candidate.pending.size)
        )
          candidate.waiting = true;
  }
  // Codex can report the next running turn before its prompt reaches the log.
  const awaitingOpener =
    !!start ||
    !!(
      evidence.activeTurnId &&
      current?.id &&
      evidence.activeTurnId !== current.id
    );
  for (const t of turns) {
    t.active =
      !!t.active ||
      !!t.waiting ||
      (t === current && running && !awaitingOpener);
    const outcome = t.notice?.completion.outcome ?? t.completion?.outcome;
    if (outcome && outcome !== "completed") {
      for (const seq of t.partial) commentary.delete(seq);
    }
  }
  return {
    owners,
    agent,
    turns,
    questions,
    paired,
    exposed,
    commentary,
    evidence,
    current,
    awaitingOpener,
  };
}
export type TurnIndex = ReturnType<typeof indexTurns>;
export interface Disclosure {
  turn: Turn;
  ranges: WorkLogBlock[];
  first: TranscriptBlock;
}
export function activityGroups(
  blocks: TranscriptBlock[],
  index: TurnIndex,
  displayed?: ReadonlyMap<string, boolean>,
) {
  const groups = new Map<Turn, Disclosure>();
  const answers = new Set<Turn>();
  for (const block of blocks) {
    if (
      block.kind !== "work_log" &&
      (block.kind !== "assistant_final" || block.prompt || block.approval)
    )
      continue;
    // A handoff can be the first of several calls. Unpaired batches keep
    // their own disclosure independently of the turn outcome.
    const first =
      block.kind === "work_log"
        ? block.steps.find((step) => !index.exposed.has(step.seq))
        : block;
    if (
      !first ||
      index.exposed.has(first.seq) ||
      (first.kind === "tool" && first.agyBatch)
    )
      continue;
    const turn = index.owners.get(first.seq);
    if (
      !turn ||
      turn.uncertain ||
      turn.active ||
      (turn.reconciling && !displayed?.has(turn.key))
    )
      continue;
    let group = groups.get(turn);
    if (!group) {
      group = { turn, ranges: [], first: block };
      groups.set(turn, group);
    }
    if (block.kind === "work_log") group.ranges.push(block);
    else if (block.text.trim()) answers.add(turn);
  }
  for (const [t, g] of groups) {
    const exception =
      t.reconciling || (t.completion && t.completion.outcome !== "completed");
    if (
      !g.ranges.length ||
      (!exception &&
        (!answers.has(t) ||
          t.pending.size > 0 ||
          (!t.completion && !t.bounded && !t.candidate)))
    )
      groups.delete(t);
  }
  return groups;
}
export function outcomeLabel(
  completion: TurnCompletion | undefined,
  open: boolean,
) {
  const ms = completion?.durationMs;
  const verb =
    completion?.outcome === "failed"
      ? "Failed"
      : completion?.outcome === "interrupted"
        ? "Stopped"
        : undefined;
  if (!ms || !Number.isSafeInteger(ms) || ms < 0)
    return verb ?? (open ? "Hide activity" : "View activity");
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  const elapsed = !seconds
    ? "<1s"
    : minutes >= 60
      ? Math.floor(minutes / 60) +
        "h " +
        pad(minutes % 60) +
        "m " +
        pad(seconds % 60) +
        "s"
      : minutes
        ? minutes + "m " + pad(seconds % 60) + "s"
        : seconds + "s";
  return (verb ? verb + " after " : "Worked for ") + elapsed;
}
