import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const skipped = new Set([".DS_Store", "Thumbs.db", "desktop.ini", "target", "__tests__"]);

function treeBytes(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || skipped.has(entry.name)) continue;
    const child = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Symlink in core app bundle: ${child}`);
    if (entry.isDirectory()) total += treeBytes(child);
    else if (entry.isFile()) total += fs.statSync(child).size;
  }
  return total;
}

export function validateCoreAppVersion(slug, value) {
  const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
  const match = typeof value === "string" && value.match(semver);
  if (!match || match.slice(1, 4).some(part => !Number.isSafeInteger(Number(part))) || (match[4] && match[4].split(".").some(part => /^\d+$/.test(part) && part.length > 1 && part.startsWith("0")))) {
    throw new Error(`Core app '${slug}' must declare a semantic version`);
  }
}

export function checkCoreAppBudgets(root, budgets) {
  if (!Number.isSafeInteger(budgets.total) || budgets.total < 0 || !budgets.apps || typeof budgets.apps !== "object") throw new Error("Invalid core app budgets");
  const appsRoot = path.join(root, "apps");
  let total = 0;
  const catalog = JSON.parse(fs.readFileSync(path.join(root, "core-apps.json"), "utf8"));
  if (!Array.isArray(catalog.apps) || !Array.isArray(catalog.studios)) throw new Error("Invalid core app catalog");
  const found = [];
  for (const entry of fs.readdirSync(appsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dir = path.join(appsRoot, entry.name);
    const manifest = path.join(dir, "domios-app.json");
    if (!fs.statSync(manifest, { throwIfNoEntry: false })?.isFile()) continue;
    found.push(entry.name);
    const budget = budgets.apps[entry.name];
    if (!Number.isSafeInteger(budget) || budget < 0) throw new Error(`Core app '${entry.name}' has no valid budget`);
    const parsed = JSON.parse(fs.readFileSync(manifest, "utf8"));
    validateCoreAppVersion(entry.name, parsed.version);
    const entryFile = parsed.entry ?? "index.html";
    if (typeof entryFile !== "string" || !entryFile || entryFile.startsWith("/") || entryFile.includes("\\") || entryFile.split("/").some((part) => !part || part === "." || part === "..")) throw new Error(`Core app '${entry.name}' has an invalid entry`);
    const dist = path.join(dir, "dist");
    if (!fs.statSync(path.join(dist, entryFile), { throwIfNoEntry: false })?.isFile()) throw new Error(`Core app '${entry.name}' is not built`);
    const skill = path.join(dir, "SKILL.md");
    const bytes = fs.statSync(manifest).size + (fs.statSync(skill, { throwIfNoEntry: false })?.isFile() ? fs.statSync(skill).size : 0) + treeBytes(dist);
    if (bytes > budget) throw new Error(`Core app '${entry.name}' exceeds its budget (${bytes} > ${budget})`);
    total += bytes;
  }
  for (const slug of catalog.studios) {
    if (typeof slug !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error("Invalid studio slug");
    const budget = budgets.apps[slug];
    if (!Number.isSafeInteger(budget) || budget < 0) throw new Error(`Core app '${slug}' has no valid budget`);
    const dir = path.join(root, "apps-src", slug);
    const payload = path.join(dir, "core-dist");
    const manifest = fs.readFileSync(path.join(dir, "domios-app.json"));
    if (!manifest.equals(fs.readFileSync(path.join(payload, "domios-app.json")))) throw new Error(`Core app '${slug}' has a stale manifest`);
    const app = JSON.parse(manifest);
    validateCoreAppVersion(slug, app.version);
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    if (app.version !== pkg.version) throw new Error(`Core app '${slug}' must match its package version`);
    if (!fs.statSync(path.join(payload, "index.html"), { throwIfNoEntry: false })?.isFile() || !fs.statSync(path.join(payload, "dist/server/index.mjs"), { throwIfNoEntry: false })?.isFile()) throw new Error(`Core app '${slug}' is not built`);
    const bytes = treeBytes(payload);
    if (bytes > budget) throw new Error(`Core app '${slug}' exceeds its budget (${bytes} > ${budget})`);
    total += bytes;
    found.push(slug);
  }
  const declared = [...catalog.apps, ...catalog.studios];
  if (new Set(declared).size !== declared.length || JSON.stringify(found.sort()) !== JSON.stringify(declared.sort())) throw new Error("Embedded core apps differ from the catalog");
  if (total > budgets.total) throw new Error(`Core app bundles exceed their total budget (${total} > ${budgets.total})`);
  return total;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const root = path.resolve(import.meta.dirname, "..");
  try {
    const budgets = JSON.parse(fs.readFileSync(path.join(root, "scripts/core-app-budgets.json"), "utf8"));
    console.log(`Core app bundles: ${checkCoreAppBudgets(root, budgets)} bytes`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
