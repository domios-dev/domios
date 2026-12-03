import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { blendColor, deriveColor } from "../../lib/colors";
import { contrastRatio, DEFAULT_THEME, themeToCSS } from "../../lib/themeCss";
import type { ThemeConfig } from "../../lib/types";
import {
  ASK_PRESSED_MIN_CONTRAST,
  ASK_PRESSED_TINT_ALPHA,
  askPressedForegroundToken,
  buildWorkspaceAppMoreMenuModel,
  resolveAskButtonChrome,
  resolveFrameHealthIndicator,
  resolveHeaderAgentPart,
  resolveOpenLinkAction,
} from "./workspaceAppChromeModel";

function loadTomlTheme(relativePath: string): ThemeConfig {
  const raw = readFileSync(relativePath, "utf8");
  const values = Object.fromEntries(
    [...raw.matchAll(/^(\w+) = "([^"]+)"/gm)].map((match) => [match[1], match[2]]),
  );
  return { ...DEFAULT_THEME, ...values } as ThemeConfig;
}

describe("workspaceAppChromeModel", () => {
  describe("resolveHeaderAgentPart (title second part)", () => {
    it("shows the connected agent in full, floating, and detached modes", () => {
      expect(resolveHeaderAgentPart({ controllerLabel: "Lumiere", mode: "full" })).toEqual({
        kind: "agent",
        label: "Lumiere",
      });
      expect(resolveHeaderAgentPart({ controllerLabel: "  Lumiere  ", mode: "floating" })).toEqual({
        kind: "agent",
        label: "Lumiere",
      });
      expect(resolveHeaderAgentPart({ controllerLabel: "Dante", mode: "detached" })).toEqual({
        kind: "agent",
        label: "Dante",
      });
    });

    it("returns nothing when unbound (never workspace or project) or when docked", () => {
      expect(resolveHeaderAgentPart({ controllerLabel: null, mode: "full" })).toEqual({ kind: "none" });
      expect(resolveHeaderAgentPart({ controllerLabel: undefined, mode: "detached" })).toEqual({ kind: "none" });
      expect(resolveHeaderAgentPart({ controllerLabel: "   ", mode: "floating" })).toEqual({ kind: "none" });
      expect(resolveHeaderAgentPart({ controllerLabel: "Lumiere", mode: "docked" })).toEqual({ kind: "none" });
    });
  });

  describe("resolveAskButtonChrome", () => {
    it("labels Ask in full and detached modes and uses icon-only in docked and floating modes", () => {
      expect(resolveAskButtonChrome("full")).toEqual({ compact: false, showLabel: true, label: "Ask" });
      expect(resolveAskButtonChrome("detached")).toEqual({ compact: false, showLabel: true, label: "Ask" });
      expect(resolveAskButtonChrome("docked")).toEqual({ compact: true, showLabel: false, label: "Ask" });
      expect(resolveAskButtonChrome("floating")).toEqual({ compact: true, showLabel: false, label: "Ask" });
    });
  });

  describe("askPressedForegroundToken (pressed Ask contrast)", () => {
    it("picks --ct-accent when >= 3:1 over 16% tinted surface and falls back to --ct-fg under 3:1, including Emerald palettes", () => {
      const darkEmeraldSurface = deriveColor("#0f1a16", 10);
      expect(askPressedForegroundToken(darkEmeraldSurface, "#62c3a2")).toBe("var(--ct-accent)");

      const deepDarkEmeraldSurface = deriveColor("#0f1a16", 10);
      expect(askPressedForegroundToken(deepDarkEmeraldSurface, "#047857")).toBe("var(--ct-fg)");

      const lightEmeraldSurface = deriveColor("#f6f8fa", 10);
      expect(askPressedForegroundToken(lightEmeraldSurface, "#10b981")).toBe("var(--ct-fg)");
      expect(askPressedForegroundToken(lightEmeraldSurface, "#34d399")).toBe("var(--ct-fg)");
      expect(askPressedForegroundToken(lightEmeraldSurface, "#047857")).toBe("var(--ct-accent)");
    });

    it("produces >= 3:1 pressed foreground contrast across all builtin and appearance themes", () => {
      const themePaths = [
        "src-tauri/themes/github-dark.toml",
        "src-tauri/themes/github-light.toml",
        "src-tauri/themes/dracula.toml",
        "src-tauri/themes/catppuccin-mocha.toml",
        "src-tauri/themes/one-dark.toml",
        "src-tauri/themes/nord.toml",
        "src-tauri/themes/pip-boy.toml",
        "src-tauri/themes/solarized-light.toml",
        "src-tauri/themes/appearance/forest-night.toml",
        "src-tauri/themes/appearance/deep-ocean.toml",
        "src-tauri/themes/appearance/nordic-fog.toml",
        "src-tauri/themes/appearance/paper-ink.toml",
        "src-tauri/themes/appearance/sunrise.toml",
        "src-tauri/themes/appearance/warm-retro.toml",
      ];

      for (const path of themePaths) {
        const theme = loadTomlTheme(path);
        const vars = themeToCSS(theme);
        const surface = vars["--ct-surface"];
        const accent = vars["--ct-accent"];
        const pressedBg = blendColor(surface, accent, ASK_PRESSED_TINT_ALPHA);
        const accentRatio = contrastRatio(accent, pressedBg);
        const token = vars["--ct-ask-pressed-fg"];
        expect(token, `${theme.name} token`).toBe(
          accentRatio >= ASK_PRESSED_MIN_CONTRAST ? "var(--ct-accent)" : "var(--ct-fg)",
        );
        const resolvedInk = token === "var(--ct-accent)" ? accent : theme.foreground;
        expect(contrastRatio(resolvedInk, pressedBg), `${theme.name} pressed contrast`).toBeGreaterThanOrEqual(
          ASK_PRESSED_MIN_CONTRAST,
        );
      }
    });
  });

  describe("buildWorkspaceAppMoreMenuModel (two groups, no headings)", () => {
    it("keeps only placements not on the bar in windowGroup per mode", () => {
      expect(
        buildWorkspaceAppMoreMenuModel({
          mode: "full",
          showPopOut: true,
          isBound: false,
          isSaved: true,
          canDisconnect: true,
          openHandlesCount: 0,
        }).windowGroup.map((item) => item.label),
      ).toEqual(["Float"]);

      expect(
        buildWorkspaceAppMoreMenuModel({
          mode: "full",
          showPopOut: false,
          isBound: false,
          isSaved: true,
          canDisconnect: true,
          openHandlesCount: 0,
        }).windowGroup,
      ).toEqual([]);

      const dockedMenu = buildWorkspaceAppMoreMenuModel({
        mode: "docked",
        showPopOut: true,
        isBound: false,
        isSaved: true,
        canDisconnect: true,
        openHandlesCount: 0,
      });
      expect(dockedMenu.windowGroup.map((item) => item.label)).toEqual([
        "Move to",
        "Float",
        "Open as tab",
        "Pop out",
        "Close panel",
      ]);
      expect(dockedMenu.windowGroup.find((item) => item.id === "close")).toEqual({
        id: "close",
        label: "Close panel",
        title: "Close panel",
      });

      expect(
        buildWorkspaceAppMoreMenuModel({
          mode: "floating",
          showPopOut: true,
          isBound: false,
          isSaved: true,
          canDisconnect: true,
          openHandlesCount: 0,
        }).windowGroup.map((item) => item.label),
      ).toEqual(["Pop out", "Close"]);

      expect(
        buildWorkspaceAppMoreMenuModel({
          mode: "detached",
          showPopOut: false,
          isBound: false,
          isSaved: true,
          canDisconnect: true,
          openHandlesCount: 0,
        }).windowGroup.map((item) => item.label),
      ).toEqual(["Dock right in Domios"]);
    });

    it("orders the App group cleanly with Connect/Change agent, conditional Save, Developer -> Open handles, and Stop app", () => {
      const unboundUnsaved = buildWorkspaceAppMoreMenuModel({
        mode: "full",
        showPopOut: true,
        isBound: false,
        isSaved: false,
        canDisconnect: true,
        openHandlesCount: 2,
      });
      expect(unboundUnsaved.appGroup.map((item) => item.label)).toEqual([
        "Connect to an agent",
        "Reload app",
        "Copy link",
        "Save to workspace",
        "Developer",
        "Stop app",
      ]);
      const devUnbound = unboundUnsaved.appGroup.find((item) => item.id === "developer");
      expect(devUnbound?.id === "developer" ? devUnbound.items : []).toEqual([
        { id: "open-handles", label: "Open handles", count: 2 },
      ]);

      const boundSaved = buildWorkspaceAppMoreMenuModel({
        mode: "full",
        showPopOut: true,
        isBound: true,
        isSaved: true,
        canDisconnect: true,
        openHandlesCount: 0,
      });
      expect(boundSaved.appGroup.map((item) => item.label)).toEqual([
        "Change agent",
        "Reload app",
        "Copy link",
        "Developer",
        "Stop app",
      ]);
      const agentItem = boundSaved.appGroup[0];
      expect(agentItem).toEqual({
        id: "agent",
        label: "Change agent",
        submenuLabel: "Connected agent",
        canDisconnect: true,
      });
    });
  });

  describe("resolveFrameHealthIndicator", () => {
    it("returns null for healthy frames and uses the line/action/Details model for stale reload and backend failures", () => {
      expect(
        resolveFrameHealthIndicator({
          appTitle: "Video Studio",
          failedReload: null,
          backendRuntime: { status: "running" },
        }),
      ).toBeNull();

      expect(
        resolveFrameHealthIndicator({
          appTitle: "Video Studio",
          failedReload: { detail: "Timed out after 8s" },
          backendRuntime: null,
        }),
      ).toMatchObject({
        kind: "stale",
        triggerLabel: "Not updated",
        detail: "Timed out after 8s",
      });

      expect(
        resolveFrameHealthIndicator({
          appTitle: "Audio Studio",
          failedReload: null,
          backendRuntime: { status: "exited", exit_code: 137 },
        }),
      ).toMatchObject({
        kind: "backend",
        triggerLabel: "Backend stopped",
        detail: "Backend exited (code 137)",
      });
    });
  });

  describe("resolveOpenLinkAction", () => {
    it("focuses existing instances in their current mode and uses remembered placement only for new instances", () => {
      expect(resolveOpenLinkAction({ currentMode: "detached", isDockHidden: false, rememberedMode: "full" })).toEqual({
        kind: "focus-detached",
      });
      expect(resolveOpenLinkAction({ currentMode: "docked", isDockHidden: false, rememberedMode: "full" })).toEqual({
        kind: "focus-docked",
        unhide: false,
      });
      expect(resolveOpenLinkAction({ currentMode: "docked", isDockHidden: true, rememberedMode: "full" })).toEqual({
        kind: "focus-docked",
        unhide: true,
      });
      expect(resolveOpenLinkAction({ currentMode: "floating", isDockHidden: false, rememberedMode: "docked" })).toEqual({
        kind: "focus-floating",
      });
      expect(resolveOpenLinkAction({ currentMode: "full", isDockHidden: false, rememberedMode: "docked" })).toEqual({
        kind: "open-full",
      });
      expect(resolveOpenLinkAction({ currentMode: undefined, isDockHidden: false, rememberedMode: "docked" })).toEqual({
        kind: "dock-right",
      });
      expect(resolveOpenLinkAction({ currentMode: undefined, isDockHidden: false, rememberedMode: "floating" })).toEqual({
        kind: "open-floating",
      });
      expect(resolveOpenLinkAction({ currentMode: undefined, isDockHidden: false, rememberedMode: null })).toEqual({
        kind: "open-full",
      });
    });
  });
});
