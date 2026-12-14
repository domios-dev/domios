import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { parse as parseYaml } from "yaml";
import { channelPlugins } from "./plugin-release-metadata.mjs";
import { runtimeFiles, validateSdkRuntimeFiles } from "./plugin-runtime-files.mjs";
import { checkSdkRuntimePackaging } from "./release-bundle-smoke.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function makeChannelFixture(t, { channelApp, manifestApp }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "domios-channel-meta-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pluginDir = path.join(dir, "demo-app");
  fs.mkdirSync(path.join(pluginDir, "app"), { recursive: true });
  fs.writeFileSync(path.join(pluginDir, "app", "index.html"), "<!doctype html><html><body>ok</body></html>\n");
  fs.writeFileSync(path.join(pluginDir, "plugin.js"), "module.exports.default = {};\n");
  fs.writeFileSync(path.join(pluginDir, "runtime-files.txt"), "plugin.json\nplugin.js\nruntime-files.txt\napp/\n");
  fs.writeFileSync(
    path.join(pluginDir, "package.json"),
    `${JSON.stringify({ name: "domios-demo-app", version: "1.0.0", private: true }, null, 2)}\n`,
  );
  const pluginManifest = {
    id: "demo-app",
    version: "1.0.0",
    minCodeterm: "1.24.0",
    hostApi: 2,
    displayName: "Demo App",
    description: "Official demo app",
    entry: "plugin.js",
    ...(manifestApp !== undefined ? { apps: manifestApp } : {}),
  };
  fs.writeFileSync(path.join(pluginDir, "plugin.json"), `${JSON.stringify(pluginManifest, null, 2)}\n`);
  const channelEntry = {
    id: "demo-app",
    path: "demo-app",
    version: "1.0.0",
    minCodeterm: "1.24.0",
    ...(channelApp !== undefined ? { apps: channelApp } : {}),
  };
  fs.writeFileSync(
    path.join(dir, "channel.json"),
    `${JSON.stringify({ schemaVersion: 1, name: "codeterm-plugins", displayName: "Domios plugins", plugins: [channelEntry] }, null, 2)}\n`,
  );
  return dir;
}

const VALID_MANIFEST_APP = {
  slug: "demo-app",
  title: "Demo App",
  description: "Interactive demo board",
  icon: "layout",
  dir: "app",
  entry: "index.html",
  when: ["open demo board", "try demo"],
  opens: ["demo-doc"],
  audience: "managers",
  backend: { command: "node", args: ["server.mjs"], mount: "/api" },
};

const VALID_CHANNEL_APP = {
  slug: "demo-app",
  title: "Demo App",
  description: "Interactive demo board",
  icon: "layout",
  when: ["open demo board", "try demo"],
  opens: ["demo-doc"],
  audience: "managers",
  hasBackend: true,
};

test("matching channel app metadata passes channelPlugins and release-plugin check", (t) => {
  const dir = makeChannelFixture(t, {
    manifestApp: [VALID_MANIFEST_APP],
    channelApp: [VALID_CHANNEL_APP],
  });
  const plugins = channelPlugins(REPO_ROOT, dir);
  assert.equal(plugins.length, 1);
  assert.equal(plugins[0].apps[0].slug, "demo-app");

  const out = execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, "scripts", "release-plugin.mjs"), "--channel-root", dir, "check"],
    { encoding: "utf8" },
  );
  assert.match(out, /Plugin metadata agrees \(1 checked\)/);
});

test("plugins without apps continue to pass with no channel apps entry", (t) => {
  const dir = makeChannelFixture(t, { manifestApp: undefined, channelApp: undefined });
  assert.equal(channelPlugins(REPO_ROOT, dir).length, 1);
});

test("missing channel apps entry when plugin manifest declares apps fails check", (t) => {
  const dir = makeChannelFixture(t, { manifestApp: [VALID_MANIFEST_APP], channelApp: undefined });
  assert.throws(
    () => channelPlugins(REPO_ROOT, dir),
    /Channel app metadata disagrees with plugin manifest for demo-app: channel lists 0 app\(s\), manifest declares 1/,
  );
});

test("extra channel app entry not in plugin manifest fails check", (t) => {
  const dir = makeChannelFixture(t, { manifestApp: undefined, channelApp: [VALID_CHANNEL_APP] });
  assert.throws(
    () => channelPlugins(REPO_ROOT, dir),
    /Channel app metadata disagrees with plugin manifest for demo-app/,
  );
});

