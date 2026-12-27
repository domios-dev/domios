import assert from "node:assert/strict";
import { Window } from "happy-dom";
import {
  defaultWorkspaceInitials,
  workspaceDisplayInitials,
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
