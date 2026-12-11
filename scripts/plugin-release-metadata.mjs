// Caller: scripts check-plugin.mjs, ci-scope.mjs, release-plugin.mjs, sync-plugin-versions.mjs
import fs from "node:fs";
import path from "node:path";

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function parseVersion(value) {
  const match = typeof value === "string" && value.match(versionPattern);
  if (!match || match[4]?.split(".").some((part) => !part || (/^\d+$/.test(part) && part.length > 1 && part[0] === "0"))) {
    throw new Error(`Invalid semantic version: ${value}`);
  }
  return [...match.slice(1, 4).map(Number), match[4]?.split(".") ?? []];
}

export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (let index = 0; index < 3; index++) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  if (!a[3].length || !b[3].length) return Number(!a[3].length) - Number(!b[3].length);
  for (let index = 0; index < Math.max(a[3].length, b[3].length); index++) {
    const first = a[3][index];
    const second = b[3][index];
    if (first === second) continue;
    if (first === undefined || second === undefined) return first === undefined ? -1 : 1;
    const numericA = /^\d+$/.test(first);
    const numericB = /^\d+$/.test(second);
    if (numericA !== numericB) return numericA ? -1 : 1;
    return (numericA ? Number(first) > Number(second) : first > second) ? 1 : -1;
  }
  return 0;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeJson(file, value) {
  const original = fs.readFileSync(file, "utf8");
  const text = `${JSON.stringify(value, null, 2)}\n`;
  fs.writeFileSync(file, original.includes("\r\n") ? text.replaceAll("\n", "\r\n") : text);
}

