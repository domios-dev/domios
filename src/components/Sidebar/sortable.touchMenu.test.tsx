import { act } from "react";
import { createRoot } from "react-dom/client";
import { SortableContext } from "@dnd-kit/sortable";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SidebarDnd, SortableRow, type ReorderHandlers } from "./sortable";
import { TabItem } from "./TabItem";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const handlers: ReorderHandlers = { reorderWorkspaces: vi.fn(), reorderTabs: vi.fn(), reorderDisplay: vi.fn() };
const cleanups: Array<() => Promise<void>> = [];

beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  await act(async () => { vi.runOnlyPendingTimers(); });
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.useRealTimers();
});

async function renderRow(disabled = false) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  cleanups.push(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  const opened = vi.fn();
  await act(async () => root.render(
    <SidebarDnd handlers={handlers}>
      <SortableContext items={["tab:fixture"]}>
        <SortableRow id="tab:fixture" disabled={disabled} data={{ group: "tab", groupKey: "workspace" }}>
          <TabItem tab={{ id: "fixture", title: "Shell", tab_type: "Terminal", pty_id: null, cwd: null }}
            index={0} isActive={false} onClick={opened} onClose={() => undefined} canClose workspaceId="workspace" touchMode />
        </SortableRow>
      </SortableContext>
    </SidebarDnd>,
  ));
  const button = host.querySelector<HTMLButtonElement>('button[aria-label^="Open tab "]')!;
  const row = host.querySelector<HTMLElement>("[data-dnd-id]")!;
  const touch = async (type: string, y: number) => {
    const point = new Touch({ identifier: 1, target: button, clientX: 20, clientY: y });
    const down = type === "touchend" || type === "touchcancel" ? [] : [point];
    const event = new TouchEvent(type, { bubbles: true, cancelable: true, touches: down, changedTouches: [point] });
    await act(async () => { button.dispatchEvent(event); });
    return event;
  };
  const wait = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });
  return {
    opened, button, row, touch, wait,
    menuOpen: () => document.querySelector('[data-anchored-popover] [role="menu"]') !== null,
    dragging: () => row.dataset.dndDragging === "true",
  };
}

it("a long press opens the tab menu and leaves the row where it is", async () => {
  const list = await renderRow();
  await list.touch("touchstart", 100);
  await list.wait(400);
  expect(list.menuOpen()).toBe(true);
  expect(list.dragging()).toBe(false);
  expect(list.row.style.transform).toBe("");
  expect(list.row.style.opacity).toBe("");
  expect((await list.touch("touchend", 100)).defaultPrevented).toBe(true);
  expect(list.menuOpen()).toBe(true);
  expect(list.opened).not.toHaveBeenCalled();
});

it("moving after the hold closes the menu and drags", async () => {
  const list = await renderRow();
  await list.touch("touchstart", 100);
  await list.wait(400);
  expect((await list.touch("touchmove", 140)).defaultPrevented).toBe(true);
  expect(list.menuOpen()).toBe(false);
  expect(list.dragging()).toBe(true);
  await list.touch("touchend", 140);
  expect(list.dragging()).toBe(false);
});

it("a tap selects and a swipe is left to the scroller", async () => {
  const list = await renderRow();
  await list.touch("touchstart", 100);
  expect((await list.touch("touchend", 100)).defaultPrevented).toBe(false);
  await act(async () => list.button.click());
  expect(list.opened).toHaveBeenCalledTimes(1);

  await list.wait(100);
  await list.touch("touchstart", 100);
  expect((await list.touch("touchmove", 140)).defaultPrevented).toBe(false);
  await list.wait(400);
  expect(list.menuOpen()).toBe(false);
  expect(list.dragging()).toBe(false);
});

it("a drag-disabled row still opens its menu on a long press", async () => {
  const list = await renderRow(true);
  await list.touch("touchstart", 100);
  await list.wait(400);
  expect(list.menuOpen()).toBe(true);
  expect(list.dragging()).toBe(false);
});
