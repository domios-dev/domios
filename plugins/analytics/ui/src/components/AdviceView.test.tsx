import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdviceView } from "./AdviceView";
import type { AdviceView as AdviceViewState } from "../model/advice";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

function mount(view: AdviceViewState, over: { starting?: boolean; startError?: string | null } = {}) {
  const onStart = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root!.render(
      <AdviceView view={view} starting={over.starting ?? false} startError={over.startError ?? null} onStart={onStart} onRetry={vi.fn()} />,
    );
  });
  return { onStart, button: host.querySelector<HTMLButtonElement>('[data-testid="analytics-advice-run"]')! };
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const rows = (status: "running" | "success") => ({
  kind: "runs" as const,
  running: status === "running",
  rows: [{ id: "a", startedAtMs: 1_700_000_000_000, status, text: "Message for the owner: use X" }],
});

describe("AdviceView", () => {
  it("starts a round from the button and shows the run's advice text", () => {
    const { onStart, button } = mount(rows("success"));
    expect(host!.textContent).toContain("Message for the owner: use X");
    act(() => button.click());
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it("blocks a second start while a round is running or starting", () => {
    expect(mount(rows("running")).button.disabled).toBe(true);
    act(() => root?.unmount());
    host!.remove();
    expect(mount({ kind: "empty" }, { starting: true }).button.disabled).toBe(true);
  });

  it("shows why a round did not start", () => {
    mount({ kind: "empty" }, { startError: "schedule is not enabled" });
    expect(host!.querySelector('[data-testid="analytics-advice-start-error"]')?.textContent).toContain("schedule is not enabled");
  });
  it("shows the owner summary by default and the machine block collapsed in Details", () => {
    mount({
      kind: "runs",
      running: false,
      rows: [{ id: "a", startedAtMs: 1, status: "success", text: "Message:\n=== OWNER SUMMARY ===\nPlain.\n=== MAIN DETAILS ===\nraise_model n=6" }],
    });
    expect(host!.querySelector('[data-testid="analytics-advice-summary"]')?.textContent).toBe("Plain.");
    const details = host!.querySelector<HTMLDetailsElement>('[data-testid="analytics-advice-details"]')!;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain("raise_model n=6");
  });

  it("renders an old run without markers only inside Details", () => {
    mount(rows("success"));
    expect(host!.querySelector('[data-testid="analytics-advice-summary"]')).toBeNull();
    expect(host!.querySelector('[data-testid="analytics-advice-details"]')?.textContent).toContain("use X");
    expect(host!.querySelector('[data-testid="analytics-advice-discuss"]')).toBeNull();
  });

  it("Discuss with Main appears with the owner summary and only asks the host to focus Main", async () => {
    const focus = vi.fn(async () => ({ ok: true }));
    const invoke = vi.fn();
    (window as unknown as { ct: unknown }).ct = { invoke, close: vi.fn(), host: { focusMainTab: focus } };
    mount({
      kind: "runs",
      running: false,
      rows: [{ id: "a", startedAtMs: 1, status: "success", text: "Message:\n=== OWNER SUMMARY ===\nPlain.\n=== MAIN DETAILS ===\nx" }],
    });
    const discuss = host!.querySelector<HTMLButtonElement>('[data-testid="analytics-advice-discuss"]')!;
    expect(discuss.textContent).toBe("Discuss with Main");
    await act(async () => discuss.click());
    expect(focus).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledWith();
    expect(invoke).not.toHaveBeenCalled();
    delete (window as unknown as { ct?: unknown }).ct;
  });
});
