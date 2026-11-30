import assert from "node:assert/strict";
import test from "node:test";
import { getHelpContent } from "./content";
import type { HelpSectionContent } from "./types";

function sectionText(section: HelpSectionContent): string {
  return section.blocks
    .map((b) =>
      b.type === "paragraph" || b.type === "tip" || b.type === "heading"
        ? b.text
        : b.type === "list"
          ? b.items.join(" ")
          : "",
    )
    .join(" ");
}

test("agents section explains single-authority planner attachment", () => {
  const agents = getHelpContent("en").sections.find((s) => s.id === "agents");
  assert.ok(agents, "agents section missing");
  const text = sectionText(agents!);
  assert.ok(text.includes("Planner") && text.includes("Orchestrator"), "pair not named");
  assert.match(text, /single authority/i, "single-authority framing missing");
  assert.match(text, /subordinate planning specialist/i, "planner-specialist framing missing");
  assert.doesNotMatch(text, /equals|same level|Neither is the boss/i, "old peer-equality framing leaked");
});

test("teams section covers Team Packs, ATP, and x-domios bundled apps", () => {
  const teams = getHelpContent("en").sections.find((s) => s.id === "teams");
  assert.ok(teams, "teams section missing");
  assert.equal(teams!.title, "Teams & Team Packs");
  const text = sectionText(teams!);
  assert.match(text, /Orchestrator/i);
  assert.match(text, /Team Packs/i);
  assert.match(text, /x-domios/i);
  assert.match(text, /Store › Teams/i);
  assert.match(text, /node_modules/i);
  assert.ok(teams!.blocks.some((b) => b.type === "tip"), "teams tip missing");
  assert.ok(teams!.blocks.some((b) => b.type === "ask"), "teams ask block missing");
});

test("apps section covers scopes, managed backends, theming, and viewing modes", () => {
  const apps = getHelpContent("en").sections.find((s) => s.id === "apps");
  assert.ok(apps, "apps section missing");
  assert.equal(apps!.title, "Apps");
  const text = sectionText(apps!);
  assert.match(text, /Workspace Apps/i);
  assert.match(text, /Tab.*Team.*General/i);
  assert.match(text, /Store › Apps/i);
  assert.match(text, /Managed Backends/i);
  assert.match(text, /theme sync/i);
  assert.match(text, /hot-upgrade/i);
  assert.match(text, /3 apps/i);
  assert.match(text, /detached OS window/i);
  assert.match(text, /Owner Mesh/i);
  assert.match(text, /Plugin-bundled apps/i);
  assert.doesNotMatch(text, /Bitwarden/i);
  assert.ok(apps!.blocks.some((b) => b.type === "tip"), "apps tip missing");
  assert.ok(apps!.blocks.some((b) => b.type === "ask"), "apps ask block missing");
});

test("guide sections have unique ids and non-empty metadata", () => {
  const sections = getHelpContent("en").sections;
  const ids = new Set(sections.map((s) => s.id));
  assert.equal(ids.size, sections.length, "duplicate guide section id");
  for (const section of sections) {
    assert.ok(section.title.trim().length > 0, `empty title on ${section.id}`);
    assert.ok(section.subtitle.trim().length > 0, `empty subtitle on ${section.id}`);
    assert.ok(section.blocks.length > 0, `empty blocks on ${section.id}`);
  }
});
