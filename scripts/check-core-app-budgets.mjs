import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const skipped = new Set([".DS_Store", "Thumbs.db", "desktop.ini", "node_modules", "target", "src", "__tests__"]);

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

export function checkCoreAppBudgets(root, budgets) {
  if (!Number.isSafeInteger(budgets.total) || budgets.total < 0 || !budgets.apps || typeof budgets.apps !== "object") throw new Error("Invalid core app budgets");
  const appsRoot = path.join(root, "apps");
  let total = 0;
  for (const entry of fs.readdirSync(appsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dir = path.join(appsRoot, entry.name);
    const manifest = path.join(dir, "domios-app.json");
    if (!fs.statSync(manifest, { throwIfNoEntry: false })?.isFile()) continue;
    const budget = budgets.apps[entry.name];
    if (!Number.isSafeInteger(budget) || budget < 0) throw new Error(`Core app '${entry.name}' has no valid budget`);
    const parsed = JSON.parse(fs.readFileSync(manifest, "utf8"));
    const entryFile = parsed.entry ?? "index.html";
    if (typeof entryFile !== "string" || !entryFile || entryFile.startsWith("/") || entryFile.includes("\\") || entryFile.split("/").some((part) => !part || part === "." || part === "..")) throw new Error(`Core app '${entry.name}' has an invalid entry`);
    const dist = path.join(dir, "dist");
    if (!fs.statSync(path.join(dist, entryFile), { throwIfNoEntry: false })?.isFile()) throw new Error(`Core app '${entry.name}' is not built`);
    const skill = path.join(dir, "SKILL.md");
    const bytes = fs.statSync(manifest).size + (fs.statSync(skill, { throwIfNoEntry: false })?.isFile() ? fs.statSync(skill).size : 0) + treeBytes(dist);
    if (bytes > budget) throw new Error(`Core app '${entry.name}' exceeds its budget (${bytes} > ${budget})`);
    total += bytes;
  }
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
