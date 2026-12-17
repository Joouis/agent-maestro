import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import * as path from "node:path";
import { z } from "zod";

import { withClaudeSettingsLock } from "../../agents/drivers/claudeHookConfig";
import { isSafeNativeId } from "../../agents/drivers/pathSafety";
import { AGENT_IDS, type AgentId, parseSessionId } from "../../agents/types";
import {
  AgentIdSchema,
  SessionConfigOverrideFieldsSchema,
} from "../schemas/podium";

export const pinSchema = z
  .object({
    sessionId: z
      .string()
      .max(260)
      .refine((id) => {
        const s = parseSessionId(id);
        return !!s && isSafeNativeId(s.nativeId);
      }),
    nodeId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
export type SessionPin = z.infer<typeof pinSchema>;
const MAX_PINS = 50;
const MAX_BYTES = 64 * 1024;
export const modelPreferenceSchema = SessionConfigOverrideFieldsSchema.pick({
  model: true,
  effort: true,
})
  .strict()
  .refine(
    (choice) => !!(choice.model || choice.effort),
    "Choose a model or effort.",
  );
export const modelPreferencesSchema = z.partialRecord(
  AgentIdSchema,
  modelPreferenceSchema,
);
const prefsSchema = z
  .object({
    version: z.literal(1),
    // Keep unknown entries intact when another agent or a pin is updated.
    modelPreferences: z.record(z.string(), z.unknown()).optional(),
    pins: z
      .array(pinSchema)
      .transform((items) =>
        items.filter(
          (value, i) => items.findIndex((other) => same(value, other)) === i,
        ),
      )
      .pipe(z.array(pinSchema).max(MAX_PINS)),
  })
  .passthrough();
export class PreferenceError extends Error {}
const same = (a: SessionPin, b: SessionPin) =>
  a.sessionId === b.sessionId && a.nodeId === b.nodeId;

/** Pins and model choices share one read-modify-write queue on the primary. */
export class PodiumPreferences {
  private readonly dir: string;
  private readonly file: string;
  private queue: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  constructor(home: string) {
    this.dir = path.join(home, ".agent-maestro");
    this.file = path.join(this.dir, "podium.json");
  }
  onPinsChanged(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private async readFile(): Promise<z.infer<typeof prefsSchema>> {
    try {
      const dir = await lstat(this.dir);
      if (!dir.isDirectory()) {
        throw new PreferenceError(
          "Podium preferences directory must be a directory.",
        );
      }
      if (!(await lstat(this.file)).isFile()) {
        throw new PreferenceError("Check the type and size of podium.json.");
      }
      const file = await open(
        this.file,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
      );
      try {
        // Another host can replace the path between lstat and open.
        const st = await file.stat();
        if (!st.isFile() || st.size > MAX_BYTES) {
          throw new PreferenceError("Check the type and size of podium.json.");
        }
        const data = Buffer.alloc(MAX_BYTES + 1);
        const { bytesRead } = await file.read(data, 0, data.length, 0);
        if (bytesRead > MAX_BYTES || bytesRead !== st.size) {
          throw new PreferenceError("Could not read podium.json. Try again.");
        }
        const prefs = prefsSchema.safeParse(
          JSON.parse(data.subarray(0, bytesRead).toString("utf8")),
        );
        if (prefs.success) {
          return prefs.data;
        }
      } finally {
        await file.close();
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: 1, pins: [] };
      }
      if (err instanceof PreferenceError) {
        throw err;
      }
    }
    throw new PreferenceError(
      "Cannot read podium.json. Check its format and permissions.",
    );
  }
  async listPins() {
    await this.queue;
    return (await this.readFile()).pins;
  }

  async getModelPreferences() {
    await this.queue;
    const saved = (await this.readFile()).modelPreferences;
    const valid: z.infer<typeof modelPreferencesSchema> = {};
    for (const agentId of AGENT_IDS) {
      const choice = modelPreferenceSchema.safeParse(saved?.[agentId]);
      if (choice.success) {
        valid[agentId] = choice.data;
      }
    }
    return valid;
  }

  async setModelPreference(
    agentId: AgentId,
    choice: z.infer<typeof modelPreferenceSchema>,
  ) {
    const { state } = await this.update((state) => {
      const previous = modelPreferenceSchema.safeParse(
        state.modelPreferences?.[agentId],
      ).data;
      // An effort edit on a fallback model must not replace the preferred model.
      const next = choice.model ? choice : { ...previous, ...choice };
      if (previous?.model === next.model && previous?.effort === next.effort) {
        return false;
      }
      state.modelPreferences ??= {};
      state.modelPreferences[agentId] = next;
      return true;
    });
    return modelPreferenceSchema.parse(state.modelPreferences?.[agentId]);
  }

  async setPin(pin: SessionPin, pinned: boolean) {
    const { state, changed } = await this.update((state) => {
      const current = state.pins.some((p) => same(p, pin));
      if (current === pinned) {
        return false;
      }
      if (pinned && state.pins.length >= MAX_PINS) {
        throw new PreferenceError("Pin limit reached. Unpin a session first.");
      }
      state.pins = pinned
        ? [pin, ...state.pins]
        : state.pins.filter((p) => !same(p, pin));
      return true;
    });
    if (changed) {
      for (const callback of this.listeners) {
        callback();
      }
    }
    return state.pins;
  }

  private update(mutate: (state: z.infer<typeof prefsSchema>) => boolean) {
    const operation = this.queue.then(async () => {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      if (!(await lstat(this.dir)).isDirectory()) {
        throw new PreferenceError("Invalid preferences directory.");
      }
      // The existing lock is keyed by file path. A second AM port has its own in-memory queue.
      return withClaudeSettingsLock(this.file, async () => {
        const state = await this.readFile();
        if (!mutate(state)) {
          return { state, changed: false };
        }
        const data = JSON.stringify(state, null, 2) + "\n";
        if (Buffer.byteLength(data) > MAX_BYTES) {
          throw new PreferenceError("Podium preferences are too large.");
        }
        const temp = path.join(this.dir, ".podium-" + randomUUID() + ".tmp");
        try {
          await writeFile(temp, data, { mode: 0o600, flag: "wx" });
          await rename(temp, this.file);
        } finally {
          await unlink(temp).catch(() => undefined);
        }
        return { state, changed: true };
      });
    });
    this.queue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }
}
