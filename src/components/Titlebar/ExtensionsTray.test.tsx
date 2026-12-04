import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExtensionsTray } from "./ExtensionsTray";
import { OPEN_STORE_SECTION_EVENT } from "../Extensions/ExtensionsView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function render(onOpen = vi.fn()) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ExtensionsTray onOpen={onOpen} />));
  return { host, onOpen };
}

describe("extensions titlebar entry", () => {
  it("opens the store on Apps without plugin-specific tray entries", async () => {
    const opened = vi.fn();
    const sections: unknown[] = [];
    const onSection = (event: Event) => sections.push((event as CustomEvent<{ section: unknown }>).detail.section);
    window.addEventListener(OPEN_STORE_SECTION_EVENT, onSection);

    const { host } = await render(opened);
    const button = host.querySelector<HTMLButtonElement>('[data-testid="titlebar-extensions"]');
    expect(button?.getAttribute("title")).toBe("Apps");
    expect(host.querySelectorAll("button")).toHaveLength(1);
    expect(host.querySelector('[data-testid^="tray-plugin-"]')).toBeNull();

    await act(async () => button!.click());
    window.removeEventListener(OPEN_STORE_SECTION_EVENT, onSection);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(sections).toEqual(["apps"]);
  });
});
