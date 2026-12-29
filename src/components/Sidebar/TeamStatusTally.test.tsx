import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { TeamStatusTally, teamStagePhrase, teamStageSummary } from "./TeamStatusTally";
import { setLocaleRuntime } from "../../i18n";
import ru from "../../i18n/locales/ru.json";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("keeps five disjoint stages, including zeros, and counts paused once in the total", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const counts = { todo: 1, in_progress: 6, review: 2, blocked: 3, paused: 4, done: 0 };
  await act(async () => root.render(<TeamStatusTally counts={counts} />));
  expect([...host.querySelectorAll("button[data-status]")].map(item => item.getAttribute("aria-label"))).toEqual(["To do · 1 task", "In progress · 6 tasks", "Blocked · 3 tasks", "In review · 2 tasks", "Done · 0 tasks"]);
  expect(host.querySelector('[data-status="paused"]')).toBeNull();
  expect(teamStageSummary(counts)).toBe("Total · 16 tasks\nTo do · 1 task\nIn progress · 6 tasks\nBlocked · 3 tasks\nIn review · 2 tasks\nDone · 0 tasks\nPaused · 4 tasks");
  expect(host.querySelector('[data-testid="plan-status-separator"]')).toBeNull();
  await act(async () => root.render(<TeamStatusTally counts={{ todo: 0, review: 0, blocked: 0, paused: 0, done: 0 }} />));
  expect(host.textContent).toBe("00000");
  await act(async () => root.unmount());
});

it("uses Russian task plurals in the stage phrases", () => {
  setLocaleRuntime("ru", ru);
  try {
    expect([1, 2, 5].map(count => teamStagePhrase("in_progress", count))).toEqual(["В работе · 1 задача", "В работе · 2 задачи", "В работе · 5 задач"]);
  } finally { setLocaleRuntime("en"); }
});

it("opens stage help on delayed hover or immediate focus and suppresses navigation after a long press", async () => {
  vi.useFakeTimers();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const clicked = vi.fn();
  const pointer = (node: Element, name: string, type: string) => {
    const event = new Event(name, { bubbles: true });
    Object.defineProperties(event, { pointerType: { value: type }, clientX: { value: 1 }, clientY: { value: 1 } });
    node.dispatchEvent(event);
  };
  try {
    await act(async () => root.render(<TeamStatusTally counts={{ todo: 1, review: 0, blocked: 0, paused: 0, done: 0 }} onClick={clicked} />));
    const target = host.querySelector<HTMLButtonElement>('button[data-status="todo"]')!;
    await act(async () => pointer(target, "pointerover", "mouse"));
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    await act(async () => vi.advanceTimersByTime(299));
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    await act(async () => vi.advanceTimersByTime(1));
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("To do · 1 task");
    await act(async () => pointer(target, "pointerout", "mouse"));
    await act(async () => target.focus());
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("To do · 1 task");
    await act(async () => target.blur());
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    await act(async () => pointer(target, "pointerdown", "touch"));
    await act(async () => vi.advanceTimersByTime(450));
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("To do · 1 task");
    await act(async () => { pointer(target, "pointerup", "touch"); target.click(); });
    expect(clicked).not.toHaveBeenCalled();
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    await act(async () => { pointer(target, "pointerdown", "touch"); pointer(target, "pointerup", "touch"); target.click(); });
    expect(clicked).toHaveBeenCalledOnce();
  } finally { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); }
});
