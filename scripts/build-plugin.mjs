// Caller: package.json script; scripts check-plugin-bundles.mjs, check-plugin.mjs, ci-scope.mjs; skill build
// Builds a plugin from TypeScript: both halves in one pass.
//
//   node scripts/build-plugin.mjs <id>
//   node scripts/build-plugin.mjs <id> --sync-runtime
//
// Logic: esbuild plugins/<id>/src/plugin.ts → plugins/<id>/plugin.js, a CJS
// module the QuickJS loader accepts (it wraps the source in an IIFE exposing
// `module`/`exports`, runs it, then reads `module.exports.default`). Author
// source ends with `export default plugin`; CJS output assigns it to
// `module.exports.default`. QuickJS has no console/fetch/timers — the SDK is
// type-only so nothing of the sort is pulled in.
//
// UI (if plugins/<id>/ui/src/main.tsx exists): a SPLIT, cacheable bundle —
// ui/app-<hash>.js (content-hashed) + a tiny ui/index.html that loads it via an
// external <script>. Stale app-*.js are removed. The __CT_NONCE__ placeholders
// the view route swaps per-load are preserved.
//
// --sync-runtime copies the runtime allowlist into ~/.domios/plugins/<id> and
// ~/.domios/channels/codeterm-core/<id>, drops stale ui/app-*.js, and writes
// system_channel provenance. Reserved system ids refuse `domios plugin install
// --from-dir`; this is the Orchestrator path that refreshes live UI without
// Domios install-local. Version bumps without a rebuild leave index.html on an
// old hash — rebuild first, then sync.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import {
  writeFileSync,
  readFileSync,
  mkdirSync,
  existsSync,
  readdirSync,
  unlinkSync,
  copyFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runtimeFiles } from "./plugin-runtime-files.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const id = process.argv[2];
const syncRuntime = process.argv.includes("--sync-runtime");
const syncOnly = process.argv.includes("--sync-runtime-only");
if (!id || process.argv.slice(3).some((arg) => arg !== "--sync-runtime" && arg !== "--sync-runtime-only")) {
  console.error("usage: node scripts/build-plugin.mjs <id> [--sync-runtime | --sync-runtime-only]");
  process.exit(1);
}

function writeGenerated(file, text) {
  if (existsSync(file) && readFileSync(file, "utf8").replaceAll("\r\n", "\n") === text.replaceAll("\r\n", "\n")) return;
  writeFileSync(file, text);
}

const shortHash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 12);
const candidates = [id, `provider-${id}`].map((name) => resolve(repo, `plugins/${name}`));
const pluginDir = candidates.find((directory) => existsSync(resolve(directory, "src/plugin.ts")));
if (!pluginDir) {
  console.error(`no logic entry for plugin: ${id}`);
  process.exit(1);
}
const pluginPath = pluginDir.slice(repo.length + 1).replaceAll("\\", "/");

async function buildLogic() {
  const entry = resolve(pluginDir, "src/plugin.ts");
  const out = resolve(pluginDir, "plugin.js");
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    // CJS so the loader's `module.exports.default` read works; neutral platform
    // and es2020 keep it QuickJS-safe (no node/browser globals, no console).
    format: "cjs",
    platform: "neutral",
    target: "es2020",
    write: false,
    logLevel: "warning",
  });
  const js = result.outputFiles.map((f) => f.text).join("");
  writeGenerated(out, js);
  console.log(`built ${id} logic → ${pluginPath}/plugin.js (${(js.length / 1024).toFixed(1)} KB)`);
}

async function buildUi() {
  const entry = resolve(pluginDir, "ui/src/main.tsx");
  if (!existsSync(entry)) return;
  const uiDir = resolve(pluginDir, "ui");

  const result = await build({
    entryPoints: [entry],
    bundle: true,
    format: "iife",
    jsx: "automatic",
    minify: true,
    write: false,
    outdir: uiDir,
    loader: { ".svg": "text", ".css": "css" },
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "warning",
  });

  let js = "";
  let css = "";
  for (const f of result.outputFiles) {
    if (f.path.endsWith(".css")) css += f.text;
    else js += f.text;
  }

  const hash = shortHash(js);
  const jsName = `app-${hash}.js`;

  // Drop stale app-*.js so the dir holds exactly one hashed bundle.
  for (const f of readdirSync(uiDir)) {
    if (/^app-[0-9a-f]+\.js$/.test(f) && f !== jsName) {
      unlinkSync(resolve(uiDir, f));
    }
  }

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style nonce="__CT_NONCE__">html,body{margin:0;background:var(--ct-bg,#14141c);color:var(--ct-fg,#e8e8ef)}${css}</style>
</head>
<body>
<div id="ct-root"></div>
<script nonce="__CT_NONCE__" src="./${jsName}"></script>
</body>
</html>`;

  mkdirSync(uiDir, { recursive: true });
  writeGenerated(resolve(uiDir, jsName), js);
  writeGenerated(resolve(uiDir, "index.html"), html);
  console.log(
    `built ${id} ui → ${pluginPath}/ui/{${jsName} (${(js.length / 1024).toFixed(1)} KB), index.html (${(html.length / 1024).toFixed(1)} KB)}`,
  );
}

function syncRuntimeInstall() {
  const manifest = JSON.parse(readFileSync(resolve(pluginDir, "plugin.json"), "utf8"));
  const pluginId = manifest.id;
  const version = manifest.version;
  const files = runtimeFiles(pluginDir);
  const home = process.env.USERPROFILE || process.env.HOME || homedir();
  const destinations = [
    join(home, ".domios", "plugins", pluginId),
    join(home, ".domios", "channels", "codeterm-core", pluginId),
  ];
  const stamp = new Date().toISOString();
  for (const dest of destinations) {
    mkdirSync(join(dest, "ui"), { recursive: true });
    const uiDest = join(dest, "ui");
    for (const name of readdirSync(uiDest)) {
      if (/^app-.*\.js$/.test(name)) unlinkSync(join(uiDest, name));
    }
    for (const relative of files) {
      const target = join(dest, ...relative.split("/"));
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(resolve(pluginDir, relative), target);
    }
    writeFileSync(
      join(dest, ".codeterm-install.json"),
      `${JSON.stringify(
        {
          source: {
            kind: "system_channel",
            channel: "codeterm-core",
            path: dest,
          },
          last_change: {
            kind: "updated",
            to_version: version,
            channel: "codeterm-core",
            time: stamp,
          },
        },
        null,
        2,
      )}\n`,
    );
    console.log(`synced ${pluginId} ${version} → ${dest}`);
  }
}

if (syncOnly) {
  syncRuntimeInstall();
} else {
  await buildLogic();
  await buildUi();
  if (syncRuntime) syncRuntimeInstall();
}
