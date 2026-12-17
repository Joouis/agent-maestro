import * as vscode from "vscode";
import { z } from "zod";

import { devTunnelAddress } from "../../devTunnel";

const RENEW_BEFORE_MS = 60_000;
const SETUP_WINDOW_MS = 10 * 60_000;
const idPattern = /^[a-z0-9][a-z0-9-]{0,62}\.[a-z0-9]{1,32}$/;
const API = "api-version=2023-09-27-preview";
const listSchema = z.object({
  value: z.array(z.object({ value: z.array(z.unknown()).nullish() })),
});
const tunnelSchema = z.object({
  tunnelId: z.string(),
  clusterId: z.string(),
  ports: z.array(z.object({ portNumber: z.number() })),
  endpoints: z.array(z.object({ portUriFormat: z.string().nullish() })),
});
const grantSchema = z.object({
  tunnelId: z.string(),
  portNumber: z.number(),
  accessTokens: z.object({
    connect: z
      .string()
      .regex(/^[A-Za-z0-9._~-]+$/)
      .max(16384),
  }),
});

export class TunnelAccessError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
function unavailable() {
  return new TunnelAccessError(
    "tunnel_access_unavailable",
    "Could not verify private access. Check your network and the GitHub account in VS Code on the Podium host.",
  );
}
function mismatch() {
  return new TunnelAccessError(
    "tunnel_address_mismatch",
    "No active forwarded port matched this address. Check Ports and the GitHub account in VS Code on the Podium host.",
  );
}
function signIn() {
  return new TunnelAccessError(
    "tunnel_sign_in_required",
    "Reconnect this private tunnel in VS Code on the Podium host.",
  );
}

export interface TunnelTicket {
  token: string;
  expiresAt: number;
}
export interface TunnelProvider {
  issue(
    origin: string,
    tunnelId: string,
    signal: AbortSignal,
  ): Promise<TunnelTicket>;
}

// Match the GitHub scopes requested by VS Code's built-in tunnel-forwarding extension.
async function githubSession(interactive: boolean) {
  return vscode.authentication.getSession(
    "github",
    ["user:email", "read:org"],
    interactive ? { createIfNone: true } : { silent: true },
  );
}

/** GitHub authorization is scoped to the Microsoft management service. Only a
 * port-specific connect grant ever travels to the forwarded origin. */
export class VSCodeTunnelProvider implements TunnelProvider {
  constructor(
    private readonly session: (
      interactive: boolean,
    ) => PromiseLike<{ accessToken: string } | undefined> = githubSession,
    private readonly request: typeof fetch = fetch,
  ) {}

