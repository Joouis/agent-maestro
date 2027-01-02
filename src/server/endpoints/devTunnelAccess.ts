import * as vscode from "vscode";
import { z } from "zod";

import type { TunnelAuthProvider } from "../../agents/types";
import { devTunnelAddress } from "../../devTunnel";
import { logger } from "../../utils/logger";

const RENEW_BEFORE_MS = 60_000;
const SETUP_WINDOW_MS = 10 * 60_000;
const LIST_CACHE_TTL_MS = 5_000;
const AUTH_PROMPT_COOLDOWN_MS = 15_000;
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

export type TunnelSignInReason = "missing_session" | "token_rejected";

export class TunnelAccessError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly signInReason?: TunnelSignInReason,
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
function portAbsent() {
  return new TunnelAccessError(
    "tunnel_port_not_found",
    "No active forwarded port matched this address. Check Ports and the GitHub account in VS Code on the Podium host.",
  );
}
export function signInRequiredMessage(
  promptedInVsCode = false,
  reason: TunnelSignInReason = "missing_session",
): string {
  if (reason === "token_rejected") {
    return promptedInVsCode
      ? "Your VS Code GitHub token was rejected by Dev Tunnels. Click Re-authenticate GitHub in the VS Code notification (if shown), or run Agent Maestro: Connect Private Dev Tunnel to sign in again."
      : "Your VS Code GitHub token was rejected by Dev Tunnels. Sign in to GitHub again in VS Code on the Podium host (or run Agent Maestro: Connect Private Dev Tunnel).";
  }
  return promptedInVsCode
    ? "Sign in or allow Dev Tunnels access in VS Code on the Podium host (click Allow GitHub Access in the VS Code notification if shown, or run Agent Maestro: Connect Private Dev Tunnel)."
    : "Sign in or allow Dev Tunnels access in VS Code on the Podium host.";
}
function signIn(reason: TunnelSignInReason = "missing_session") {
  return new TunnelAccessError(
    "tunnel_sign_in_required",
    signInRequiredMessage(false, reason),
    reason,
  );
}

export interface TunnelTicket {
  token: string;
  expiresAt: number;
}

export interface ActiveTunnelEntry {
  origin: string;
  port: number;
  cluster: string;
  tunnelId: string;
  /** Full `<tunnelId>.<clusterId>` identifier persisted in `privateTunnelId`. */
  id: string;
  provider: TunnelAuthProvider;
}

export interface TunnelProvider {
  issue(
    origin: string,
    tunnelId: string,
    signal: AbortSignal,
    provider?: TunnelAuthProvider,
  ): Promise<TunnelTicket>;
  /** Lists active forwarded Dev Tunnel origins using silent VS Code authentication. */
  listActive?(signal?: AbortSignal): Promise<ActiveTunnelEntry[]>;
  /** Interactively resolves a Dev Tunnel origin to its `<tunnelId>.<cluster>` ID. */
  find?(origin: string, signal: AbortSignal): Promise<string>;
  /** Prompts for interactive GitHub sign-in/consent without requiring a tunnel URL. */
  ensureSignedIn?(options?: { forceNewSession?: boolean }): Promise<void>;
  /**
   * Silently resolves a Dev Tunnel origin to its tunnel ID and issues a one-shot
   * port-specific `connect` ticket without persisting a grant.
   */
  resolveAndIssueSilent?(
    origin: string,
    signal: AbortSignal,
    options?: { bypassCache?: boolean },
  ): Promise<{
    id: string;
    provider: TunnelAuthProvider;
    ticket: TunnelTicket;
  }>;
  /** Clears any short-lived in-memory tunnel listing cache. */
  clearCache?(provider?: TunnelAuthProvider): void;
  /**
   * Surfaces a non-blocking VS Code sign-in / consent prompt on the Podium host
   * when an Admin-authenticated browser pairing attempt finds no silent session
   * or a rejected GitHub token. Returns true when a notification was just
   * surfaced or an interactive sign-in from an earlier click is currently in
   * flight; returns false during cooldown or when no host prompt is configured.
   */
  requestSignInPrompt?(options?: {
    reason?: TunnelSignInReason;
    canApply?: () => boolean;
    onSignedIn?: () => void;
  }): boolean;
}

