import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { invoke } from "../../lib/bridge";
import { mapCursorStyle, buildXtermTheme } from "../../components/Terminal/helpers";
import type { ThemeConfig, FontConfig, TerminalConfigSettings } from "../../lib/types";
import { shouldEnableXtermA11yMode } from "./xtermTestMode";
import { scheduleXtermInit } from "./xtermInitScheduler";
import { terminalXtermOptions } from "./terminalXtermOptions";
import { knownWindowsBuildNumber, readWindowsBuildNumber } from "./windowsBuildNumber";
import { findAddedWebglCanvas, observeXtermWebglViewport } from "./xtermWebglViewport";
import { createTerminalLinkProvider, openTerminalLink, resolveSafeTerminalLinkUrl } from "./terminalLinks";
import { DEV_BUILD } from "../../lib/devBuild";

// Playwright harness (`/?a11y=1`) can enable xterm screen-reader mode.
// Production ignores VITE_CODETERM_TEST to avoid accidental renderer disable.
const viteEnv = import.meta.env ?? {};
const E2E_TEST_MODE = shouldEnableXtermA11yMode({
  isViteDev: DEV_BUILD,
  viteCodeTermTest: viteEnv.VITE_CODETERM_TEST,
  locationSearch: typeof window !== "undefined" ? window.location.search : "",
  locationProtocol: typeof window !== "undefined" ? window.location.protocol : "",
  locationHostname: typeof window !== "undefined" ? window.location.hostname : "",
  locationPort: typeof window !== "undefined" ? window.location.port : "",
});

export interface UseXtermOptions {
  containerRef: React.RefObject<HTMLDivElement | null>;
  theme?: ThemeConfig;
  fontConfig?: FontConfig;
  terminalConfig?: TerminalConfigSettings;
  // Visible/focused tabs init ahead of backgrounded ones in the stagger queue.
  priority?: boolean;
  renderEnabled?: boolean;
  /** Defers constructing the Terminal (10k-line scrollback + addons) until first needed. */
  initEnabled?: boolean;
  viewerLocalGeometry?: boolean;
}

export interface UseXtermReturn {
  termRef: React.MutableRefObject<Terminal | null>;
  fitAddonRef: React.MutableRefObject<FitAddon | null>;
  searchAddonRef: React.MutableRefObject<SearchAddon | null>;
  hoveredLinkRef: React.MutableRefObject<string | null>;
  bellFlash: boolean;
  termReady: boolean;
}

