import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { ChatQueueDivider, ChatQueueMore, queuedRowIds } from "./ChatQueue";
import type { DeliverySend } from "./chatDeliveryModel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const row = (id: string): { msg: NormalizedChatMessage } => ({ msg: { id, type: "user", content: id } });
const send = (id: string, state: "held" | "delivered" | "written"): DeliverySend => ({
  id, correlationId: `c-${id}`, content: id, sentAtMs: 1,
  status: { tab_id: "t", send_id: `s-${id}`, correlationId: `c-${id}`, state, ledger_id: "l", sequence: 1, retained_from: 1, error: null },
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
    expect(queuedRowIds(rows, sends, ["s-b"])).toEqual(["c"]);
    expect(queuedRowIds(rows, [], [])).toEqual([]);
  });

  it("names the queue and its size on the line over it", async () => {
    const one = await render(<ChatQueueDivider count={1} />);
    expect(one.querySelector('[role="separator"]')?.getAttribute("aria-label")).toBe("Queued");
    const three = await render(<ChatQueueDivider count={3} />);
    expect(three.querySelector('[role="separator"]')?.getAttribute("aria-label")).toBe("Queued · 3");
  });

  it("offers the folded rest only when more than one waits, and says what the click does", async () => {
    let toggled = 0;
    const none = await render(<ChatQueueMore hidden={0} open={false} onToggle={() => { toggled++; }} />);
    expect(none.querySelector('[data-testid="chat-queue-more"]')).toBeNull();
    const folded = await render(<ChatQueueMore hidden={2} open={false} onToggle={() => { toggled++; }} />);
    const button = folded.querySelector<HTMLButtonElement>('[data-testid="chat-queue-more"]')!;
    expect(button.textContent).toBe("2 more queued");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    await act(async () => button.click());
    expect(toggled).toBe(1);
    const open = await render(<ChatQueueMore hidden={2} open onToggle={() => undefined} />);
    expect(open.querySelector('[data-testid="chat-queue-more"]')?.textContent).toBe("Fold 2 queued");
  });
});
