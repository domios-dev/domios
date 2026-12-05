import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkCoreAppBudgets } from "../scripts/check-core-app-budgets.mjs";

test("core app budgets include embedded files and reject missing and exceeded budgets", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "core-budget-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "apps", "demo");
  fs.mkdirSync(path.join(dir, "dist", "assets"), { recursive: true });
  fs.writeFileSync(path.join(dir, "domios-app.json"), "{}");
  fs.writeFileSync(path.join(dir, "SKILL.md"), "doc");
  fs.writeFileSync(path.join(dir, "dist", "index.html"), "entry");
  fs.writeFileSync(path.join(dir, "dist", "assets", "app.js"), "1234");
  fs.mkdirSync(path.join(dir, "dist", "src"));
  fs.writeFileSync(path.join(dir, "dist", "src", "ignored"), "ignored");
  assert.equal(checkCoreAppBudgets(root, { total: 14, apps: { demo: 14 } }), 14);
  assert.throws(() => checkCoreAppBudgets(root, { total: 14, apps: {} }), /no valid budget/);
  assert.throws(() => checkCoreAppBudgets(root, { total: 14, apps: { demo: 13 } }), /exceeds its budget/);
  assert.throws(() => checkCoreAppBudgets(root, { total: 13, apps: { demo: 14 } }), /total budget/);
});
