import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UsageSnapshot } from "../../types/usage";
import { MuxStateStoreContext } from "../../store/multiplexer/context";
import { createMuxStateStore } from "../../store/multiplexer/selectorStore";
import { UnavailableLimitsBubble } from "./ProfileLimitsBubble";
import { UsageBubble } from "./UsageBubble";
import { sessionProjectionMarkers, weeklyProjectionMarkers } from "./UsageDetail";
import { UsageGauge } from "./UsageGauge";
import { MiniWeekBars } from "./MiniWeekBars";
import { DEFAULT_LOCALE, setLocaleRuntime } from "../../i18n";
import ruDict from "../../i18n/locales/ru.json";
import { contextObservationLabel, contextUsage, hasQuota, summarizeSessionTokens } from "./contextUsage";

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock("../../lib/bridge", async (original) => ({ ...(await original<typeof import("../../lib/bridge")>()), invoke: bridge.invoke, listen: bridge.listen }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fill = { used_tokens: 84_000, window_tokens: 200_000 };
const compactFill = { used_tokens: 45_500, window_tokens: 131_072, compaction_threshold_tokens: 114_688 };

describe("the shared context projection model", () => {
  it("marks restored context as last known until fresh evidence replaces it without a percentage jump", () => {
    const raw = { used_tokens: 113_663, window_tokens: 0, compaction_threshold_tokens: 367_000 };
    const saved = contextUsage({ ...raw, observation: { last_known: true, captured_at_ms: 1_798_000_000_000 } }, null)!;
    const fresh = contextUsage({ ...raw, window_tokens: 1_000_000 }, null)!;
    expect(saved.lastKnown).toBe(true);
    expect(saved.capturedAt).toBe(1_798_000_000_000);
    expect(saved.chipText).toContain("last known");
    expect(saved.ariaLabel).toContain("last known");
    expect(contextObservationLabel(saved)).toContain("Last known at");
    const undated = contextUsage({ ...raw, observation: { last_known: true, captured_at_ms: 0 } }, null)!;
    expect(undated.lastKnown).toBe(true);
    expect(undated.capturedAt).toBeNull();
    expect(undated.chipText).toContain("last known");
    expect(undated.detailNote).not.toContain("Last known at");
    expect(contextObservationLabel(undated)).toBe("Last known");
    expect(fresh.lastKnown).toBeUndefined();
    expect(fresh.chipText).not.toContain("last known");
    expect(fresh.usedPercent).toBe(saved.usedPercent);
    expect(fresh.remaining).toBe(saved.remaining);
    expect(contextUsage({ ...raw, compaction_threshold_tokens: 0, window_tokens: 1_000_000 }, null)!.limitKind).toBe("window");
  });
  it("keeps the compaction percentage when the full window first arrives", () => {
    const raw = { used_tokens: 45_500, window_tokens: 0, compaction_threshold_tokens: 650_000 };
    const before = contextUsage(raw, null)!;
    const after = contextUsage({ ...raw, window_tokens: 1_000_000 }, null)!;
    expect(before.kind).toBe("remaining");
    expect(before.limitKind).toBe("compaction");
    expect(before.window).toBeNull();
    expect(before.windowPercent).toBeNull();
    expect(before.compactionMarkPercent).toBeNull();
    expect(before.remaining).toBe(604_500);
    expect(before.chipText).toBe("7%");
    expect(before.detailNote).toBe("45.5K used · Summarizes at about 650K");
    expect(after.usedPercent).toBe(before.usedPercent);
    expect(after.remaining).toBe(before.remaining);
    expect(after.chipText).toBe(before.chipText);
    expect(after.windowPercent).toBe(4.55);
    expect(after.compactionMarkPercent).toBe(65);
    const disabled = contextUsage({ ...raw, window_tokens: 1_000_000, compaction_threshold_tokens: 0 }, null)!;
    expect(disabled.limitKind).toBe("window");
    expect(disabled.usedPercent).toBe(4.55);
    expect(disabled.compactionMarkPercent).toBeNull();
    expect(contextUsage({ used_tokens: 45_500, compaction_threshold_tokens: 650_000 }, null)?.usedPercent).toBe(before.usedPercent);
  });

  it("computes tokens left until compaction or window, drops after compaction, and keeps session totals separate", () => {
    expect(contextUsage(undefined, null)).toBeNull();
    expect(contextUsage({ used_tokens: 10 }, null)).toBeNull();

    const windowReading = contextUsage(fill, null)!;
    expect(windowReading.kind).toBe("remaining");
    if (windowReading.kind !== "remaining") throw new Error("expected remaining");
    expect(windowReading.limitKind).toBe("window");
    expect(windowReading.limit).toBe(200_000);
    expect(windowReading.remaining).toBe(116_000);
    expect(windowReading.usedPercent).toBe(42);
    expect(windowReading.remainingPercent).toBe(58);
    expect(windowReading.chipText).toBe("42%");
    expect(windowReading.detailValue).toBe("42%");
    expect(windowReading.label).toBe("Context");
    expect(windowReading.tooltip).toBe("Context · 42% used (84K / 200K)");
    expect(windowReading.detailNote).toBe("84K of 200K used · 116K left");
    expect(windowReading.session.tokens).toBeNull();
    expect(windowReading.session.costMicros).toBeNull();

    expect(contextUsage({ ...fill, cost_usd: 0.42 }, null)!.session.costMicros).toBe(420_000);

    const compactionReading = contextUsage(compactFill, null)!;
    expect(compactionReading.kind).toBe("remaining");
    if (compactionReading.kind !== "remaining") throw new Error("expected remaining");
    expect(compactionReading.limitKind).toBe("compaction");
    expect(compactionReading.limit).toBe(114_688);
    expect(compactionReading.remaining).toBe(69_188);
    expect(compactionReading.chipText).toBe("40%");
    expect(compactionReading.detailValue).toBe("40%");
    expect(compactionReading.label).toBe("Context");
    expect(compactionReading.tooltip).toBe("Context · 40% used (45.5K / 114.7K)");
    expect(compactionReading.detailNote).toBe("45.5K of 131.1K used · Summarizes at about 114.7K");
    expect(compactionReading.windowPercent).toBeCloseTo((45_500 * 100) / 131_072, 4);
    expect(compactionReading.compactionMarkPercent).toBeCloseTo((114_688 * 100) / 131_072, 4);

    // Claude 1M window with 650K real compaction point
    const claudeCompact = contextUsage({ used_tokens: 45_500, window_tokens: 1_000_000, compaction_threshold_tokens: 650_000 }, null)!;
    expect(claudeCompact.kind).toBe("remaining");
    if (claudeCompact.kind !== "remaining") throw new Error("expected remaining");
    expect(claudeCompact.windowPercent).toBeCloseTo(4.55, 4);
    expect(claudeCompact.compactionMarkPercent).toBe(65);
    expect(claudeCompact.detailNote).toBe("45.5K of 1M used · Summarizes at about 650K");

    // After compaction occupancy drops while cumulative session tokens remain separate
    const sessionReading = {
      tab_id: "opencode",
      thread_id: "t",
      billing_mode: "unknown" as const,
      rate_limits: null,
      token_usage: {
        captured_at: 2,
        value: { input_tokens: 168_892, output_tokens: 2_448, cache_read_tokens: 168_820, cost_micros: 0 },
      },
    };
    const afterCompaction = contextUsage({ used_tokens: 3_200, window_tokens: 200_000, compaction_threshold_tokens: 180_000 }, sessionReading)!;
    expect(afterCompaction.kind).toBe("remaining");
    if (afterCompaction.kind !== "remaining") throw new Error("expected remaining");
    expect(afterCompaction.remaining).toBe(176_800);
    expect(afterCompaction.chipText).toBe("2%");
    expect(afterCompaction.detailValue).toBe("2%");
    expect(afterCompaction.session.tokens).toBe(2_520);
    expect(afterCompaction.session.details).toEqual({ input: 72, output: 2_448, cacheRead: 168_820, cacheWrite: 0 });
    expect(afterCompaction.session.costMicros).toBe(0);
    expect(afterCompaction.session.costKind).toBe("session");

    // Over-limit clamps remaining to 0 and usedPercent to 100 without negative values
    const overflow = contextUsage({ used_tokens: 210_000, window_tokens: 200_000 }, null)!;
    expect(overflow.kind).toBe("remaining");
    if (overflow.kind !== "remaining") throw new Error("expected remaining");
    expect(overflow.remaining).toBe(0);
    expect(overflow.remainingPercent).toBe(0);
    expect(overflow.chipText).toBe("100%");
    expect(overflow.detailValue).toBe("100%");
    expect(overflow.state).toBe("danger");

    // High used triggers warn/danger matching the pill number
    const lowRemaining = contextUsage({ used_tokens: 162_000, window_tokens: 200_000, compaction_threshold_tokens: 180_000 }, null)!;
    expect(lowRemaining.kind).toBe("remaining");
    if (lowRemaining.kind !== "remaining") throw new Error("expected remaining");
    expect(lowRemaining.usedPercent).toBe(90);
    expect(lowRemaining.remainingPercent).toBe(10);
    expect(lowRemaining.chipText).toBe("90%");
    expect(lowRemaining.detailValue).toBe("90%");
    expect(lowRemaining.detailNote).toBe("162K of 200K used · Summarizes at about 180K");
    expect(lowRemaining.state).toBe("danger");

    // Unknown limits keep occupancy honest without fabricating a remaining value.
    for (const raw of [
      { used_tokens: 12_400, window_tokens: 0 },
    ]) {
      const occupancyOnly = contextUsage(raw, sessionReading)!;
      expect(occupancyOnly.kind).toBe("occupancy_only");
      expect(occupancyOnly.remaining).toBeNull();
      expect(occupancyOnly.chipText).toBe("12.4K");
      expect(occupancyOnly.detailValue).toBe("12.4K used");
      expect(occupancyOnly.detailNote).toBe("Limit unknown");
      expect(occupancyOnly.session.tokens).toBe(2_520);
    }

    // Cumulative session tokens alone never fabricate a remaining value or display cumulative total as context
    const unknownContext = contextUsage(undefined, sessionReading)!;
    expect(unknownContext.kind).toBe("unknown");
    expect(unknownContext.remaining).toBeNull();
    expect(unknownContext.chipText).toBe("—");
    expect(unknownContext.detailValue).toBe("—");
    expect(unknownContext.detailNote).toBe("Limit unknown");
    expect(unknownContext.session.tokens).toBe(2_520);

    // Subscription billing marks provider-reported cost as API-equivalent rather than out-of-pocket spend.
    const subscriptionReading = contextUsage(fill, {
      ...sessionReading,
      billing_mode: "subscription",
      token_usage: {
        captured_at: 2,
        value: {
          input_tokens: 210_380_000,
          output_tokens: 430_000,
          cache_read_tokens: 208_000_000,
          cache_write_tokens: 2_300_000,
          cost_micros: 68_500_000,
        },
      },
    })!;
    expect(subscriptionReading.session.tokens).toBe(2_810_000);
    expect(subscriptionReading.session.details).toEqual({
      input: 80_000,
      output: 430_000,
      cacheWrite: 2_300_000,
      cacheRead: 208_000_000,
    });
    expect(subscriptionReading.session.costMicros).toBe(68_500_000);
    expect(subscriptionReading.session.costKind).toBe("api_equivalent");

    // Pure token summary obeys the total-input wire contract across Claude, Codex, OpenCode, and ACP shapes.
    expect(summarizeSessionTokens({
      input_tokens: 210_380_000,
      output_tokens: 430_000,
      cache_read_tokens: 208_000_000,
      cache_write_tokens: 2_300_000,
    })).toEqual({
      total: 2_810_000,
      details: { input: 80_000, output: 430_000, cacheRead: 208_000_000, cacheWrite: 2_300_000 },
    });
    expect(summarizeSessionTokens({ input_tokens: 50_000, output_tokens: 1_200, cache_read_tokens: 42_000 })).toEqual({
      total: 9_200,
      details: { input: 8_000, output: 1_200, cacheRead: 42_000, cacheWrite: 0 },
    });
    expect(summarizeSessionTokens({ input_tokens: 45_500, output_tokens: 400, cache_read_tokens: 40_000, cache_write_tokens: 500 })).toEqual({
      total: 5_900,
      details: { input: 5_000, output: 400, cacheRead: 40_000, cacheWrite: 500 },
    });
    expect(summarizeSessionTokens({ input_tokens: 36_000, output_tokens: 17_000, cache_read_tokens: 5_000, cache_write_tokens: 1_000 })).toEqual({
      total: 48_000,
      details: { input: 30_000, output: 17_000, cacheRead: 5_000, cacheWrite: 1_000 },
    });
    expect(summarizeSessionTokens({ input_tokens: 1_500, output_tokens: 500 })).toEqual({
      total: 2_000,
      details: { input: 1_500, output: 500, cacheRead: 0, cacheWrite: 0 },
    });

    expect(hasQuota(null)).toBe(false);
    expect(hasQuota({ session_pct: 62 } as UsageSnapshot)).toBe(true);
  });
});

let root: Root | null = null;
let host: HTMLDivElement;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  bridge.invoke.mockReset();
  bridge.listen.mockReset();
});

