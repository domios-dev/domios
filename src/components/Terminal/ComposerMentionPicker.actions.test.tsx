import { describe, expect, it, vi } from "vitest";
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { ComposerMentionPicker } from "./ComposerMentionPicker";
import { useComposerActionEvents } from "./useComposerActionEvents";
import { composerActions, DICTATION_ACTION, SCREENSHOT_ACTION } from "../../lib/mentionSources/actions";
import {
  deliverScreenshotToComposer,
  DICTATION_TOGGLE_EVENT,
  type DictationToggleDetail,
} from "../../lib/screenshot/screenshotCapability";
import { KeybindGroup } from "../Settings/KeybindGroup";
import { REMOVABLE_APP_SHORTCUTS } from "../../lib/appShortcuts";
import { defaultConfig } from "../../hooks/useConfig";

describe("ComposerMentionPicker action rows and KeybindGroup", () => {
  it("renders Screenshot below Dictation with live shortcut key caps on the right", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const triggerRef = createRef<HTMLDivElement>();
    const onPick = vi.fn();
    const onHighlight = vi.fn();
    const mentions = composerActions("", {
      mac: false,
      bindings: { dictation: "Ctrl+Shift+Space", screenshot: "Alt+4" },
    });

    try {
      await act(async () => {
        root.render(
          <div ref={triggerRef}>
            <ComposerMentionPicker
              active
              mentions={mentions}
              highlighted={0}
              onHighlight={onHighlight}
              onPick={onPick}
              onClose={() => {}}
              triggerRef={triggerRef}
            />
          </div>,
        );
      });

      const listbox = document.querySelector<HTMLElement>('[role="listbox"]')!;
      expect(listbox.scrollTop).toBe(0);
      expect(listbox.textContent).toContain("Actions");

      const options = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
      expect(options.map((el) => el.getAttribute("aria-label"))).toEqual(["Dictation", "Screenshot"]);
      expect(options.filter((el) => el.getAttribute("aria-selected") === "true")).toHaveLength(1);

      const capsPerRow = options.map((el) =>
        Array.from(el.querySelectorAll("kbd")).map((kbd) => kbd.textContent),
      );
      expect(capsPerRow).toEqual([
        ["Ctrl", "Shift", "Space"],
        ["Alt", "4"],
      ]);

      // Moving the mouse onto row 1 requests highlight 1 without leaving two rows selected.
      await act(async () => {
        options[1].dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      });
      expect(onHighlight).toHaveBeenCalledWith(1);

      await act(async () => {
        options[1].click();
      });
      expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: SCREENSHOT_ACTION }));
      expect(mentions[0].id).toBe(DICTATION_ACTION);

      // When the global screenshot hotkey is taken by another app, the menu row stays blank on the right.
      const conflicted = composerActions("", { mac: false, screenshotHotkeyInactive: true });
      await act(async () => {
        root.render(
          <div ref={triggerRef}>
            <ComposerMentionPicker
              active
              mentions={conflicted}
              highlighted={0}
              onHighlight={() => {}}
              onPick={onPick}
              onClose={() => {}}
              triggerRef={triggerRef}
            />
          </div>,
        );
      });
      const conflictOptions = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
      expect(Array.from(conflictOptions[1].querySelectorAll("kbd"))).toHaveLength(0);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("lets removable shortcuts be cleared and shows a one-sentence conflict notice", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const updates: Array<ReturnType<typeof defaultConfig>> = [];
    const base = defaultConfig();

    try {
      await act(async () => {
        root.render(
          <KeybindGroup
            title="Actions"
            bindings={[
              ["dictation", "Dictation"],
              ["screenshot", "Screenshot (Global)"],
            ]}
            config={base}
            onUpdate={(next) => updates.push(next)}
            removable={REMOVABLE_APP_SHORTCUTS}
            notices={{
              screenshot: { tone: "warning", message: "That shortcut is already used by another app." },
            }}
          />,
        );
      });

      const notice = host.querySelector('[data-testid="settings-keybinding-notice"]');
      expect(notice?.textContent).toBe("That shortcut is already used by another app.");

      const clearBtn = host.querySelector<HTMLButtonElement>('[data-testid="settings-keybinding-clear"][data-keybinding-key="screenshot"]');
      expect(clearBtn).not.toBeNull();
      await act(async () => {
        clearBtn!.click();
      });
      expect(updates).toHaveLength(1);
      expect(updates[0].keybindings.screenshot).toBe("");

      await act(async () => {
        root.render(
          <KeybindGroup
            title="Actions"
            bindings={[["screenshot", "Screenshot (Global)"]]}
            config={updates[0]}
            onUpdate={() => {}}
            removable={REMOVABLE_APP_SHORTCUTS}
          />,
        );
      });
      const display = host.querySelector('[data-testid="settings-keybinding-display"][data-keybinding-key="screenshot"]');
      expect(display?.textContent).toBe("Not set");
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("reports dictation chord handling truthfully and queues screenshots received while liveLocked", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const started = vi.fn();
    const attached: string[] = [];
    const refocused = vi.fn();

    function Harness({ liveLocked }: { liveLocked: boolean }) {
      useComposerActionEvents({
        tabId: "tab-1",
        isActive: true,
        replacement: false,
        liveLocked,
        dictationActive: () => false,
        startDictation: () => started(),
        stopDictation: () => {},
        dictationUnavailable: null,
        flagError: () => {},
        onAttachBlob: () => {},
        onAttachPath: (path) => { attached.push(path); },
        onRefocus: () => refocused(),
      });
      return null;
    }

    try {
      // Unhandled when locked; screenshot arriving while locked is held, not lost.
      await act(async () => { root.render(<Harness liveLocked />); });
      const lockedDetail: DictationToggleDetail = { tabId: "tab-1", handled: false };
      window.dispatchEvent(new CustomEvent(DICTATION_TOGGLE_EVENT, { detail: lockedDetail }));
      expect(lockedDetail.handled).toBe(false);
      expect(started).not.toHaveBeenCalled();

      deliverScreenshotToComposer({ tabId: "tab-1", path: "/tmp/codeterm-chat/held.png" });
      expect(attached).toEqual([]);

      // Unlocking flushes the queued screenshot and lets the dictation chord report handled.
      await act(async () => { root.render(<Harness liveLocked={false} />); });
      expect(attached).toEqual(["/tmp/codeterm-chat/held.png"]);

      const freeDetail: DictationToggleDetail = { tabId: "tab-1", handled: false };
      window.dispatchEvent(new CustomEvent(DICTATION_TOGGLE_EVENT, { detail: freeDetail }));
      expect(freeDetail.handled).toBe(true);
      expect(started).toHaveBeenCalledTimes(1);

      // A screenshot targeting an unmounted/other-workspace tab is buffered and delivered on mount.
      deliverScreenshotToComposer({ tabId: "tab-unmounted", path: "/tmp/codeterm-chat/unmounted.png" });
      const unmountedAttached: string[] = [];
      function LateMountHarness() {
        useComposerActionEvents({
          tabId: "tab-unmounted",
          isActive: true,
          replacement: false,
          liveLocked: false,
          dictationActive: () => false,
          startDictation: () => {},
          stopDictation: () => {},
          dictationUnavailable: null,
          flagError: () => {},
          onAttachBlob: () => {},
          onAttachPath: (path) => { unmountedAttached.push(path); },
          onRefocus: () => {},
        });
        return null;
      }
      await act(async () => { root.render(<LateMountHarness />); });
      expect(unmountedAttached).toEqual(["/tmp/codeterm-chat/unmounted.png"]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
