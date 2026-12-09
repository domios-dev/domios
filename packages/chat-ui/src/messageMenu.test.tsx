import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { createRowMenuOwner, MessageMenuBridgeProvider, speaksForRow, useRowMenu, type MessageMenuBridge } from "./messageMenu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("which card speaks for a row", () => {
  it("lets the first claim win, ignores a release by anyone else and tells subscribers only of real changes", () => {
    const owner = createRowMenuOwner();
    let heard = 0;
    owner.subscribe(() => { heard += 1; });
    owner.claim("a");
    owner.claim("b");
    owner.release("b");
    expect([owner.current(), heard]).toEqual(["a", 1]);
    owner.release("a");
    expect([owner.current(), heard]).toEqual([null, 2]);
  });

  it("treats a free or own row as spoken for, and a row another card owns as not", () => {
    expect(speaksForRow(null, "a")).toBe(true);
    expect(speaksForRow("a", "a")).toBe(true);
    expect(speaksForRow("b", "a")).toBe(false);
  });
});

let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
});

const renders = new Map<string, number>();

function Card({ id, joins = true }: { id: string; joins?: boolean }) {
  renders.set(id, (renders.get(id) ?? 0) + 1);
  const row = useRowMenu(id, [], joins);
  return <span data-card={id} data-speaks={row ? "yes" : "no"} />;
}

describe("joining a card to its row", () => {
  it("claims without changing the row's context, and hands the row to the next card when the owner leaves", async () => {
    const bridge: MessageMenuBridge = { owner: createRowMenuOwner(), publish: () => {}, messageItems: () => [] };
    renders.clear();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    // A card that keeps its own ⋮ still reads the row's context, so it shows whether a claim changed that context.
    const row = (cards: ReactNode) => <MessageMenuBridgeProvider value={bridge}><Card id="isolated" joins={false} />{cards}</MessageMenuBridgeProvider>;
    await act(async () => root!.render(row([<Card key="a" id="a" />, <Card key="b" id="b" />])));
    const speaks = (id: string) => host!.querySelector(`[data-card="${id}"]`)?.getAttribute("data-speaks");
    expect([bridge.owner.current(), speaks("a"), speaks("b")]).toEqual(["a", "yes", "no"]);
    expect([renders.get("a"), renders.get("isolated")]).toEqual([1, 1]);
    await act(async () => root!.render(row([<Card key="b" id="b" />])));
    expect([bridge.owner.current(), speaks("b")]).toEqual(["b", "yes"]);
  });
});
