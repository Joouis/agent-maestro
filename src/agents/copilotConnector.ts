import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rmdir,
  unlink,
} from "node:fs/promises";
import * as path from "node:path";
import type { SecretStorage } from "vscode";
import { z } from "zod";

import { constantTimeEqual } from "../utils/crypto";
import {
  assertSafeDescendantDir,
  isCrossOsStorageHome,
  isPidAlive,
  isSafeNativeId,
  readSafeBoundedTextFile,
  reverifyDirIdentity,
  writeSafeAtomicTextFile,
} from "./drivers/pathSafety";
import { AgentControlError, type AgentInfo } from "./types";

const OWNER = "Agent Maestro Copilot connector v1";
const POLL_MS = 10000;
const client = z.object({
  id: z.string().refine(isSafeNativeId),
  connection: z.string().uuid(),
  ownerPid: z.number().int().positive(),
  seq: z.number().int().nonnegative(),
  idle: z.string().uuid().nullable(),
});
export const connectorInput = z.discriminatedUnion("kind", [
  client.extend({ kind: z.literal("poll") }),
  client.extend({
    kind: z.literal("receipt"),
    requestId: z.string().uuid(),
    receiptId: z.string().min(1).max(256).optional(),
    rejected: z.boolean().optional(),
  }),
]);
type Client = z.infer<typeof client>;
type Command = { text: string; idle: string; requestId: string };
interface Channel extends Client {
  home: string;
  poll?: (command: Command | null) => void;
  lastSeen: number;
  pending?: {
    id: string;
    finish: (receipt?: string, rejected?: boolean) => void;
  };
}
const busy = () =>
  new AgentControlError(
    "session_busy",
    "Copilot is no longer idle in the original client",
  );

