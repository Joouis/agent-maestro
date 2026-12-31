import { useLayoutEffect, useState } from "react";

export function useNarrowLayout(): boolean {
  const [narrow, setNarrow] = useState(
    () => window.matchMedia("(width < 64rem)").matches,
  );
  useLayoutEffect(() => {
    const media = window.matchMedia("(width < 64rem)");
    const sync = () => setNarrow(media.matches);
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);
  return narrow;
}
