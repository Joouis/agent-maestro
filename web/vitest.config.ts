import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// Keep standalone from `vite.config.ts` so unit tests skip `@tailwindcss/vite`
// CSS scanning and run without full stylesheet compilation overhead.
export default defineConfig({
  plugins: [react()],
  test: {
    environment: "happy-dom",
    include: ["src/**/*.test.{ts,tsx}"],
    restoreMocks: true,
    clearMocks: true,
  },
});