/** One outstanding long poll per live extension. Only an idle poll can carry a reply. */
export class CopilotConnector {
  private channels = new Map<string, Channel>();
  private changing = false;
  private generation = 0;
  get epoch() {
    return { generation: this.generation, home: this.home() };
  }
  onChange?: (id: string) => void;
  constructor(
    private readonly home: () => string,
    private readonly port: number,
    private readonly secrets: SecretStorage,
    private readonly asset: string,
  ) {}
  private key(home: string) {
    return (
      "agent-maestro.copilotConnector." +
      createHash("sha256").update(home).digest("hex")
    );
  }
  async authenticate(value?: string) {
    if (!value || this.changing) {
      return false;
    }
    const { generation, home } = this.epoch;
    const stored = await this.secrets.get(this.key(home));
    return (
      home === this.home() &&
      generation === this.generation &&
      !this.changing &&
      !!stored &&
      constantTimeEqual(stored, value)
    );
  }
  private entries(id: string) {
    const home = this.home();
    const live: Channel[] = [];
    for (const [conn, c] of this.channels) {
      if (c.id !== id || c.home !== home) {
        continue;
      }
      if (!isPidAlive(c.ownerPid)) {
        this.drop(c);
        this.channels.delete(conn);
        continue;
      }
      live.push(c);
    }
    return live;
  }
  owns(id: string, owned?: ReadonlySet<number>, extra?: ReadonlySet<number>) {
    return this.entries(id).some(
      (c) => !owned?.has(c.ownerPid) && !extra?.has(c.ownerPid),
    );
  }
  private eligible(id: string) {
    const live = this.entries(id);
    const c = live[0];
    return live.length === 1 && c.idle && c.poll && !c.pending && !this.changing
      ? c
      : undefined;
  }
  state(id: string) {
    const c = this.eligible(id);
    return c ? JSON.stringify([c.home, c.connection, c.idle]) : undefined;
  }
  async send(id: string, expected: string, text: string): Promise<string> {
    const c = this.eligible(id);
    if (!c?.poll || !c.idle || this.state(id) !== expected) {
      throw busy();
    }
    const requestId = randomUUID();
    const deliver = c.poll;
    const idle = c.idle;
    c.idle = null;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(), 8000);
      timer.unref();
      const finish = (receipt?: string, rejected?: boolean) => {
        clearTimeout(timer);
        c.pending = undefined;
        if (receipt) {
          resolve(receipt);
        } else {
          reject(
            rejected
              ? busy()
              : new AgentControlError(
                  "delivery_unconfirmed",
                  "Copilot receipt unavailable",
                ),
          );
        }
      };
      c.pending = { id: requestId, finish };
      deliver({ idle, requestId, text });
      this.onChange?.(id);
    });
  }
  async exchange(
    body: z.infer<typeof connectorInput>,
    signal: AbortSignal,
    { generation, home } = this.epoch,
  ) {
    if (
      this.changing ||
      generation !== this.generation ||
      home !== this.home()
    ) {
      throw busy();
    }
    const { id, connection, seq, idle, ownerPid } = body;
    let c = this.channels.get(connection);
    if (c && (c.home !== home || c.id !== id || c.ownerPid !== ownerPid)) {
      throw busy();
    }
    if (body.kind === "receipt") {
      if (!c?.pending || c.pending.id !== body.requestId) {
        throw busy();
      }
      c.pending.finish(body.receiptId, body.rejected);
      return {};
    }
    if (signal.aborted || this.changing || !isPidAlive(ownerPid)) {
      throw busy();
    }
    if (c && seq < c.seq) {
      throw busy();
    }
    // A replacement can register before its predecessor's last poll ends.
    for (const [key, old] of this.channels) {
      if (
        key !== connection &&
        ((!c && !isPidAlive(old.ownerPid)) ||
          (old.home === home &&
            old.id === id &&
            old.ownerPid === ownerPid &&
            !old.pending &&
            !old.poll))
      ) {
        this.drop(old);
        this.channels.delete(key);
      }
    }
    if (!c) {
      if (this.channels.size >= 512) {
        throw busy();
      }
      c = { home, id, connection, ownerPid, seq, idle: null, lastSeen: 0 };
      this.channels.set(connection, c);
    }
    const changed = c.lastSeen === 0 || c.idle !== idle;
    c.poll?.(null);
    c.seq = seq;
    c.idle = idle;
    c.lastSeen = Date.now();
    const channel = c;
    return new Promise<Command | Record<string, never>>((resolve) => {
      const abort = () => finish(null);
      const timeout = setTimeout(abort, POLL_MS);
      timeout.unref();
      const finish = (command: Command | null) => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", abort);
        if (channel.poll === finish) {
          channel.poll = undefined;
        }
        resolve(command ?? {});
      };
      channel.poll = finish;
      signal.addEventListener("abort", abort, { once: true });
      if (changed) {
        this.onChange?.(id);
      }
    });
  }
  private drop(c: Channel) {
    c.poll?.(null);
    c.pending?.finish();
    c.idle = null;
  }
  reset(keepOwners = false) {
    this.generation++;
    for (const c of this.channels.values()) {
      this.drop(c);
    }
    if (!keepOwners) {
      this.channels.clear();
    }
  }

  async status(
    home = this.home(),
  ): Promise<NonNullable<AgentInfo["connector"]>> {
    const connected = [...this.channels.values()].filter(
      (c) => c.home === home && c.poll && isPidAlive(c.ownerPid),
    ).length;
    try {
      const secret = await this.secrets.get(this.key(home));
      const files = await this.files(home, "inspect").catch((err) => {
        if (err.code !== "ENOENT") {
          throw err;
        }
        return undefined;
      });
      if (!files) {
        return { status: secret ? "repair" : "absent", connected };
      }
      if (!secret && !files.module.content && !files.config.content) {
        return { status: "absent", connected };
      }
      const config = files.config.content && JSON.parse(files.config.content);
      if (
        secret &&
        config?.managedBy === OWNER &&
        config.port === this.port &&
        config.secret === secret &&
        files.module.content === (await readFile(this.asset, "utf8"))
      ) {
        return { status: "installed", connected };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { status: "absent", connected };
      }
    }
    return { status: "repair", connected };
  }
  private ownedConfig(content: string) {
    try {
      return JSON.parse(content)?.managedBy === OWNER;
    } catch {
      // Accept a truncated config only when the original ownership marker survived.
      return content.startsWith(
        JSON.stringify({ managedBy: OWNER }).slice(0, -1) + ",",
      );
    }
  }
  private settings(secret: string) {
    return JSON.stringify({ managedBy: OWNER, port: this.port, secret });
  }
  private async files(
    home: string,
    mode: "inspect" | "create" | "remove-module" | "remove-config",
  ) {
    const create = mode === "create";
    const remove = mode === "remove-module" || mode === "remove-config";
    if (await isCrossOsStorageHome(home)) {
      throw new Error("Unsupported Copilot home");
    }
    if (create) {
      await mkdir(home, { recursive: true, mode: 0o700 });
    }
    if (
      remove &&
      !(await lstat(home).catch((err) => {
        if (err.code !== "ENOENT") {
          throw err;
        }
      }))
    ) {
      return;
    }
    if ((await lstat(home)).isSymbolicLink()) {
      throw new Error("Unsupported Copilot home");
    }
    const root = await realpath(home);
    const file = async (name: string, leaf: string) => {
      let dir = root;
      for (const segment of name.split("/")) {
        dir = path.join(dir, segment);
        if (create) {
          await mkdir(dir, { mode: 0o700 }).catch((e) => {
            if (e.code !== "EEXIST") {
              throw e;
            }
          });
        }
        const info = await lstat(dir).catch((e) => {
          if (e.code !== "ENOENT") {
            throw e;
          }
        });
        if (info && (!info.isDirectory() || info.isSymbolicLink())) {
          throw new Error("Unsafe connector directory");
        }
      }
      const target = path.join(dir, leaf);
      const st = await lstat(target).catch((e) => {
        if (e.code !== "ENOENT") {
          throw e;
        }
      });
      const content = st
        ? await readSafeBoundedTextFile(target, 128 * 1024)
        : undefined;
      if (st && (content === undefined || st.nlink !== 1)) {
        throw new Error("Unsafe connector file");
      }
      return {
        dir,
        target,
        content,
        parent:
          create || st ? await assertSafeDescendantDir(root, dir) : undefined,
      };
    };
    const clean = async (
      name: string,
      leaf: string,
      kind: "module" | "config",
    ) => {
      const f = await file(name, leaf);
      if (f.content === undefined || !f.parent) {
        return;
      }
      const mine =
        kind === "module"
          ? f.content.startsWith("// " + OWNER + "\n")
          : this.ownedConfig(f.content);
      if (!mine) {
        throw new Error("Unrelated file");
      }
      await reverifyDirIdentity(root, f.dir, f.parent);
      await unlink(f.target);
      await rmdir(f.dir).catch(() => {});
    };
    if (remove) {
      if (mode === "remove-module") {
        await clean("extensions/agent-maestro", "extension.mjs", "module");
      } else {
        await clean("agent-maestro", "connector.json", "config");
      }
      return;
    }
    const module = await file("extensions/agent-maestro", "extension.mjs");
    const config = await file("agent-maestro", "connector.json");
    if (
      (module.content !== undefined &&
        !module.content.startsWith("// " + OWNER + "\n")) ||
      (config.content !== undefined && !this.ownedConfig(config.content))
    ) {
      throw new Error("Not managed by AM");
    }
    return { root, module, config };
  }
  async configure(action: "install" | "repair" | "uninstall") {
    if (this.changing) {
      throw busy();
    }
    const home = this.home();
    this.changing = true;
    try {
      const key = this.key(home);
      if (action === "uninstall") {
        this.reset(true);
        await this.secrets.delete(key);
        const outcomes = await Promise.allSettled([
          this.files(home, "remove-module"),
          this.files(home, "remove-config"),
        ]);
        if (outcomes.some((o) => o.status === "rejected")) {
          throw new Error("Could not remove all connector files");
        }
      } else {
        const { root, module, config } = (await this.files(home, "create"))!;
        if (
          action === "install" &&
          (module.content !== undefined || config.content !== undefined)
        ) {
          throw new Error("Already installed");
        }
        this.reset(true);
        const script = await readFile(this.asset, "utf8");
        const secret = randomBytes(32).toString("base64url");
        const write = (f: typeof config, content: string) =>
          writeSafeAtomicTextFile(f.target, content, {
            canonicalRoot: root,
            expectedParent: f.parent,
            exclusive: f.content === undefined,
          });
        await write(module, script);
        await this.secrets.store(key, secret);
        await write(config, this.settings(secret));
      }
    } finally {
      this.changing = false;
    }
    return this.status(home);
  }
}
