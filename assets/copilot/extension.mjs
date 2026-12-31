// Agent Maestro Copilot connector v1
import { joinSession } from "@microsoft/copilot-sdk/extension";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

// No command listener. Only the session that initiated this poll may consume its reply.
const configUrl = new URL(
  "../../agent-maestro/connector.json",
  import.meta.url,
);
const connection = randomUUID();
const session = await joinSession();
let idle = null;
let seq = 0;
let poll;
session.on((event) => {
  if (event.type === "session.idle") idle = randomUUID();
  else if (
    [
      "user.message",
      "assistant.turn_start",
      "session.error",
      "abort",
      "session.shutdown",
      "permission.requested",
      "user_input.requested",
    ].includes(event.type)
  )
    idle = null;
  else return;
  seq++;
  poll?.abort();
});
async function run() {
  while (true) {
    try {
      const { port, secret } = JSON.parse(await readFile(configUrl, "utf8"));
      if (!Number.isInteger(port) || !secret) return;
      const state = {
        id: session.sessionId,
        connection,
        ownerPid: process.ppid,
        seq,
        idle,
      };
      const post = async (payload, signal = AbortSignal.timeout(5000)) => {
        const res = await fetch(
          "http://127.0.0.1:" + port + "/api/v1/hooks/copilot",
          {
            method: "POST",
            redirect: "error",
            signal,
            headers: {
              "Content-Type": "application/json",
              "X-Agent-Maestro-Copilot": secret,
            },
            body: JSON.stringify({ ...state, ...payload }),
          },
        );
        if (!res.ok) throw new Error("Connector unavailable");
        return res.json();
      };
      poll = new AbortController();
      const command = await post(
        { kind: "poll" },
        AbortSignal.any([poll.signal, AbortSignal.timeout(16000)]),
      );
      poll = undefined;
      if (!command.requestId) continue;
      const ack = { kind: "receipt", requestId: command.requestId };
      if (
        !idle ||
        idle !== command.idle ||
        state.seq !== seq ||
        typeof command.text !== "string"
      ) {
        await post({ ...ack, rejected: true });
        continue;
      }
      idle = null;
      seq++;
      // The SDK may throw after accepting work. An empty acknowledgment is deliberately ambiguous.
      let receiptId;
      try {
        receiptId = await session.send({
          prompt: command.text,
          mode: "enqueue",
        });
      } catch {
        /* preserve uncertainty */
      }
      await post(
        typeof receiptId === "string" && receiptId
          ? { ...ack, receiptId }
          : ack,
      );
    } catch (error) {
      const changed = poll?.signal.aborted;
      poll = undefined;
      if (error?.code === "ENOENT") return;
      if (!changed) await sleep(3000);
    }
  }
}
void run();
