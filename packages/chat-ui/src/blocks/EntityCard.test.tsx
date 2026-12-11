import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";
import { ChatBlockHostProvider, MessageBubble, mount } from "../dsBlocks.testdata";
import type { EntityCardHost } from "./ChatBlockHost";
import type { EntityCardInfo, EntityCardState, EntityMember } from "./entityCardModel";
import { decodeEntityKey, type EntityKind } from "../codeterm/entityMarkers";

const member = (tabId: string, state: EntityMember["state"]): EntityMember => ({
  tabId, name: `name-${tabId}`, role: "role", provider: null, model: "model", state, statusLine: null, task: null, peer: null, canStop: false, providerId: null,
});
const info = (overrides: Partial<EntityCardInfo> = {}): EntityCardInfo => ({
  title: "title", goal: "goal", state: "active", facts: [], progress: { label: "plan", done: 1, total: 4 },
  members: [member("t1", "working"), member("t2", "idle")], board: true, ...overrides,
});

const MISSING: EntityCardState = { kind: "missing" };

function entityHost(states: Partial<Record<string, EntityCardState>>) {
  const calls: string[] = [];
  const host: EntityCardHost = {
    binding: {
      subscribe: () => () => {},
      read: (key) => {
        const ref = decodeEntityKey(key);
        return (ref && states[`${ref.kind}:${ref.id}`]) ?? MISSING;
      },
      refresh: () => {},
    },
    open: (key, target) => calls.push(`open:${decodeEntityKey(key)?.kind}:${decodeEntityKey(key)?.id}:${target}`),
    openMember: (tabId) => calls.push(`member:${tabId}`),
  };
  return { host, calls };
}

const marker = (kind: EntityKind, id: string) => `<domios type="${kind}" id="${id}" />`;

async function render(content: string, host?: EntityCardHost) {
  const view = await mount();
  await view.render(<ChatBlockHostProvider value={host ? { entities: host } : {}}>
    <MessageBubble message={{ id: "m", type: "assistant", content }} onOpenPlan={() => {}} />
  </ChatBlockHostProvider>);
  return view;
}

const cards = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>('[data-testid="chat-block"]')].map((card) => card.dataset.chatBlock);

test("a standalone marker renders the card; the same marker in a sentence, list or quote renders a chip", async () => {
  const { host } = entityHost({ "team:team_a": { kind: "ready", info: info() } });
  const view = await render([
    "Created:", "", marker("team", "team_a"), "", `It reports to ${marker("team", "team_a")} now.`, "", `- ${marker("team", "team_a")}`, "", `> ${marker("team", "team_a")}`,
  ].join("\n"), host);
  try {
    assert.deepEqual(cards(view.host), ["entity-team"]);
    assert.equal(view.host.querySelectorAll('[data-testid="chat-team-link"]').length, 3);
    assert.equal(view.host.querySelector("p section"), null, "a card never sits inside a paragraph");
  } finally { await view.close(); }
});

test("consecutive marker lines stack one card each and a plan card replaces the plan strip", async () => {
  const { host } = entityHost({
    "plan:pl_a": { kind: "ready", info: info({ members: [] }) },
    "workspace:ws_a": { kind: "ready", info: info({ state: "open", members: [], progress: null, board: false }) },
    "app:dash": { kind: "ready", info: info({ state: "running", members: [], progress: null, board: false }) },
  });
  const view = await render(["Set up:", "", marker("plan", "pl_a"), marker("workspace", "ws_a"), marker("app", "dash")].join("\n"), host);
  try {
    assert.deepEqual(cards(view.host), ["entity-plan", "entity-workspace", "entity-app"]);
    assert.equal(view.host.querySelector('[data-testid="chat-plan-ref-cards"]'), null);
  } finally { await view.close(); }
});

test("without an entity host a standalone plan marker keeps its plan chip", async () => {
  const view = await render(["Plan:", "", marker("plan", "pl_a")].join("\n"));
  try {
    assert.deepEqual(cards(view.host), []);
    assert.ok(view.host.querySelector('[data-ref-kind="plan"][data-plan-id="pl_a"]'));
  } finally { await view.close(); }
});

