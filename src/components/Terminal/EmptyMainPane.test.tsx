import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Tab } from "../../lib/types";
import { accessibleName, getByRole } from "../../test/semanticRoles";
import { EmptyMainPane } from "./EmptyMainPane";

vi.mock("../../lib/useTabProvider", () => ({ useTabProvider: () => null }));

const tab = (id: string, title: string) => ({ id, title, tab_type: "Terminal", pty_id: null, cwd: "/repo" }) as Tab;

describe("EmptyMainPane", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("opens a new tab from its one button and places a listed tab in the pane", () => {
    const onOpenTab = vi.fn();
    const onPlaceTab = vi.fn();
    act(() =>
      root.render(
        <EmptyMainPane
          candidates={[
            { workspaceId: "ws", tabId: "a" },
            { workspaceId: "ws", tabId: "b" },
          ]}
          tabs={{ a: tab("a", "Build"), b: tab("b", "Reviewer") }}
          onOpenTab={onOpenTab}
          onPlaceTab={onPlaceTab}
        />,
      ),
    );

    const region = container.querySelector("section")!;
    expect(accessibleName(region)).toBe("No tab open");

    act(() => getByRole(container, "button", "Open a tab here").click());
    expect(onOpenTab).toHaveBeenCalledTimes(1);

    const list = container.querySelector("ul")!;
    expect(accessibleName(list)).toBe("In this workspace");
    expect(Array.from(list.querySelectorAll("li button")).map(accessibleName)).toEqual(["Show Build here", "Show Reviewer here"]);

    act(() => getByRole(list, "button", "Show Reviewer here").click());
    expect(onPlaceTab).toHaveBeenCalledWith("ws", "b");
  });

  it("shows only the button and the drop hint when no tab can be placed", () => {
    act(() =>
      root.render(
        <EmptyMainPane candidates={[{ workspaceId: "ws", tabId: "gone" }]} tabs={{}} onOpenTab={() => {}} onPlaceTab={() => {}} />,
      ),
    );
    expect(container.querySelector("ul")).toBeNull();
    expect(getByRole(container, "button", "Open a tab here")).toBeTruthy();
    expect(container.textContent).toContain("Or drag a tab or app here from the sidebar.");
  });
});
