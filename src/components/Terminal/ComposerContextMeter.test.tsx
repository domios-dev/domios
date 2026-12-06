import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test } from "vitest";
import { ComposerContextMeter } from "./ComposerContextMeter";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

test("the Context button reads the published window and returns focus on keyboard dismissal", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ComposerContextMeter context={{ used_tokens: 20_000, window_tokens: 80_000 }} />));
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="context 25% used of 80K (60K left)"]')!;
    expect(trigger.textContent).toBe("25%");
    const ring = trigger.querySelectorAll('svg[data-usage-context="true"] circle')[1]!;
    expect(ring.getAttribute("stroke-dasharray")).toBe("25 100");
    await act(async () => trigger.click());
    const dialog = document.querySelector('[role="dialog"][aria-label="usage details"]')!;
    expect(dialog.textContent).toContain("25%");
    expect(dialog.textContent).toContain("20K of 80K used · 60K left");
    const close = dialog.querySelector("button")!;
    expect(document.activeElement).toBe(close);
    await act(async () => close.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(document.querySelector('[role="dialog"][aria-label="usage details"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    await act(async () => trigger.click());
    await act(async () => document.body.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch", bubbles: true })));
    expect(document.querySelector('[role="dialog"][aria-label="usage details"]')).toBeNull();
    await act(async () => trigger.click());
    await act(async () => root.render(<ComposerContextMeter context={undefined} />));
    expect(host.querySelector("button")).toBeNull();
    expect(document.querySelector('[role="dialog"][aria-label="usage details"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
