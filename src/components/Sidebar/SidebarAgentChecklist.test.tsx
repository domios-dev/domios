// Run: npx tsx src/components/Sidebar/SidebarAgentChecklist.test.tsx

import type { Tab } from "../../lib/types";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { remoteTransportCall } from "../../lib/remoteTabTransport";
import { createMuxReadCapacity, MUX_READ_CAPACITY } from "../../lib/streamMuxRequestModel";
import { boundAgent, tab, TEAM } from "./SidebarWorkspaceTabs.fixtures.testdata";
import { act, assert, createSuite, renderSidebar, setupDom } from "./SidebarWorkspaceTabs.testkit";

const { test, run } = createSuite("SidebarAgentChecklist");

setupDom();

function checklistTeam(): Record<string, Tab> {
  return {
    orchestrator: tab({ id: "orchestrator", title: "Orchestrator", role: "Manager", role_profile: "orchestrator", team_id: TEAM.id, ...boundAgent("orchestrator") }),
    worker: tab({ id: "worker", title: "Mica", role: "Worker", team_id: TEAM.id, parent_tab_id: "orchestrator", has_checklist: true, ...boundAgent("worker") }),
  };
}

function checklistRecord(tabId: string, generation: number, revision: number, items: Array<[string, string, string?]>) {
  return {
    tab_id: tabId, generation, revision, started_at: 1, status: "active",
    items: items.map(([title, state, reason], position) => ({ id: `${generation}-${position}`, position, title, state, reason: reason ?? null, revision: 1 })),
  };
}

function checklistStore(initial: unknown) {
  let current = initial;
  const reads: unknown[] = [];
  const handlers = new Set<(event: { payload: unknown }) => void>();
  __setInvokeForTest((async (command: string, args?: Record<string, unknown>) => {
    if (command !== "tab_todo_list") return {};
    reads.push(args?.tabId);
    return structuredClone(current);
  }) as never);
  __setListenForTest((async (event: string, handler: (event: { payload: unknown }) => void) => {
    if (event !== "tab-todo-changed") return () => {};
    handlers.add(handler);
    return () => handlers.delete(handler);
  }) as never);
  return {
    reads,
    readCount: () => reads.length,
    handlers,
    set: (next: unknown) => { current = next; },
    emit: async (payload: unknown) => {
      await act(async () => {
        for (const handler of [...handlers]) handler({ payload });
        await Promise.resolve();
      });
    },
    restore: () => {
      __setInvokeForTest(null);
      __setListenForTest(async () => () => {});
    },
  };
}

function checklistRows(region: Element): string[] {
  return [...region.querySelectorAll("li")].map((item) => item.textContent ?? "");
}

function toggleFor(host: HTMLElement, title: string): HTMLButtonElement | null {
  return host.querySelector(`button[aria-label="Checklist for ${title}"]`);
}

function regionFor(host: HTMLElement, title: string): Element | null {
  return host.querySelector(`[role="region"][aria-label="Checklist of ${title}"]`);
}

async function open(toggle: HTMLButtonElement) {
  await act(async () => toggle.click());
  await act(async () => { await Promise.resolve(); });
}