export function useXterm({
  containerRef,
  theme,
  fontConfig,
  terminalConfig,
  priority = false,
  renderEnabled = true,
  initEnabled = true,
  viewerLocalGeometry = false,
}: UseXtermOptions): UseXtermReturn {
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const hoveredLinkRef = useRef<string | null>(null);
  const webglRef = useRef<WebglAddon | null>(null);
  const webglCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const webglViewportCleanupRef = useRef<(() => void) | null>(null);
  const disposingWebglRef = useRef(false);
  const initialized = useRef(false);
  const everEnabledRef = useRef(initEnabled);
  if (initEnabled) everEnabledRef.current = true;
  const everEnabled = everEnabledRef.current;
  const viewerLocalGeometryRef = useRef(viewerLocalGeometry);
  viewerLocalGeometryRef.current = viewerLocalGeometry;
  const renderEnabledRef = useRef(renderEnabled);
  renderEnabledRef.current = renderEnabled;
  const [winBuildNumber, setWinBuildNumber] = useState(knownWindowsBuildNumber);
  const latestConfigRef = useRef({ theme, fontConfig, terminalConfig, priority, winBuildNumber });
  latestConfigRef.current = { theme, fontConfig, terminalConfig, priority, winBuildNumber };

  const [bellFlash, setBellFlash] = useState(false);
  const [termReady, setTermReady] = useState(false);

  const releaseWebgl = useRef(() => {
    webglViewportCleanupRef.current?.();
    webglViewportCleanupRef.current = null;
    const webgl = webglRef.current;
    const canvas = webglCanvasRef.current;
    webglRef.current = null;
    webglCanvasRef.current = null;
    if (webgl) {
      disposingWebglRef.current = true;
      try {
        webgl.dispose();
      } finally {
        disposingWebglRef.current = false;
      }
    }
    if (canvas) {
      try {
        const gl = canvas.getContext("webgl2");
        if (gl && !gl.isContextLost?.()) {
          gl.getExtension("WEBGL_lose_context")?.loseContext();
        }
      } catch {
        // Context already lost or unavailable.
      }
      canvas.width = 0;
      canvas.height = 0;
    }
  });

  useEffect(() => {
    if (navigator.platform.startsWith("Win")) void readWindowsBuildNumber().then(setWinBuildNumber);
  }, []);

  // staggered one-per-frame so parallel tab mounts don't stack into one long task.
  useEffect(() => {
    if (!everEnabled) return;
    if (!containerRef.current) return;
    if (initialized.current) return;
    initialized.current = true;

    let created: Terminal | null = null;
    const cancel = scheduleXtermInit(() => {
      if (!containerRef.current) {
        initialized.current = false;
        return;
      }
      const {
        theme: currentTheme,
        fontConfig: currentFont,
        terminalConfig: currentTerminalConfig,
        winBuildNumber: currentWinBuild,
      } = latestConfigRef.current;

      const handleActivateLink = (_event: MouseEvent, uri: string) => {
        void openTerminalLink(uri, { isRemoteTab: viewerLocalGeometryRef.current });
      };
      const handleHoverLink = (_event: MouseEvent, uri: string) => {
        hoveredLinkRef.current = resolveSafeTerminalLinkUrl(uri);
      };
      const handleLeaveLink = (_event: MouseEvent, uri: string) => {
        const safe = resolveSafeTerminalLinkUrl(uri);
        if (!safe || hoveredLinkRef.current === safe) hoveredLinkRef.current = null;
      };

      const term = new Terminal({
        cursorBlink: renderEnabledRef.current ? (currentTerminalConfig?.cursor_blink ?? true) : false,
        cursorStyle: mapCursorStyle(currentTerminalConfig?.cursor_style),
        fontSize: currentFont?.size ?? 14,
        fontFamily: currentFont?.family ??
          "'JetBrains Mono', 'Cascadia Code', 'Fira Code', Consolas, monospace",
        scrollback: currentTerminalConfig?.scrollback ?? 10000,
        theme: buildXtermTheme(currentTheme),
        overviewRuler: { width: 4 },
        allowProposedApi: true,
        macOptionClickForcesSelection: true,
        linkHandler: {
          allowNonHttpProtocols: false,
          activate: handleActivateLink,
          hover: handleHoverLink,
          leave: handleLeaveLink,
        },
        // DOM accessibility mirror for Playwright/e2e (`/?a11y=1`).
        // It disables truecolor, so normal/dev sessions keep WebGL.
        screenReaderMode: E2E_TEST_MODE,
        ...terminalXtermOptions(viewerLocalGeometryRef.current, currentWinBuild),
      });
      // Renderer status queries must not become input on a shared PTY.
      term.parser.registerDcsHandler({ intermediates: "$", final: "q" }, () => true);
      term.parser.registerCsiHandler({ final: "n" }, params => params[0] === 5);

      const fitAddon = new FitAddon();
      term.loadAddon(fitAddon);
      term.registerLinkProvider(createTerminalLinkProvider(term, {
        onActivate: handleActivateLink,
        onHover: handleHoverLink,
        onLeave: handleLeaveLink,
      }));

      const searchAddon = new SearchAddon();
      term.loadAddon(searchAddon);
      searchAddonRef.current = searchAddon;

      const unicode11 = new Unicode11Addon();
      term.loadAddon(unicode11);
      term.unicode.activeVersion = "11";

      term.open(containerRef.current);
      term.textarea?.setAttribute("writingsuggestions", "false");
      if (DEV_BUILD) {
        (containerRef.current as HTMLDivElement & { __codetermTerminal?: Terminal }).__codetermTerminal = term;
      }

      if (E2E_TEST_MODE) {
        invoke("report_webgl_status", { state: "skipped_test_mode", detail: null }).catch(() => {});
      }

      // Copy-on-select is disabled to avoid overwriting the clipboard on highlight.
      // Use Ctrl+Shift+C / Cmd+C / context menu Copy instead.

      term.onBell(() => {
        setBellFlash(true);
        setTimeout(() => setBellFlash(false), 200);
      });

      fitAddon.fit();
      term.focus();
      created = term;
      termRef.current = term;
      fitAddonRef.current = fitAddon;
      setTermReady(true);
    }, { priority: latestConfigRef.current.priority });

    return () => {
      cancel();
      releaseWebgl.current();
      created?.dispose();
      if (containerRef.current && DEV_BUILD) {
        delete (containerRef.current as HTMLDivElement & { __codetermTerminal?: Terminal }).__codetermTerminal;
      }
      termRef.current = null;
      fitAddonRef.current = null;
      searchAddonRef.current = null;
      hoveredLinkRef.current = null;
      initialized.current = false;
      setTermReady(false);
    };
  }, [everEnabled]);

  useLayoutEffect(() => {
    const term = termRef.current;
    if (!term || !termReady || E2E_TEST_MODE) return;

    if (!renderEnabled) {
      releaseWebgl.current();
      return;
    }

    if (webglRef.current) return;

    try {
      const screen = containerRef.current?.querySelector(".xterm-screen") ?? null;
      const priorCanvases = new Set(screen ? screen.querySelectorAll("canvas") : []);
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => {
        if (disposingWebglRef.current || webglRef.current !== webgl) return;
        releaseWebgl.current();
        invoke("report_webgl_status", { state: "context_lost", detail: null }).catch(() => {});
      });
      term.loadAddon(webgl);
      webglRef.current = webgl;
      const webglCanvas = findAddedWebglCanvas(screen, priorCanvases);
      webglCanvasRef.current = webglCanvas;
      if (webglCanvas) {
        webglViewportCleanupRef.current?.();
        webglViewportCleanupRef.current = observeXtermWebglViewport(
          webglCanvas,
          () => { if (term.rows > 0) term.refresh(0, term.rows - 1); },
        );
      }
      if (term.rows > 0) term.refresh(0, term.rows - 1);
      invoke("report_webgl_status", { state: "loaded", detail: null }).catch(() => {});
    } catch (e) {
      const detail = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      console.warn("[useXterm] WebGL renderer unavailable, falling back to DOM:", e);
      invoke("report_webgl_status", { state: "failed", detail }).catch(() => {});
    }
  }, [renderEnabled, termReady]);

  useEffect(() => {
    const term = termRef.current;
    if (!term || !termReady) return;
    term.options.cursorBlink = renderEnabled ? (terminalConfig?.cursor_blink ?? true) : false;
  }, [renderEnabled, termReady, terminalConfig?.cursor_blink]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;

    term.options.theme = buildXtermTheme(theme);
    term.options.fontSize = fontConfig?.size ?? 14;
    term.options.fontFamily = fontConfig?.family ??
      "'JetBrains Mono', 'Cascadia Code', 'Fira Code', Consolas, monospace";
    term.options.cursorBlink = renderEnabledRef.current ? (terminalConfig?.cursor_blink ?? true) : false;
    term.options.cursorStyle = mapCursorStyle(terminalConfig?.cursor_style);
    term.options.scrollback = terminalConfig?.scrollback ?? 10000;
    const geometryOptions = terminalXtermOptions(viewerLocalGeometry, winBuildNumber);
    term.options.windowsPty = geometryOptions.windowsPty;
    term.options.reflowCursorLine = geometryOptions.reflowCursorLine;

    // Cell metrics change with the font; the resize owner refits and a follower
    // keeps the owner's geometry, so the shared refit path decides, not a bare fit.
    requestAnimationFrame(() => {
      window.dispatchEvent(new CustomEvent("codeterm-tab-resize", { detail: { force: true } }));
    });
  }, [theme, fontConfig, terminalConfig, viewerLocalGeometry, winBuildNumber]);

  return { termRef, fitAddonRef, searchAddonRef, hoveredLinkRef, bellFlash, termReady };
}
