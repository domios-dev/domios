import assert from "node:assert/strict";
import { Window } from "happy-dom";
import {
  defaultWorkspaceInitials,
  workspaceDisplayInitials,
  inventoryWorkspaceInitials,
  loadWorkspaceInitials,
  loadSelectedWorkspaceId,
  normalizeWorkspaceInitials,
  persistWorkspaceInitials,
  persistSelectedWorkspaceId,
} from "./workspaceCardMetadata";

const window = new Window({ url: "http://localhost/" });
Object.defineProperty(globalThis, "window", { value: window, configurable: true });

assert.equal(defaultWorkspaceInitials("CodeTerm"), "CT");
assert.equal(defaultWorkspaceInitials("delivery_codex_lane"), "DC");
assert.equal(defaultWorkspaceInitials("team-smoke"), "TS");
assert.equal(defaultWorkspaceInitials("backend"), "BA");
assert.equal(defaultWorkspaceInitials("Проект Два"), "ПД");
assert.equal(normalizeWorkspaceInitials(" a!3 "), "A3");

persistWorkspaceInitials({ ws1: "xy", ws2: "too long" });
assert.deepEqual(loadWorkspaceInitials(), { ws1: "XY", ws2: "TO" });
persistSelectedWorkspaceId("ws2");
assert.equal(loadSelectedWorkspaceId(), "ws2");

console.log("workspace card metadata tests: passed");

const workspaces = [{ id: "a", name: "My App" }, { id: "b", name: "My Agent" }, { id: "c", name: "My App" }];
const initials = workspaceDisplayInitials(workspaces);
assert.equal(new Set(initials.values()).size, workspaces.length);
assert.deepEqual(workspaceDisplayInitials([...workspaces].reverse()), initials, "reordering never changes labels");
assert.equal(workspaceDisplayInitials(workspaces, { b: "XY" }).get("b"), "XY");
assert.deepEqual(loadWorkspaceInitials(), { ws1: "XY", ws2: "TO" }, "automatic labels never write custom initials");

const localKey = JSON.stringify([null, "same-id"]);
const remoteKey = JSON.stringify(["peer", "same-id"]);
const inventory = [{ key: localKey, peerId: null, workspace: { id: "same-id", name: "My App" } },
  { key: remoteKey, peerId: "peer", workspace: { id: "same-id", name: "My App" } }];
const qualified = inventoryWorkspaceInitials(inventory, {});
assert.notEqual(qualified.get(localKey), qualified.get(remoteKey), "same raw IDs on different machines remain distinct");
const customQualified = inventoryWorkspaceInitials(inventory, { "same-id": "LC", [remoteKey]: "RM" });
assert.equal(customQualified.get(localKey), "LC", "local custom initials retain their existing storage key");
assert.equal(customQualified.get(remoteKey), "RM", "remote custom initials use the machine-qualified key");
assert.equal(inventoryWorkspaceInitials(inventory, { "same-id": "LC" }).get(remoteKey) === "LC", false, "raw local keys never bleed into remote workspaces");
assert.equal(qualified.get(remoteKey), inventoryWorkspaceInitials([...inventory].reverse(), {}).get(remoteKey), "one whole-inventory mapping survives order and view changes");
