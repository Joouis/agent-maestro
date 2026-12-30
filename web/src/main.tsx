import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App";
import "./index.css";

function isStandalonePwa(): boolean {
  if (typeof window === "undefined") return false;
  const nav = navigator as Navigator & { standalone?: boolean };
  return (
    nav.standalone === true ||
    Boolean(window.matchMedia?.("(display-mode: standalone)").matches)
  );
}

// iOS standalone PWAs still allow pinch gestures even with touch-action: pan-x pan-y.
if (
  typeof window !== "undefined" &&
  window.matchMedia?.("(pointer: coarse)").matches &&
  isStandalonePwa()
) {
  const preventGesture = (event: Event) => {
    event.preventDefault();
  };
  document.addEventListener("gesturestart", preventGesture, { passive: false });
  document.addEventListener("gesturechange", preventGesture, {
    passive: false,
  });
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
