import { needsTunnelAttention } from "../../../src/devTunnel";
import type { EndpointPublicView } from "../types";

export function isActionRequiredErrorCode(code?: string): boolean {
  return (
    code === "endpoint_incompatible" ||
    code === "confirmation_required" ||
    code === "endpoint_ip_blocked" ||
    needsTunnelAttention(code)
  );
}

/**
 * Classifies an enabled endpoint into:
 * - Action Required: user intervention is needed (credentials, identity,
 *   incompatible protocol, unconfirmed unauthenticated remote, tunnel sign-in).
 * - Offline / Sleeping: transient network/port outage (`unreachable` with
 *   retryable error such as `stream_dropped`, `tunnel_offline`,
 *   `tunnel_access_unavailable`, `endpoint_unreachable`).
 */
export function isEndpointActionRequired(ep: EndpointPublicView): boolean {
  if (!ep.enabled) {
    return false;
  }
  if (
    ep.status === "auth_error" ||
    ep.status === "secret_locked" ||
    ep.status === "node_mismatch" ||
    ep.status === "auth_required_unconfirmed"
  ) {
    return true;
  }
  return isActionRequiredErrorCode(ep.lastErrorCode);
}

export function isEndpointOffline(ep: EndpointPublicView): boolean {
  return (
    ep.enabled && ep.status === "unreachable" && !isEndpointActionRequired(ep)
  );
}
