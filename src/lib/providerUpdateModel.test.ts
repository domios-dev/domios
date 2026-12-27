import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { providerUpdateModel } from "./providerUpdateModel";
import type { ProviderCliStatus } from "./providerCli";
import { DEFAULT_LOCALE, setLocaleRuntime, type LocaleDictionary } from "../i18n";

const ruDict = JSON.parse(readFileSync(new URL("../i18n/locales/ru.json", import.meta.url), "utf8")) as LocaleDictionary;

const status: ProviderCliStatus = { required: true, installed: true, binary: "fixture", resolved_path: "/tools/fixture", availability: "available", searched: [], installer: null, updater: "opaque", detected_version: "1.2.2", latest_version: "1.2.3" };
assert.equal(providerUpdateModel("Fixture", status)?.canUpdate, true);
assert.equal(providerUpdateModel("Fixture", { ...status, latest_version: null }), null);
assert.equal(providerUpdateModel("Fixture", { ...status, detected_version: "1.2.3" }), null);
assert.equal(providerUpdateModel("Fixture", { ...status, installed: false }), null);

const unsupported = providerUpdateModel("Fixture", { ...status, updater: null, update_refusal: "opaque refusal" });
assert.equal(unsupported?.canUpdate, false);
assert.equal(unsupported?.state, "unsupported");
assert.ok(unsupported?.message.includes("opaque refusal"));

const running = providerUpdateModel("Fixture", { ...status, update_job: { tab_id: "utility", state: "running", summary: "Updating CLI…" } });
assert.equal(running?.state, "running");
assert.equal(running?.message, "Updating Fixture CLI…");
assert.equal(running?.canUpdate, false);

// Stale failed job disappears automatically once installed version is confirmed current.
assert.equal(providerUpdateModel("Fixture", {
  ...status, detected_version: "1.2.3", latest_version: null, update_check_answered: true,
  update_job: { tab_id: "utility", state: "failed", summary: "fixture CLI update: command failed with exit code 1\nError: raw stderr" },
}), null);
assert.equal(providerUpdateModel("Fixture", {
  ...status, detected_version: "1.2.3", latest_version: "1.2.3",
  update_job: { tab_id: "utility", state: "failed", summary: "fixture CLI update: command failed with exit code 1\nError: raw stderr" },
}), null);

// Offline / unanswered update check must not prematurely hide a real failed job.
const offlineFailed = providerUpdateModel("Fixture", {
  ...status, detected_version: "1.2.2", latest_version: null, update_check_answered: false,
  update_job: { tab_id: "utility", state: "failed", summary: "fixture CLI update: command failed\nError: offline" },
});
assert.equal(offlineFailed?.state, "failed");
assert.equal(offlineFailed?.message, "Full output is in the update tab.");
assert.equal(offlineFailed?.canUpdate, false);

// Genuine failure never leaks raw command output into the strip.
const failed = providerUpdateModel("Fixture Harness", {
  ...status,
  update_job: { tab_id: "utility", state: "failed", summary: "fixture CLI update: command failed with exit code 1\nError: raw stderr os error 5" },
});
assert.equal(failed?.state, "failed");
assert.equal(failed?.canUpdate, true);
assert.equal(failed?.message, "Full output is in the update tab.");
assert.ok(!failed?.message.includes("os error 5"));
assert.ok(!failed?.message.includes("exit code 1"));

// Clean succeeded job formats cleanly without raw strings.
const updated = providerUpdateModel("Fixture Harness", {
  ...status, detected_version: "1.2.3", latest_version: null,
  update_job: { tab_id: "utility", state: "succeeded", summary: "fixture CLI updated to 1.2.3" },
});
assert.equal(updated?.state, "succeeded");
assert.equal(updated?.warning, undefined);
assert.equal(updated?.message, "Fixture Harness CLI updated to 1.2.3");

// Newer version installed despite non-zero exit (background step skipped): plain warning line in EN and RU.
const partialStatus: ProviderCliStatus = {
  ...status, detected_version: "0.180.0", latest_version: null,
  update_job: { tab_id: "utility", state: "succeeded", summary: "fixture CLI updated to 0.180.0; background part was not updated" },
};
const partialEn = providerUpdateModel("Fixture", partialStatus);
assert.equal(partialEn?.state, "succeeded");
assert.equal(partialEn?.warning, true);
assert.equal(partialEn?.canUpdate, false);
assert.equal(partialEn?.message, "Fixture CLI updated to 0.180.0. Background part was not updated.");

try {
  setLocaleRuntime("ru", ruDict);
  const partialRu = providerUpdateModel("Fixture", partialStatus);
  assert.equal(partialRu?.message, "CLI Fixture обновлён до 0.180.0. Фоновая часть не обновилась.");
  const failedRu = providerUpdateModel("Fixture", {
    ...status,
    update_job: { tab_id: "utility", state: "failed", summary: "raw stderr" },
  });
  assert.equal(failedRu?.message, "Полный вывод во вкладке обновления.");
} finally {
  setLocaleRuntime(DEFAULT_LOCALE, null);
}

console.log("providerUpdateModel: all assertions passed");
