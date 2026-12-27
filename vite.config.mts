import { domiosI18nPlugin } from "./scripts/i18n/vite-plugin-i18n.mjs";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { VitePWA } from "vite-plugin-pwa";
import { readFileSync } from "fs";
import { createRequire } from "module";

const tauriConf = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf-8"));
const require = createRequire(import.meta.url);
const { resolveBuildIdentity, isDevelopmentFrontendBuild } = require("./scripts/build-identity.cjs") as {
  resolveBuildIdentity: () => string;
  isDevelopmentFrontendBuild: (command: string, env: NodeJS.ProcessEnv) => boolean;
};
const htmlTailwindRuntime = readFileSync(require.resolve("@tailwindcss/browser"), "utf-8");

const retireDevelopmentWorker = `
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window" });
    await self.registration.unregister();
    await Promise.allSettled(windows.map(client => client.navigate(client.url)));
  })());
});
`;

function buildMetadata(buildHash: string, devFrontend: boolean): Plugin {
  return {
    name: "codeterm-build-metadata",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "build-identity.json",
        source: `${JSON.stringify({ buildHash })}\n`,
      });
      if (devFrontend) {
        this.emitFile({ type: "asset", fileName: "sw.js", source: retireDevelopmentWorker });
      }
    },
  };
}

export default defineConfig(({ command }) => {
  const buildHash = resolveBuildIdentity();
  const devFrontend = isDevelopmentFrontendBuild(command, process.env);
  return {
    // AND from the daemon's /web mount (web mirror) without path rewrites.
    base: "./",
    define: {
      __APP_VERSION__: JSON.stringify(tauriConf.version),
      __BUILD_HASH__: JSON.stringify(buildHash),
      __CODETERM_DEV__: JSON.stringify(devFrontend),
      __CODETERM_HTML_TAILWIND_RUNTIME__: JSON.stringify(htmlTailwindRuntime),
    },
    plugins: [
      // React's dev build diffs every changed prop object into the Performance track when console.timeStamp exists;
      // with hundreds of tab rows that froze typing for seconds, so the dev server hides it before React loads.
      { name: "dev-no-react-perf-track", apply: "serve", transformIndexHtml: () => [{ tag: "script", children: "console.timeStamp = undefined;", injectTo: "head-prepend" }] },
      domiosI18nPlugin(),
      react(),
      tailwindcss(),
      buildMetadata(buildHash, devFrontend),
      // injectManifest: explicit SW keeps /api/* network-only passthrough auditable.
      VitePWA({
        disable: devFrontend,
        strategies: "injectManifest",
        srcDir: "src",
        filename: "sw.ts",
        injectRegister: false,
        manifest: false,
        injectManifest: {
          globPatterns: ["**/*.{js,css,html,ico,png,svg,woff2}"],
          globIgnores: ["**/sw.ts", "**/sw.js", "**/sw.mjs"],
          maximumFileSizeToCacheInBytes: 8 * 1024 * 1024,
          rollupFormat: "iife",
        },
        devOptions: { enabled: false },
      }),
    ],
    clearScreen: false,
    // app-embed.html (native child webviews) and screenshot-overlay.html (lean zero-splash capture overlays).
    build: {
      rollupOptions: {
        input: {
          main: "index.html",
          appEmbed: "app-embed.html",
          screenshotOverlay: "screenshot-overlay.html",
        },
      },
    },
    // The repo vendors unrelated HTML under references/ and refs/; scan only the app entries.
    // qrcode is CommonJS and reached only from the lazily loaded Mesh panel; discovered late, its optimized copy
    // answers 504 "Outdated Optimize Dep" and the panel's dynamic import fails until a reload. Bundle it up front.
    optimizeDeps: { entries: ["index.html", "app-embed.html", "screenshot-overlay.html"], include: ["qrcode"] },
    server: {
      host: "127.0.0.1",
      // Per-worktree dev isolation: build.sh derives a stable per-instance port.
      port: Number(process.env.CODETERM_VITE_PORT) || 1420,
      strictPort: true,
      // `build.sh dev-front` serves the native DEV window; daemon routes stay same-origin like the static server.
      // Whole path segments only: a bare "/frontend" prefix would also swallow /frontend-release-contract.json.
      proxy: {
        "^/(api|frontend|bundled)(/|$)": {
          target: `http://127.0.0.1:${process.env.CODETERM_API_PORT || 7686}`,
          ws: true,
        },
      },
      watch: {
        ignored: ["**/src-tauri/target/**", "**/cli/target/**", "**/target-check/**", "**/target/**", "**/src-tauri/crates/**", "**/references/**", "**/refs/**", "**/apps-src/*/dist/**", "**/apps-src/*/core-dist/**"],
      },
    },
    envPrefix: ["VITE_", "TAURI_"],
  };
});