test("a checklist disclosure reads the store only when opened and shows titles with states", async () => {
  const store = checklistStore(checklistRecord("worker", 1, 3, [
    ["Ship the route", "done"], ["Wire the row", "in_progress"], ["Record evidence", "open"],
    ["Wait for the API", "blocked", "route owner undecided"], ["Polish copy", "skipped", "out of scope"],
  ]));
  const { host, root } = await renderSidebar({ tabs: checklistTeam(), sortedTabs: [tab("o", "orchestrator", 0), tab("w", "worker", 1)] });
  const toggle = toggleFor(host, "Mica");
  assert(toggle, "a row whose tab holds a checklist exposes a named disclosure");
  assert(toggle.getAttribute("aria-expanded") === "false", "disclosure starts collapsed");
  assert(!toggleFor(host, "Orchestrator"), "a row without a checklist carries no disclosure");
  assert(store.reads.length === 0 && store.handlers.size === 0, "collapsed rows neither fetch nor subscribe");

  await open(toggle);
  const region = regionFor(host, "Mica");
  assert(region, "opening reveals the checklist region");
  assert(toggle.getAttribute("aria-expanded") === "true" && toggle.getAttribute("aria-controls") === region.id, "disclosure controls the region");
  assert(JSON.stringify(store.reads) === JSON.stringify(["worker"]), "opening reads the tab's checklist once");
  assert(
    JSON.stringify(checklistRows(region)) === JSON.stringify([
      "Ship the routeDone", "Wire the rowIn progress", "Record evidenceOpen", "Wait for the APIBlocked", "Polish copySkipped",
    ]),
    "region lists every item title with its current state in order, blocked and skipped included",
  );
  const blocked = [...region.querySelectorAll("li")].find((item) => item.textContent?.startsWith("Wait for the API"));
  assert(blocked?.querySelector("[title]")?.getAttribute("title") === "Wait for the API — route owner undecided", "a blocked item carries its reason");

  await act(async () => toggle.click());
  assert(!regionFor(host, "Mica"), "collapsing hides the detail");
  assert(store.handlers.size === 0, "collapsing drops the change subscription");

  store.set(null);
  await open(toggle);
  assert(regionFor(host, "Mica")?.textContent === "No checklist", "a vanished checklist shows the empty state");
  const stored = Object.keys(window.localStorage).map((key) => window.localStorage.getItem(key) ?? "").join("\n");
  assert(!stored.includes("Ship the route"), "checklist rows never reach localStorage");
  await act(async () => root.unmount());
  store.restore();
});

test("seeded criteria display completed after review updates the checklist", async () => {
  const record = checklistRecord("worker", 1, 1, [["Acceptance criterion", "open"]]);
  const store = checklistStore({ ...record, items: record.items.map((item) => ({ ...item, locked: true })) });
  const { host, root } = await renderSidebar({ tabs: checklistTeam() });
  const toggle = toggleFor(host, "Mica");
  assert(toggle, "worker checklist disclosure exists");
  await open(toggle);
  store.set({ ...record, revision: 2, status: "complete", items: record.items.map((item) => ({ ...item, locked: true, revision: 2, state: "done", reason: "accepted by review" })) });
  await store.emit({ tab_id: "worker", generation: 1, revision: 2 });
  const region = regionFor(host, "Mica");
  assert(region && JSON.stringify(checklistRows(region)) === JSON.stringify(["Acceptance criterionDone"]), "the persisted completion replaces Open in the sidebar");
  await act(async () => root.unmount());
  store.restore();
});

test("an expanded checklist waits for capacity release without showing a read failure", async () => {
  const store = checklistStore(null);
  const capacity = createMuxReadCapacity();
  let reads = 0;
  __setInvokeForTest((async (command: string) => {
    if (command !== "tab_todo_list") return {};
    reads++;
    if (reads === 1) throw { code: "client_capacity", [MUX_READ_CAPACITY]: capacity.capture() };
    return checklistRecord("worker", 1, 1, [["Saved step", "open"]]);
  }) as never);
  const { host, root } = await renderSidebar({ tabs: checklistTeam() });
  try {
    await open(toggleFor(host, "Mica")!);
    const region = () => regionFor(host, "Mica")!;
    assert(Number(reads) === 1, "a refused read waits instead of spinning");
    assert(!region().textContent?.includes("unavailable") && !region().querySelector("button"), "admission pressure exposes no failure or retry action");
    await act(async () => capacity.released());
    assert(Number(reads) === 2, "one capacity event admits one reread");
    assert(checklistRows(region())[0] === "Saved stepOpen", "saved data appears without toggling the disclosure");
  } finally { await act(async () => root.unmount()); store.restore(); }
});

