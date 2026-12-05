import { useLayoutEffect, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { chatLayoutTokens } from "../../../src/components/Terminal/chatLayoutTokens";
import { DEFAULT_THEME, themeToCSS } from "../../../src/lib/themeCss";
import { PortalHostContext } from "../mocks/portalHost";
import { API } from "./fixtures";
import { mockHttp } from "../mocks/backend";
import githubLightToml from "../../../src-tauri/themes/github-light.toml?raw";

export type StageTheme = "dark" | "light";

// The shipped built-in "github-light" theme (the TOML the daemon parses), so light stages use the product's own colours.
export const LIGHT_THEME = {
  ...DEFAULT_THEME,
  ...Object.fromEntries(Array.from(githubLightToml.matchAll(/^(\w+)\s*=\s*"([^"]*)"/gm), ([, key, value]) => [key, value])),
  name: "github-light",
};

export function themeVars(theme: StageTheme): CSSProperties {
  return themeToCSS(theme === "light" ? LIGHT_THEME : DEFAULT_THEME) as CSSProperties;
}

export function pinnedSolo(solo: string): boolean {
  return new URLSearchParams(window.location.search).get("solo") === solo;
}

/**
 * One themed onboarding stage. `?solo=<solo>` pins it fullscreen over the gallery so a viewport capture shows
 * exactly the product stage; product portals (menus) land inside the pinned frame instead of the gallery card.
 */
export function OnboardingStage({ theme, solo, height = 640, children }: { theme: StageTheme; solo: string; height?: number; children: ReactNode }) {
  const pinned = pinnedSolo(solo);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  // Body-level popovers (menus) read the document's theme, so a pinned stage themes the whole document.
  useLayoutEffect(() => {
    if (!pinned) return;
    const root = document.documentElement;
    const vars = themeToCSS(theme === "light" ? LIGHT_THEME : DEFAULT_THEME);
    const previous = { theme: root.getAttribute("data-ct-theme"), style: root.getAttribute("style") };
    root.setAttribute("data-ct-theme", theme);
    for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value);
    root.style.colorScheme = theme;
    return () => {
      if (previous.theme === null) root.removeAttribute("data-ct-theme"); else root.setAttribute("data-ct-theme", previous.theme);
      if (previous.style === null) root.removeAttribute("style"); else root.setAttribute("style", previous.style);
    };
  }, [pinned, theme]);
  // While another state is pinned, the rest stay empty so their own popovers (body-level, z 1500) cannot land on the capture.
  if (!pinned && new URLSearchParams(window.location.search).has("solo")) return <div style={{ width: "100%", height }} aria-hidden="true" />;
  // Below the anchored-popover layer (z 1500) so a pinned stage's open menu still shows over it.
  const frame: CSSProperties = pinned ? { position: "fixed", inset: 0, zIndex: 1400 } : { position: "relative", width: "100%", height };
  const stage = <div data-ct-theme={theme} data-onboarding-solo={solo}
    style={{ ...themeVars(theme), ...frame, colorScheme: theme, background: "var(--ct-bg)", color: "var(--ct-fg)", fontFamily: "var(--ct-font-ui)", overflow: "hidden" }}>
    {host && <PortalHostContext.Provider value={host}>{children}</PortalHostContext.Provider>}
    <div ref={setHost} className="gallery-portal-host" />
  </div>;
  return pinned ? createPortal(stage, document.body) : stage;
}

/** The chat body as TabSessionChat lays it out: the transcript surface, an overlay slot for setup cards, then the bottom rows. */
export function ChatShell({ transcript, overlay, bottom }: { transcript?: ReactNode; overlay?: ReactNode; bottom?: ReactNode }) {
  return <div className="ct-chat-shell w-full h-full flex flex-col relative"
    style={{ ...chatLayoutTokens().variables, background: "var(--ct-bg, #0d1117)", color: "var(--ct-fg, #c9d1d9)" } as CSSProperties}>
    <div className="relative flex-1 min-h-0">
      <div className="ct-chat-surface absolute inset-0 overflow-y-auto overscroll-contain px-5 py-3 select-text outline-none" role="log" aria-label="Conversation">
        {transcript}
      </div>
      {overlay}
    </div>
    {bottom}
  </div>;
}

/** Answers a local-daemon HTTP route for the specimen that is on screen (overwrites, unlike mockLocalHttpDefault). */
export function answerDaemon(path: string, handler: Parameters<typeof mockHttp>[2]): void {
  mockHttp(`http://${API.host}:${API.port}`, path, handler);
  mockHttp(window.location.origin, path, handler);
}