function normalizeStringList(value, label) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${label} must be an array of strings`);
  }
  return value.map((item) => item.trim());
}

function listsEqual(left, right) {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function validateChannelApps(pluginId, entryApps, manifestApps) {
  if (entryApps !== undefined && !Array.isArray(entryApps)) {
    throw new Error(`Channel app metadata for ${pluginId} must be an array`);
  }
  const channelApps = Array.isArray(entryApps) ? entryApps : [];
  const declaredApps = Array.isArray(manifestApps) ? manifestApps : [];
  if (channelApps.length === 0 && declaredApps.length === 0) return;

  const bySlug = new Map();
  for (const app of channelApps) {
    if (!app || typeof app !== "object" || typeof app.slug !== "string" || !app.slug.trim()) {
      throw new Error(`Channel app metadata disagrees with plugin manifest for ${pluginId}: every channel app entry requires a slug`);
    }
    if (bySlug.has(app.slug)) {
      throw new Error(`Channel app metadata disagrees with plugin manifest for ${pluginId}: duplicate channel app slug '${app.slug}'`);
    }
    bySlug.set(app.slug, app);
  }

  if (channelApps.length !== declaredApps.length) {
    throw new Error(
      `Channel app metadata disagrees with plugin manifest for ${pluginId}: channel lists ${channelApps.length} app(s), manifest declares ${declaredApps.length}`,
    );
  }

  for (const manifestApp of declaredApps) {
    const channelApp = bySlug.get(manifestApp.slug);
    if (!channelApp) {
      throw new Error(
        `Channel app metadata disagrees with plugin manifest for ${pluginId}: missing channel app entry for '${manifestApp.slug}'`,
      );
    }
    const manifestTitle = typeof manifestApp.title === "string" ? manifestApp.title.trim() : "";
    const channelTitle = typeof channelApp.title === "string" ? channelApp.title.trim() : "";
    if (!channelTitle || channelTitle !== manifestTitle) {
      throw new Error(
        `Channel app metadata disagrees with plugin manifest for ${pluginId} (${manifestApp.slug}): title mismatch`,
      );
    }
    const manifestDesc = typeof manifestApp.description === "string" ? manifestApp.description.trim() : "";
    const channelDesc = typeof channelApp.description === "string" ? channelApp.description.trim() : "";
    if (!channelDesc || channelDesc !== manifestDesc) {
      throw new Error(
        `Channel app metadata disagrees with plugin manifest for ${pluginId} (${manifestApp.slug}): description mismatch`,
      );
    }
    const manifestWhen = normalizeStringList(manifestApp.when, `${pluginId} (${manifestApp.slug}) manifest when`);
    const channelWhen = normalizeStringList(channelApp.when, `${pluginId} (${manifestApp.slug}) channel when`);
    if (!listsEqual(channelWhen, manifestWhen)) {
      throw new Error(
        `Channel app metadata disagrees with plugin manifest for ${pluginId} (${manifestApp.slug}): when mismatch`,
      );
    }
    const manifestIcon = typeof manifestApp.icon === "string" ? manifestApp.icon.trim().toLowerCase() : "";
    const channelIcon = typeof channelApp.icon === "string" ? channelApp.icon.trim().toLowerCase() : "";
    if (channelIcon !== manifestIcon) {
      throw new Error(
        `Channel app metadata disagrees with plugin manifest for ${pluginId} (${manifestApp.slug}): icon mismatch`,
      );
    }
    const manifestOpens = normalizeStringList(manifestApp.opens, `${pluginId} (${manifestApp.slug}) manifest opens`)
      .map((item) => item.toLowerCase());
    const channelOpens = normalizeStringList(channelApp.opens, `${pluginId} (${manifestApp.slug}) channel opens`)
      .map((item) => item.toLowerCase());
    if (!listsEqual(channelOpens, manifestOpens)) {
      throw new Error(
        `Channel app metadata disagrees with plugin manifest for ${pluginId} (${manifestApp.slug}): opens mismatch`,
      );
    }
    const manifestAudience = manifestApp.audience ?? "managers";
    const channelAudience = channelApp.audience ?? "managers";
    if (!["managers", "all"].includes(channelAudience) || channelAudience !== manifestAudience) {
      throw new Error(
        `Channel app metadata disagrees with plugin manifest for ${pluginId} (${manifestApp.slug}): audience mismatch`,
      );
    }
    if (channelApp.hasBackend !== undefined && typeof channelApp.hasBackend !== "boolean") {
      throw new Error(
        `Channel app metadata disagrees with plugin manifest for ${pluginId} (${manifestApp.slug}): hasBackend mismatch`,
      );
    }
    if ((channelApp.hasBackend ?? false) !== Boolean(manifestApp.backend)) {
      throw new Error(
        `Channel app metadata disagrees with plugin manifest for ${pluginId} (${manifestApp.slug}): hasBackend mismatch`,
      );
    }
  }
}

export function channelPlugins(root, directory = path.join(root, "plugins")) {
  const channel = readJson(path.join(directory, "channel.json"));
  const seen = new Set();
  return channel.plugins.map((entry) => {
    if (!/^[a-z][a-z0-9-]*$/.test(entry.id) || seen.has(entry.id)) {
      throw new Error(`Invalid or duplicate plugin id: ${entry.id}`);
    }
    seen.add(entry.id);
    if (!/^[a-z][a-z0-9-]*$/.test(entry.path)) throw new Error(`Invalid plugin path: ${entry.path}`);
    const pluginDirectory = path.join(directory, entry.path);
    const manifest = readJson(path.join(pluginDirectory, "plugin.json"));
    const packageJson = readJson(path.join(pluginDirectory, "package.json"));
    parseVersion(manifest.version);
    parseVersion(manifest.minCodeterm);
    if (entry.id !== manifest.id || entry.version !== manifest.version ||
        entry.minCodeterm !== manifest.minCodeterm || packageJson.version !== manifest.version) {
      throw new Error(`Plugin metadata disagrees for ${entry.id}: manifest, package and channel must match`);
    }
    validateChannelApps(entry.id, entry.apps, manifest.apps);
    return { ...entry, directory: pluginDirectory, manifest, packageJson };
  });
}

export function bumpPlugin(root, id, version, minimum, directory = path.join(root, "plugins")) {
  const plugins = channelPlugins(root, directory);
  const plugin = plugins.find((entry) => entry.id === id);
  if (!plugin) throw new Error(`Plugin is not in the official channel: ${id}`);
  if (compareVersions(version, plugin.version) <= 0) throw new Error(`Plugin version must increase: ${plugin.version} -> ${version}`);
  if (minimum !== undefined) parseVersion(minimum);
  const minCodeterm = minimum ?? plugin.minCodeterm;
  const channelPath = path.join(directory, "channel.json");
  const channel = readJson(channelPath);
  const entry = channel.plugins.find((entry) => entry.id === id);
  Object.assign(entry, { version, minCodeterm });
  writeJson(path.join(plugin.directory, "plugin.json"), { ...plugin.manifest, version, minCodeterm });
  writeJson(path.join(plugin.directory, "package.json"), { ...plugin.packageJson, version });
  writeJson(channelPath, channel);
}

export function checkPluginTag(root, tag, directory) {
  const match = /^plugin-([a-z][a-z0-9-]*)-v(.+)$/.exec(tag);
  if (!match) throw new Error(`Invalid plugin release tag: ${tag}`);
  const plugin = channelPlugins(root, directory).find((entry) => entry.id === match[1]);
  if (!plugin || plugin.version !== match[2]) throw new Error(`Tag does not match the published plugin metadata: ${tag}`);
  return plugin;
}
