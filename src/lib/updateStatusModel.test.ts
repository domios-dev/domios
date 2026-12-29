import assert from "node:assert/strict";
import { blockingUpdateTabs, classifyUpdateFailure, classifyUpdateStatus, unavailableSourceKeys, updateCheckDetails, updateIndicator, updateRestartDescription } from "./updateStatusModel";
import type { UpdateRow } from "./updatePanelModel";
import type { UpdateAvailabilitySnapshot } from "./updateAvailability";

const ahead = "system plugin 'codex' is not installable: local_ahead";
const community: UpdateAvailabilitySnapshot = { items: [{
  id: "lark", kind: "plugin", installed: "2.0.0", latest: "1.0.0", compatible: true,
  state: "up_to_date", reason: "local_ahead", channel: "community",
}], errors: {} };
assert.deepEqual(classifyUpdateStatus(community), {
  errors: {}, information: ["lark: installed version 2.0.0 is ahead of channel version 1.0.0"],
});
const core: UpdateAvailabilitySnapshot = { items: [{ ...community.items[0], id: "codex", state: "core_silent", channel: "codeterm-core" }],
  errors: { "codeterm-core": ahead } };
assert.deepEqual(classifyUpdateStatus(core), { errors: {}, information: [] });
assert.deepEqual(classifyUpdateStatus({ items: [], errors: { core: `${ahead}; system plugin 'other' is not installable: incompatible`, app: "download failed" } }).errors,
  { core: "system plugin 'other' is not installable: incompatible", app: "download failed" });
for (const message of ["local_ahead", "download failed: local_ahead", `${ahead}: download failed`, "system plugin 'codex' is not installable: same_version"]) {
  assert.deepEqual(classifyUpdateStatus({ items: [], errors: { core: message } }).errors, { core: message });
}
const unavailable = "Plugin channel unavailable: repository not found or not readable without access (github.com/rollacode/codeterm.git). Domios will retry.";
assert.deepEqual(classifyUpdateStatus({ items: [], errors: { "codeterm-core": unavailable } }).errors, { "codeterm-core": unavailable });
for (const reason of ["same_version", "newer_version", "incompatible"]) {
  assert.deepEqual(classifyUpdateStatus({ items: [{ ...community.items[0], reason }], errors: {} }), { errors: {}, information: [] });
}
assert.deepEqual(classifyUpdateStatus({ items: [], errors: {} }), { errors: {}, information: [] });
console.log("update status classification: 11 cases passed");

// The quiet record: which path served the check, or both failures, and never a stale path for a failed source.
const both = "Failed to fetch release: domios-dev/domios: manifest fetch: direct download: HTTP 504; GitHub API fallback: GitHub API returned HTTP 403";
assert.deepEqual(updateCheckDetails({ items: [], errors: {}, served_by: { app: "github_api" } }),
  [{ source: "app", line: "App update channel: served by GitHub API fallback" }]);
assert.deepEqual(updateCheckDetails({ items: [], errors: {}, served_by: { app: "direct" } }),
  [{ source: "app", line: "App update channel: served by direct download" }]);
assert.deepEqual(updateCheckDetails({ items: [], errors: { app: both }, served_by: { app: "direct" } }),
  [{ source: "app", line: "App update channel: domios-dev/domios: manifest fetch: direct download: HTTP 504; GitHub API fallback: GitHub API returned HTTP 403" }]);
assert.deepEqual(updateCheckDetails({ items: [], errors: {} }), []);
console.log("update check details name the serving path or both failures: 4 cases passed");

for (const detail of [new Error("InvalidJsonResponseError: raw daemon failure"), "channel fetch failed"]) {
  const failure = classifyUpdateFailure(detail);
  assert.equal(failure.message, "Couldn't update. Try again later.");
  assert.equal(failure.details, String(detail));
  assert.equal(failure.channelUnavailable, false);
}
const channelFailure = classifyUpdateFailure(new Error(`community: ${unavailable}`));
assert.deepEqual(channelFailure, { message: unavailable, details: `Error: community: ${unavailable}`, channelUnavailable: true });
console.log("update failure classification names channel causes: 7 cases passed");

const interfaceRow: UpdateRow = { id: "frontend", name: "Interface", group: "Interface", currentVersion: "1.0.0", targetVersion: "1.0.1", state: "available", alreadyCurrent: false };
const appRow: UpdateRow = { ...interfaceRow, id: "app", name: "Domios", group: "App" };
const idle = { busy: false, checking: false, failed: false, appStaged: false };
assert.equal(updateIndicator([interfaceRow], idle).description, "Updates available. Interface update needs no restart.");
for (const rows of [[appRow], [interfaceRow, appRow]]) {
  assert.equal(updateIndicator(rows, idle).description, "Updates available. App update restarts Domios.");
  assert.equal(updateIndicator(rows, idle).state, "available");
}
assert.equal(updateIndicator([{ ...interfaceRow, state: "active" }], idle).state, "active");
assert.equal(updateIndicator([{ ...interfaceRow, state: "failed" }], { ...idle, busy: true }).state, "failed");
assert.equal(updateIndicator([], idle).state, "idle");
console.log("unified update indicator: frontend, app, both, applying and failed passed");

