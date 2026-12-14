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
import { createRequire } from "node:module";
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
import { dirname, join, posix, resolve } from "node:path";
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

const EXCLUDED_SDK_PLATFORM_PACKAGES = [
  "@anthropic-ai/claude-agent-sdk-darwin-arm64",
  "@anthropic-ai/claude-agent-sdk-darwin-x64",
  "@anthropic-ai/claude-agent-sdk-linux-arm64",
  "@anthropic-ai/claude-agent-sdk-linux-arm64-musl",
  "@anthropic-ai/claude-agent-sdk-linux-x64",
  "@anthropic-ai/claude-agent-sdk-linux-x64-musl",
  "@anthropic-ai/claude-agent-sdk-win32-arm64",
  "@anthropic-ai/claude-agent-sdk-win32-x64",
];

function normalizeLf(text) {
  return text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

function sha256Normalized(text) {
  return createHash("sha256").update(Buffer.from(normalizeLf(text), "utf8")).digest("hex");
}

function assertNoForbiddenSdkPlatformPackages(pluginDir) {
  for (const base of [pluginDir, repo]) {
    const scopeDir = resolve(base, "node_modules", "@anthropic-ai");
    if (!existsSync(scopeDir)) continue;
    for (const entry of readdirSync(scopeDir)) {
      if (entry.startsWith("claude-agent-sdk-")) {
        throw new Error(`forbidden optional SDK platform package installed: ${resolve(scopeDir, entry)}`);
      }
    }
  }
}

function resolvePackageJsonPath(pluginDir, pkgName, pluginRequire) {
  const segments = pkgName.split("/");
  for (const base of [pluginDir, repo]) {
    const candidate = resolve(base, "node_modules", ...segments, "package.json");
    if (existsSync(candidate)) return candidate;
  }
  return pluginRequire.resolve(`${pkgName}/package.json`);
}

async function buildSdkRuntime() {
  const manifestPath = resolve(pluginDir, "plugin.json");
  if (!existsSync(manifestPath)) return;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const sdkRuntime = manifest?.capabilities?.agentRuntime?.sdkRuntime;
  if (!sdkRuntime) return;

  const pluginPkgPath = resolve(pluginDir, "package.json");
  const pluginPkg = JSON.parse(readFileSync(pluginPkgPath, "utf8"));
  const declaredDeps = pluginPkg.dependencies || {};
  const sdkPackage = sdkRuntime.sdkPackage;
  const expectedVersion = sdkRuntime.sdkVersion;
  if (declaredDeps[sdkPackage] !== expectedVersion) {
    throw new Error(
      `${pluginPath}/package.json must exact-pin ${sdkPackage}@${expectedVersion} in dependencies (found ${declaredDeps[sdkPackage] ?? "absent"})`,
    );
  }
  assertNoForbiddenSdkPlatformPackages(pluginDir);

  const pluginRequire = createRequire(pluginPkgPath);
  const sdkPkgJsonPath = resolvePackageJsonPath(pluginDir, sdkPackage, pluginRequire);
  const sdkPkgJson = JSON.parse(readFileSync(sdkPkgJsonPath, "utf8"));
  if (sdkPkgJson.version !== expectedVersion) {
    throw new Error(
      `Installed ${sdkPackage} version ${sdkPkgJson.version} does not match pinned ${expectedVersion}; run pnpm install`,
    );
  }

  const peers = {};
  for (const peerName of Object.keys(sdkPkgJson.peerDependencies || {}).sort()) {
    if (sdkPkgJson.peerDependenciesMeta?.[peerName]?.optional === true) continue;
    const declaredPeer = declaredDeps[peerName];
    if (typeof declaredPeer !== "string" || !/^\d+\.\d+\.\d+$/.test(declaredPeer)) {
      throw new Error(
        `${pluginPath}/package.json must exact-pin peer dependency ${peerName} for ${sdkPackage} (found ${declaredPeer ?? "absent"})`,
      );
    }
    const peerPkgJson = JSON.parse(
      readFileSync(resolvePackageJsonPath(pluginDir, peerName, pluginRequire), "utf8"),
    );
    if (peerPkgJson.version !== declaredPeer) {
      throw new Error(
        `Installed peer ${peerName}@${peerPkgJson.version} differs from pinned ${declaredPeer}; run pnpm install`,
      );
    }
    peers[peerName] = peerPkgJson.version;
  }

  const scriptDirRel = posix.dirname(sdkRuntime.bundleScript);
  const vendorDir = resolve(pluginDir, scriptDirRel, "vendor");
  const entryName = "claude-agent-sdk.mjs";
  const outBundle = resolve(vendorDir, entryName);
  const outManifest = resolve(vendorDir, "claude-agent-sdk.manifest.json");

  const blockPlatformPackages = {
    name: "block-claude-sdk-platform-binaries",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^@anthropic-ai\/claude-agent-sdk-/ }, (args) => ({
        path: args.path,
        namespace: "domios-excluded-sdk-platform",
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "domios-excluded-sdk-platform" }, (args) => ({
        contents: `throw new Error(${JSON.stringify(`Excluded optional Claude SDK platform binary package ${args.path}; Domios requires an explicit installed claude executable.`)});`,
        loader: "js",
      }));
    },
  };

  const result = await build({
    stdin: {
      contents: `export * from ${JSON.stringify(sdkPackage)};\n`,
      resolveDir: pluginDir,
      loader: "js",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node18",
    minify: true,
    sourcemap: false,
    write: false,
    logLevel: "warning",
    banner: {
      js: 'import { createRequire as __domiosCreateRequire } from "node:module"; if (typeof globalThis.require === "undefined") { globalThis.require = __domiosCreateRequire(import.meta.url); }',
    },
    plugins: [blockPlatformPackages],
  });

  const bundleText = normalizeLf(result.outputFiles.map((f) => f.text).join(""));
  const digest = sha256Normalized(bundleText);
  const vendorManifest = {
    schema: 1,
    package: sdkPackage,
    version: expectedVersion,
    entry: entryName,
    sha256: digest,
    minHostRuntimeVersion: sdkRuntime.minHostRuntimeVersion,
    peers,
    excludedPlatformPackages: EXCLUDED_SDK_PLATFORM_PACKAGES,
  };

  mkdirSync(vendorDir, { recursive: true });
  writeGenerated(outBundle, bundleText);
  writeGenerated(outManifest, `${JSON.stringify(vendorManifest, null, 2)}\n`);
  console.log(
    `built ${id} sdk runtime -> ${pluginPath}/${scriptDirRel}/vendor/${entryName} (${(bundleText.length / 1024).toFixed(1)} KB, sha256:${digest.slice(0, 12)})`,
  );
}

if (syncOnly) {
  syncRuntimeInstall();
} else {
  await buildLogic();
  await buildUi();
  await buildSdkRuntime();
  if (syncRuntime) syncRuntimeInstall();
}
