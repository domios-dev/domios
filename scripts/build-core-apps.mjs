import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { build as viteBuild } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { syncBuildDirectory } from "./build-artifacts.cjs";

/** Discovers every preinstalled core app under `apps/<slug>/` with a `domios-app.json` + `index.html`. */
function discoverCoreApps(root) {
  const appsRoot = path.join(root, "apps");
  if (!fs.existsSync(appsRoot)) return [];
  return fs
    .readdirSync(appsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ slug: entry.name, dir: path.join(appsRoot, entry.name) }))
    .filter(
      ({ dir }) =>
        fs.existsSync(path.join(dir, "domios-app.json")) &&
        fs.existsSync(path.join(dir, "index.html")),
    )
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

export async function buildCoreApps({ root = process.cwd() } = {}) {
  const apps = discoverCoreApps(root);
  if (apps.length === 0) return 0;

  const require = createRequire(path.join(root, "package.json"));
  const htmlTailwindRuntime = fs.readFileSync(require.resolve("@tailwindcss/browser"), "utf8");
  const cache = path.join(root, "node_modules/.cache");
  fs.mkdirSync(cache, { recursive: true });

  for (const app of apps) {
    const staging = fs.mkdtempSync(path.join(cache, `codeterm-core-app-${app.slug}-`));
    try {
      await viteBuild({
        configFile: false,
        root: app.dir,
        base: "./",
        define: {
          __CODETERM_HTML_TAILWIND_RUNTIME__: JSON.stringify(htmlTailwindRuntime),
        },
        plugins: [react(), tailwindcss()],
        build: {
          outDir: staging,
          emptyOutDir: true,
        },
        logLevel: "warn",
      });
      syncBuildDirectory(staging, path.join(app.dir, "dist"));
      console.log(`built core app ${app.slug} -> apps/${app.slug}/dist/`);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  buildCoreApps().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
}
