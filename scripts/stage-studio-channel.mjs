import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runtimeFileAllowed, runtimeFiles } from "./plugin-runtime-files.mjs";
import { validateCoreAppVersion } from "./check-core-app-budgets.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const minimumHost = "1.24.0";
const studios = ["audio-studio", "video-studio"];
const baseRules = ["plugin.json", "plugin.js", "runtime-files.txt", "app/", "app/src/", "app/node_modules/playwright-core/", "app/node_modules/workerpool/", "app/node_modules/workerpool/src/", "app/node_modules/minisearch/"];

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function validatePayload(slug) {
  const source = path.join(root, "apps-src", slug);
  const payload = path.join(source, "core-dist");
  const manifestBytes = fs.readFileSync(path.join(source, "domios-app.json"));
  if (!manifestBytes.equals(fs.readFileSync(path.join(payload, "domios-app.json")))) throw new Error(`${slug}: stale built manifest`);
  const app = JSON.parse(manifestBytes);
  if (app.slug !== slug || !app.backend?.cmd || !Array.isArray(app.backend.args) || !Number.isSafeInteger(app.revision ?? 1) || (app.revision ?? 1) < 1 || (app.revision ?? 1) >= Number.MAX_SAFE_INTEGER) throw new Error(`${slug}: invalid app manifest`);
  for (const relative of [app.entry ?? "index.html", "SKILL.md", ...app.backend.args]) {
    if (!fs.statSync(path.join(payload, relative), { throwIfNoEntry: false })?.isFile()) throw new Error(`${slug}: missing runtime file ${relative}`);
  }
  const packageJson = JSON.parse(fs.readFileSync(path.join(source, "package.json"), "utf8"));
  validateCoreAppVersion(slug, app.version);
  if (typeof app.version !== "string" || app.version !== packageJson.version) throw new Error(`${slug}: app and package versions must match`);
  return { slug, payload, app, packageJson };
}

function copyPayload(source, destination, rules, relative = "") {
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error(`symlink in built payload: ${child}`);
    if (entry.isDirectory()) {
      if (!entry.name.startsWith(".") && !["target", "tests", "fixtures"].includes(entry.name)) copyPayload(path.join(source, entry.name), destination, rules, child);
    } else if (entry.isFile() && runtimeFileAllowed(`app/${child}`, rules)) {
      const target = path.join(destination, child);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(source, entry.name), target);
    }
  }
}

function stageStudio(output, { slug, payload, app, packageJson }) {
  const directory = path.join(output, slug);
  fs.mkdirSync(directory);
  const assets = path.join(payload, "assets");
  const assetRules = fs.existsSync(assets) ? fs.readdirSync(assets, { withFileTypes: true })
    .filter(entry => entry.isFile() && /\.(ts|tsx)$/.test(entry.name))
    .map(entry => `app/assets/${entry.name}`) : [];
  const rules = [...baseRules, ...assetRules];
  copyPayload(payload, path.join(directory, "app"), rules);
  const backend = {
    command: app.backend.cmd,
    args: app.backend.args,
    mount: app.backend.mount,
    ...(app.backend.health ? { healthPath: app.backend.health } : {}),
  };
  const bundledApp = {
    slug, title: app.title, description: app.description, icon: app.icon, dir: "app",
    entry: app.entry ?? "index.html", openHandles: app.open_handles ?? [], opens: app.opens ?? [],
    when: app.when ?? [], cli: app.cli, skill: app.skill, embeds: app.embeds ?? [],
    audience: app.audience, revision: app.revision ?? 1, backend,
  };
  writeJson(path.join(directory, "plugin.json"), {
    id: slug, version: packageJson.version, minCodeterm: minimumHost, hostApi: 2, hostIoJobs: true,
    displayName: app.title, description: app.description, entry: "plugin.js", apps: [bundledApp],
  });
  writeJson(path.join(directory, "package.json"), { name: `domios-${slug}`, version: packageJson.version, private: true });
  fs.writeFileSync(path.join(directory, "plugin.js"), "module.exports.default = {};\n");
  fs.writeFileSync(path.join(directory, "runtime-files.txt"), `${rules.join("\n")}\n`);
  const included = new Set(runtimeFiles(directory));
  for (const relative of [`app/${bundledApp.entry}`, "app/SKILL.md", ...backend.args.map(arg => `app/${arg}`)]) {
    if (!included.has(relative)) throw new Error(`${slug}: channel runtime excludes ${relative}`);
  }
  const channelApp = {
    slug,
    title: app.title,
    description: app.description,
    icon: app.icon,
    when: app.when ?? [],
    ...(app.opens?.length ? { opens: app.opens } : {}),
    ...(app.audience ? { audience: app.audience } : {}),
    hasBackend: Boolean(backend),
  };
  return { id: slug, path: slug, version: packageJson.version, minCodeterm: minimumHost, apps: [channelApp] };
}

const output = process.argv[2];
if (!output || process.argv.length !== 3) throw new Error("Usage: node scripts/stage-studio-channel.mjs OUTPUT_DIRECTORY");
const prepared = studios.map(validatePayload);
const target = path.resolve(output);
fs.mkdirSync(target);
const plugins = prepared.map(item => stageStudio(target, item));
writeJson(path.join(target, "channel.json"), { schemaVersion: 1, name: "codeterm-plugins", displayName: "Domios plugins", plugins });
console.log(`Prepared studio channel files in ${target}; publication is a separate operation.`);
