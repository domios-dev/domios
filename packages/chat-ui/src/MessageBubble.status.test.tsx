import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { MessageBubble } from "./MessageBubble";

const raw = "Opaque quota exhausted for this key. Retry later.\nhttps://opaque.example/quota\nmetric: opaque/requests";

it("renders the handoff as one divider with its payload under Details", async () => {
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  const content = "opaque handoff payload";
  await act(async () => root.render(<MessageBubble
    showTimestamp={false}
    message={{ id: "handoff:fixture", type: "user", content, inboundKind: "system", fromContext: "provider-handoff",
      fromLabel: "Codex", fromModel: "GPT-6.2-Sol" }}
  />));
  try {
    const dividers = host.querySelectorAll('[role="separator"]');
    expect(Array.from(dividers, (node) => node.getAttribute("aria-label"))).toEqual(["Continued on Codex · GPT-6.2-Sol"]);
    expect(host.querySelector('[aria-label="System"]')).toBeNull();
    const details = host.querySelector("details");
    expect(details?.open).toBe(false);
    expect(details?.querySelector("summary")?.textContent).toBe("Details");
    expect(details?.querySelector("pre")?.textContent).toBe(content);
    expect(host.textContent?.replace(details?.textContent ?? "", "")).toBe("Continued on Codex · GPT-6.2-Sol");
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([
  ["status", undefined],
  ["system", "api_error"],
])("a %s provider error row shows one bounded line and copies the raw text", async (type, systemSubtype) => {
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  const copied: string[] = [];
  const originalClipboard = navigator.clipboard;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (value: string) => { copied.push(value); } },
  });
  try {
    await act(async () => root.render(<MessageBubble showTimestamp={false} message={{ id: `row:${type}`, type, systemSubtype, content: raw }} />));
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="Copy details"]')!;
    expect(button).not.toBeNull();
    expect(host.textContent?.replace(button.textContent ?? "", "")).toBe("Opaque quota exhausted for this key.");
    await act(async () => button.click());
    expect(copied).toEqual([raw]);
  } finally {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: originalClipboard });
    await act(async () => root.unmount());
  }
});

it("renders calm dot+word stopReason notices with a ghost Continue action for limit stops only", async () => {
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  let continued = 0;
  try {
    await act(async () => root.render(<MessageBubble
      showTimestamp={false}
      onContinueTurn={() => { continued += 1; }}
      message={{ id: "turn:1:stop", type: "system", systemSubtype: "turn_stop_reason", toolInput: { stopReason: "max_tokens" }, content: "Stopped at output limit" }}
    />));
    const maxTokens = host.querySelector('[data-testid="chat-turn-stop-reason"]')!;
    expect(maxTokens.getAttribute("role")).toBe("status");
    expect(maxTokens.textContent).toContain("Stopped at output limit");
    expect(maxTokens.textContent).not.toContain("max_tokens");
    const button = maxTokens.querySelector<HTMLButtonElement>("button")!;
    expect(button.textContent).toBe("Continue");
    await act(async () => button.click());
    expect(continued).toBe(1);

    await act(async () => root.render(<MessageBubble
      showTimestamp={false}
      onContinueTurn={() => { continued += 1; }}
      message={{ id: "turn:2:stop", type: "system", systemSubtype: "turn_stop_reason", toolInput: { stopReason: "max_turn_requests" }, content: "Stopped at turn limit" }}
    />));
    expect(host.querySelector('[data-testid="chat-turn-stop-reason"]')?.textContent).toContain("Stopped at turn limit");
    expect(host.querySelector('[data-testid="chat-turn-stop-reason"] button')?.textContent).toBe("Continue");

    await act(async () => root.render(<MessageBubble
      showTimestamp={false}
      onContinueTurn={() => { continued += 1; }}
      message={{ id: "turn:3:stop", type: "system", systemSubtype: "turn_stop_reason", toolInput: { stopReason: "refusal" }, content: "Agent refused this request" }}
    />));
    const refusal = host.querySelector('[data-testid="chat-turn-stop-reason"]')!;
    expect(refusal.textContent).toContain("Agent refused this request");
    expect(refusal.textContent).not.toContain("refusal");
    expect(refusal.querySelector("button")).toBeNull();

    await act(async () => root.render(<MessageBubble
      showTimestamp={false}
      onContinueTurn={() => { continued += 1; }}
      message={{ id: "turn:4:stop", type: "system", systemSubtype: "turn_stop_reason", content: "Turn cancelled by owner." }}
    />));
    const owner = host.querySelector('[data-testid="chat-turn-stop-reason"]')!;
    expect(owner.getAttribute("data-tone")).toBe("owner");
    expect(owner.className).toBe("ct-turn-stop-owner");
    expect(owner.textContent).toBe("Stopped by you");
    expect(owner.querySelector("button")).toBeNull();

    await act(async () => root.render(<MessageBubble
      showTimestamp={false}
      message={{ id: "turn:5:stop", type: "system", systemSubtype: "turn_stop_reason", content: "Turn cancelled by owner.", toolInput: { sentQueued: 2 } }}
    />));
    const released = host.querySelector('[data-testid="chat-turn-stop-reason"]')!;
    expect(released.textContent).toBe("Stopped by you, sent 2 queued messages");
    expect(released.getAttribute("data-sent-queued")).toBe("2");

    await act(async () => root.render(<MessageBubble
      showTimestamp={false}
      message={{
        id: "turn:6:stop",
        type: "status",
        systemSubtype: "turn_stop_reason",
        content: "Turn completion reply failed: Provider refused: connect ECONNREFUSED 127.0.0.1:18084",
        toolInput: { stopReason: "provider_refused", reason: "connect ECONNREFUSED 127.0.0.1:18084" },
        repeatCount: 3,
      }}
    />));
    const collapsed = host.querySelector('[data-testid="chat-turn-stop-reason"]')!;
    expect(collapsed.getAttribute("data-repeat-count")).toBe("3");
    expect(collapsed.textContent).toContain("connect ECONNREFUSED 127.0.0.1:18084");
    expect(collapsed.querySelector('[data-testid="chat-turn-stop-count"]')?.textContent).toBe("×3");

    await act(async () => root.render(<MessageBubble
      showTimestamp={false}
      message={{
        id: "turn:7:stop",
        type: "status",
        systemSubtype: "turn_stop_reason",
        content: "Turn completion reply failed: Provider refused: ",
        toolInput: { stopReason: "provider_refused" },
      }}
    />));
    expect(host.querySelector('[data-testid="chat-turn-stop-reason"]')?.textContent).toContain("runtime gave no reason");
  } finally {
    await act(async () => root.unmount());
  }
});

