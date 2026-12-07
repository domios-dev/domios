import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DEFERRED_RETRY_MS, deferredComponent } from "./deferredComponent";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("waits for the module and wires the loaded control once", async () => {
  let resolve!: (module: { default: typeof Control }) => void;
  let loads = 0;
  let clicks = 0;
  function Control({ onClick }: { onClick: () => void }) {
    return <button aria-label="Fixture action" onClick={onClick} />;
  }
  const module = new Promise<{ default: typeof Control }>(done => { resolve = done; });
  const View = deferredComponent(() => { loads++; return module; });
  expect(loads).toBe(0);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<View onClick={() => clicks++} />));
    expect(host.querySelector('[role="status"]')).not.toBeNull();
    expect(host.querySelector("button")).toBeNull();
    await act(async () => { resolve({ default: Control }); await module; });
    expect(host.querySelector('[role="status"]')).toBeNull();
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="Fixture action"]');
    expect(button).not.toBeNull();
    await act(async () => button!.click());
    await act(async () => root.render(<View onClick={() => clicks++} />));
    expect(clicks).toBe(1);
    expect(loads).toBe(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("retries a failed load once, then shows Retry in place instead of throwing to the app", async () => {
  vi.useFakeTimers();
  let loads = 0;
  let failUntil = 2;
  function Panel() { return <p data-testid="panel">Memory</p>; }
  const View = deferredComponent(async () => {
    loads++;
    if (loads <= failUntil) throw new TypeError("Failed to fetch dynamically imported module");
    return { default: Panel };
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await act(async () => root.render(<View />));
    await act(async () => { await vi.advanceTimersByTimeAsync(DEFERRED_RETRY_MS + 10); });
    expect(loads).toBe(2);
    const alert = host.querySelector('[data-testid="deferred-load-failed"]');
    expect(alert?.textContent).toContain("This panel could not load");
    failUntil = 0;
    expect([...alert!.querySelectorAll("button")].map((button) => button.textContent)).toEqual(expect.arrayContaining(["Reload interface", "Try again"]));
    await act(async () => [...alert!.querySelectorAll("button")].find((button) => button.textContent === "Try again")!.click());
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(host.querySelector('[data-testid="panel"]')?.textContent).toBe("Memory");
    expect(loads).toBe(3);
  } finally {
    quiet.mockRestore();
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
  }
});