// Match the GitHub scopes requested by VS Code's built-in tunnel-forwarding extension.
async function githubSession(interactive: boolean, forceNewSession = false) {
  return vscode.authentication.getSession(
    "github",
    ["user:email", "read:org"],
    forceNewSession
      ? { forceNewSession: true }
      : interactive
        ? { createIfNone: true }
        : { silent: true },
  );
}

// Quietly surface a badge on VS Code's Accounts icon without a modal popup.
function requestQuietGithubConsent(): void {
  void Promise.resolve(
    vscode.authentication.getSession("github", ["user:email", "read:org"], {
      createIfNone: false,
    }),
  ).catch(() => undefined);
}

function isAuthCancellation(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  return (
    err.name === "Canceled" || /did not consent|cancell?ed/i.test(err.message)
  );
}

function defaultNotifySignInPrompt(
  onAllow: () => Promise<void>,
  reason: TunnelSignInReason = "missing_session",
): Promise<void> {
  if (reason === "missing_session") {
    requestQuietGithubConsent();
  }
  const allow =
    reason === "token_rejected"
      ? "Re-authenticate GitHub"
      : "Allow GitHub Access";
  const prompt =
    reason === "token_rejected"
      ? "Dev Tunnels rejected your VS Code GitHub token. Re-authenticate your GitHub account for Private Dev Tunnels."
      : "Podium needs permission to use your VS Code GitHub account for Private Dev Tunnels.";
  // Use showErrorMessage so VS Code keeps a toast with an action button
  // visible instead of auto-collapsing it into the Notifications bell after 10-12s.
  return Promise.resolve(vscode.window.showErrorMessage(prompt, allow))
    .then(async (choice) => {
      if (choice === allow) {
        await onAllow();
      }
    })
    .catch((err) => {
      logger.warn("Private Dev Tunnel sign-in prompt failed:", err);
    });
}

interface ParsedActiveTunnels {
  entries: ActiveTunnelEntry[];
  raw: z.infer<typeof tunnelSchema>[];
}

/** GitHub authorization is scoped to the Microsoft management service. Only a
 * port-specific connect grant ever travels to the forwarded origin. */
export class VSCodeTunnelProvider implements TunnelProvider {
  private listCache?: {
    expiresAt: number;
    provider: TunnelAuthProvider;
    data: ParsedActiveTunnels;
  };
  private listInFlight?: {
    epoch: number;
    promise: Promise<ParsedActiveTunnels>;
  };
  private authEpoch = 0;
  private interactiveSignInEpoch = 0;
  private lastSignInPromptAt?: number;
  private signInAuthInFlight?: {
    forced: boolean;
    promise: Promise<boolean>;
  };
  private readonly notifySignIn?: (
    onAllow: () => Promise<void>,
    reason: TunnelSignInReason,
  ) => Promise<void> | void;

  constructor(
    private readonly session: (
      interactive: boolean,
      forceNewSession?: boolean,
    ) => PromiseLike<{ accessToken: string } | undefined> = githubSession,
    private readonly request: typeof fetch = fetch,
    private readonly now: () => number = () => Date.now(),
    options?: {
      /** Override the host-side non-blocking authorization prompt (defaults to VS Code notification when using the default VS Code session). */
      notifySignIn?: (
        onAllow: () => Promise<void>,
        reason: TunnelSignInReason,
      ) => Promise<void> | void;
    },
  ) {
    this.notifySignIn =
      options?.notifySignIn ??
      (session === githubSession ? defaultNotifySignInPrompt : undefined);
  }

  private invalidateListCache(provider?: TunnelAuthProvider): void {
    this.authEpoch += 1;
    if (!provider || this.listCache?.provider === provider) {
      this.listCache = undefined;
    }
    this.listInFlight = undefined;
  }

  clearCache(provider?: TunnelAuthProvider): void {
    this.invalidateListCache(provider);
    this.lastSignInPromptAt = undefined;
  }