it("renders turn_interrupted as a muted inline separator accessible as Turn interrupted, never a user bubble", async () => {
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<MessageBubble
      showTimestamp={false}
      message={{ id: "turn:int:bare", type: "system", systemSubtype: "turn_interrupted", content: "" }}
    />));
    const bare = host.querySelector('[data-testid="chat-turn-interrupted-marker"]')!;
    expect(bare.getAttribute("role")).toBe("separator");
    expect(bare.getAttribute("aria-label")).toBe("Turn interrupted");
    expect(bare.textContent).toBe("Interrupted");
    expect(bare.getAttribute("data-interrupt-reason")).toBeNull();

    await act(async () => root.render(<MessageBubble
      showTimestamp={false}
      message={{ id: "turn:int:tool", type: "system", systemSubtype: "turn_interrupted", content: "", toolInput: { reason: "tool use" } }}
    />));
    const withReason = host.querySelector('[data-testid="chat-turn-interrupted-marker"]')!;
    expect(withReason.getAttribute("role")).toBe("separator");
    expect(withReason.getAttribute("aria-label")).toBe("Turn interrupted");
    expect(withReason.textContent).toBe("Interrupted · tool use");
    expect(withReason.getAttribute("data-interrupt-reason")).toBe("tool use");
  } finally {
    await act(async () => root.unmount());
  }
});

it("renders model_switch as a muted inline separator for switched and kept events", async () => {
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<MessageBubble
      showTimestamp={false}
      message={{ id: "ms:switched", type: "system", systemSubtype: "model_switch", content: "", toolInput: { action: "switched", model: "Opus 5.5" } }}
    />));
    const switched = host.querySelector('[data-testid="chat-model-switch-marker"]')!;
    expect(switched.getAttribute("role")).toBe("separator");
    expect(switched.getAttribute("aria-label")).toBe("Model → Opus 5.5");
    expect(switched.getAttribute("data-model-switch-action")).toBe("switched");
    expect(switched.textContent).toBe("Model → Opus 5.5");

    await act(async () => root.render(<MessageBubble
      showTimestamp={false}
      message={{ id: "ms:kept", type: "system", systemSubtype: "model_switch", content: "", toolInput: { action: "kept", model: "Sonnet 5.5" } }}
    />));
    const kept = host.querySelector('[data-testid="chat-model-switch-marker"]')!;
    expect(kept.getAttribute("role")).toBe("separator");
    expect(kept.getAttribute("aria-label")).toBe("Model kept: Sonnet 5.5");
    expect(kept.getAttribute("data-model-switch-action")).toBe("kept");
    expect(kept.textContent).toBe("Model kept: Sonnet 5.5");
  } finally {
    await act(async () => root.unmount());
  }
});
