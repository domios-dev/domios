import assert from "node:assert/strict";
import test from "node:test";
import { sameTabBlueprints, tabBlueprints } from "./tabBlueprintsModel";
import type { AutomationAttachment, AutomationGraph, BlueprintSnapshot } from "../Automation/types";

const attachment = (workspace_id: string) => ({ connection_id: "chat", workspace_id, team_id: "*" }) as AutomationAttachment;
const blueprint = (id: string, tab_id: string) => ({ id, owner: { tab_id } }) as unknown as BlueprintSnapshot;
const graph = (...blueprints: BlueprintSnapshot[]) => ({ blueprints }) as unknown as AutomationGraph;

test("a tab sees only the Blueprints it owns, with their workspace", () => {
  const mine = blueprint("b1", "tab");
  const owned = tabBlueprints([{ graph: graph(mine, blueprint("b2", "other")), attachment: attachment("w") }, { graph: null, attachment: attachment("v") }], "tab");
  assert.deepEqual(owned, [{ blueprint: mine, workspaceId: "w" }]);
});

test("the same owned Blueprints are no change; another snapshot, workspace or count is", () => {
  const b = blueprint("b1", "tab");
  assert.ok(sameTabBlueprints([], []));
  assert.ok(sameTabBlueprints([{ blueprint: b, workspaceId: "w" }], [{ blueprint: b, workspaceId: "w" }]));
  assert.ok(!sameTabBlueprints([{ blueprint: b, workspaceId: "w" }], [{ blueprint: blueprint("b1", "tab"), workspaceId: "w" }]));
  assert.ok(!sameTabBlueprints([{ blueprint: b, workspaceId: "w" }], [{ blueprint: b, workspaceId: "v" }]));
  assert.ok(!sameTabBlueprints([{ blueprint: b, workspaceId: "w" }], []));
});
