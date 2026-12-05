import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkCoreAppBudgets } from "../scripts/check-core-app-budgets.mjs";

test("core app budgets include embedded files and reject missing and exceeded budgets", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "core-budget-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "core-apps.json"), JSON.stringify({ apps: ["demo"], studios: [] }));
  const dir = path.join(root, "apps", "demo");
  fs.mkdirSync(path.join(dir, "dist", "assets"), { recursive: true });
  fs.writeFileSync(path.join(dir, "domios-app.json"), "{}");
  fs.writeFileSync(path.join(dir, "SKILL.md"), "doc");
  fs.writeFileSync(path.join(dir, "dist", "index.html"), "entry");
  fs.writeFileSync(path.join(dir, "dist", "assets", "app.js"), "1234");
  fs.mkdirSync(path.join(dir, "dist", "__tests__"));
  fs.writeFileSync(path.join(dir, "dist", "__tests__", "ignored"), "ignored");
  assert.equal(checkCoreAppBudgets(root, { total: 14, apps: { demo: 14 } }), 14);
  assert.throws(() => checkCoreAppBudgets(root, { total: 14, apps: {} }), /no valid budget/);
  assert.throws(() => checkCoreAppBudgets(root, { total: 14, apps: { demo: 13 } }), /exceeds its budget/);
  assert.throws(() => checkCoreAppBudgets(root, { total: 13, apps: { demo: 14 } }), /total budget/);
});

test("studio runtime dependencies count against their budget", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-budget-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "apps"));
  fs.writeFileSync(path.join(root, "core-apps.json"), JSON.stringify({ apps: [], studios: ["studio"] }));
  const dir = path.join(root, "apps-src", "studio");
  const payload = path.join(dir, "core-dist");
  fs.mkdirSync(path.join(payload, "dist", "server"), { recursive: true });
  fs.mkdirSync(path.join(payload, "node_modules", "dep"), { recursive: true });
  fs.writeFileSync(path.join(dir, "domios-app.json"), "{}");
  fs.writeFileSync(path.join(payload, "domios-app.json"), "{}");
  fs.writeFileSync(path.join(payload, "index.html"), "x");
  fs.writeFileSync(path.join(payload, "dist", "server", "index.mjs"), "x");
  fs.writeFileSync(path.join(payload, "node_modules", "dep", "index.js"), "1234");
  assert.equal(checkCoreAppBudgets(root, { total: 8, apps: { studio: 8 } }), 8);
  assert.throws(() => checkCoreAppBudgets(root, { total: 8, apps: { studio: 7 } }), /exceeds its budget/);
});
