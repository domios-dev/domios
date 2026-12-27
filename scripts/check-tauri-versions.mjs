#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const lock = fs.readFileSync(path.join(root, "src-tauri/Cargo.lock"), "utf8");
const crates = new Map();
for (const block of lock.split(/^\[\[package\]\]\s*$/m).slice(1)) {
  const name = block.match(/^name = "([^"]+)"\s*$/m)?.[1];
  const version = block.match(/^version = "([^"]+)"\s*$/m)?.[1];
  if (!name || !version) throw new Error("Malformed Cargo.lock package entry");
  const versions = crates.get(name) ?? new Set();
  versions.add(version);
  crates.set(name, versions);
}

const failures = [];
let checked = 0;
for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
  for (const [name, spec] of Object.entries(manifest[section] ?? {})) {
    if (!name.startsWith("@tauri-apps/")) continue;
    checked++;
    const component = name.slice("@tauri-apps/".length);
    // The npm CLI ships external tooling; its framework counterpart in this lock is tauri.
    const crate = component === "api" || component === "cli" ? "tauri"
      : component.startsWith("plugin-") ? `tauri-${component}` : null;
    const declared = typeof spec === "string" && spec.match(/^[~^]?(\d+)\.(\d+)\.\d+$/);
    if (!crate || !declared) {
      failures.push(`${section}: ${name}@${spec} has no verifiable Rust counterpart or major.minor`);
      continue;
    }
    const versions = crates.get(crate);
    if (!versions?.size) {
      failures.push(`${name}@${spec}: ${crate} is missing from Cargo.lock`);
      continue;
    }
    const minor = `${declared[1]}.${declared[2]}`;
    for (const version of versions) {
      if (version.split(".").slice(0, 2).join(".") !== minor) {
        failures.push(`${name}@${spec} requires ${crate} ${minor}.x; Cargo.lock has ${version}`);
      }
    }
  }
}
if (!checked) failures.push("No @tauri-apps packages found in package.json");
if (failures.length) {
  console.error(`Tauri version check failed:\n${failures.join("\n")}`);
  process.exitCode = 1;
} else {
  console.log(`Tauri major.minor versions match Cargo.lock (${checked} packages; patch differences allowed)`);
}
