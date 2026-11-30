// Run: npx tsx src/components/Sidebar/GroupCloseConfirmDialog.test.tsx

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { GroupCloseConfirmDialog } from "./GroupCloseConfirmDialog";
import type { OrchestrationGroupMember } from "./orchestrationGroupClose";

type TestFn = () => void | Promise<void>;
const tests: Array<[string, TestFn]> = [];
function test(name: string, fn: TestFn) {
  tests.push([name, fn]);
}
function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function setupDom() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const window = new Window({ url: "http://localhost/" });
  Object.defineProperty(globalThis, "window", { value: window, configurable: true });
  Object.defineProperty(globalThis, "document", { value: window.document, configurable: true });
  Object.defineProperty(globalThis, "navigator", { value: window.navigator, configurable: true });
  for (const name of [
    "HTMLElement",
    "HTMLInputElement",
    "SVGElement",
    "Element",
    "Node",
    "Event",
    "KeyboardEvent",
    "MouseEvent",
    "FocusEvent",
  ] as const) {
    Object.defineProperty(globalThis, name, { value: window[name], configurable: true });
  }
}

async function render(ui: React.ReactElement): Promise<{ host: HTMLDivElement; root: Root }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(ui);
  });
  return { host, root };
}

function member(
  id: string,
  role: OrchestrationGroupMember["role"],
  roleProfile: string | null,
): OrchestrationGroupMember {
  return { tabId: id, title: id, role, roleProfile };
}

setupDom();

test("summary counts BY SECTION — 1 manager, N workers", async () => {
  const { root, host } = await render(
    <GroupCloseConfirmDialog
      orchestratorTitle="Orchestrator"
      members={[
        member("planner", "Manager", "planner"),
        member("w1", "Worker", null),
        member("w2", "Worker", "worker"),
      ]}
      onConfirm={() => {}}
      onCancel={() => {}}
    />,
  );
  const summary = document.querySelector('[data-testid="group-close-summary"]');
  assert(summary, "summary line present");
  assert(
    summary.textContent === "This closes 4 tabs: the Orchestrator, 1 manager, and 2 workers.",
    `unexpected summary: ${summary.textContent}`,
  );
  assert(document.body.textContent?.includes("Close Orchestrator's group?"), "group title names orchestrator");
  await act(async () => root.unmount());
  host.remove();
});

test("worker-only group omits the managers clause", async () => {
  const { root, host } = await render(
    <GroupCloseConfirmDialog
      orchestratorTitle="Orchestrator"
      members={[member("w1", "Worker", null), member("w2", "Worker", null)]}
      onConfirm={() => {}}
      onCancel={() => {}}
    />,
  );
  const summary = document.querySelector('[data-testid="group-close-summary"]');
  assert(
    summary?.textContent === "This closes 3 tabs: the Orchestrator and 2 workers.",
    `unexpected summary: ${summary?.textContent}`,
  );
  assert(!summary?.textContent?.includes("manager"), "no managers clause");
  await act(async () => root.unmount());
  host.remove();
});

test("Team mode names the Team action, focuses Cancel, and suppresses empty groups", async () => {
  const { root, host } = await render(
    <GroupCloseConfirmDialog
      mode="team"
      orchestratorTitle="QA fixtures"
      members={[member("worker", "Worker", null), member("manager", "Orchestrator", null)]}
      onConfirm={() => {}}
      onCancel={() => {}}
    />,
  );
  const text = document.body.textContent ?? "";
  assert(text.includes("Close QA fixtures?"), "Team confirmation names the Team in its title");
  assert(document.querySelector('[role="dialog"]')?.getAttribute("aria-label") === "Close Team", "Team dialog exposes Close Team label");
  assert(text.includes("Its 2 tabs close and their agents stop."), "Team consequence sentence matches spec");
  assert(document.querySelector('[data-testid="group-close-confirm-button"]')?.textContent?.trim() === "Close Team", "Team confirm action is explicit");
  assert(!text.includes("Crons (0)") && !text.includes("Lanes (0)") && !text.includes("Running Blueprints (0)"), "empty groups never render");
  assert(document.activeElement?.textContent?.trim() === "Cancel", "default focus lands on Cancel");
  const rows = [...document.querySelectorAll<HTMLElement>("[data-kind]")];
  assert(rows[0]?.getAttribute("data-kind") === "Orchestrator", "Orchestrator sorts first");
  assert(rows[1]?.getAttribute("data-kind") === "Worker", "Worker sorts after Orchestrator");
  await act(async () => root.unmount());
  host.remove();
});

test("Team close inventory lists Jobs, Blueprints, and Lanes with caption", async () => {
  const { root, host } = await render(
    <GroupCloseConfirmDialog
      mode="team"
      orchestratorTitle="QA fixtures"
      members={[member("worker", "Worker", null)]}
      crons={["Daily review"]}
      blueprints={["Echo pipeline"]}
      lanes={["API plan: Add route"]}
      onConfirm={() => {}}
      onCancel={() => {}}
    />,
  );
  const text = document.body.textContent ?? "";
  assert(document.querySelector('[data-testid="close-group-agents"]')?.getAttribute("data-count") === "1", "agents group rendered");
  assert(document.querySelector('[data-testid="close-group-jobs"]')?.getAttribute("data-count") === "1", "jobs group rendered");
  assert(document.querySelector('[data-testid="close-group-blueprints"]')?.getAttribute("data-count") === "1", "blueprints group rendered");
  assert(document.querySelector('[data-testid="close-group-lanes"]')?.getAttribute("data-count") === "1", "lanes group rendered");
  assert(text.includes("Daily review"), "job name appears");
  assert(text.includes("Echo pipeline"), "running Blueprint appears");
  assert(text.includes("API plan: Add route"), "lane name appears");
  assert(text.includes("Clean lanes are removed. Lanes with unmerged work are kept."), "lanes caption appears");
  assert(!text.includes("(Worker)"), "no parentheses around kind labels");
  await act(async () => root.unmount());
  host.remove();
});

test("Team error keeps disabled Close Team in footer and puts Retry + Details in body", async () => {
  let retried = 0;
  const { root, host } = await render(
    <GroupCloseConfirmDialog
      mode="team"
      orchestratorTitle="QA fixtures"
      members={[member("worker", "Worker", null)]}
      error="HTTP 503: daemon busy"
      onRetry={() => { retried += 1; }}
      onConfirm={() => {}}
      onCancel={() => {}}
    />,
  );
  const confirmBtn = document.querySelector<HTMLButtonElement>('[data-testid="group-close-confirm-button"]');
  assert(confirmBtn && confirmBtn.disabled && confirmBtn.textContent?.trim() === "Close Team", "Close Team stays present and disabled");
  const alert = document.querySelector('[role="alert"]');
  assert(alert?.textContent?.includes("Couldn't check this Team's jobs and lanes."), "friendly error copy shown");
  assert(alert?.querySelector("details")?.textContent?.includes("HTTP 503: daemon busy"), "raw error inside Details");
  const retryBtn = [...(alert?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((btn) => btn.textContent?.trim() === "Retry");
  assert(retryBtn, "Retry lives in body");
  await act(async () => retryBtn.click());
  assert(retried === 1, "Retry callback invoked");
  await act(async () => root.unmount());
  host.remove();
});

async function main() {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`✓ ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`✗ ${name}`);
      console.error(error);
    }
  }
  console.log(`GroupCloseConfirmDialog tests: ${tests.length - failed}/${tests.length} passed`);
  if (failed > 0) throw new Error(`${failed} test(s) failed`);
}

void main();