test("collapsing a checklist cancels its capacity wait without dispatching another read", async () => {
  const store = checklistStore(null);
  const capacity = createMuxReadCapacity();
  let reads = 0;
  __setInvokeForTest((async (command: string) => {
    if (command !== "tab_todo_list") return {};
    reads++;
    throw { code: "client_capacity", [MUX_READ_CAPACITY]: capacity.capture() };
  }) as never);
  const { host, root } = await renderSidebar({ tabs: checklistTeam() });
  try {
    const toggle = toggleFor(host, "Mica")!;
    await open(toggle);
    await act(async () => toggle.click());
    await act(async () => capacity.released());
    assert(reads === 1 && !regionFor(host, "Mica"), "a collapsed row releases its waiter and never rereads");
  } finally { await act(async () => root.unmount()); store.restore(); }
});

test("a genuine checklist read failure offers an explicit retry without collapsing", async () => {
  const store = checklistStore(null);
  let reads = 0;
  __setInvokeForTest((async (command: string) => {
    if (command !== "tab_todo_list") return {};
    reads++;
    if (reads === 1) throw new Error("read failed after dispatch");
    return checklistRecord("worker", 1, 1, [["Recovered step", "done"]]);
  }) as never);
  const { host, root } = await renderSidebar({ tabs: checklistTeam() });
  try {
    await open(toggleFor(host, "Mica")!);
    const region = () => regionFor(host, "Mica")!;
    assert(Number(reads) === 1, "a dispatched failure is not automatically retried");
    const retry = [...region().querySelectorAll("button")].find((button) => button.textContent === "Retry checklist");
    assert(retry && region().querySelector('[role="status"]'), "the read failure has a status note and a named retry");
    const details = region().querySelector("details");
    assert(details && !details.open, "technical failure details stay collapsed");
    await act(async () => details.querySelector("summary")!.click());
    assert(details.open && details.textContent?.includes("read failed after dispatch"), "details disclose the read failure on request");
    await act(async () => retry.click());
    assert(Number(reads) === 2 && checklistRows(region())[0] === "Recovered stepDone", "retry reads the same expanded agent's checklist");
  } finally { await act(async () => root.unmount()); store.restore(); }
});

test("an Orchestrator row shows the checklist it wrote for itself", async () => {
  const store = checklistStore(checklistRecord("orchestrator", 1, 2, [["Merge wave one", "in_progress"], ["Release", "open"]]));
  const tabs = checklistTeam();
  tabs.orchestrator = { ...tabs.orchestrator, has_checklist: true };
  const { host, root } = await renderSidebar({ tabs, sortedTabs: [tab("o", "orchestrator", 0), tab("w", "worker", 1)] });
  const toggle = toggleFor(host, "Orchestrator");
  assert(toggle, "the Orchestrator row exposes a checklist disclosure");
  await open(toggle);
  const region = regionFor(host, "Orchestrator");
  assert(region, "the Orchestrator checklist region opens");
  assert(JSON.stringify(store.reads) === JSON.stringify(["orchestrator"]), "the Orchestrator's own checklist is read");
  assert(JSON.stringify(checklistRows(region)) === JSON.stringify(["Merge wave oneIn progress", "ReleaseOpen"]), "its items and states are shown");
  await act(async () => root.unmount());
  store.restore();
});

test("roleless agents and remote peer rows show a reported checklist; plain shells never do", async () => {
  const store = checklistStore(checklistRecord("solo", 1, 1, [["Own step", "open"]]));
  const tabs: Record<string, Tab> = {
    solo: tab({ id: "solo", title: "Solo", has_checklist: true, ...boundAgent("solo") }),
    "mesh:peer-1/remote-agent": tab({ id: "mesh:peer-1/remote-agent", title: "Remote", remote_peer_id: "peer-1", has_checklist: true, ...boundAgent("remote") }),
    shell: tab({ id: "shell", title: "Shell", has_checklist: true }),
  };
  const { host, root } = await renderSidebar({ tabs });
  assert(toggleFor(host, "Solo"), "a roleless agent row carries the disclosure");
  assert(!toggleFor(host, "Shell"), "a plain shell row never carries the disclosure");
  const remote = toggleFor(host, "Remote");
  assert(remote, "a remote peer row that reports a checklist carries the disclosure");
  await open(remote);
  assert(JSON.stringify(store.reads) === JSON.stringify(["mesh:peer-1/remote-agent"]), "the remote row reads through its own tab id");
  await act(async () => root.unmount());
  store.restore();
});

