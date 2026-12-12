import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SHA256_RE = /^[a-f0-9]{64}$/;
const VENDOR_MANIFEST_NAME = "claude-agent-sdk.manifest.json";

function sha256Normalized(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const out = [];
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0x0d) {
      out.push(0x0a);
      if (i + 1 < buf.length && buf[i + 1] === 0x0a) i++;
    } else {
      out.push(b);
    }
  }
  return crypto.createHash("sha256").update(Buffer.from(out)).digest("hex");
}

export function validateSdkRuntimeFiles(directory, manifest, files) {
  const sdkRuntime = manifest?.capabilities?.agentRuntime?.sdkRuntime;
  if (!sdkRuntime) return null;
  if (files.some((file) => /(?:^|\/)claude-agent-sdk-/.test(file))) {
    throw new Error(`runtime bundle includes forbidden SDK platform binary package in ${directory}`);
  }
  const scriptRel = sdkRuntime.bundleScript;
  if (!files.includes(scriptRel)) {
    throw new Error(`runtime allowlist omits sdkRuntime.bundleScript ${scriptRel}`);
  }
  const scriptDir = path.posix.dirname(scriptRel);
  const rerankRel = `${scriptDir}/rerank.mjs`;
  if (fs.existsSync(path.join(directory, rerankRel)) && !files.includes(rerankRel)) {
    throw new Error(`runtime allowlist omits ${rerankRel}`);
  }
  const manifestRel = `${scriptDir}/vendor/${VENDOR_MANIFEST_NAME}`;
  if (!files.includes(manifestRel)) {
    throw new Error(`runtime allowlist omits packaged SDK manifest ${manifestRel}`);
  }
  const vendorManifest = JSON.parse(fs.readFileSync(path.join(directory, manifestRel), "utf8"));
  if (
    vendorManifest?.schema !== 1 ||
    vendorManifest.package !== sdkRuntime.sdkPackage ||
    vendorManifest.version !== sdkRuntime.sdkVersion ||
    vendorManifest.minHostRuntimeVersion !== sdkRuntime.minHostRuntimeVersion ||
    typeof vendorManifest.entry !== "string" ||
    !vendorManifest.entry ||
    vendorManifest.entry.includes("/") ||
    vendorManifest.entry.includes("\\") ||
    vendorManifest.entry.includes("..") ||
    !SHA256_RE.test(vendorManifest.sha256 ?? "")
  ) {
    throw new Error(`packaged SDK manifest ${manifestRel} disagrees with plugin.json sdkRuntime`);
  }
  const bundleRel = `${scriptDir}/vendor/${vendorManifest.entry}`;
  if (!files.includes(bundleRel)) {
    throw new Error(`runtime allowlist omits packaged SDK bundle ${bundleRel}`);
  }
  const actualSha = sha256Normalized(fs.readFileSync(path.join(directory, bundleRel)));
  if (actualSha !== vendorManifest.sha256) {
    throw new Error(`packaged SDK bundle ${bundleRel} sha256 mismatch: expected ${vendorManifest.sha256}, got ${actualSha}`);
  }
  return {
    manifestRel,
    bundleRel,
    scriptRel,
    rerankRel: files.includes(rerankRel) ? rerankRel : null,
    manifest: vendorManifest,
  };
}

function explicitlyIncluded(relative, segment, rules) {
  const parts = relative.split("/");
  return parts.every((part, index) => {
    if (part !== segment) return true;
    const prefix = `${parts.slice(0, index + 1).join("/")}/`;
    return rules.some(rule => rule.startsWith(prefix) && (relative === rule || (rule.endsWith("/") && relative.startsWith(rule))));
  });
}

export function runtimeFileAllowed(relative, rules) {
  if (relative.split("/").some(part => part.startsWith(".") || ["tests", "fixtures", "target"].includes(part)) ||
      !explicitlyIncluded(relative, "src", rules) || !explicitlyIncluded(relative, "node_modules", rules) ||
      relative.includes(".test.") || /\.map$/.test(relative) ||
      (/\.(ts|tsx)$/.test(relative) && !(relative.startsWith("app/assets/") && rules.includes(relative)))) return false;
  return rules.some(rule => relative === rule || (rule.endsWith("/") && relative.startsWith(rule)));
}

export function runtimeFiles(directory) {
  const rules = fs.readFileSync(path.join(directory, "runtime-files.txt"), "utf8").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const files = [];
  function walk(current, prefix = "") {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const relative = `${prefix}${entry.name}`;
      if (entry.isSymbolicLink()) throw new Error(`symlink in plugin: ${relative}`);
      if (entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "target" &&
          (entry.name !== "node_modules" || rules.some(rule => rule.startsWith(`${relative}/`)))) walk(path.join(current, entry.name), `${relative}/`);
      else if (entry.isFile() && runtimeFileAllowed(relative, rules)) files.push(relative);
    }
  }
  walk(directory);
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "plugin.json"), "utf8"));
  for (const required of ["plugin.json", "runtime-files.txt", manifest.entry, manifest.icon, manifest.agentGuide, manifest.settingsSchema].filter(value => typeof value === "string")) {
    if (!files.includes(required)) throw new Error(`runtime allowlist omits ${required}`);
  }
  validateSdkRuntimeFiles(directory, manifest, files);
  return files.sort();
}

export function archiveRuntimeFiles(sourceSha, subdirectory, output, run) {
  const tree = `${sourceSha}:${subdirectory}`;
  const entries = run("git", ["ls-tree", "-r", tree]).toString().trim().split("\n").filter(Boolean).map(line => {
    const [metadata, name] = line.split("\t");
    return { mode: metadata.split(" ")[0], name };
  });
  const names = entries.map(entry => entry.name);
  const pluginDirectories = subdirectory === "plugins" ? names.filter(name => name.endsWith("/plugin.json")).map(name => name.slice(0, -12)) : [""];
  const selected = subdirectory === "plugins" ? ["channel.json"] : [];
  for (const directory of pluginDirectories) {
    const prefix = directory ? `${directory}/` : "";
    const rules = run("git", ["show", `${tree}/${prefix}runtime-files.txt`]).toString().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    selected.push(...names.filter(name => name.startsWith(prefix) && runtimeFileAllowed(name.slice(prefix.length), rules)));
  }
  if (!selected.length) throw new Error("empty runtime plugin archive");
  if (selected.some(name => /(?:^|\/)claude-agent-sdk-/.test(name))) throw new Error("forbidden SDK platform binary package in runtime plugin archive");
  if (entries.some(entry => selected.includes(entry.name) && entry.mode !== "100644" && entry.mode !== "100755")) throw new Error("non-regular file in runtime plugin archive");
  run("git", ["archive", "--format=tar.gz", `--output=${output}`, tree, "--", ...selected]);
}
