import type { EndpointPublicView } from "../types";

const CONFIG_FIELDS = [
  "name",
  "baseUrl",
  "hasApiKey",
  "replacedEndpointId",
  "createdAt",
  "updatedAt",
] as const;

/** A status event for one peer must not discard another peer's removal or newer config. */
export function mergeEndpointSnapshot(
  original: ReadonlyMap<string, EndpointPublicView>,
  current: EndpointPublicView[],
  snapshot: EndpointPublicView[],
  deleted: ReadonlySet<string>,
) {
  const live = new Map(current.map((ep) => [ep.id, ep]));
  const next = snapshot
    .filter((ep) => !deleted.has(ep.id))
    .map((ep) => {
      const newer = live.get(ep.id),
        start = original.get(ep.id);
      if (!newer || newer === start) return ep;
      // An explicit owner change since the request started beats a stale snapshot.
      const keepNewerOwner =
        newer.nodeId === ep.nodeId || newer.nodeId !== start?.nodeId;
      if (!keepNewerOwner) return ep;
      // Preserve snapshot configuration unless this tab explicitly edited config after request start.
      const localConfigEdited =
        !start || CONFIG_FIELDS.some((key) => newer[key] !== start[key]);
      if (localConfigEdited) return newer;
      return {
        ...newer,
        name: ep.name,
        baseUrl: ep.baseUrl,
        hasApiKey: ep.hasApiKey,
        replacedEndpointId: ep.replacedEndpointId,
        createdAt: ep.createdAt,
        updatedAt: ep.updatedAt,
      };
    });
  for (const ep of current)
    if (
      !original.has(ep.id) &&
      !next.some((item) => item.id === ep.id) &&
      !deleted.has(ep.id)
    )
      next.push(ep);
  return next;
}