test("a remote checklist read relays to the peer's own todo route", async () => {
  const call = remoteTransportCall("tab_todo_list", { tabId: "mesh:peer-1/remote-agent" });
  assert(call?.method === "GET" && call.suffix === "/todos" && call.remoteTabId === "remote-agent", "remote read targets GET /todos on the peer");
});

test("a row keeps its DOM node when its checklist appears or clears", async () => {
  const store = checklistStore(checklistRecord("worker", 1, 1, [["Step", "open"]]));
  const withChecklist = (present: boolean): Record<string, Tab> => {
    const tabs = checklistTeam();
    return {
      ...tabs,
      worker: { ...tabs.worker, has_checklist: present },
      solo: tab({ id: "solo", title: "Solo", has_checklist: present, ...boundAgent("solo") }),
    };
  };
  const sortedTabs = ["orchestrator", "worker", "solo"];
  const { host, root, rerenderTabs } = await renderSidebar({ tabs: withChecklist(false), sortedTabs });
  const rowNode = (id: string) => host.querySelector(`[data-tab-id="${id}"]`);
  const before = { worker: rowNode("worker"), solo: rowNode("solo") };
  assert(before.worker && before.solo && !toggleFor(host, "Mica"), "rows render without a checklist toggle");
  for (const present of [true, false]) {
    await rerenderTabs(withChecklist(present));
    assert(Boolean(toggleFor(host, "Mica")) === present && Boolean(toggleFor(host, "Solo")) === present, `toggle follows has_checklist=${present}`);
    assert(rowNode("worker") === before.worker, "the team member row is not remounted");
    assert(rowNode("solo") === before.solo, "the loose agent row is not remounted");
  }
  await act(async () => root.unmount());
  store.restore();
});

test("a checklist rereads on its own change event and never shows a stale generation", async () => {
  const store = checklistStore(checklistRecord("worker", 1, 2, [["Old step", "in_progress"]]));
  const { host, root } = await renderSidebar({ tabs: checklistTeam(), sortedTabs: [tab("o", "orchestrator", 0), tab("w", "worker", 1)] });
  const toggle = toggleFor(host, "Mica")!;
  await open(toggle);
  const region = () => regionFor(host, "Mica")!;
  assert(JSON.stringify(checklistRows(region())) === JSON.stringify(["Old stepIn progress"]), "initial read is shown");

  store.set(checklistRecord("worker", 2, 1, [["Fresh step", "open"], ["Second step", "done"]]));
  await store.emit({ tab_id: "other-worker", generation: 9, revision: 9 });
  await store.emit({ tab_id: "worker", generation: 1, revision: 2 });
  assert(store.readCount() === 1, "foreign and already-shown events do not reread");
  assert(JSON.stringify(checklistRows(region())) === JSON.stringify(["Old stepIn progress"]), "detail is unchanged until a matching event");

  await store.emit({ tab_id: "worker", generation: 2, revision: 1 });
  assert(store.readCount() === 2, "a newer generation event rereads the authorized list once");
  assert(
    JSON.stringify(checklistRows(region())) === JSON.stringify(["Fresh stepOpen", "Second stepDone"]),
    "reset generation replaces the rows and the stale rows disappear without reload",
  );

  store.set({ ...checklistRecord("worker", 2, 2, []), status: "cleared" });
  await store.emit({ tab_id: "worker", generation: 2, revision: 2 });
  assert(region().textContent === "No checklist", "a cleared generation leaves no stale rows");

  await act(async () => toggle.click());
  await store.emit({ tab_id: "worker", generation: 3, revision: 1 });
  assert(store.readCount() === 3, "a collapsed disclosure ignores later events");
  await act(async () => root.unmount());
  store.restore();
});

