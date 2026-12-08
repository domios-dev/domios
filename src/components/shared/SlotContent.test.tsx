import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { SlotContent } from "./SlotContent";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Shell({ showContent, onPress }: { showContent: boolean; onPress: () => void }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return <>
    <section aria-label="Context slot" ref={setSlot} />
    <div aria-label="Owner">
      {showContent && slot && <SlotContent target={slot}><button type="button" onClick={onPress}>Edit delayed</button></SlotContent>}
    </div>
  </>;
}

it("shows its content inside the slot, keeps React events working there and leaves the slot clean when removed", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let presses = 0;
  const slot = () => host.querySelector<HTMLElement>('[aria-label="Context slot"]')!;
  try {
    await act(async () => root.render(<Shell showContent onPress={() => presses++} />));
    const button = [...slot().querySelectorAll("button")].find(node => node.textContent === "Edit delayed");
    expect(button, "the control renders inside the slot").toBeDefined();
    expect(host.querySelector('[aria-label="Owner"]')?.querySelector("button")).toBeNull();
    await act(async () => button!.click());
    expect(presses).toBe(1);

    await act(async () => root.render(<Shell showContent={false} onPress={() => presses++} />));
    expect(slot().childElementCount).toBe(0);

    await act(async () => root.render(<Shell showContent onPress={() => presses++} />));
    await act(async () => slot().querySelector("button")!.click());
    expect(presses).toBe(2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