for (const [field, override] of [
  ["title", { title: "Wrong Title" }],
  ["description", { description: "Different description" }],
  ["when", { when: ["something else"] }],
  ["icon", { icon: "box" }],
  ["icon", { icon: undefined }],
  ["opens", { opens: ["other-kind"] }],
  ["opens", { opens: undefined }],
  ["audience", { audience: "all" }],
  ["hasBackend", { hasBackend: false }],
  ["hasBackend", { hasBackend: undefined }],
  ["hasBackend", { hasBackend: "yes" }],
]) {
  const label = override[field] === undefined ? `omitted ${field}` : `${field}=${JSON.stringify(override[field])}`;
  test(`disagreeing channel app ${label} fails release metadata check`, (t) => {
    const channelEntry = { ...VALID_CHANNEL_APP, ...override };
    if (override[field] === undefined) {
      delete channelEntry[field];
    }
    const dir = makeChannelFixture(t, {
      manifestApp: [VALID_MANIFEST_APP],
      channelApp: [channelEntry],
    });
    assert.throws(
      () => channelPlugins(REPO_ROOT, dir),
      new RegExp(`Channel app metadata disagrees with plugin manifest for demo-app.*${field} mismatch`),
    );
  });
}

function makeSdkPluginFixture(t) {
  const pluginsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "domios-sdk-pack-"));
  t.after(() => fs.rmSync(pluginsRoot, { recursive: true, force: true }));
  const pluginDir = path.join(pluginsRoot, "provider-claude");
  const vendorDir = path.join(pluginDir, "sdk-host", "vendor");
  fs.mkdirSync(vendorDir, { recursive: true });
  const scriptBytes = Buffer.from("export const host = 'claude-sdk-host';\n", "utf8");
  const rerankBytes = Buffer.from("export const rerank = 'claude-sdk-rerank';\n", "utf8");
  const bundleBytes = Buffer.from("export function query() { return 'sdk-0.3.321'; }\n", "utf8");
  const bundleSha = crypto.createHash("sha256").update(bundleBytes).digest("hex");
  const vendorManifest = {
    schema: 1,
    package: "@anthropic-ai/claude-agent-sdk",
    version: "0.3.321",
    entry: "claude-agent-sdk.mjs",
    sha256: bundleSha,
    minHostRuntimeVersion: "18.14.0",
  };
  const vendorManifestBytes = Buffer.from(`${JSON.stringify(vendorManifest, null, 2)}\n`, "utf8");
  const pluginManifest = {
    id: "claude",
    version: "1.15.0",
    minCodeterm: "1.24.5",
    hostApi: 2,
    displayName: "Claude Code",
    entry: "plugin.js",
    capabilities: {
      agentProvider: true,
      agentRuntime: {
        runtime: "stdio-jsonrpc",
        command: { binary: "node", args: [] },
        sdkRuntime: {
          bundleScript: "sdk-host/index.mjs",
          sdkPackage: "@anthropic-ai/claude-agent-sdk",
          sdkVersion: "0.3.321",
          minHostRuntimeVersion: "18.14.0",
          executableEnv: "DOMIOS_CLAUDE_EXECUTABLE",
          requiredCliBinary: "claude",
        },
        requestMethods: { initialize: ["initialize"] },
        notificationMethods: [],
      },
    },
  };
  fs.writeFileSync(path.join(pluginDir, "plugin.json"), `${JSON.stringify(pluginManifest, null, 2)}\n`);
  fs.writeFileSync(path.join(pluginDir, "plugin.js"), "module.exports.default = {};\n");
  fs.writeFileSync(path.join(pluginDir, "runtime-files.txt"), "plugin.json\nplugin.js\nruntime-files.txt\nsdk-host/\n");
  fs.writeFileSync(path.join(pluginDir, "sdk-host", "index.mjs"), scriptBytes);
  fs.writeFileSync(path.join(pluginDir, "sdk-host", "rerank.mjs"), rerankBytes);
  fs.writeFileSync(path.join(vendorDir, "claude-agent-sdk.mjs"), bundleBytes);
  fs.writeFileSync(path.join(vendorDir, "claude-agent-sdk.manifest.json"), vendorManifestBytes);
  const serverBytes = Buffer.concat([
    Buffer.from("HEADER"),
    scriptBytes,
    rerankBytes,
    vendorManifestBytes,
    bundleBytes,
    Buffer.from("FOOTER"),
  ]);
  return { pluginsRoot, pluginDir, vendorDir, pluginManifest, serverBytes };
}

test("SDK runtime packaging checks verify embedded bytes, digest integrity, and excluded platform binaries", (t) => {
  const { pluginsRoot, pluginDir, vendorDir, pluginManifest, serverBytes } = makeSdkPluginFixture(t);
  const files = runtimeFiles(pluginDir);
  const validated = validateSdkRuntimeFiles(pluginDir, pluginManifest, files);
  assert.equal(validated.bundleRel, "sdk-host/vendor/claude-agent-sdk.mjs");
  assert.equal(validated.rerankRel, "sdk-host/rerank.mjs");

  // Clean embedded server bytes pass.
  checkSdkRuntimePackaging(serverBytes, ["/opt/domios/domios-server/domios-server"], pluginsRoot);

  // Forbidden optional platform package in extracted bundle fails.
  assert.throws(
    () =>
      checkSdkRuntimePackaging(
        serverBytes,
        ["/opt/domios/node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe"],
        pluginsRoot,
      ),
    /Forbidden optional Claude SDK platform binary packaged/,
  );

  // Missing embedded vendor bundle bytes in server binary fails.
  assert.throws(
    () => checkSdkRuntimePackaging(Buffer.from("server-without-vendor"), [], pluginsRoot),
    /Missing embedded SDK runtime bytes in server/,
  );

  // Tampered vendor bundle digest fails before packaging.
  fs.writeFileSync(path.join(vendorDir, "claude-agent-sdk.mjs"), "export function query() { return 'tampered'; }\n");
  assert.throws(
    () => validateSdkRuntimeFiles(pluginDir, pluginManifest, files),
    /sha256 mismatch/,
  );
  assert.throws(
    () => checkSdkRuntimePackaging(serverBytes, [], pluginsRoot),
    /sha256 mismatch/,
  );
});

