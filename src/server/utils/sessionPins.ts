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

import { isSafeNativeId } from "../../agents/drivers/pathSafety";
import { parseSessionId } from "../../agents/types";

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
const prefsSchema = z
  .object({
    version: z.literal(1),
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
export class PinError extends Error {}
const same = (a: SessionPin, b: SessionPin) =>
  a.sessionId === b.sessionId && a.nodeId === b.nodeId;

/** Each mutation re-reads the primary's preferences so concurrent browsers never replace the whole list. */
export class SessionPins {
  private readonly dir: string;
  private readonly file: string;
  private queue: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  constructor(home: string) {
    this.dir = path.join(home, ".agent-maestro");
    this.file = path.join(this.dir, "podium.json");
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private async readFile(): Promise<z.infer<typeof prefsSchema>> {
    try {
      const dir = await lstat(this.dir);
      if (!dir.isDirectory()) {
        throw new PinError("Podium preferences directory must be a directory.");
      }
      const st = await lstat(this.file);
      if (!st.isFile() || st.size > MAX_BYTES) {
        throw new PinError("Check the type and size of podium.json.");
      }
      const file = await open(
        this.file,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
      );
      try {
        const data = Buffer.alloc(MAX_BYTES + 1);
        const { bytesRead } = await file.read(data, 0, data.length, 0);
        if (bytesRead > MAX_BYTES || bytesRead !== st.size) {
          throw new PinError("Could not read podium.json. Try again.");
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
      if (err instanceof PinError) {
        throw err;
      }
    }
    throw new PinError(
      "Cannot read podium.json. Check its format and permissions.",
    );
  }
  async list() {
    await this.queue;
    return (await this.readFile()).pins;
  }
  set(pin: SessionPin, pinned: boolean) {
    const operation = this.queue.then(async () => {
      const state = await this.readFile();
      const current = state.pins.some((p) => same(p, pin));
      if (current === pinned) {
        return state.pins;
      }
      if (pinned && state.pins.length >= MAX_PINS) {
        throw new PinError("Pin limit reached. Unpin a session first.");
      }
      state.pins = pinned
        ? [pin, ...state.pins]
        : state.pins.filter((p) => !same(p, pin));
      const data = JSON.stringify(state, null, 2) + "\n";
      if (Buffer.byteLength(data) > MAX_BYTES) {
        throw new PinError("Podium preferences are too large.");
      }
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      if (!(await lstat(this.dir)).isDirectory()) {
        throw new PinError("Invalid preferences directory.");
      }
      const temp = path.join(this.dir, ".podium-" + randomUUID() + ".tmp");
      try {
        await writeFile(temp, data, { mode: 0o600, flag: "wx" });
        await rename(temp, this.file);
      } finally {
        await unlink(temp).catch(() => undefined);
      }
      for (const callback of this.listeners) {
        callback();
      }
      return state.pins;
    });
    this.queue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }
}
