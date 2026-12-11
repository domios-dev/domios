import assert from "node:assert/strict";
import { test } from "node:test";
import { remoteMemberCloseDecision } from "./remoteMemberCloseModel";

test("only an unreachable machine offers release; a reachable one never refuses a vanished tab", () => {
  const decide = (peerReachable: boolean, tabListed: boolean, workspaceListed: boolean) =>
    remoteMemberCloseDecision({ peerReachable, tabListed, workspaceListed });
  assert.equal(decide(false, false, false), "offline_release");
  assert.equal(decide(false, true, true), "offline_release");
  assert.equal(decide(true, false, false), "already_gone");
  assert.equal(decide(true, false, true), "already_gone");
  assert.equal(decide(true, true, false), "uninspected");
  assert.equal(decide(true, true, true), "inspect");
});