test("card actions open the entity, its board and each member", async () => {
  const { host, calls } = entityHost({ "team:team_a": { kind: "ready", info: info() } });
  const view = await render(marker("team", "team_a"), host);
  try {
    const card = view.host.querySelector<HTMLElement>('[data-chat-block="entity-team"]')!;
    await act(async () => card.querySelector<HTMLButtonElement>('[data-block-action="open"]')!.click());
    await act(async () => card.querySelector<HTMLButtonElement>('[data-block-action="board"]')!.click());
    const members = [...card.querySelectorAll<HTMLButtonElement>("ul > li > button")];
    assert.equal(members.length, 2);
    assert.ok(members.every((button) => button.getAttribute("aria-label")));
    await act(async () => members[1].click());
    assert.ok(card.querySelector('[role="progressbar"][aria-valuenow="1"][aria-valuemax="4"]'));
    assert.deepEqual(calls, ["open:team:team_a:entity", "open:team:team_a:board", "member:t2"]);
  } finally { await view.close(); }
});

test("an entity without a board offers only Open, and the chip opens the entity", async () => {
  const { host, calls } = entityHost({ "workspace:ws_a": { kind: "ready", info: info({ members: [], progress: null, board: false }) } });
  const view = await render([marker("workspace", "ws_a"), "", `In ${marker("workspace", "ws_a")} now.`].join("\n"), host);
  try {
    const card = view.host.querySelector<HTMLElement>('[data-chat-block="entity-workspace"]')!;
    assert.deepEqual([...card.querySelectorAll<HTMLElement>("[data-block-action]")].map((button) => button.dataset.blockAction), ["open"]);
    await act(async () => view.host.querySelector<HTMLButtonElement>('[data-testid="chat-workspace-link"]')!.click());
    assert.deepEqual(calls, ["open:workspace:ws_a:entity"]);
  } finally { await view.close(); }
});

test("missing, unavailable and loading entities render an inert note, and their chips are disabled", async () => {
  const { host, calls } = entityHost({ "team:team_peer": { kind: "unavailable", reason: "elsewhere" }, "app:pending": { kind: "loading" } });
  const view = await render([marker("team", "team_gone"), "", marker("team", "team_peer"), "", marker("app", "pending"), "", `Chip ${marker("team", "team_gone")}.`].join("\n"), host);
  try {
    const notes = [...view.host.querySelectorAll<HTMLElement>('[data-testid="chat-block"][role="note"]')];
    assert.deepEqual(notes.map((note) => [note.dataset.chatBlock, note.dataset.blockMissing ?? null]), [["entity-team", "true"], ["entity-team", null], ["entity-app", null]]);
    assert.equal(view.host.querySelectorAll("[data-block-action]").length, 0);
    const chip = view.host.querySelector<HTMLButtonElement>('[data-testid="chat-team-link"]')!;
    assert.equal(chip.disabled, true);
    await act(async () => chip.click());
    assert.deepEqual(calls, []);
  } finally { await view.close(); }
});

test("a card resolves through the host's scope for the chat it appears in, and opens that scoped entity", async () => {
  const { host, calls } = entityHost({ "team:team_p": { kind: "ready", info: info({ board: false }) } });
  const reads: string[] = [];
  const scoped: EntityCardHost = {
    ...host,
    binding: { ...host.binding, read: (key) => { reads.push(key); return host.binding.read(key); } },
    scope: (entity, chatTabId) => (chatTabId === "chat-tab" ? { ...entity, peer: "peer-1" } : entity),
  };
  const view = await mount();
  await view.render(<ChatBlockHostProvider value={{ entities: scoped, mentionTabId: "chat-tab" }}>
    <MessageBubble message={{ id: "m", type: "assistant", content: marker("team", "team_p") }} onOpenPlan={() => {}} />
  </ChatBlockHostProvider>);
  try {
    assert.ok(reads.length > 0 && reads.every((key) => decodeEntityKey(key)?.peer === "peer-1"));
    await act(async () => view.host.querySelector<HTMLButtonElement>('[data-block-action="open"]')!.click());
    assert.deepEqual(calls, ["open:team:team_p:entity"]);
  } finally { await view.close(); }
});