async function mount(context: unknown, snapshot: UsageSnapshot | null = null) {
  bridge.listen.mockResolvedValue(() => undefined);
  bridge.invoke.mockImplementation(async (command: string) => {
    if (command === "usage_latest") return snapshot;
    if (command === "get_config") return { ui: { usage_intro_hint_opens: 5 } };
    if (command === "provider_model_usage" || command === "usage_history") return [];
    return null;
  });
  const store = createMuxStateStore(() => ({ tabs: { acp: { id: "acp", context } } } as never));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<MuxStateStoreContext.Provider value={store}>
    <UsageBubble provider="acp" providerLabel="Gemini CLI" tabId="acp" threadId="t" trackingEnabled context={context} />
  </MuxStateStoreContext.Provider>));
  await act(async () => { await Promise.resolve(); });
}

describe("the usage bubble for a harness without quota", () => {
  it.each([0, 1_798_000_000_000])("keeps one last-known reading beside the percentage outside Details (age %s)", async (at) => {
    await mount({ ...fill, cost_usd: 0.42, observation: { last_known: true, captured_at_ms: at } });
    const bubble = host.querySelector<HTMLButtonElement>('[data-testid="usage-context-bubble"] button')!;
    await act(async () => bubble.click());
    const popover = document.body.querySelector('[role="dialog"][aria-label="usage details"]')!;
    expect(popover.textContent?.match(/last known/gi)).toHaveLength(1);
    const details = popover.querySelector("details")!;
    expect(details).not.toBeNull();
    expect(details.open).toBe(false);
    expect(details.textContent?.toLowerCase()).not.toContain("last known");
    expect(popover.textContent).not.toContain("Data is out of date");
    expect(popover.textContent).not.toContain("reported by the agent");
    expect(popover.textContent).toContain(at ? "Last known at" : "Last known");
  });
  it("opens the reported compaction usage while the full window is unknown", async () => {
    await mount({ used_tokens: 45_500, window_tokens: 0, compaction_threshold_tokens: 650_000 });
    const bubble = host.querySelector<HTMLButtonElement>('[data-testid="usage-context-bubble"] button')!;
    expect(bubble.textContent).toBe("7%");
    expect(bubble.getAttribute("aria-label")).toBe("context 7% used (45.5K of 650K)");
    await act(async () => bubble.click());
    const popover = document.body.querySelector('[role="dialog"][aria-label="usage details"]')!;
    expect(popover.textContent).toContain("45.5K used · Summarizes at about 650K");
    expect(popover.textContent).not.toContain("Limit unknown");
  });

  it("shows compact used percentage in the pill, fills the ring, and keeps exact token details in the popover", async () => {
    await mount({ ...fill, cost_usd: 0.42 });
    const bubble = host.querySelector<HTMLButtonElement>('[data-testid="usage-context-bubble"] button')!;
    expect(bubble.textContent).toBe("42%");
    expect(bubble.getAttribute("aria-label")).toBe("context 42% used (84K of 200K)");
    const ring = bubble.querySelectorAll('svg[data-usage-context="true"] circle')[1]!;
    expect(ring.getAttribute("stroke-dasharray")).toBe("42 100");
    expect(host.querySelectorAll("button")).toHaveLength(1);
    await act(async () => bubble.click());
    const popover = document.body.querySelector('[role="dialog"][aria-label="usage details"]')!;
    expect(popover.textContent).toContain("Gemini CLI usage");
    expect(popover.textContent).toContain("Context");
    expect(popover.textContent).toContain("42%");
    expect(popover.textContent).toContain("84K of 200K used · 116K left");
    const sessionSection = popover.querySelector('section[aria-label="Session usage"]')!;
    expect(sessionSection).not.toBeNull();
    const disclosure = sessionSection.closest("details")!;
    expect(disclosure.open).toBe(false);
    expect(disclosure.querySelector("summary")?.textContent).toBe("Details");
    await act(async () => disclosure.querySelector("summary")!.click());
    expect(disclosure.open).toBe(true);
    expect(sessionSection.textContent).toContain("Session cost$0.42");
    expect(sessionSection.textContent).not.toContain("Session tokens");
  });

  it("shows used percent until compaction in the pill and renders cumulative session usage in a separate labelled section", async () => {
    await mount(compactFill, {
      provider: "acp",
      captured_at: Date.now(),
      limits_reported: false,
      runtime_usage: [{
        tab_id: "acp",
        thread_id: "t",
        billing_mode: "unknown",
        rate_limits: null,
        token_usage: {
          captured_at: Date.now(),
          value: { input_tokens: 17_900, output_tokens: 500, cache_read_tokens: 12_000, cost_micros: 40_000 },
        },
      }],
    } as UsageSnapshot);
    const bubble = host.querySelector<HTMLButtonElement>('[data-testid="usage-context-bubble"] button')!;
    expect(bubble.textContent).toBe("40%");
    expect(bubble.getAttribute("aria-label")).toBe("context 40% used (45.5K of 114.7K)");
    await act(async () => bubble.click());
    const popover = document.body.querySelector('[role="dialog"][aria-label="usage details"]')!;
    expect(popover.textContent).toContain("Context");
    expect(popover.textContent).toContain("40%");
    expect(popover.textContent).toContain("45.5K of 131.1K used · Summarizes at about 114.7K");
    const tick = popover.querySelector<HTMLElement>(".ct-usage-threshold-tick");
    expect(tick).not.toBeNull();
    expect(Number.parseFloat(tick!.style.left)).toBeCloseTo((114_688 * 100) / 131_072, 2);
    const fillBar = popover.querySelector<HTMLElement>(".ct-usage-gauge .bar > .fill");
    expect(Number.parseFloat(fillBar!.style.width)).toBeCloseTo((45_500 * 100) / 131_072, 2);
    const sessionSection = popover.querySelector('section[aria-label="Session usage"]')!;
    expect(sessionSection).not.toBeNull();
    expect(sessionSection.textContent).toContain("Session tokens6.4K");
    const breakdown = sessionSection.querySelector('[aria-label="Token breakdown"]')!;
    expect(Array.from(breakdown.querySelectorAll("dt")).map(row => row.textContent)).toEqual(["Input", "Output", "Cache read"]);
    expect(Array.from(breakdown.querySelectorAll("dd")).map(row => row.textContent)).toEqual(["5.9K", "500", "12K"]);
    expect(Array.from(breakdown.querySelectorAll("dd")).map(row => row.getAttribute("title"))).toEqual(["5,900", "500", "12,000"]);
    expect(breakdown.textContent).not.toContain("Cache write");
    expect(sessionSection.textContent).toContain("Session cost$0.04");
  });

  it("labels subscription cost as Est. API cost and separates Cache read from Session tokens", async () => {
    await mount(compactFill, {
      provider: "claude",
      captured_at: Date.now(),
      limits_reported: false,
      runtime_usage: [{
        tab_id: "acp",
        thread_id: "t",
        billing_mode: "subscription",
        rate_limits: null,
        token_usage: {
          captured_at: Date.now(),
          value: {
            input_tokens: 210_380_000,
            output_tokens: 430_000,
            cache_read_tokens: 208_000_000,
            cache_write_tokens: 2_300_000,
            cost_micros: 68_500_000,
          },
        },
      }],
    } as UsageSnapshot);
    const bubble = host.querySelector<HTMLButtonElement>('[data-testid="usage-context-bubble"] button')!;
    await act(async () => bubble.click());
    const popover = document.body.querySelector('[role="dialog"][aria-label="usage details"]')!;
    const sessionSection = popover.querySelector('section[aria-label="Session usage"]')!;
    expect(sessionSection.textContent).toContain("Session tokens2.8M");
    expect(sessionSection.textContent).toContain("Est. API cost$68.50");
    expect(sessionSection.textContent).not.toContain("Session cost");
    const breakdown = sessionSection.querySelector('[aria-label="Token breakdown"]')!;
    expect(Array.from(breakdown.querySelectorAll("dt")).map(row => row.textContent)).toEqual(["Input", "Output", "Cache write", "Cache read"]);
    expect(Array.from(breakdown.querySelectorAll("dd")).map(row => row.textContent)).toEqual(["80K", "430K", "2.3M", "208M"]);
    expect(Array.from(breakdown.querySelectorAll("dd")).map(row => row.getAttribute("title"))).toEqual(["80,000", "430,000", "2,300,000", "208,000,000"]);
  });

  it("shows the reported decode speed inside the popover only, never in the pill", async () => {
    await mount({ ...fill, tokens_per_sec: 48.24 });
    const bubble = host.querySelector<HTMLButtonElement>('[data-testid="usage-context-bubble"] button')!;
    expect(bubble.textContent).toBe("42%");
    await act(async () => bubble.click());
    const popover = document.body.querySelector('[role="dialog"][aria-label="usage details"]')!;
    expect(popover.querySelector('section[aria-label="Session usage"]')!.textContent).toContain("Speed48 tok/s");
    expect(contextUsage({ ...fill, tokens_per_sec: 6.25 }, null)!.session.tokensPerSecond).toBe(6.25);
    for (const bad of [0, -3, Number.NaN, Number.POSITIVE_INFINITY, "48"]) {
      expect(contextUsage({ ...fill, tokens_per_sec: bad }, null)!.session.tokensPerSecond).toBeNull();
    }
  });

  it("shows compact occupancy without words when window is unknown", async () => {
    await mount({ used_tokens: 12_400, window_tokens: 0 });
    const bubble = host.querySelector<HTMLButtonElement>('[data-testid="usage-context-bubble"] button')!;
    expect(bubble.textContent).toBe("12.4K");
    expect(bubble.getAttribute("aria-label")).toBe("context 12.4K used, limit unknown");
    await act(async () => bubble.click());
    const popover = document.body.querySelector('[role="dialog"][aria-label="usage details"]')!;
    expect(popover.textContent).toContain("12.4K used");
    expect(popover.textContent).toContain("Limit unknown");
  });

  it("replaces an unavailable source's dash with compact used percent, once, and keeps the reason", async () => {
    bridge.listen.mockResolvedValue(() => undefined);
    bridge.invoke.mockImplementation(async () => null);
    const store = createMuxStateStore(() => ({ tabs: { acp: { id: "acp", context: fill } } } as never));
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<MuxStateStoreContext.Provider value={store}>
      <UnavailableLimitsBubble reason="Opaque reason" session={{ provider: "acp", tabId: "acp", threadId: "t", context: fill, label: "Fixture" }} />
    </MuxStateStoreContext.Provider>));
    const bubble = host.querySelector<HTMLButtonElement>('[data-testid="usage-context-bubble"] button')!;
    expect(bubble.textContent).toBe("42%");
    expect(bubble.getAttribute("aria-label")).toBe("context 42% used (84K of 200K)");
    expect(host.querySelectorAll("button")).toHaveLength(1);
    await act(async () => bubble.click());
    expect(document.body.querySelector('[role="dialog"][aria-label="usage details"]')!.textContent).toContain("Opaque reason");
  });

  it("renders nothing when the harness reports no context and no usage", async () => {
    await mount(undefined);
    expect(host.querySelector('[data-testid="usage-context-bubble"]')).toBeNull();
    expect(host.querySelector(".ct-usage-bubble")).toBeNull();
    expect(host.textContent).toBe("");
  });

  it("shows honest unknown context chip instead of cumulative total when only session tokens exist", async () => {
    await mount(undefined, {
      provider: "acp",
      captured_at: Date.now(),
      limits_reported: false,
      runtime_usage: [{
        tab_id: "acp",
        thread_id: "t",
        billing_mode: "unknown",
        rate_limits: null,
        token_usage: {
          captured_at: Date.now(),
          value: { input_tokens: 25_368, output_tokens: 33, cache_read_tokens: 25_088, cost_micros: 4_523 },
        },
      }],
    } as UsageSnapshot);
    const bubble = host.querySelector<HTMLButtonElement>('[data-testid="usage-context-bubble"] button')!;
    expect(bubble.textContent).toBe("—");
    expect(bubble.getAttribute("aria-label")).toBe("context limit unknown");
    await act(async () => bubble.click());
    const dialog = document.body.querySelector('[role="dialog"][aria-label="usage details"]')!;
    expect(dialog.textContent).toContain("Limit unknown");
    expect(dialog.querySelector('[aria-label="Chat context"]')?.textContent).toContain("No data");
    expect(dialog.querySelector('[aria-label="Chat context"] .bar-wrap')).toBeNull();
    const sessionSection = dialog.querySelector('section[aria-label="Session usage"]')!;
    expect(sessionSection.textContent).toContain("Session tokens313");
    const breakdown = sessionSection.querySelector('[aria-label="Token breakdown"]');
    expect(Array.from(breakdown?.querySelectorAll("dd") ?? []).map(row => row.textContent)).toEqual(["280", "33", "25.1K"]);
  });

  it("shows not reported instead of zero when an ACP runtime snapshot has no token usage", async () => {
    await mount(undefined, {
      provider: "acp",
      captured_at: Date.now(),
      limits_reported: false,
      runtime_usage: [{
        tab_id: "acp",
        thread_id: "t",
        billing_mode: "unknown",
        rate_limits: null,
        token_usage: null,
      }],
    } as UsageSnapshot);
    const bubble = host.querySelector<HTMLButtonElement>(".ct-usage-bubble")!;
    expect(bubble.textContent).toBe("—");
    expect(bubble.getAttribute("aria-label")).toBe("usage not reported");
    await act(async () => bubble.click());
    expect(document.body.querySelector('[role="status"]')?.textContent).toBe("Usage not reported");
  });

  it("keeps unknown context state and unavailable reason when a profile reports only cumulative tokens", async () => {
    bridge.listen.mockResolvedValue(() => undefined);
    bridge.invoke.mockImplementation(async (command: string) => command === "usage_latest" ? ({
      provider: "acp",
      limits_reported: false,
      runtime_usage: [{
        tab_id: "acp",
        thread_id: "t",
        billing_mode: "unknown",
        rate_limits: null,
        token_usage: { captured_at: Date.now(), value: { input_tokens: 1_000, output_tokens: 500, cache_read_tokens: 400 } },
      }],
    }) : null);
    const store = createMuxStateStore(() => ({ tabs: { acp: { id: "acp", context: undefined } } } as never));
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<MuxStateStoreContext.Provider value={store}>
      <UnavailableLimitsBubble reason="Opaque reason" session={{ provider: "acp", tabId: "acp", threadId: "t", context: undefined, label: "Grok" }} />
    </MuxStateStoreContext.Provider>));
    await act(async () => { await Promise.resolve(); });
    const bubble = host.querySelector<HTMLButtonElement>('[data-testid="usage-context-bubble"] button')!;
    expect(bubble.textContent).toBe("—");
    expect(bubble.getAttribute("aria-label")).toBe("context limit unknown");
    await act(async () => bubble.click());
    const popover = document.body.querySelector('[role="dialog"][aria-label="usage details"]')!;
    expect(popover.textContent).toContain("Limit unknown");
    const breakdown = popover.querySelector('[aria-label="Token breakdown"]');
    expect(breakdown).not.toBeNull();
    expect(Array.from(breakdown!.querySelectorAll("dt")).map(row => row.textContent)).toEqual(["Input", "Output", "Cache read"]);
    expect(Array.from(breakdown!.querySelectorAll("dd")).map(row => row.textContent)).toEqual(["600", "500", "400"]);
    expect(popover.textContent).toContain("Opaque reason");
  });
});

