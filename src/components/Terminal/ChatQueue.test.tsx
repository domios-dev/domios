import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { ChatQueueDivider, QUEUE_SETTLE_MS, queuedRowIds, useSettledQueue } from "./ChatQueue";
import type { DeliverySend } from "./chatDeliveryModel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const row = (id: string): { msg: NormalizedChatMessage } => ({ msg: { id, type: "user", content: id } });
const send = (id: string, state: "held" | "delivered" | "written"): DeliverySend => ({
  id: `local-${id}`, correlationId: `c-${id}`, content: id, sentAtMs: 1,
  status: { tab_id: "t", send_id: id, correlationId: `c-${id}`, state, ledger_id: "l", sequence: 1, retained_from: 1, error: null },
} as DeliverySend);

let host: HTMLDivElement | null = null;
afterEach(() => { host?.remove(); host = null; });
async function render(node: React.ReactNode): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  await act(async () => createRoot(host!).render(node));
  return host;
}

describe("chat queue", () => {
  it("lists only rows still waiting for the agent, oldest first, and drops one the runtime already claimed", () => {
    const rows = [row("a"), row("b"), row("c"), row("d")];
    const sends = [send("a", "delivered"), send("b", "held"), send("c", "held"), send("d", "written")];
    expect(queuedRowIds(rows, sends, [])).toEqual(["b", "c"]);
    expect(queuedRowIds(rows, sends, ["b"])).toEqual(["c"]);
    expect(queuedRowIds(rows, [], [])).toEqual([]);
  });

  it("names the queue and its size on the line over it", async () => {
    const one = await render(<ChatQueueDivider count={1} />);
    expect(one.querySelector('[role="group"]')?.getAttribute("aria-label")).toBe("Queued · 1");
    const three = await render(<ChatQueueDivider count={3} />);
    expect(three.querySelector('[role="group"]')?.getAttribute("aria-label")).toBe("Queued · 3");
  });

  it("offers the folded rest only when more than one waits, and says what the click does", async () => {
    let toggled = 0;
    const none = await render(<ChatQueueDivider count={1} open={false} onToggle={() => { toggled++; }} />);
    expect(none.querySelector('[data-testid="chat-queue-toggle"]')).toBeNull();
    const folded = await render(<ChatQueueDivider count={3} open={false} onToggle={() => { toggled++; }} />);
    const button = folded.querySelector<HTMLButtonElement>('[data-testid="chat-queue-toggle"]')!;
    expect(button.getAttribute("aria-label")).toBe("2 more queued");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    await act(async () => button.click());
    expect(toggled).toBe(1);
    const open = await render(<ChatQueueDivider count={3} open onToggle={() => undefined} />);
    expect(open.querySelector('[data-testid="chat-queue-toggle"]')?.getAttribute("aria-label")).toBe("Fold 2 queued");
  });
});

describe("useSettledQueue", () => {
  it("shows a message as queued only once it has waited, so a brief hold never flashes the queue line", async () => {
    vi.useFakeTimers();
    let clock = 1000;
    const seen: string[][] = [];
    function Probe({ queue }: { queue: string[] }) {
      seen.push(useSettledQueue(queue, QUEUE_SETTLE_MS, () => clock));
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Probe queue={["old"]} />));
    expect(seen[seen.length - 1]).toEqual(["old"]);
    await act(async () => root.render(<Probe queue={["old", "brief"]} />));
    expect(seen[seen.length - 1]).toEqual(["old"]);
    clock += 60;
    await act(async () => root.render(<Probe queue={["old"]} />));
    expect(seen[seen.length - 1]).toEqual(["old"]);
    await act(async () => root.render(<Probe queue={["old", "waits"]} />));
    clock += QUEUE_SETTLE_MS;
    await act(async () => { vi.advanceTimersByTime(QUEUE_SETTLE_MS + 5); });
    expect(seen[seen.length - 1]).toEqual(["old", "waits"]);
    await act(async () => root.unmount());
    vi.useRealTimers();
  });
});