test("in a remote tab's chat a plan chip opens on that machine; in a local chat it keeps the plan reference", async () => {
  const { host, calls } = entityHost({ "plan:pl_p": { kind: "ready", info: info() } });
  const scoped: EntityCardHost = { ...host, scope: (entity, chatTabId) => (chatTabId === "mesh:peer-1/t" && !entity.peer ? { ...entity, peer: "peer-1" } : entity) };
  const opened: string[] = [];
  const content = `See ${marker("plan", "pl_p")} now.`;
  for (const mentionTabId of ["mesh:peer-1/t", "local-tab"]) {
    const view = await mount();
    await view.render(<ChatBlockHostProvider value={{ entities: scoped, mentionTabId }}>
      <MessageBubble message={{ id: "m", type: "assistant", content }} onOpenPlan={(planId) => opened.push(planId)} />
    </ChatBlockHostProvider>);
    try {
      const chips = view.host.querySelectorAll<HTMLButtonElement>('[data-testid="chat-plan-link"]');
      assert.equal(chips.length, 1, mentionTabId);
      await act(async () => chips[0].click());
    } finally { await view.close(); }
  }
  assert.deepEqual(calls, ["open:plan:pl_p:entity"]);
  assert.deepEqual(opened, ["pl_p"]);
});

test("a chip for a closed entity keeps its name in a closed state; only an unknown id is missing", async () => {
  const CLOSED: EntityCardState = { kind: "missing", reason: "reason", closed: "plan-title" };
  const { host } = entityHost({ "team:team_c": CLOSED });
  const view = await render(`Closed ${marker("team", "team_c")} and unknown ${marker("team", "team_x")}.`, host);
  try {
    const [closed, unknown] = [...view.host.querySelectorAll<HTMLButtonElement>('[data-testid="chat-team-link"]')];
    assert.equal(closed.dataset.refState, "closed");
    assert.ok(closed.disabled);
    assert.ok(closed.getAttribute("aria-label")?.includes("plan-title"));
    assert.equal(unknown.dataset.refState, "missing");
  } finally { await view.close(); }
});

test("the roster shows three members and a count, and a Team's progress never repeats its title", async () => {
  const members = ["t1", "t2", "t3", "t4", "t5"].map((id) => member(id, "idle"));
  const { host } = entityHost({ "team:team_a": { kind: "ready", info: info({ members, progress: { label: "title", done: 1, total: 4 } }) } });
  const view = await render(marker("team", "team_a"), host);
  try {
    const card = view.host.querySelector<HTMLElement>('[data-chat-block="entity-team"]')!;
    assert.equal(card.querySelectorAll("ul > li > button").length, 3);
    assert.equal(card.querySelector(".ct-entity__more")?.textContent, "+2 more");
    assert.equal(card.querySelector(".ct-entity__progress-label")?.textContent, "Tasks");
  } finally { await view.close(); }
});

test("facts with an empty or placeholder value are omitted, and the summary drops the kind word", async () => {
  const { host } = entityHost({
    "plan:pl_a": { kind: "ready", info: info({ members: [], facts: [{ label: "Plan", value: "None yet" }, { label: "Dir", value: " " }, { label: "Workspace", value: "ws" }] }) },
    "app:dash": { kind: "ready", info: info({ state: "running", members: [], progress: null, board: false }) },
    "team:team_a": { kind: "ready", info: info({ machine: "box" }) },
  });
  const view = await render([marker("plan", "pl_a"), marker("app", "dash"), marker("team", "team_a")].join("\n"), host);
  try {
    const [plan, app, team] = ["plan", "app", "team"].map((kind) => view.host.querySelector<HTMLElement>(`[data-chat-block="entity-${kind}"]`)!);
    assert.deepEqual([...plan.querySelectorAll(".ct-entity__fact dt")].map((dt) => dt.textContent), ["Workspace"]);
    assert.equal(plan.querySelector("div.ct-card__meta")?.textContent ?? null, null);
    assert.equal(app.querySelector("div.ct-card__meta")?.textContent ?? null, null);
    assert.equal(team.querySelector("div.ct-card__meta")?.textContent, "2 agents · 1 working · on box");
  } finally { await view.close(); }
});

test("a missing entity says where it isn't without the raw id, which stays in the tooltip", async () => {
  const { host } = entityHost({});
  const kinds: EntityKind[] = ["team", "plan", "workspace", "app"];
  const view = await render(kinds.map((kind) => marker(kind, `${kind}_x`)).join("\n\n"), host);
  try {
    const notes = [...view.host.querySelectorAll<HTMLElement>('[data-testid="chat-block"][role="note"]')];
    assert.deepEqual(notes.map((note) => note.textContent), [
      "This team isn't on this machine.", "This plan isn't on this machine.", "This workspace isn't on this machine.", "This app isn't installed here.",
    ]);
    assert.ok(notes.every((note) => note.title.length > 0));
  } finally { await view.close(); }
});