it("keeps context remaining, reported session and weekly values in one trigger and one details panel", async () => {
  await mount(fill, {
    provider: "acp",
    captured_at: Date.now(),
    parsed_ok: true,
    session_pct: 0,
    session_resets_at: null,
    weekly_pct: 87,
    weekly_resets_at: null,
    limits_reported: true,
  } as UsageSnapshot);
  const [bubble] = host.querySelectorAll<HTMLButtonElement>("button");
  expect(host.querySelectorAll("button")).toHaveLength(1);
  expect(bubble.getAttribute("aria-label")).toBe("context 42% used (84K of 200K), usage session 0% weekly 87%");
  expect(bubble.textContent).toBe("42%0%87%");
  for (const [text, expectedTip] of [
    ["42%", "Context · 42% used (84K / 200K)"],
    ["0%", "Session usage · 0% used"],
    ["87%", "Weekly usage · 87% used"],
  ]) {
    const segment = Array.from(bubble.children).find((child) => child.textContent === text)!;
    await act(async () => segment.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(expectedTip);
    await act(async () => segment.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" })));
  }
  await act(async () => bubble.click());
  const [details] = document.querySelectorAll('[role="dialog"][aria-label="usage details"]');
  expect(details.textContent).toContain("42%");
  expect(details.textContent).toContain("84K of 200K used · 116K left");
  expect(details.textContent).toContain("Session");
  expect(details.textContent).toContain("Weekly");
  expect(details.textContent).toContain("History");
  expect(details.textContent).toContain("Gemini CLI usage");
  expect(bridge.invoke.mock.calls.some(([command]) => command === "usage_history")).toBe(true);
});

describe("projection markers on weekly and session gauges", () => {
  const weeklyProj = (end_of_today_pct: number, end_of_cycle_pct: number) => ({
    cycle_start_ms: 0,
    cycle_end_ms: 604_800_000,
    current_pct: 12,
    end_of_today_pct,
    end_of_cycle_pct,
    rate_per_min_recent: 0.01,
    today_so_far: 12,
    avg_weekday_spend: 10,
    avg_weekend_spend: 5,
    dow_estimates: [10, 10, 10, 10, 10, 5, 5] as [number, number, number, number, number, number, number],
    rest_of_today_est: 0,
    day_actuals: [],
    confidence: "high" as const,
  });

  it("shows only the single End of cycle mark when it projects ahead of current weekly usage, never a duplicate End of today dot", () => {
    const markers = weeklyProjectionMarkers(weeklyProj(81, 85), 81);
    expect(markers).toHaveLength(1);
    expect(markers[0].title).toBe("End of cycle");
    expect(markers[0].projectionKind).toBe("cycle_end");
    expect(markers[0].valuePct).toBe(85);
    expect(markers[0].variant).toBe("warn");

    // No redundant marker when projection sits at or below the current bar fill.
    expect(weeklyProjectionMarkers(weeklyProj(81, 81), 81)).toEqual([]);
    expect(weeklyProjectionMarkers(weeklyProj(80, 79), 81)).toEqual([]);

    // Overspend projection pins to the right edge in danger tone even at 100% current.
    const overspend = weeklyProjectionMarkers(weeklyProj(102, 118), 100);
    expect(overspend).toHaveLength(1);
    expect(overspend[0].variant).toBe("danger");
    expect(overspend[0].posPct).toBe(118);

    // Session projection also omits a redundant dot at or below current session fill.
    expect(sessionProjectionMarkers({ projected_pct: 40, confidence: "high" } as never, 40)).toEqual([]);
    const sessionMarkers = sessionProjectionMarkers({ projected_pct: 68, confidence: "high" } as never, 40);
    expect(sessionMarkers).toHaveLength(1);
    expect(sessionMarkers[0].projectionKind).toBe("session_reset");
  });

  it("renders one labelled End of cycle marker whose focus opens the projection tooltip", async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const markers = weeklyProjectionMarkers(weeklyProj(81, 97), 81);
    await act(async () => root!.render(
      <UsageGauge label="Weekly" variant="weekly" pct={81} resetsAt={null} state="warn" markers={markers} now={Date.now()} />,
    ));
    const focusableMarks = host.querySelectorAll<HTMLElement>('[tabindex="0"]');
    expect(focusableMarks).toHaveLength(1);
    expect(focusableMarks[0].textContent).toBe("97%");
    await act(async () => {
      focusableMarks[0].dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    const tooltip = document.body.querySelector('[role="tooltip"]');
    expect(tooltip?.textContent).toContain("End of cycle");
    expect(tooltip?.textContent).toContain("97%");
    await act(async () => {
      focusableMarks[0].dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();
  });
});

it("names the pinned weekly forecast and explains it on hover", async () => {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  const marker = { projectionKind: "cycle_end" as const, posPct: 118, valuePct: 118, variant: "danger" as const,
    title: "End of cycle", desc: "On current trend the weekly limit runs out before reset." };
  await act(async () => root!.render(<UsageGauge label="Weekly" variant="weekly" pct={48} resetsAt={null} state="neutral" markers={[marker]} now={Date.now()} />));
  const projection = host.querySelector<HTMLElement>('[role="img"][tabindex="0"]')!;
  expect(projection.getAttribute("aria-label")).toContain("118%");
  expect(projection.getAttribute("aria-label")).toContain(marker.desc);
  expect(projection.title).toContain(marker.desc);
  await act(async () => projection.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
  expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(marker.desc);
});

it("uses Russian weekdays and names the forecast exhaustion day without changing bucket values", async () => {
  const monday = new Date(2026, 11, 28).getTime();
  const day = 86_400_000;
  const buckets = [
    { label: "M", pct: 80, target: null, projected: false, current: false, start: monday, end: monday + day },
    { label: "T", pct: null, target: 10, projected: true, current: false, isFuture: true, start: monday + day, end: monday + 2 * day },
    { label: "W", pct: null, target: 20, projected: true, current: false, isFuture: true, start: monday + 2 * day, end: monday + 3 * day },
  ];
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  setLocaleRuntime("ru", ruDict);
  try {
    await act(async () => root!.render(<MiniWeekBars buckets={buckets} />));
    const labels = [...host.querySelectorAll("svg text")].map(text => text.textContent);
    expect(labels).toEqual(expect.arrayContaining(["пн", "вт", "ср", "80", "10", "20"]));
    expect(host.textContent).toContain("При таком темпе лимит кончится в среду");
    expect(host.textContent).toContain("Уже использовано");
    expect(host.textContent).toContain("Прогноз");
    expect(host.textContent).toContain("Лимит кончается");
    // 15% was spent where this computer saw no day samples, so the limit runs out a day earlier.
    await act(async () => root!.render(<MiniWeekBars buckets={buckets} usedPct={95} />));
    expect(host.textContent).toContain("При таком темпе лимит кончится во вторник");
  } finally { setLocaleRuntime(DEFAULT_LOCALE, null); }
});
