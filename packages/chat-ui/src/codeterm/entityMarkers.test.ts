import assert from "node:assert/strict";
import test from "node:test";
import { decodeEntityKey, entityKey, hasEntityMarkers, splitEntityMarkers, standsAlone } from "./entityMarkers";
import { referenceMarkers } from "./referenceMarkers";
import { canonicalMentions } from "./canonicalMentions";
import { extractPlanRefs } from "./planRefs";

const team = '<domios type="team" id="team_a" />';
const entities = (text: string) => splitEntityMarkers(text).flatMap((segment) => segment.kind === "entity" ? [segment.marker] : []);

test("team, plan, workspace and app markers parse with only their own attributes, each taking a peer", () => {
  for (const kind of ["team", "plan", "workspace", "app"]) {
    assert.deepEqual(referenceMarkers(`<domios type="${kind}" id="x_a" peer="Mac" />`).map((m) => [m.kind, m.id, m.peer]), [[kind, "x_a", "Mac"]]);
  }
  assert.deepEqual(referenceMarkers('<domios type="workspace" id="ws_a" /> <domios type="app" id="dash" />').map((m) => m.kind), ["workspace", "app"]);
  for (const invalid of ['<domios type="app" id="a" plan="pl_a" />', '<domios type="workspace" id="ws_a" peer="" />',
    '<domios type="team" />', '<domios type="team" id="team_a" extra="x" />', '<domios type="crew" id="c" />']) {
    assert.deepEqual(referenceMarkers(invalid), [], invalid);
  }
});

test("a marker alone on its line is a card; one inside a sentence is a chip", () => {
  assert.equal(entities(`Created:\n  ${team}\t\nDone`)[0].display, "card");
  assert.equal(entities(team)[0].display, "card");
  assert.equal(entities(`See ${team} now`)[0].display, "chip");
  assert.equal(entities(`- ${team}`)[0].display, "chip");
  assert.equal(entities(`> ${team}`)[0].display, "chip");
  assert.equal(standsAlone("a\nb\n", 2, 3), true);
  assert.equal(standsAlone("a b", 2, 3), false);
});

test("plan chips stay on the plan-reference path; plan cards split out", () => {
  const plan = '<domios type="plan" id="pl_a" />';
  assert.deepEqual(entities(`Open ${plan} now`), []);
  assert.equal(hasEntityMarkers(`Open ${plan} now`), false);
  assert.deepEqual(entities(`Plan:\n${plan}`).map((m) => [m.kind, m.id, m.display]), [["plan", "pl_a", "card"]]);
  assert.equal(extractPlanRefs(`Open ${plan} now`).length, 1);
});

test("a plan chip on another machine takes the entity path, never local plan resolution", () => {
  const remote = '<domios type="plan" id="pl_a" peer="Mac" />';
  assert.deepEqual(entities(`Open ${remote} now`).map((m) => [m.kind, m.id, m.peer, m.display]), [["plan", "pl_a", "Mac", "chip"]]);
  assert.deepEqual(extractPlanRefs(`Open ${remote} now`), []);
  assert.deepEqual(entities(`<domios type="app" id="dash" peer="Mac" />`).map((m) => [m.kind, m.peer, m.display]), [["app", "Mac", "card"]]);
});

test("entity markers stay out of mentions and plan references, and code stays code", () => {
  const text = `${team}\n<domios type="workspace" id="ws_a" />`;
  assert.deepEqual(canonicalMentions(text), []);
  assert.deepEqual(extractPlanRefs(text), []);
  assert.deepEqual(entities(`\`${team}\`\n\`\`\`text\n${team}\n\`\`\``), []);
});

test("segments rebuild the original text", () => {
  const text = `Intro\n${team}\nThen <domios type="app" id="dash" />.`;
  assert.equal(splitEntityMarkers(text).map((s) => (s.kind === "text" ? s.value : s.marker.text)).join(""), text);
});

test("entity keys round-trip and reject malformed input", () => {
  assert.deepEqual(decodeEntityKey(entityKey({ kind: "team", id: "team_a", peer: "Mac" })), { kind: "team", id: "team_a", peer: "Mac" });
  assert.deepEqual(decodeEntityKey(entityKey({ kind: "app", id: "dash" })), { kind: "app", id: "dash" });
  for (const bad of ["", "nope", '["tab","t",""]', '["team","",""]', '["team","t"]']) assert.equal(decodeEntityKey(bad), null, bad);
});
