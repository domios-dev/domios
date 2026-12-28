import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { TeamStatusTally } from "./TeamStatusTally";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("shows only nonzero counts and keeps blocked, review and paused names accessible", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(<TeamStatusTally counts={{ todo: 1, review: 2, blocked: 3, paused: 4, done: 0 }} />));
  expect([...host.querySelectorAll("[data-status]")].map(item => item.getAttribute("title"))).toEqual(["3 blocked", "2 review", "4 paused", "1 todo"]);
  expect(host.querySelector('[data-status="done"]')).toBeNull();
  expect(host.querySelector('[data-testid="plan-status-separator"]')).toBeNull();
  await act(async () => root.render(<TeamStatusTally counts={{ todo: 0, review: 0, blocked: 0, paused: 0, done: 0 }} />));
  expect(host.textContent).toBe("No tasks yet");
  await act(async () => root.unmount());
});