  private async management(interactive: boolean, signal?: AbortSignal) {
    const user = await Promise.resolve(this.session(interactive)).catch(
      () => undefined,
    );
    if (!user) {
      throw signIn();
    }
    return async (route: string, cluster = "global"): Promise<unknown> => {
      if (!/^[a-z0-9]{1,32}$/.test(cluster)) {
        throw mismatch();
      }
      const endpoint = `https://${cluster}.rel.tunnels.api.visualstudio.com${route}&${API}`;
      try {
        const timeout = AbortSignal.timeout(15000);
        const res = await this.request(endpoint, {
          headers: {
            Authorization: `github ${user.accessToken}`,
            Accept: "application/json",
            "User-Agent": "AgentMaestro/3",
          },
          redirect: "error",
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (res.status === 401 || res.status === 403) {
          throw signIn();
        }
        if (res.status === 404) {
          throw mismatch();
        }
        if (!res.ok) {
          throw unavailable();
        }
        return await res.json();
      } catch (err) {
        throw err instanceof TunnelAccessError ? err : unavailable();
      }
    };
  }

  async find(origin: string, signal?: AbortSignal): Promise<string> {
    return (await this.lookup(origin, true, signal)).id;
  }

  private async lookup(
    origin: string,
    interactive: boolean,
    signal?: AbortSignal,
  ) {
    const target = devTunnelAddress(origin);
    if (!target || target.origin !== origin) {
      throw mismatch();
    }
    const get = await this.management(interactive, signal);
    const result = listSchema.safeParse(
      await get("/tunnels?global=true&includePorts=true"),
    );
    if (!result.success) {
      throw unavailable();
    }
    for (const region of result.data.value) {
      for (const candidate of region.value ?? []) {
        const tunnel = tunnelSchema.safeParse(candidate);
        if (tunnel.success && this.matches(origin, tunnel.data)) {
          return {
            get,
            target,
            tunnelId: tunnel.data.tunnelId,
            id: tunnel.data.tunnelId + "." + tunnel.data.clusterId,
          };
        }
      }
    }
    throw mismatch();
  }

  private matches(
    origin: string,
    tunnel: z.infer<typeof tunnelSchema>,
  ): boolean {
    const target = devTunnelAddress(origin);
    return (
      !!target &&
      idPattern.test(tunnel.tunnelId + "." + tunnel.clusterId) &&
      target.cluster === tunnel.clusterId &&
      tunnel.ports.some((p) => p.portNumber === target.port) &&
      tunnel.endpoints.some(
        (e) =>
          e.portUriFormat
            ?.replace("{port}", String(target.port))
            .replace(/\/$/, "")
            .toLowerCase() === origin,
      )
    );
  }

  async issue(
    origin: string,
    id: string,
    signal: AbortSignal,
  ): Promise<TunnelTicket> {
    const current = await this.lookup(origin, false, signal);
    if (current.id !== id) {
      throw mismatch();
    }
    const { target, get, tunnelId } = current;
    const grant = grantSchema.safeParse(
      await get(
        `/tunnels/${tunnelId}/ports/${target.port}?tokenScopes=connect`,
        target.cluster,
      ),
    );
    if (
      !grant.success ||
      grant.data.portNumber !== target.port ||
      grant.data.tunnelId !== tunnelId
    ) {
      throw unavailable();
    }
    const token = grant.data.accessTokens.connect;
    // Expiry is a cache hint only. The gateway verifies the credential.
    let expiresAt = Date.now() + 23 * 3600_000;
    try {
      const exp: unknown = JSON.parse(
        Buffer.from(token.split(".")[1], "base64url").toString(),
      ).exp;
      if (typeof exp === "number" && Number.isFinite(exp)) {
        expiresAt = Math.min(expiresAt, exp * 1000);
      }
    } catch {
      /* Opaque tokens also support renewal on a rejected read. */
    }
    if (expiresAt <= Date.now() + RENEW_BEFORE_MS) {
      throw signIn();
    }
    return { token, expiresAt };
  }
}

interface Grant {
  id: string;
  pendingUntil?: number;
  ticket?: TunnelTicket;
  request?: Promise<TunnelTicket>;
  abort?: AbortController;
}

/** Tokens live only in the host process. A local grant becomes durable only with a saved endpoint. */
export class DevTunnelAccess {
  private readonly grants = new Map<string, Grant>();
  constructor(
    private readonly provider: TunnelProvider,
    private readonly now: () => number,
  ) {}

  private get(origin: string) {
    const grant = this.grants.get(origin);
    if (grant?.pendingUntil && grant.pendingUntil <= this.now()) {
      this.remove(origin);
      return;
    }
    return grant;
  }
  id(origin: string) {
    return this.get(origin)?.id;
  }
  origins() {
    return [...this.grants.keys()].filter((origin) => !!this.get(origin));
  }
  bind(origin: string, id: string, pending = false) {
    const target = devTunnelAddress(origin);
    if (
      !target ||
      target.origin !== origin ||
      !idPattern.test(id) ||
      !id.endsWith("." + target.cluster)
    ) {
      throw mismatch();
    }
    this.remove(origin);
    this.grants.set(origin, {
      id,
      ...(pending ? { pendingUntil: this.now() + SETUP_WINDOW_MS } : {}),
    });
  }
  save(origin: string) {
    const grant = this.get(origin);
    if (grant) {
      grant.pendingUntil = undefined;
    }
  }
  remove(origin: string) {
    this.grants.get(origin)?.abort?.abort();
    this.grants.delete(origin);
  }
  reset(origin: string) {
    const grant = this.get(origin);
    if (grant) {
      grant.abort?.abort();
      this.grants.set(origin, {
        id: grant.id,
        pendingUntil: grant.pendingUntil,
      });
    }
  }
  stop() {
    for (const origin of this.grants.keys()) {
      if (this.grants.get(origin)?.pendingUntil) {
        this.remove(origin);
      } else {
        this.reset(origin);
      }
    }
  }
  current(origin: string) {
    const ticket = this.get(origin)?.ticket;
    return ticket && ticket.expiresAt > this.now() + RENEW_BEFORE_MS
      ? ticket
      : undefined;
  }
  async ticket(
    origin: string,
    rejected?: TunnelTicket,
  ): Promise<TunnelTicket | undefined> {
    const grant = this.get(origin);
    if (!grant) {
      return;
    }
    const cached = this.current(origin);
    if (cached && cached !== rejected) {
      return cached;
    }
    if (grant.request) {
      return grant.request;
    }
    const ctrl = new AbortController();
    grant.abort = ctrl;
    grant.ticket = undefined;
    grant.request = this.provider
      .issue(origin, grant.id, ctrl.signal)
      .then((ticket) => {
        if (ctrl.signal.aborted || grant !== this.get(origin)) {
          throw unavailable();
        }
        grant.ticket = ticket;
        return ticket;
      })
      .catch((err: unknown) => {
        throw err instanceof TunnelAccessError ? err : unavailable();
      })
      .finally(() => {
        grant.request = undefined;
        grant.abort = undefined;
      });
    return grant.request;
  }
}
