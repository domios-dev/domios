import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { channelPlugins } from "./plugin-release-metadata.mjs";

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