test("shared checklist review marker clears on the approval event without changing live items", async () => {
  const initial = { ...checklistRecord("worker", 1, 1, [["Working step", "in_progress"]]), proposal: { state: "proposed" } };
  const store = checklistStore(initial);
  const { host, root } = await renderSidebar({ tabs: checklistTeam() });
  await open(toggleFor(host, "Mica")!);
  assert(regionFor(host, "Mica")?.querySelector('[role="status"]'), "unreviewed marker is visible");
  assert(JSON.stringify(checklistRows(regionFor(host, "Mica")!)) === JSON.stringify(["Working stepIn progress"]), "the proposed checklist remains visible on the Worker row");
  assert(!regionFor(host, "Mica")?.querySelector("button"), "the Worker checklist offers no human review controls");
  store.set({ ...initial, revision: 2, proposal: { state: "approved" } });
  await store.emit({ tab_id: "worker", generation: 1, revision: 2 });
  assert(!regionFor(host, "Mica")?.querySelector('[role="status"]'), "approval removes the marker");
  assert(regionFor(host, "Mica")?.textContent?.includes("Working step"), "live work remains visible");
  await act(async () => root.unmount()); store.restore();
});

test("merged runtime plan entries render alongside Domios todos in the existing sidebar checklist", async () => {
  const initial = {
    ...checklistRecord("solo", 1, 2, [
      ["Locked task criterion", "in_progress"],
      ["Inspect ACP config", "done"],
      ["Update picker UI", "open"],
    ]),
    items: [
      { id: "domios-1", position: 0, title: "Locked task criterion", state: "in_progress", locked: true, revision: 1 },
      { id: "runtime-plan-0", position: 1, title: "Inspect ACP config", state: "done", locked: false, revision: 2 },
      { id: "runtime-plan-1", position: 2, title: "Update picker UI", state: "open", locked: false, revision: 2 },
    ],
  };
  const store = checklistStore(initial);
  const tabs: Record<string, Tab> = {
    solo: tab({ id: "solo", title: "ACP Agent", has_checklist: true, backing: { kind: "chat_backend", plugin_id: "acp", session_id: "sess-1" }, ...boundAgent("solo") }),
  };
  const { host, root } = await renderSidebar({ tabs });
  const toggle = toggleFor(host, "ACP Agent");
  assert(toggle, "an ACP chat_backend tab with plan items shows the existing sidebar checklist toggle");
  await open(toggle);
  const region = regionFor(host, "ACP Agent")!;
  assert(
    JSON.stringify(checklistRows(region)) === JSON.stringify([
      "Locked task criterionIn progress",
      "Inspect ACP configDone",
      "Update picker UIOpen",
    ]),
    "Domios todos and merged ACP plan items share the exact existing checklist row styling",
  );
  await act(async () => root.unmount()); store.restore();
});

test("a working agent with a checklist shows its dots inside the checklist toggle, one slot with no gap", async () => {
  const store = checklistStore(checklistRecord("worker", 1, 1, [["Own step", "in_progress"]]));
  const { host, root } = await renderSidebar({ tabs: checklistTeam(), statuses: { worker: "Working" }, activeTabId: "worker" });
  const row = host.querySelector('[data-tab-id="worker"]');
  const marks = row?.querySelectorAll('[data-testid="tab-working-activity"]') ?? [];
  assert(marks.length === 1, "one working mark on the row");
  const mark = marks[0] as HTMLElement | undefined;
  assert(mark?.classList.contains("sidebar-checklist-toggle") && mark.dataset.working === "true", "the checklist toggle is the working mark");
  assert(mark?.querySelector(".activity-dots"), "the dots sit inside the toggle");
  assert(mark?.querySelector(".sidebar-checklist-toggle__icon"), "the checklist icon waits in the same slot for hover");
  assert(row?.querySelectorAll(".activity-dots").length === 1, "no second set of dots beside it");
  assert(mark?.getAttribute("aria-label")?.startsWith("Checklist for Mica, "), "its name keeps the checklist and adds the work");
  await act(async () => root.unmount());
  store.restore();
});

void run();
