import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App";
import "./index.css";

// iOS Safari / standalone PWA ignores user-scalable=no for pinch gestures.
if (
  typeof window !== "undefined" &&
  window.matchMedia?.("(pointer: coarse)").matches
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
