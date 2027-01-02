import type { z } from "zod";

import type { TunnelTicket } from "./devTunnelAccess";

export type PeerNonGetMethod = "POST" | "PUT" | "PATCH" | "DELETE";
export type PeerHttpMethod = "GET" | PeerNonGetMethod;
export type PeerRequestKind = "read" | "mutation";

export type PeerRequestPath =
  string | ((features: readonly string[] | undefined) => string);

export interface PeerRequiredFeature {
  feature: string;
  message: string;
}

interface PeerJsonRequestBase<T> {
  path: PeerRequestPath;
  body?: unknown;
  schema: z.ZodType<T>;
  timeoutMs?: number;
  maxBodyBytes?: number;
  historyPage?: boolean;
  signal?: AbortSignal;
  forceVerify?: boolean;
  requireAdmin?: boolean;
  requiredFeature?: PeerRequiredFeature;
  rejected?: TunnelTicket;
}

/**
 * Compile-time contract for peer JSON requests:
 * - `GET` requests are always reads (`kind?: "read"`).
 * - Non-`GET` requests (`POST` / `PUT` / `PATCH` / `DELETE`) MUST explicitly
 *   declare `kind: "read" | "mutation"` so write operations cannot accidentally
 *   default to read timeouts/retry policies, while read-only POST endpoints
 *   (e.g. projects lookup, resource preview, task output, reply status) remain
 *   explicitly marked as reads.
 */
export type PeerGetJsonRequest<T> = PeerJsonRequestBase<T> & {
  method?: "GET";
  kind?: "read";
};

export type PeerNonGetJsonRequest<T> = PeerJsonRequestBase<T> & {
  method: PeerNonGetMethod;
  kind: PeerRequestKind;
};

export type PeerJsonRequest<T> =
  PeerGetJsonRequest<T> | PeerNonGetJsonRequest<T>;

export type PeerRequestPolicyInput =
  | {
      method?: "GET";
      kind?: "read";
      rejected?: TunnelTicket;
    }
  | {
      method: PeerNonGetMethod;
      kind: PeerRequestKind;
      rejected?: TunnelTicket;
    };

export interface ResolvedPeerRequestPolicy {
  method: PeerHttpMethod;
  kind: PeerRequestKind;
  isMutation: boolean;
  /**
   * Only unretried `GET` reads may automatically renew a rejected Dev Tunnel
   * ticket and replay the HTTP request. Non-`GET` requests (including read-only
   * `POST`s with JSON bodies) are never automatically replayed here.
   */
  canRetryOnRejectedTicket: boolean;
}

export function resolvePeerRequestPolicy(
  input: PeerRequestPolicyInput,
): ResolvedPeerRequestPolicy {
  switch (input.method) {
    case undefined:
    case "GET":
      return {
        method: "GET",
        kind: "read",
        isMutation: false,
        canRetryOnRejectedTicket: !input.rejected,
      };
    case "POST":
    case "PUT":
    case "PATCH":
    case "DELETE":
      return {
        method: input.method,
        kind: input.kind,
        isMutation: input.kind === "mutation",
        canRetryOnRejectedTicket: false,
      };
  }
}