  /** Prompts for interactive GitHub sign-in/consent without requiring a tunnel URL. */
  async ensureSignedIn(options?: { forceNewSession?: boolean }): Promise<void> {
    const forceNewSession = Boolean(options?.forceNewSession);
    while (this.signInAuthInFlight) {
      const joined = this.signInAuthInFlight;
      const succeeded = await joined.promise;
      if (succeeded && (!forceNewSession || joined.forced)) {
        return;
      }
      if (!forceNewSession) {
        throw signIn("missing_session");
      }
      if (joined.forced) {
        throw signIn("token_rejected");
      }
      // Joined attempt was non-forced; loop to re-check or upgrade to a forced sign-in.
    }
    const entry = {
      forced: forceNewSession,
      promise: (async (): Promise<boolean> => {
        let user: { accessToken: string } | undefined;
        try {
          user = await Promise.resolve(this.session(true, forceNewSession));
        } catch (err) {
          logger.warn("Interactive VS Code GitHub sign-in failed:", err);
          return false;
        }
        if (!user) {
          return false;
        }
        this.interactiveSignInEpoch += 1;
        this.clearCache("github");
        return true;
      })(),
    };
    this.signInAuthInFlight = entry;
    let ok: boolean;
    try {
      ok = await entry.promise;
    } finally {
      if (this.signInAuthInFlight === entry) {
        this.signInAuthInFlight = undefined;
      }
    }
    if (!ok) {
      throw signIn(forceNewSession ? "token_rejected" : "missing_session");
    }
  }

  /**
   * Triggers a throttled, non-blocking VS Code authorization prompt so the user
   * can approve GitHub access with one click instead of searching Command Palette.
   * Returns true when a notification was just surfaced or an interactive sign-in
   * from an earlier click is currently in flight.
   */
  requestSignInPrompt(options?: {
    reason?: TunnelSignInReason;
    canApply?: () => boolean;
    onSignedIn?: () => void;
  }): boolean {
    if (!this.notifySignIn) {
      return false;
    }
    if (this.signInAuthInFlight) {
      logger.debug(
        "Skipping Private Dev Tunnel sign-in prompt because interactive GitHub auth is already in flight.",
      );
      return true;
    }
    const current = this.now();
    if (
      this.lastSignInPromptAt !== undefined &&
      current - this.lastSignInPromptAt < AUTH_PROMPT_COOLDOWN_MS
    ) {
      logger.debug(
        "Skipping Private Dev Tunnel sign-in prompt during cooldown window.",
      );
      return false;
    }
    const reason = options?.reason ?? "missing_session";
    const startEpoch = this.authEpoch;
    const startSignInEpoch = this.interactiveSignInEpoch;
    this.lastSignInPromptAt = current;
    logger.info(
      `Surfacing VS Code GitHub sign-in notification for Private Dev Tunnels (${reason}).`,
    );
    const onAllow = async () => {
      if (this.signInAuthInFlight) {
        return;
      }
      if (options?.canApply && !options.canApply()) {
        return;
      }
      const entry = {
        forced: reason === "token_rejected",
        promise: (async (): Promise<boolean> => {
          if (
            reason === "token_rejected" &&
            this.interactiveSignInEpoch !== startSignInEpoch
          ) {
            // A newer interactive sign-in already succeeded since this toast was
            // surfaced; skip a redundant second OAuth prompt if the token now works.
            try {
              await this.listActive();
              if (options?.canApply && !options.canApply()) {
                return false;
              }
              this.clearCache("github");
              options?.onSignedIn?.();
              return true;
            } catch {
              // Fall through to interactive re-authentication on auth or transient errors.
            }
            if (options?.canApply && !options.canApply()) {
              return false;
            }
          }
          let user: { accessToken: string } | undefined;
          let authErr: unknown;
          try {
            user = await Promise.resolve(
              this.session(true, reason === "token_rejected"),
            );
          } catch (err) {
            authErr = err;
            logger.warn("Interactive VS Code GitHub sign-in failed:", err);
          }
          if (options?.canApply && !options.canApply()) {
            return false;
          }
          if (!user) {
            if (authErr && !isAuthCancellation(authErr)) {
              void vscode.window.showWarningMessage(
                "Could not complete GitHub sign-in for Private Dev Tunnels. Run Agent Maestro: Connect Private Dev Tunnel to try again.",
              );
            }
            return false;
          }
          this.interactiveSignInEpoch += 1;
          this.clearCache("github");
          if (reason === "token_rejected") {
            let rejectedAgain = false;
            try {
              await this.listActive();
            } catch (err) {
              if (
                err instanceof TunnelAccessError &&
                err.code === "tunnel_sign_in_required"
              ) {
                rejectedAgain = true;
              } else {
                logger.debug(
                  "Skipping post-reauth Dev Tunnels verification due to transient error:",
                  err,
                );
              }
            }
            if (options?.canApply && !options.canApply()) {
              return false;
            }
            if (rejectedAgain) {
              void vscode.window.showWarningMessage(
                "Dev Tunnels still rejected your GitHub token after re-authentication. Run Agent Maestro: Connect Private Dev Tunnel with the GitHub account that owns your Dev Tunnels.",
              );
              return false;
            }
          }
          options?.onSignedIn?.();
          void vscode.window.showInformationMessage(
            "GitHub Dev Tunnels sign-in is ready. Return to Podium to continue.",
          );
          return true;
        })(),
      };
      this.signInAuthInFlight = entry;
      try {
        await entry.promise;
      } finally {
        if (this.signInAuthInFlight === entry) {
          this.signInAuthInFlight = undefined;
        }
      }
    };
    let pending: Promise<void> | void;
    try {
      pending = this.notifySignIn(onAllow, reason);
    } catch (err) {
      if (this.authEpoch === startEpoch) {
        this.lastSignInPromptAt = undefined;
      }
      logger.warn("Private Dev Tunnel sign-in prompt failed:", err);
      return false;
    }
    void Promise.resolve(pending).catch((err) => {
      logger.warn("Private Dev Tunnel sign-in prompt failed:", err);
    });
    return true;
  }

