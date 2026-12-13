// Caller: CI plugin-release.yml, tests-fast.yml; scripts ci-scope.mjs; skill github-release
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { channelPlugins } from "./plugin-release-metadata.mjs";

const root = path.resolve(import.meta.dirname, "..");
const plugin = channelPlugins(root).find((entry) => entry.id === process.argv[2]);
if (!plugin) throw new Error("Usage: node scripts/check-plugin.mjs <official-plugin-id>");

function node(...args) {
  execFileSync(process.execPath, args, { cwd: root, stdio: "inherit" });
}

function tests(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? tests(file) : /\.test\.[cm]?[jt]sx?$/.test(entry.name) ? [file] : [];
  }).sort();
}

node("scripts/build-plugin.mjs", plugin.id);
const assets = [
  `plugins/${plugin.path}/plugin.js`,
  `plugins/${plugin.path}/ui/index.html`,
  `plugins/${plugin.path}/ui/app-*.js`,
  `plugins/${plugin.path}/sdk-host/vendor/claude-agent-sdk.mjs`,
  `plugins/${plugin.path}/sdk-host/vendor/claude-agent-sdk.manifest.json`,
];
execFileSync("git", ["diff", "--exit-code", "--", ...assets], { cwd: root, stdio: "inherit" });
const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "--", ...assets], { cwd: root, encoding: "utf8" }).trim();
if (untracked) throw new Error(`Commit generated plugin assets before publication:\n${untracked}`);

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codeterm-plugin-types-"));
try {
  const config = path.join(temp, "tsconfig.json");
  fs.writeFileSync(config, JSON.stringify({
    extends: path.join(root, "tsconfig.json"),
    compilerOptions: { typeRoots: [path.join(root, "node_modules/@types")] },
    // Globs need forward slashes on Windows; plugin UIs import host modules that rely on its ambient declarations.
    include: [path.join(root, "src/**/*.d.ts"), path.join(plugin.directory, "src/plugin.ts"), path.join(plugin.directory, "ui/src/**/*.tsx"), path.join(plugin.directory, "ui/src/**/*.ts")]
      .map((pattern) => pattern.replaceAll("\\", "/")),
    exclude: ["**/*.test.ts", "**/*.test.tsx"],
    references: [],
  }));
  node("node_modules/typescript/bin/tsc", "--project", config, "--noEmit");
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

const ownedTests = tests(path.join(plugin.directory, "tests"));
const vitestFiles = JSON.parse(fs.readFileSync(path.join(root, "scripts/vitest-owned-tests.json"), "utf8"))
  .filter((file) => file.startsWith(`plugins/${plugin.path}/`));
const vitestPaths = new Set(vitestFiles.map((file) => path.resolve(root, file)));
const standaloneTests = ownedTests.filter((file) => !vitestPaths.has(file));
const assetHook = pathToFileURL(path.join(root, "scripts/ts-test-asset-hook.mjs")).href;
for (const file of standaloneTests) node("--import", "tsx", "--import", assetHook, file);
if (vitestFiles.length) node("node_modules/vitest/vitest.mjs", "run", ...vitestFiles);
console.log(`${plugin.id} ${plugin.version}: metadata, bundle, types and ${standaloneTests.length + vitestFiles.length} test files passed`);
