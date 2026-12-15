import type { EndpointPublicView } from "../types";

/** A status event for one peer must not discard another peer's removal. */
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
      return newer.nodeId === ep.nodeId || newer.nodeId !== start?.nodeId
        ? newer
        : ep;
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