const CLAUDE_SDK_PLATFORM_SUFFIXES = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-arm64-musl",
  "linux-x64",
  "linux-x64-musl",
  "win32-arm64",
  "win32-x64",
];

function assertClaudeSdkPlatformExclusions(yamlText) {
  const parsed = parseYaml(yamlText);
  assert.ok(
    parsed && typeof parsed === "object" && !Array.isArray(parsed),
    "pnpm-workspace.yaml must parse as a YAML mapping",
  );
  const overrides = parsed.overrides;
  assert.ok(
    overrides && typeof overrides === "object" && !Array.isArray(overrides),
    "pnpm-workspace.yaml must declare an overrides mapping",
  );
  for (const suffix of CLAUDE_SDK_PLATFORM_SUFFIXES) {
    const key = `@anthropic-ai/claude-agent-sdk>@anthropic-ai/claude-agent-sdk-${suffix}`;
    assert.ok(
      Object.prototype.hasOwnProperty.call(overrides, key),
      `pnpm-workspace.yaml must exclude @anthropic-ai/claude-agent-sdk-${suffix}`,
    );
    assert.strictEqual(
      overrides[key],
      "-",
      `pnpm-workspace.yaml override for @anthropic-ai/claude-agent-sdk-${suffix} must be "-"`,
    );
  }
}

test("provider-claude metadata, SDK dependency pin, and pnpm platform exclusions agree", () => {
  const claudeDir = path.join(REPO_ROOT, "plugins", "provider-claude");
  const pluginManifest = JSON.parse(fs.readFileSync(path.join(claudeDir, "plugin.json"), "utf8"));
  const pkg = JSON.parse(fs.readFileSync(path.join(claudeDir, "package.json"), "utf8"));
  const channel = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "plugins", "channel.json"), "utf8"));
  const entry = channel.plugins.find((p) => p.id === "claude");

  assert.ok(entry, "plugins/channel.json must list claude");
  assert.equal(pluginManifest.version, pkg.version);
  assert.equal(pluginManifest.version, entry.version);
  assert.equal(pluginManifest.minCodeterm, entry.minCodeterm);
  assert.equal(pluginManifest.minCodeterm, "1.24.6");

  const sdk = pluginManifest.capabilities.agentRuntime.sdkRuntime;
  assert.equal(pkg.dependencies[sdk.sdkPackage], sdk.sdkVersion);
  assert.match(sdk.sdkVersion, /^\d+\.\d+\.\d+$/);

  const workspaceYaml = fs.readFileSync(path.join(REPO_ROOT, "pnpm-workspace.yaml"), "utf8");
  assertClaudeSdkPlatformExclusions(workspaceYaml);

  // Quote-style agnostic verification: both single- and double-quoted YAML forms pass.
  const doubleQuoted = [
    "overrides:",
    ...CLAUDE_SDK_PLATFORM_SUFFIXES.map(
      (suffix) => `  "@anthropic-ai/claude-agent-sdk>@anthropic-ai/claude-agent-sdk-${suffix}": "-"`,
    ),
  ].join("\n");
  assertClaudeSdkPlatformExclusions(doubleQuoted);

  // Missing or non-"-" platform overrides fail closed.
  const missingOne = [
    "overrides:",
    ...CLAUDE_SDK_PLATFORM_SUFFIXES.slice(0, -1).map(
      (suffix) => `  '@anthropic-ai/claude-agent-sdk>@anthropic-ai/claude-agent-sdk-${suffix}': '-'`,
    ),
  ].join("\n");
  assert.throws(
    () => assertClaudeSdkPlatformExclusions(missingOne),
    /must exclude @anthropic-ai\/claude-agent-sdk-win32-x64/,
  );

  const nonMinus = [
    "overrides:",
    ...CLAUDE_SDK_PLATFORM_SUFFIXES.map((suffix) =>
      suffix === "win32-x64"
        ? `  '@anthropic-ai/claude-agent-sdk>@anthropic-ai/claude-agent-sdk-${suffix}': '0.3.321'`
        : `  '@anthropic-ai/claude-agent-sdk>@anthropic-ai/claude-agent-sdk-${suffix}': '-'`,
    ),
  ].join("\n");
  assert.throws(
    () => assertClaudeSdkPlatformExclusions(nonMinus),
    /override for @anthropic-ai\/claude-agent-sdk-win32-x64 must be "-"/,
  );
});
