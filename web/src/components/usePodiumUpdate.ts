import { useCallback, useEffect, useRef, useState } from "react";

import { version } from "../../../package.json";
import { fetchEndpoints } from "../api";

export function podiumBuild(page: Document = document): string | undefined {
  return page
    .querySelector<HTMLMetaElement>('meta[name="podium-build"]')
    ?.content.trim();
}

async function hostBuildChanged(
  loaded: string,
  signal: AbortSignal,
): Promise<boolean | undefined> {
  // The primary serves the page even while Doctor is inspecting a peer.
  const response = await fetch("/podium", {
    cache: "no-store",
    redirect: "error",
    signal,
  });
  if (
    !response.ok ||
    !response.headers.get("content-type")?.includes("text/html")
  )
    return undefined;
  const page = new DOMParser().parseFromString(
    await response.text(),
    "text/html",
  );
  const build = podiumBuild(page);
  if (build) return build !== loaded;

  // Older Podium hosts predate the build marker. Ignore tunnel login pages.
  if (page.title !== "Podium — Agent Maestro" || !page.getElementById("root"))
    return undefined;
  // A production shell without our marker predates it, even at the same AM version.
  if (page.querySelector('script[type="module"][src^="/podium/assets/"]'))
    return true;
  const { local } = await fetchEndpoints(signal);
  return local?.version ? local.version !== version : undefined;
}

export function usePodiumUpdate(authorized: boolean, doctorOpen: boolean) {
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const request = useRef<AbortController | null>(null);

  const checkForUpdate = useCallback(async () => {
    const loaded = podiumBuild();
    if (!authorized || !loaded || document.visibilityState === "hidden") return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    try {
      const changed = await hostBuildChanged(loaded, controller.signal);
      if (!controller.signal.aborted && changed !== undefined)
        setUpdateAvailable(changed);
    } catch {
      // A failed check cannot disprove a mismatch seen before suspension.
    }
  }, [authorized]);

  useEffect(() => {
    if (!authorized) {
      setUpdateAvailable(false);
      return;
    }
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) void checkForUpdate();
    };
    document.addEventListener("visibilitychange", checkForUpdate);
    window.addEventListener("pageshow", onShow);
    return () => {
      request.current?.abort();
      document.removeEventListener("visibilitychange", checkForUpdate);
      window.removeEventListener("pageshow", onShow);
    };
  }, [authorized, checkForUpdate]);

  useEffect(() => {
    if (doctorOpen) void checkForUpdate();
  }, [doctorOpen, checkForUpdate]);

  return { updateAvailable, checkForUpdate };
}
