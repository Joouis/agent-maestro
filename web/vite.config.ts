import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

const proxyTarget =
  process.env.VITE_API_PROXY_TARGET ?? "http://127.0.0.1:23333";

export default defineConfig({
  base: "/podium/",
  // The iOS Home Screen installer may fetch icons without the private tunnel's login cookie.
  define: {
    "import.meta.env.PODIUM_TOUCH_ICON": JSON.stringify(
      readFileSync(
        new URL("./public/icons/apple-touch-icon.png", import.meta.url),
        "base64",
      ),
    ),
  },
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "podium-setup-fonts",
      apply: "build",
      generateBundle(_, bundle) {
        // The setup webview shares Podium's hashed fonts without loading its app CSS.
        let css = readFileSync(
          new URL("../assets/fonts/fonts.css", import.meta.url),
          "utf8",
        );
        for (const asset of Object.values(bundle)) {
          if (asset.type === "asset" && asset.fileName.endsWith(".woff2")) {
            css = css.replace(
              "./" + asset.names[0],
              asset.fileName.replace(/^assets\//, "./"),
            );
          }
        }
        this.emitFile({
          type: "asset",
          fileName: "assets/setup-fonts.css",
          source: css,
        });
      },
    },
    {
      name: "podium-build-id",
      apply: "build",
      // The emitted HTML includes the hashed JS and CSS paths, even for builds with the same version.
      transformIndexHtml(html) {
        const content = createHash("sha256")
          .update(html)
          .digest("hex")
          .slice(0, 8);
        return [{ tag: "meta", attrs: { name: "podium-build", content } }];
      },
    },
  ],
  server: {
    port: 5173,
    // Match the production parent page while keeping Vite's dev scripts available.
    headers: { "Content-Security-Policy": "frame-src 'self'" },
    proxy: {
      "/podium/visualization": proxyTarget,
      "/api": {
        target: proxyTarget,
        changeOrigin: true,
      },
      "/health": {
        target: proxyTarget,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: "../dist/web",
    emptyOutDir: true,
    sourcemap: false,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "react-vendor",
              test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
              priority: 20,
            },
            {
              name: "markdown-vendor",
              test: /node_modules[\\/](react-markdown|remark-|rehype-|unified|micromark|mdast-|hast-|unist-|vfile|property-information|comma-separated-tokens|space-separated-tokens|decode-named-character-reference|character-entities)/,
              priority: 15,
            },
          ],
        },
      },
    },
  },
});
