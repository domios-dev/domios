import { describe, expect, it, vi } from "vitest";
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { ComposerMentionPicker } from "./ComposerMentionPicker";
import { composerActions, DICTATION_ACTION, SCREENSHOT_ACTION } from "../../lib/mentionSources/actions";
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
    const mentions = composerActions("", {
      mac: false,
      bindings: { dictation: "Ctrl+Shift+Space", screenshot: "Ctrl+PrintScreen" },
    });

    try {
      await act(async () => {
        root.render(
          <div ref={triggerRef}>
            <ComposerMentionPicker
              active
              mentions={mentions}
              highlighted={0}
              onHighlight={() => {}}
              onPick={onPick}
              onClose={() => {}}
              triggerRef={triggerRef}
            />
          </div>,
        );
      });

      const options = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
      expect(options.map((el) => el.getAttribute("aria-label"))).toEqual(["Dictation", "Screenshot"]);

      const capsPerRow = options.map((el) =>
        Array.from(el.querySelectorAll("kbd")).map((kbd) => kbd.textContent),
      );
      expect(capsPerRow).toEqual([
        ["Ctrl", "Shift", "Space"],
        ["Ctrl", "PrtSc"],
      ]);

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
});
