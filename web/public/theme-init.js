// Keep storage key ("podium.theme") and theme-color hex values in sync with web/src/theme.ts.
(() => {
  let pref = "system";
  try {
    const stored = localStorage.getItem("podium.theme");
    if (stored === "light" || stored === "dark" || stored === "system") {
      pref = stored;
    }
  } catch {
    // Ignore storage failures (e.g. blocked cookies/storage) and fall back to system.
  }
  try {
    const dark =
      pref === "dark" ||
      (pref === "system" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.classList.toggle("dark", dark);
    document.documentElement.style.colorScheme = dark ? "dark" : "light";
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute("content", dark ? "#0f172a" : "#ffffff");
    }
  } catch {
    // Ignore matchMedia / DOM failures.
  }
})();
