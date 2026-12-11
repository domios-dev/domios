import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { build as viteBuild } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { syncBuildDirectory } from "./build-artifacts.cjs";
import { checkCoreAppBudgets } from "./check-core-app-budgets.mjs";

function runPnpm(dir, args) {
  const command = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  const result = spawnSync(command, args, {
    cwd: dir,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: args[0] === "install" ? { ...process.env, CI: "true" } : process.env,
  });
  if (result.status !== 0) throw new Error(`pnpm ${args.join(" ")} failed in ${dir}: ${result.error ?? result.status}`);
}

function copyRuntime(source, target) {
  fs.cpSync(source, target, {
    recursive: true,
    dereference: true,
    filter: (file) => !/(?:^|[\\/])(?:__tests__|tests?|__mocks__)$|\.map$|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file),
  });
}

async function buildStudios(root, slugs) {
  for (const slug of slugs) {
    const dir = path.join(root, "apps-src", slug);
    runPnpm(dir, ["install", "--ignore-workspace", "--frozen-lockfile"]);
    runPnpm(dir, ["--ignore-workspace", "build"]);
    const output = path.join(dir, "core-dist");
    fs.rmSync(output, { recursive: true, force: true });
    if (slug === "audio-studio") {
      const { stageBundle } = await import(pathToFileURL(path.join(dir, "scripts", "stage-bundle.mjs")).href);
      stageBundle({ rootDir: dir, outDir: output });
    } else if (slug === "video-studio") {
      fs.mkdirSync(output, { recursive: true });
      for (const name of ["index.html", "assets"]) copyRuntime(path.join(dir, "dist", name), path.join(output, name));
      copyRuntime(path.join(dir, "dist", "server"), path.join(output, "dist", "server"));
      for (const starter of ["clean-bottom-caption", "karaoke-word-highlight", "title-lower-third"]) {
        for (const name of ["overlay.html", "overlay.json"]) {
          copyRuntime(path.join(dir, "starters", "overlays", starter, name), path.join(output, "dist", "starters", "overlays", starter, name));
        }
      }
      copyRuntime(path.join(dir, "docs", "TIMELINE-FORMAT.md"), path.join(output, "docs", "TIMELINE-FORMAT.md"));
      for (const name of ["domios-app.json", "SKILL.md", "bin"]) copyRuntime(path.join(dir, name), path.join(output, name));
      copyRuntime(path.join(dir, "src", "cli"), path.join(output, "src", "cli"));
      copyRuntime(path.join(dir, "node_modules", "playwright-core"), path.join(output, "node_modules", "playwright-core"));
    } else {
      throw new Error(`No runtime packaging recipe for core app ${slug}`);
    }
    console.log(`built core app ${slug} -> apps-src/${slug}/core-dist/`);
  }
}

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

function coreViteConfig(app, outDir, htmlTailwindRuntime, watch = false) {
  return {
    configFile: false,
    root: app.dir,
    base: "./",
    define: { __CODETERM_HTML_TAILWIND_RUNTIME__: JSON.stringify(htmlTailwindRuntime) },
    plugins: [react(), tailwindcss()],
    build: { outDir, emptyOutDir: !watch, ...(watch ? { watch: {} } : {}) },
    logLevel: "warn",
  };
}

export async function watchCoreApp({ root = process.cwd(), slug } = {}) {
  const app = discoverCoreApps(root).find(candidate => candidate.slug === slug);
  if (!app) throw new Error(`Unknown core app: ${slug}`);
  const require = createRequire(path.join(root, "package.json"));
  const htmlTailwindRuntime = fs.readFileSync(require.resolve("@tailwindcss/browser"), "utf8");
  const watcher = await viteBuild(coreViteConfig(app, path.join(app.dir, "dist"), htmlTailwindRuntime, true));
  watcher.on("event", event => {
    if (event.code === "ERROR") console.error(event.error);
    if (event.code === "END") console.log(`updated core app ${slug} -> apps/${slug}/dist/`);
  });
  return watcher;
}

export async function buildCoreApps({ root = process.cwd() } = {}) {
  const apps = discoverCoreApps(root);
  const declared = JSON.parse(fs.readFileSync(path.join(root, "core-apps.json"), "utf8"));
  const actual = apps.map((app) => app.slug);
  if (JSON.stringify([...actual].sort()) !== JSON.stringify([...declared.apps].sort())) {
    throw new Error(`Core app sources differ from core-apps.json: ${actual.join(", ")}`);
  }

  const require = createRequire(path.join(root, "package.json"));
  const htmlTailwindRuntime = fs.readFileSync(require.resolve("@tailwindcss/browser"), "utf8");
  const cache = path.join(root, "node_modules/.cache");
  fs.mkdirSync(cache, { recursive: true });

  for (const app of apps) {
    const staging = fs.mkdtempSync(path.join(cache, `codeterm-core-app-${app.slug}-`));
    try {
      await viteBuild(coreViteConfig(app, staging, htmlTailwindRuntime));
      syncBuildDirectory(staging, path.join(app.dir, "dist"));
      console.log(`built core app ${app.slug} -> apps/${app.slug}/dist/`);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }
  await buildStudios(root, declared.studios);
  const budgets = JSON.parse(fs.readFileSync(path.join(root, "scripts/core-app-budgets.json"), "utf8"));
  console.log(`Core app bundles: ${checkCoreAppBudgets(root, budgets)} bytes`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args[0] === "--watch" && args.length === 2) {
    watchCoreApp({ slug: args[1] }).then(watcher => {
      const stop = () => { void watcher.close().then(() => { process.exitCode = 0; }); };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    }, error => { console.error(error); process.exitCode = 1; });
  } else if (args.length === 0) {
    buildCoreApps().then(code => { process.exitCode = code; }, error => { console.error(error); process.exitCode = 1; });
  } else {
    console.error("Usage: node scripts/build-core-apps.mjs [--watch SLUG]");
    process.exitCode = 1;
  }
}