  private async management(interactive: boolean) {
    let user: { accessToken: string } | undefined;
    try {
      user = await Promise.resolve(this.session(interactive));
    } catch (err) {
      logger.warn(
        "VS Code GitHub authentication lookup failed for Dev Tunnels:",
        err,
      );
      user = undefined;
    }
    if (!user) {
      if (!interactive) {
        logger.info(
          "Silent VS Code GitHub session unavailable for Private Dev Tunnels (extension consent or GitHub sign-in required).",
        );
      }
      throw signIn();
    }
    return async (
      route: string,
      cluster = "global",
      callSignal?: AbortSignal,
    ): Promise<unknown> => {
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
          signal: callSignal ? AbortSignal.any([callSignal, timeout]) : timeout,
        });
        if (res.status === 401 || res.status === 403) {
          logger.warn(
            `Dev Tunnels management API rejected GitHub token with HTTP ${res.status} on ${cluster}.`,
          );
          this.invalidateListCache("github");
          throw signIn("token_rejected");
        }
        if (res.status === 404) {
          throw portAbsent();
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

  private extractActiveEntries(
    rawTunnels: z.infer<typeof tunnelSchema>[],
    provider: TunnelAuthProvider,
  ): ActiveTunnelEntry[] {
    const byOrigin = new Map<string, ActiveTunnelEntry>();
    for (const tunnel of rawTunnels) {
      const id = `${tunnel.tunnelId}.${tunnel.clusterId}`;
      if (!idPattern.test(id)) {
        continue;
      }
      for (const port of tunnel.ports) {
        if (
          !Number.isInteger(port.portNumber) ||
          port.portNumber < 1 ||
          port.portNumber > 65535
        ) {
          continue;
        }
        for (const ep of tunnel.endpoints) {
          const formatted = ep.portUriFormat
            ?.replace("{port}", String(port.portNumber))
            .replace(/\/$/, "")
            .toLowerCase();
          if (!formatted) {
            continue;
          }
          const parsed = devTunnelAddress(formatted);
          if (
            !parsed ||
            parsed.origin !== formatted ||
            parsed.cluster !== tunnel.clusterId ||
            parsed.port !== port.portNumber
          ) {
            continue;
          }
          if (!byOrigin.has(parsed.origin)) {
            byOrigin.set(parsed.origin, {
              origin: parsed.origin,
              port: parsed.port,
              cluster: parsed.cluster,
              tunnelId: tunnel.tunnelId,
              id,
              provider,
            });
          }
        }
      }
    }
    return Array.from(byOrigin.values());
  }

  private async raceWithSignal<T>(
    promise: Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!signal) {
      return promise;
    }
    if (signal.aborted) {
      throw unavailable();
    }
    return await new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(unavailable());
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  private async fetchActiveTunnels(
    interactive: boolean,
    signal?: AbortSignal,
    bypassCache = false,
  ): Promise<{
    get: (route: string, cluster?: string) => Promise<unknown>;
    parsed: ParsedActiveTunnels;
  }> {
    const startEpoch = this.authEpoch;
    const rawGet = await this.management(interactive);
    const get = (route: string, cluster?: string) =>
      rawGet(route, cluster, signal);
    const current = this.now();
    if (
      !bypassCache &&
      this.authEpoch === startEpoch &&
      this.listCache &&
      this.listCache.provider === "github" &&
      this.listCache.expiresAt > current
    ) {
      return { get, parsed: this.listCache.data };
    }
    const load = async (
      callSignal?: AbortSignal,
    ): Promise<ParsedActiveTunnels> => {
      const result = listSchema.safeParse(
        await rawGet(
          "/tunnels?global=true&includePorts=true",
          "global",
          callSignal,
        ),
      );
      if (!result.success) {
        throw unavailable();
      }
      const raw: z.infer<typeof tunnelSchema>[] = [];
      for (const region of result.data.value) {
        for (const candidate of region.value ?? []) {
          const tunnel = tunnelSchema.safeParse(candidate);
          if (tunnel.success) {
            raw.push(tunnel.data);
          }
        }
      }
      const parsed: ParsedActiveTunnels = {
        raw,
        entries: this.extractActiveEntries(raw, "github"),
      };
      if (this.authEpoch === startEpoch) {
        this.listCache = {
          provider: "github",
          expiresAt: this.now() + LIST_CACHE_TTL_MS,
          data: parsed,
        };
      }
      return parsed;
    };
    if (!bypassCache && !interactive) {
      if (this.listInFlight && this.listInFlight.epoch === startEpoch) {
        return {
          get,
          parsed: await this.raceWithSignal(this.listInFlight.promise, signal),
        };
      }
      // Run the shared silent listing without binding it to a single caller's
      // AbortSignal so one cancelled browser request cannot abort another.
      const promise = load(undefined);
      const entry = { epoch: startEpoch, promise };
      if (this.authEpoch === startEpoch) {
        this.listInFlight = entry;
      }
      // Chain `.catch()` onto `.finally()` so the derived promise never emits
      // an unhandled rejection when the shared listing fails.
      void promise
        .finally(() => {
          if (this.listInFlight === entry) {
            this.listInFlight = undefined;
          }
        })
        .catch(() => undefined);
      return {
        get,
        parsed: await this.raceWithSignal(promise, signal),
      };
    }
    return { get, parsed: await load(signal) };
  }

  async listActive(signal?: AbortSignal): Promise<ActiveTunnelEntry[]> {
    const { parsed } = await this.fetchActiveTunnels(false, signal, false);
    return parsed.entries;
  }

  async find(origin: string, signal?: AbortSignal): Promise<string> {
    return (await this.lookup(origin, true, signal, true)).id;
  }

  private async lookup(
    origin: string,
    interactive: boolean,
    signal?: AbortSignal,
    bypassCache = false,
  ) {
    const target = devTunnelAddress(origin);
    if (!target || target.origin !== origin) {
      throw mismatch();
    }
    const findInRaw = (raw: z.infer<typeof tunnelSchema>[]) => {
      for (const tunnel of raw) {
        if (this.matches(origin, tunnel)) {
          return {
            target,
            tunnelId: tunnel.tunnelId,
            id: tunnel.tunnelId + "." + tunnel.clusterId,
          };
        }
      }
      return undefined;
    };

    const usedCache =
      !bypassCache &&
      !!this.listCache &&
      this.listCache.provider === "github" &&
      this.listCache.expiresAt > this.now();
    const { get, parsed } = await this.fetchActiveTunnels(
      interactive,
      signal,
      bypassCache,
    );
    const hit = findInRaw(parsed.raw);
    if (hit) {
      return { get, ...hit };
    }
    if (usedCache) {
      // Cache miss for a newly forwarded port: bypass cache once before failing.
      const fresh = await this.fetchActiveTunnels(interactive, signal, true);
      const freshHit = findInRaw(fresh.parsed.raw);
      if (freshHit) {
        return { get: fresh.get, ...freshHit };
      }
    }
    throw portAbsent();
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

  private async issueFromMatch(current: {
    get: (route: string, cluster?: string) => Promise<unknown>;
    target: { port: number; cluster: string };
    tunnelId: string;
  }): Promise<TunnelTicket> {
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
    let expiresAt = this.now() + 23 * 3600_000;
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
    if (expiresAt <= this.now() + RENEW_BEFORE_MS) {
      throw signIn();
    }
    return { token, expiresAt };
  }

  async resolveAndIssueSilent(
    origin: string,
    signal: AbortSignal,
    options?: { bypassCache?: boolean },
  ): Promise<{
    id: string;
    provider: TunnelAuthProvider;
    ticket: TunnelTicket;
  }> {
    const bypass = Boolean(options?.bypassCache);
    const hadCache =
      !bypass &&
      !!this.listCache &&
      this.listCache.provider === "github" &&
      this.listCache.expiresAt > this.now();
    const current = await this.lookup(origin, false, signal, bypass);
    try {
      const ticket = await this.issueFromMatch(current);
      return { id: current.id, provider: "github", ticket };
    } catch (err) {
      if (
        hadCache &&
        err instanceof TunnelAccessError &&
        (err.code === "tunnel_address_mismatch" ||
          err.code === "tunnel_port_not_found")
      ) {
        const fresh = await this.lookup(origin, false, signal, true);
        const ticket = await this.issueFromMatch(fresh);
        return { id: fresh.id, provider: "github", ticket };
      }
      throw err;
    }
  }

  async issue(
    origin: string,
    id: string,
    signal: AbortSignal,
    provider: TunnelAuthProvider = "github",
  ): Promise<TunnelTicket> {
    if (provider !== "github") {
      throw mismatch();
    }
    // Renewal verifies live tunnel binding against the management service
    // without serving a stale listing cache entry.
    const current = await this.lookup(origin, false, signal, true);
    if (current.id !== id) {
      throw mismatch();
    }
    return this.issueFromMatch(current);
  }
}

interface Grant {
  id: string;
  provider: TunnelAuthProvider;
  pendingUntil?: number;
  ticket?: TunnelTicket;
  request?: Promise<TunnelTicket>;
  abort?: AbortController;
}

/** Tokens live only in the host process. A local grant becomes durable only with a saved endpoint. */
export class DevTunnelAccess {
  private readonly grants = new Map<string, Grant>();
  private authGeneration = 0;
  constructor(
    private readonly provider: TunnelProvider,
    private readonly now: () => number,
  ) {}

  get generation(): number {
    return this.authGeneration;
  }

  getProvider(): TunnelProvider {
    return this.provider;
  }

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
  authProvider(origin: string): TunnelAuthProvider | undefined {
    return this.get(origin)?.provider;
  }
  origins() {
    return [...this.grants.keys()].filter((origin) => !!this.get(origin));
  }
  bind(
    origin: string,
    id: string,
    pending = false,
    authProvider: TunnelAuthProvider = "github",
    initialTicket?: TunnelTicket,
  ) {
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
      provider: authProvider,
      ...(pending ? { pendingUntil: this.now() + SETUP_WINDOW_MS } : {}),
      ...(initialTicket ? { ticket: initialTicket } : {}),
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
        provider: grant.provider,
        pendingUntil: grant.pendingUntil,
      });
    }
  }
  resetByProvider(authProvider: TunnelAuthProvider): string[] {
    this.authGeneration += 1;
    this.provider.clearCache?.(authProvider);
    const affected: string[] = [];
    for (const [origin, grant] of this.grants.entries()) {
      if (grant.provider !== authProvider) {
        continue;
      }
      if (grant.pendingUntil) {
        this.remove(origin);
      } else {
        this.reset(origin);
      }
      affected.push(origin);
    }
    return affected;
  }
  stop() {
    this.authGeneration += 1;
    this.provider.clearCache?.();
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
  requestSignInPrompt(options?: {
    reason?: TunnelSignInReason;
    canApply?: () => boolean;
    onSignedIn?: () => void;
  }): boolean {
    return this.provider.requestSignInPrompt?.(options) ?? false;
  }
  async listActive(signal?: AbortSignal): Promise<ActiveTunnelEntry[]> {
    if (!this.provider.listActive) {
      return [];
    }
    return this.provider.listActive(signal);
  }
  async resolveEphemeral(
    origin: string,
    signal: AbortSignal,
    options?: { bypassCache?: boolean },
  ): Promise<
    | { id: string; provider: TunnelAuthProvider; ticket: TunnelTicket }
    | undefined
  > {
    if (!this.provider.resolveAndIssueSilent) {
      return undefined;
    }
    return this.provider.resolveAndIssueSilent(origin, signal, options);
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
      .issue(origin, grant.id, ctrl.signal, grant.provider)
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