const visibilityCases: [string, UpdateRow[], Partial<typeof idle>, boolean][] = [
  ["up to date", [], {}, false],
  ["checking only", [], { checking: true }, false],
  ["completed", [{ ...interfaceRow, state: "completed" }], {}, false],
  ["unavailable channel", [{ ...interfaceRow, state: "last_known", channelError: "HTTP 504" }], {}, false],
  ["non-applicable offer", [{ ...interfaceRow, canApply: false }], {}, false],
  ["unknown-latest manual updater", [{ ...interfaceRow, group: "Providers", targetVersion: null, state: "last_known", canApply: true }], {}, false],
  ["available", [interfaceRow], {}, true],
  ["active item", [{ ...interfaceRow, state: "active" }], {}, true],
  ["update run", [], { busy: true }, true],
  ["failed item", [{ ...interfaceRow, state: "failed" }], {}, true],
  ["failed run", [], { failed: true }, true],
  ["pending restart", [], { appStaged: true }, true],
];
for (const [name, rows, options, expected] of visibilityCases) {
  assert.equal(updateIndicator(rows, { ...idle, ...options }).visible, expected, name);
}
console.log(`update tray visibility: ${visibilityCases.length} cases passed`);

// The restart line follows a staged newer version, never a row's group alone.
assert.equal(updateRestartDescription(appRow, true), "Restart required");
assert.equal(updateRestartDescription(appRow, false), "Update restarts Domios");
assert.equal(updateRestartDescription(interfaceRow, false), "No restart required");
assert.equal(updateRestartDescription({ ...appRow, targetVersion: null, channelError: "HTTP 504", state: "last_known" }, true), null);
assert.equal(updateRestartDescription({ ...appRow, targetVersion: null }, true), null);
assert.equal(updateRestartDescription({ ...appRow, channelError: "HTTP 504", state: "last_known" }, true), null);
assert.equal(updateRestartDescription({ ...appRow, state: "completed" }, true), null);
assert.equal(updateRestartDescription({ ...appRow, state: "failed" }, false), null);
assert.equal(updateRestartDescription({ ...interfaceRow, targetVersion: null, channelError: "HTTP 504", state: "last_known" }, false), null);
assert.equal(updateRestartDescription({ ...interfaceRow, group: "Plugins" }, true), null);

// A source outage renders no warning state: the indicator reads as if there were simply no update.
const lastKnownRow: UpdateRow = { ...appRow, targetVersion: null, channelError: "HTTP 504", state: "last_known" };
assert.equal(updateIndicator([lastKnownRow], idle).state, "idle");
assert.equal(updateIndicator([lastKnownRow], idle).description, "Open updates.");
assert.equal(updateIndicator([lastKnownRow], idle).offers, false);
assert.equal(updateIndicator([lastKnownRow, interfaceRow], idle).state, "available");
assert.equal(updateIndicator([lastKnownRow], { ...idle, failed: true }).state, "failed");

assert.deepEqual(unavailableSourceKeys({ app: "HTTP 504", community: "offline", "codeterm-core": unavailable }), ["app", "community"]);
assert.deepEqual(unavailableSourceKeys({}), []);
console.log("restart line, quiet source outage indicator and failed source keys: passed");

const blocker = { tab_id: "shell-1", title: "Build", workspace: "Project", command: "node long-task.js" };
const changedTab = 'Update paused: the tab "Build" in workspace "Art Engine" changed. Review it, then try the update again.';
assert.equal(classifyUpdateFailure(`installer launch cancelled because the server did not stop: ${changedTab}`).message, changedTab);
assert.equal(classifyUpdateFailure(JSON.stringify({ kind: "install_handoff_failed", message: changedTab })).message, changedTab);
assert.equal(classifyUpdateFailure(JSON.stringify({ kind: "install_handoff_failed", message: `installer launch cancelled because the server did not stop: ${changedTab}` })).message, changedTab);
const macRefusal = "Domios cannot replace itself in Applications on this Mac. Ask an administrator to update Domios there. The current version will keep running.";
assert.equal(classifyUpdateFailure(macRefusal).message, macRefusal);
assert.equal(classifyUpdateFailure(JSON.stringify({ kind: "install_handoff_failed", message: macRefusal })).message, macRefusal);
assert.equal(classifyUpdateFailure(macRefusal).recovery, undefined);
const refusal = `Update blocked by busy tabs: Build in Project: node long-task.js\n[update-blocking-tabs]${JSON.stringify([blocker, blocker])}`;
assert.deepEqual(blockingUpdateTabs(refusal), [blocker]);
assert.equal(classifyUpdateFailure(refusal).message, "Update blocked by busy tabs: Build in Project: node long-task.js");
assert.deepEqual(blockingUpdateTabs("[update-blocking-tabs]broken"), []);
assert.deepEqual(blockingUpdateTabs('[update-blocking-tabs][{"tab_id":42}]'), []);

const attachmentLoss = classifyUpdateFailure("the server attachment is unavailable");
assert.match(attachmentLoss.message, /native host attachment/i);
assert.match(attachmentLoss.recovery ?? "", /Relaunch/i);
assert.equal(attachmentLoss.channelUnavailable, false);

const typedWire = JSON.stringify({
  ok: false,
  kind: "install_handoff_failed",
  code: "server_attachment_unavailable",
  message: "The native host attachment to the Domios server is unavailable; the installer handoff was refused.",
  recovery: "Relaunch the Domios desktop app and retry the update.",
});
const classifiedWire = classifyUpdateFailure(new Error(typedWire));
assert.equal(classifiedWire.message, "The native host attachment to the Domios server is unavailable; the installer handoff was refused.");
assert.equal(classifiedWire.recovery, "Relaunch the Domios desktop app and retry the update.");
console.log("typed handoff and server attachment failure classification: passed");
