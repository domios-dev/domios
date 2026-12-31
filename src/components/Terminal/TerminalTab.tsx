import { Loader } from "../shared/Loader";
import { BusyState } from "../shared/BusyState";
import { t } from "../../i18n";
import { DeferredPresence } from "../shared/DeferredPresence";
import { isInputBlockedTab } from "../../lib/tabInputPolicy";
import { LockedOverlay } from "../billing/LockBadge";
import { openLockedPlans } from "../billing/freeLimitGate";
import { useTabLock } from "../billing/useTabLock";
import { attachFrontendTerminalViewport } from "../../lib/frontendUpdate/terminal";
import { useTabActivity } from "../../lib/useTabActivity";
import { hasExitedChatRecipient } from "../../lib/tabActivity";
import type { RestoreStageView } from "../../lib/restoreStageView";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { SquareTerminal, X } from "lucide-react";
import { invoke } from "../../lib/bridge";
import { listen } from "../../lib/bridge";
import { useMultiplexer, useMuxSelector } from "../../store/multiplexer/hooks";
import { tabFieldsEqual, selectTab, selectActiveWorkspaceId } from "../../store/multiplexer/selectors";
import {
  useXterm,
  useTerminalResize,
  useTerminalActivationResize,
  useShellIntegration,
  useTabCompletion,
  usePtyConnection,
  useTerminalInput,
  useAgentDetection,
  useTauriFileDrop,
  useTouchScroll,
} from "../../hooks/terminal";
import { quotePathForPaste } from "../../lib/clipboardPaste";
import { writeViewerClipboardText } from "../../lib/clipboardWrite";
import { openTerminalLink } from "../../hooks/terminal/terminalLinks";
import { registerTabClipboard } from "../../lib/tabClipboardRegistry";
import { useTouchOptimizedUi } from "../../hooks/useTouchOptimizedUi";
import {
  listenClientTabUiMode,
  publishCurrentTabUiMode,
  resolveInitialTabUiMode,
  setClientTabUiMode,
} from "../../lib/clientTabUiMode";
import { ContextMenu, type ContextMenuAction } from "./ContextMenu";
import { TerminalKeyBar } from "./TerminalKeyBar";
import { CompletionPopup } from "./CompletionPopup";
import { SearchBar } from "./SearchBar";
import { TabSessionChat } from "./TabSessionChat";
import { useManagedTerminal } from "./useManagedTerminal";
import { ManagedTabBar } from "./ManagedTabBar";
import { managedTabPresentation } from "../../lib/managedTab";
import { emitTabUiMode, isTabUiModeEvent, type TabUiMode } from "../../lib/chatUiMode";
import { useAgentDescriptor } from "../../lib/useAgentDescriptor";
import { PtyPromptStrip } from "./PtyPromptStrip";
import { usePtyStartupPromptController } from "./usePtyStartupPrompt";
import { recordPtyPromptManualViewSwitch } from "../../lib/ptyStartupPromptStore";
import { useProviderSwitchDialog } from "../Sidebar/ProviderSwitchDialog";
import { useTabUnloadPin } from "../../hooks/terminal/tabUnloadPins";
import type { ApiConfig, TabStatus, ThemeConfig, FontConfig, TerminalConfigSettings } from "../../lib/types";
import { getResizeClientId } from "../../lib/resizeOwner";
import { relayTarget } from "../../lib/webApi";
import { shouldShowDropOverlay } from "./dropOverlay";
import { terminalOwnsLivePty, terminalRenderEnabled } from "./terminalOwnership";
import { terminalViewerLocalGeometry } from "./terminalViewerGeometry";
import { TabBootOverlay, tabBootOverlayView } from "./bootOverlay";
import { useStartNewSession } from "./useStartNewSession";
import { TerminalViewControls } from "./TerminalViewControls";
import { shouldOfferScrollToBottom } from "../../hooks/terminal/terminalFollowState";
import { useInputWriteFailure } from "../../hooks/terminal/useInputWriteFailure";
import { InputWriteFailureLine } from "./InputWriteFailureLine";
import { TerminalStartFailure } from "./TerminalStartFailure";
import { openNewSessionPicker } from "../../lib/newSessionChoice";
import { terminalContentTopInset, terminalFrameVisible, terminalLayoutRequired } from "../../lib/terminalFrameGate";

interface TerminalTabProps {
  wakingTranscript?: boolean;
  frozenRestore?: RestoreStageView;
  tabId: string;
  ptyId?: string | null;
  isFocused?: boolean;
  isVisible?: boolean;
  hasSplits?: boolean;
  onFocus?: (tabId: string) => void;
  onPtySpawned?: (tabId: string, ptyId: string) => void;
  theme: ThemeConfig;
  fontConfig?: FontConfig;
  terminalConfig?: TerminalConfigSettings;
  uiFontScale?: number;
  api?: ApiConfig;
}

export const TerminalTab = memo(function TerminalTab({
  tabId,
  ptyId,
  wakingTranscript = false,
  frozenRestore,
  isFocused = false,
  isVisible = true,
  hasSplits = false,
  onFocus,
  onPtySpawned,
  theme,
  fontConfig,
  terminalConfig,
  uiFontScale,
  api,
}: TerminalTabProps) {
  const tabRootRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const fallbackShellRef = useRef<HTMLDivElement>(null);
  const fallbackCloseRef = useRef<HTMLButtonElement>(null);
  const fallbackOpenerRef = useRef<HTMLElement | null>(null);
  const connectedPtyRef = useRef<string | null>(null);

  const { updateTabStatus } = useMultiplexer();
  const activeWorkspaceId = useMuxSelector(selectActiveWorkspaceId);
  const workspaceSelector = useCallback((s: Parameters<typeof selectTab>[0]) => s.workspaces.find((workspace) => workspace.tabs.includes(tabId)), [tabId]);
  const tabWorkspace = useMuxSelector(workspaceSelector);
  const tabSelector = useCallback((s: Parameters<typeof selectTab>[0]) => selectTab(s, tabId), [tabId]);
  const tab = useMuxSelector(tabSelector, tabFieldsEqual, { tabId });
  const lock = useTabLock(tab);
  const readOnly = isInputBlockedTab(tab, lock);
  const viewerLocalGeometry = terminalViewerLocalGeometry(tab, relayTarget()?.id ?? null);
  const agentActivity = useTabActivity(tabId);
  const managedView = managedTabPresentation(tab?.managed);
  const inputFailure = useInputWriteFailure(tabId, ptyId ?? tab?.pty_id ?? null);
  const inputFailureLine = inputFailure.visible
    ? <InputWriteFailureLine onDismiss={inputFailure.dismiss} />
    : null;
  const agentType = tab?.agent_type;
  // tabs and binds the session when the mux reports its id.
  const agentDescriptor = useAgentDescriptor(agentType);
  const chatCapable =
    tab?.backing?.kind === "chat_backend"
      ? true
      : !agentType
        ? hasExitedChatRecipient(tab)
        : agentDescriptor
          ? agentDescriptor.supports_chat_ui === true
          : true;
  const [userModeOverride, setUserModeOverride] = useState<TabUiMode | null>(null);
  const computeMode = useCallback((): TabUiMode => {
    if (userModeOverride) {
      return userModeOverride === "chat" && chatCapable ? "chat" : "terminal";
    }
    return resolveInitialTabUiMode(tabId, {
      chatCapable,
    });
  }, [tabId, chatCapable, userModeOverride]);
  const [preferredUiMode, setUiMode] = useState<TabUiMode>(computeMode);
  const uiMode = wakingTranscript && userModeOverride === null ? "chat" : preferredUiMode;
  const ptyAutoSwitchedRef = useRef(false);
  const handlePtyAutoSwitchView = useCallback((next: TabUiMode) => {
    ptyAutoSwitchedRef.current = true;
    setTerminalFallbackOpen(false);
    setUiMode(next === "chat" && !chatCapable ? "terminal" : next);
  }, [chatCapable]);
  const ptyPrompt = usePtyStartupPromptController({
    tabId,
    tab,
    descriptor: agentDescriptor,
    currentView: uiMode,
    onAutoSwitchView: handlePtyAutoSwitchView,
  });
  const { openProviderSwitch, providerSwitchDialog } = useProviderSwitchDialog(tab ?? null);
  useTabUnloadPin(tabId, "dialog", Boolean(providerSwitchDialog));
  const chatActivated = useRef(false);
  if (uiMode === "chat") chatActivated.current = true;
  const [keptFailureKey, setKeptFailureKey] = useState<string | null>(null);
  const [terminalFallbackOpen, setTerminalFallbackOpen] = useState(false);
  const providerQuestionPending = tab?.pending_prompt_kind === "provider" && Boolean(tab.pending_prompt);
  const questionInOverlay = terminalFallbackOpen && providerQuestionPending;
  const [framePtyId, setFramePtyId] = useState<string | null>(null);
  const frameReady = framePtyId !== null && framePtyId === (ptyId ?? connectedPtyRef.current);
  const [terminalIoReady, setTerminalIoReady] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; linkUrl: string | null } | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const isChatBackend = tab?.backing?.kind === "chat_backend";
  const terminalVisible = !isChatBackend && (uiMode === "terminal" || terminalFallbackOpen);
  const ownsLivePty = terminalOwnsLivePty({
    frozen: tab?.frozen,
    chatBackend: isChatBackend,
    terminalVisible,
    tabVisible: isVisible,
    ptyId,
  });
  const renderTerminal = terminalRenderEnabled({
    chatBackend: isChatBackend,
    terminalVisible,
    tabVisible: isVisible,
  });
  const { termRef, fitAddonRef, searchAddonRef, hoveredLinkRef, bellFlash, termReady } = useXterm({
    containerRef, theme, fontConfig, terminalConfig,
    priority: isVisible || isFocused,
    renderEnabled: renderTerminal,
    initEnabled: terminalVisible,
    viewerLocalGeometry,
  });
  const stopManagedGeneration = useManagedTerminal(termRef, connectedPtyRef, termReady, managedView.locked, tabId);
  const resizeClientId = useMemo(() => getResizeClientId(), []);
  const {
    setResizeOwner,
    loseResizeOwnership,
    hasResizeOwnership,
    refitAndCommitResize,
  } = useTerminalResize({
    containerRef,
    termRef,
    fitAddonRef,
    connectedPtyRef,
    tabId,
    ptyId,
    termReady,
    isFocused: isFocused && !questionInOverlay,
    resizeEnabled: terminalVisible && isVisible,
    resizeClientId,
    isRemote: viewerLocalGeometry,
  });

  const shell = useShellIntegration({
    termRef, connectedPtyRef, tabId, ptyId, termReady,
  });

  const completion = useTabCompletion({
    tabId, termRef, containerRef, connectedPtyRef,
  });

  const { writePty, readinessFailed, retryConnection } = usePtyConnection({
    termRef, connectedPtyRef, tabId, ptyId, termReady,
    onPtySpawned,
    onShellReady: shell.markReady,
    onOutputChunk: (text) => {
      shell.feedOutput(text);
      completion.feedOutput(text);
    },
    ioEnabled: ownsLivePty,
    renderEnabled: renderTerminal,
    onFrameReady: setFramePtyId,
    onConnectionStateChange: setTerminalIoReady,
  });

  useEffect(() => {
    const term = termRef.current;
    if (!term || !termReady || !terminalIoReady) return;
    return attachFrontendTerminalViewport(term, tabId);
  }, [termRef, termReady, terminalIoReady, tabId]);

  const activateTerminal = useTerminalActivationResize({
    active: isVisible && terminalVisible,
    viewerLocalGeometry,
    isFocused: isFocused && !questionInOverlay,
    termReady: termReady && terminalIoReady,
    tabId,
    ptyId,
    resizeClientId,
    containerRef,
    termRef,
    fitAddonRef,
    connectedPtyRef,
    setResizeOwner,
    loseResizeOwnership,
    hasResizeOwnership,
    refitAndCommitResize,
  });

  useAgentDetection({ termRef, tabId, termReady });

  useTouchScroll({ containerRef, termRef, termReady });

  const touchUi = useTouchOptimizedUi();
  const showTerminalKeyBar = touchUi && uiMode === "terminal" && termReady && !managedView.locked && !readOnly;
  const [canScrollToBottom, setCanScrollToBottom] = useState(false);
  useEffect(() => {
    const term = termRef.current;
    if (!term || !termReady) return;
    const sync = () => setCanScrollToBottom(shouldOfferScrollToBottom(term));
    sync();
    const scrolled = term.onScroll(sync);
    const written = term.onWriteParsed?.(sync);
    return () => {
      scrolled.dispose();
      written?.dispose();
    };
  }, [termReady]);
  // Reuse the force-fit path the mode switch already drives, so a manual fit and an
  // automatic one cannot drift into two behaviours.
  const handleFitTerminal = useCallback(() => {
    window.dispatchEvent(new CustomEvent("codeterm-tab-resize", { detail: { tabId, force: true } }));
    termRef.current?.focus();
  }, [tabId]);
  const handleScrollTerminalToBottom = useCallback(() => {
    termRef.current?.scrollToBottom();
    setCanScrollToBottom(false);
    termRef.current?.focus();
  }, []);
  const fallbackChat = uiMode === "chat" && terminalFallbackOpen;
  const mobileSheet = fallbackChat && touchUi;
  // Clears the git/usage bubbles (top: safe-top + 6px) so the sheet header never overlaps them.
  const SHEET_TOP = "calc(var(--ct-safe-top, 0px) + 2.5rem)";
  const SHEET_HEADER = "2.5rem";
  const SHEET_FOOTER = "3.75rem";
  // reads as a floating overlay above the chat, not an edge-to-edge takeover.
  const FB_TOP = "calc(var(--ct-safe-top, 0px) + 2.75rem)";
  const FB_SIDE = 16;
  const FB_HEADER = "2.5rem";
  const FB_SHADOW = "0 24px 64px rgba(0,0,0,0.5)";

  useEffect(() => {
    if (ptyAutoSwitchedRef.current && userModeOverride === null) {
      if (!chatCapable) setUiMode("terminal");
      return;
    }
    const desired = computeMode();
    setUiMode((mode) => (mode === desired ? mode : desired));
  }, [computeMode, chatCapable, userModeOverride]);

  useEffect(() => listenClientTabUiMode(tabId, (mode) => {
    recordPtyPromptManualViewSwitch(tabId, mode);
    setUserModeOverride(mode);
    setUiMode(mode === "chat" && !chatCapable ? "terminal" : mode);
  }), [tabId, chatCapable]);

  // Remote-control: an explicit REST /chat-view call (bridge, agents, tests)
  // broadcasts `tab-chat-view`; apply it as if the user toggled locally.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void listen<{ tab_id: string; enabled: boolean }>("tab-chat-view", (event) => {
      if (event.payload.tab_id !== tabId) return;
      const requested = event.payload.enabled ? "chat" : "terminal";
      recordPtyPromptManualViewSwitch(tabId, requested);
      setClientTabUiMode(tabId, requested);
    }).then((un) => {
      if (disposed) un();
      else unlisten = un;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [tabId]);

  useEffect(() => {
    publishCurrentTabUiMode(tabId, uiMode);
  }, [tabId, uiMode]);

  useEffect(() => {
    const handler = (event: Event) => {
      if (!isTabUiModeEvent(event)) return;
      if (event.detail.tabId !== tabId) return;
      setTerminalFallbackOpen(false);
      const requested = event.detail.mode;
      recordPtyPromptManualViewSwitch(tabId, requested);
      setUserModeOverride(requested);
      setClientTabUiMode(tabId, requested);
      if (requested === "chat" && !chatCapable) {
        setUiMode("terminal");
        return;
      }
      setUiMode(requested);
    };
    window.addEventListener("codeterm-tab-ui-mode", handler);
    return () => window.removeEventListener("codeterm-tab-ui-mode", handler);
  }, [tabId, chatCapable]);

  // Tauri file-drop uses the same `term.paste` path as keyboard paste.
  // Bracketed-paste rules stay active when chat is off.
  const { isDragOver: isFileDragOver } = useTauriFileDrop({
    containerRef: tabRootRef,
    enabled: termReady && !readOnly,
    onPaths: (paths) => {
      const term = termRef.current;
      if (!term || paths.length === 0 || uiMode !== "terminal") return;
      term.paste(paths.map(quotePathForPaste).join(" "));
    },
  });

  // Track non-file drag overlay too (browser text drags). Tauri handles files, HTML dragenter handles text.
  const [isTextDragOver, setIsTextDragOver] = useState(false);
  const showDropOverlay = shouldShowDropOverlay({
    isFileDragOver,
    isTextDragOver,
    termReady,
  });

  const { copySelection, pasteFromClipboard } = useTerminalInput({
    tabId, termRef, connectedPtyRef, containerRef, termReady, readOnly,
    isRemote: viewerLocalGeometry,
    replayingHistory: !frameReady,
    terminalActive: terminalVisible && isVisible,
    onTabKey: completion.handleTab,
    onNonTabKey: completion.dismissCompletions,
    onInputData: completion.feedInput,
  });

  const showPtyStrip = !isChatBackend && uiMode === "terminal" && !fallbackChat && ptyPrompt.stripKind !== null;
  const ptyPromptTerminalVisible = ptyPrompt.phase === "startup_waiting" || ptyPrompt.phase === "startup_timeout";
  const useGridFrame = showPtyStrip || showTerminalKeyBar;
  const terminalFrameGridClass = showPtyStrip
    ? showTerminalKeyBar
      ? "absolute inset-0 grid grid-rows-[36px_minmax(0,1fr)_auto] overflow-hidden"
      : "absolute inset-0 grid grid-rows-[36px_minmax(0,1fr)] overflow-hidden"
    : showTerminalKeyBar
      ? "absolute inset-0 grid grid-rows-[minmax(0,1fr)_auto] overflow-hidden"
      : "absolute";

  useLayoutEffect(() => {
    if (!terminalLayoutRequired(isVisible, terminalVisible, termReady)) return;
    const term = termRef.current;
    if (!term) return;
    refitAndCommitResize();
    const viewSwitch = document.activeElement?.closest(".ct-tab-view-switch");
    if (frameReady && !questionInOverlay && viewSwitch?.getAttribute("data-tab-id") !== tabId) term.focus();
  }, [terminalVisible, isVisible, showTerminalKeyBar, showPtyStrip, termReady, frameReady, termRef, refitAndCommitResize, questionInOverlay, tabId]);

  useLayoutEffect(() => {
    if (questionInOverlay) fallbackCloseRef.current?.focus();
  }, [questionInOverlay, termReady]);

  useEffect(() => {
    if (!terminalFallbackOpen || uiMode !== "chat") return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        target instanceof Element
        && (target.closest("[data-terminal-fallback-toggle='true']")
          || target.closest("[data-terminal-keys='true']"))
      ) {
        return;
      }
      const shell = fallbackShellRef.current;
      if (shell?.contains(target)) return;
      const terminal = containerRef.current;
      if (terminal?.contains(target)) return;
      setTerminalFallbackOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [terminalFallbackOpen, uiMode]);

  const handleClick = useCallback((event: React.MouseEvent) => {
    onFocus?.(tabId);
    activateTerminal("interaction");
    if (!questionInOverlay || containerRef.current?.contains(event.target as Node)) termRef.current?.focus();
  }, [onFocus, tabId, termRef, activateTerminal, questionInOverlay]);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    listen<{ status: TabStatus }>(
      `tab-status-${tabId}`,
      (event) => { if (!cancelled) updateTabStatus(tabId, event.payload.status); },
    ).then((fn) => { if (cancelled) fn(); else unlisten = fn; });
    return () => { cancelled = true; unlisten?.(); };
  }, [tabId, updateTabStatus]);

  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.tabId === tabId) setSearchOpen((v) => !v);
    };
    window.addEventListener("codeterm-toggle-search", handler);
    return () => window.removeEventListener("codeterm-toggle-search", handler);
  }, [tabId]);

  // Direct function lookup avoids event-bus race conditions and remount windows.
  useEffect(
    () => registerTabClipboard(tabId, { copy: copySelection, paste: pasteFromClipboard }),
    [tabId, copySelection, pasteFromClipboard],
  );

  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setContextMenu({ x: e.clientX, y: e.clientY, linkUrl: hoveredLinkRef?.current ?? null });
  }, [hoveredLinkRef]);

  const openTerminalFallback = useCallback(() => {
    fallbackOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setTerminalFallbackOpen(true);
    if (!providerQuestionPending) termRef.current?.focus();
  }, [termRef, providerQuestionPending]);

  const closeTerminalFallback = useCallback(() => {
    setTerminalFallbackOpen(false);
    if (fallbackOpenerRef.current?.isConnected) fallbackOpenerRef.current.focus();
  }, []);

  const contextMenuLink = contextMenu?.linkUrl ?? null;
  const contextMenuActions: ContextMenuAction[] = [
    ...(contextMenuLink
      ? [
          {
            label: t("Open link"),
            onClick: () => void openTerminalLink(contextMenuLink, { isRemoteTab: viewerLocalGeometry }),
          },
          {
            label: t("Copy link"),
            onClick: () => void writeViewerClipboardText(contextMenuLink),
          },
        ]
      : []),
    { label: t("Copy"), shortcut: "Ctrl+Shift+C", onClick: copySelection, separator: Boolean(contextMenuLink) },
    ...(!readOnly ? [{ label: t("Paste"), shortcut: "Ctrl+Shift+V", onClick: pasteFromClipboard }] : []),
  ];

  const topAccent = bellFlash
    ? "var(--ct-yellow, #d29922)"
    : hasSplits && isFocused
      ? "var(--ct-muted-fg, #8b949e)"
      : "transparent";
  const terminalBackground = theme.background;
  const terminalKeyBar = <TerminalKeyBar onSendKey={writePty} className="w-full" />;
  const failureKey = `${tab?.boot_stage ?? ""}:${tab?.boot_failure_reason ?? ""}`;
  const bootOverlay = tabBootOverlayView(tab, keptFailureKey === failureKey);
  const newSessionAction = useStartNewSession(tabId);
  const retryAgent = useCallback(() => {
    invoke("restart_agent_tab", { tabId }).catch((e) =>
      console.warn("restart_agent_tab failed:", e),
    );
  }, [tabId]);
  const ptyActions = useMemo(() => ({
    onOpenTerminalView: () => emitTabUiMode(tabId, "terminal"),
    onRetryAgent: retryAgent,
    onUseAnotherProvider: tab?.agent_type ? () => openProviderSwitch(tab.agent_type!) : undefined,
  }), [tabId, retryAgent, tab?.agent_type, openProviderSwitch]);
  const startFreshAgent = useCallback(() => {
    const workspaceId = tab?.workspace_id ?? activeWorkspaceId;
    if (!workspaceId) return;
    openNewSessionPicker({ workspaceId, workspaceCwd: tab?.cwd ?? null, section: "workspace",
      ...(tab?.remote_peer_id ? { remotePeerId: tab.remote_peer_id, remoteWorkspaceId: tab.remote_workspace_id ?? undefined, remoteMachineName: tab.remote_peer_name ?? undefined } : {}) });
  }, [activeWorkspaceId, tab?.cwd, tab?.workspace_id, tab?.remote_peer_id, tab?.remote_workspace_id, tab?.remote_peer_name]);
  const keepShell = useCallback(() => setKeptFailureKey(failureKey), [failureKey]);

  return (
    <div
      ref={tabRootRef}
      className="w-full h-full relative"
      data-testid="terminal-tab"
      data-tab-id={tabId}
      style={{
        boxSizing: "border-box",
        borderTop: hasSplits ? `1px solid ${topAccent}` : "none",
        outline: "none",
        boxShadow: "none",
        background: terminalBackground,
        transition: bellFlash ? "border-color 0.1s ease-in" : "border-color 0.15s ease-out",
      }}
      onKeyDownCapture={(event) => {
        if (managedView.locked && event.code === "Escape") {
          event.preventDefault(); event.stopPropagation(); stopManagedGeneration();
        }
      }}
      onMouseDownCapture={() => {
        if (!isFocused) onFocus?.(tabId);
      }}
      onMouseDown={handleClick}
      onContextMenu={handleContextMenu}
      onDragEnter={(e) => {
        // Only set overlay for real drags with transferable data.
        if (!readOnly && e.dataTransfer.types.length > 0) setIsTextDragOver(true);
      }}
      onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); }}
      onDragLeave={(e) => {
        // Clear overlay only when the cursor leaves tab bounds.
        if (!e.relatedTarget || !(e.currentTarget as Node).contains(e.relatedTarget as Node)) {
          setIsTextDragOver(false);
        }
      }}
      onDrop={(e) => {
        // Text-only drags go through term.paste to keep bracketed mode.
        e.preventDefault();
        e.stopPropagation();
        setIsTextDragOver(false);
        const term = termRef.current;
        if (!term || uiMode !== "terminal" || managedView.locked || readOnly) return;
        const text = e.dataTransfer.getData("text/plain");
        if (text) term.paste(text);
      }}
    >
      {terminalVisible && tab?.managed && (
        <div className="absolute bottom-0 inset-x-0 z-20">
          <ManagedTabBar managed={tab.managed} activity={agentActivity} onStop={stopManagedGeneration} />
        </div>
      )}
      <LockedOverlay view={lock} onActivate={() => openLockedPlans(lock)} />
      {!isChatBackend && isVisible && uiMode === "terminal" && framePtyId === null && (!terminalIoReady || !frameReady) && !lock.locked && (
        readinessFailed
          ? <TerminalStartFailure onRetry={retryConnection} />
          : <Loader label={t("Starting terminal…")} variant="overlay" className="z-20" />
      )}
      <DeferredPresence present={!isChatBackend && isVisible && uiMode === "terminal" && framePtyId !== null && (!terminalIoReady || !frameReady) && !lock.locked}
        className="pointer-events-none absolute inset-x-0 top-2 z-30 flex justify-center">
        <BusyState inline indicator="brand" label={t("Restoring…")} phase="work" className="ct-bar-pill" />
      </DeferredPresence>
      {/* Search bar */}
      {searchOpen && (
        <SearchBar
          searchAddon={searchAddonRef.current}
          onClose={() => {
            setSearchOpen(false);
            termRef.current?.focus();
          }}
        />
      )}

      {/* Keep the xterm mount node stable. xterm is opened once into containerRef; remounting that node breaks viewport sizing. */}
      <div
        className={terminalFrameGridClass}
        data-testid="terminal-frame"
        data-terminal-visible={terminalVisible ? "true" : "false"}
        data-terminal-ready={frameReady && terminalIoReady && terminalVisible && isVisible && !lock.locked}
        aria-busy={!terminalIoReady}
        style={{
          top: useGridFrame
            ? undefined
            : mobileSheet
              ? `calc(${SHEET_TOP} + ${SHEET_HEADER})`
              : fallbackChat ? `calc(${FB_TOP} + ${FB_HEADER})` : 0,
          right: useGridFrame ? undefined : fallbackChat ? (mobileSheet ? 10 : FB_SIDE) : 0,
          bottom: useGridFrame
            ? undefined
            : mobileSheet
              ? `calc(0.75rem + ${SHEET_FOOTER})`
              : fallbackChat
                ? "var(--ct-composer-height, 0px)"
                : 0,
          left: useGridFrame ? undefined : fallbackChat ? (mobileSheet ? 10 : FB_SIDE) : 0,
          height: undefined,
          borderRadius: mobileSheet ? 0 : fallbackChat ? "0 0 14px 14px" : 0,
          border: fallbackChat
            ? "1px solid color-mix(in srgb, var(--ct-muted-fg, #8b949e) 26%, transparent)"
            : "none",
          borderTop: mobileSheet ? "none" : fallbackChat ? "none" : undefined,
          borderBottom: mobileSheet ? "none" : undefined,
          boxShadow: fallbackChat && !mobileSheet ? FB_SHADOW : undefined,
          background: terminalBackground,
          visibility: terminalFrameVisible(isVisible, terminalVisible, frameReady || framePtyId !== null) ? "visible" : "hidden",
          pointerEvents: isVisible && terminalVisible ? "auto" : "none",
          zIndex: terminalFallbackOpen ? 4 : uiMode === "terminal" ? 1 : 0,
          animation: mobileSheet
            ? "ct-sheet-in 240ms cubic-bezier(0.32, 0.72, 0, 1)"
            : fallbackChat
              ? "ct-fb-in 200ms cubic-bezier(0.32, 0.72, 0, 1)"
              : undefined,
        }}
      >
        {showPtyStrip && ptyPrompt.stripKind ? (
          <PtyPromptStrip
            kind={ptyPrompt.stripKind}
            providerName={ptyPrompt.providerName}
            onRetry={readOnly ? undefined : retryAgent}
            onUseAnotherProvider={readOnly || !tab?.agent_type ? undefined : () => openProviderSwitch(tab.agent_type!)}
          />
        ) : null}
        {/* Padding lives on this frame, not on the xterm parent: FitAddon sizes
            rows from the mount node's box and is blind to the parent's own padding. */}
        <div
          className={useGridFrame
            ? "relative min-h-0 min-w-0 overflow-hidden"
            : "absolute inset-0 overflow-hidden"
          }
          style={{
            padding: fallbackChat || showTerminalKeyBar ? 8 : 0,
            paddingTop: showPtyStrip
              ? 6
              : terminalContentTopInset({
                  terminalMode: uiMode === "terminal",
                  touchUi,
                  fallbackChat,
                  keyBar: showTerminalKeyBar,
                }),
            opacity: shell.overlayVisible && !ptyPromptTerminalVisible ? 0 : 1,
            transition: "opacity 0.3s ease-in",
            background: terminalBackground,
          }}
          onClick={() => termRef.current?.focus()}
        >
          <div ref={containerRef} className="terminal-xterm-host w-full h-full" data-testid="terminal-xterm-host" />
          {terminalVisible && termReady && (
            <TerminalViewControls
              compact={touchUi}
              showFit={fallbackChat}
              showScrollToBottom={canScrollToBottom}
              onFit={handleFitTerminal}
              onScrollToBottom={handleScrollTerminalToBottom}
            />
          )}
        </div>
        {uiMode === "terminal" && !showTerminalKeyBar && inputFailureLine && (
          <div className="absolute bottom-0 left-0 right-0" style={{ background: terminalBackground }}>
            {inputFailureLine}
          </div>
        )}
        {showTerminalKeyBar && (
          <div
            className="min-w-0 border-t px-2 pt-2"
            data-testid="terminal-keybar-container"
            style={{
              paddingBottom: "var(--ct-composer-bottom-padding, 0.5rem)",
              borderColor: "color-mix(in srgb, var(--ct-muted-fg, #8b949e) 24%, transparent)",
              background: terminalBackground,
            }}
          >
            {inputFailureLine}
            {terminalKeyBar}
          </div>
        )}
      </div>

      {mobileSheet && (
        <div
          className="absolute inset-0"
          data-testid="terminal-sheet-backdrop"
          style={{
            zIndex: 3,
            background: "rgba(0, 0, 0, 0.6)",
            backdropFilter: "blur(2px)",
            WebkitBackdropFilter: "blur(2px)",
            animation: "ct-backdrop-in 160ms ease-out",
          }}
        />
      )}

      {chatActivated.current && (
        <div className="absolute inset-0 ct-view-crossfade" hidden={uiMode !== "chat"} inert={uiMode !== "chat"} style={{ zIndex: 2 }}>
          <TabSessionChat
            tabId={tabId}
            api={api}
            uiFontScale={uiFontScale}
            isVisible={isVisible && uiMode === "chat"}
            sessionActive={isVisible}
            inputStatus={inputFailureLine}
            frozenRestore={frozenRestore}
            onOpenTerminalFallback={openTerminalFallback}
            ptyActions={ptyActions}
          />
        </div>
      )}

      {fallbackChat && !mobileSheet && (
        <div ref={fallbackShellRef} className="absolute inset-0 pointer-events-none" style={{ zIndex: 5 }}>
          <div
            className="absolute flex items-center justify-between px-3 pointer-events-auto"
            style={{
              top: FB_TOP,
              left: FB_SIDE,
              right: FB_SIDE,
              height: FB_HEADER,
              background: "color-mix(in srgb, var(--ct-bg, #0d1117) 92%, black 8%)",
              color: "var(--ct-fg, #c9d1d9)",
              border: "1px solid color-mix(in srgb, var(--ct-muted-fg, #8b949e) 26%, transparent)",
              borderBottom: "none",
              borderRadius: "14px 14px 0 0",
              boxShadow: FB_SHADOW,
              animation: "ct-fb-in 200ms cubic-bezier(0.32, 0.72, 0, 1)",
            }}
            data-testid="terminal-fallback-header"
          >
            <span
              className="flex items-center gap-2 text-[13px] font-semibold tracking-tight"
              style={{ color: "var(--ct-fg)" }}
            >
              <SquareTerminal size={15} style={{ color: "var(--ct-accent, #58a6ff)" }} />
              Terminal
            </span>
            <button
              type="button"
              data-testid="terminal-fallback-close"
              ref={fallbackCloseRef}
              aria-label="Close terminal"
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg transition hover:bg-[color-mix(in_srgb,var(--ct-muted-fg,#8b949e)_18%,transparent)]"
              style={{ color: "var(--ct-muted-fg)" }}
              onMouseDown={(e) => e.preventDefault()}
              onClick={closeTerminalFallback}
              title="Close"
            >
              <X size={15} />
            </button>
          </div>
        </div>
      )}

      {mobileSheet && (
        <div ref={fallbackShellRef} className="absolute inset-0 pointer-events-none" style={{ zIndex: 5 }}>
          {/* Sheet header: grabber, live title, native Done */}
          <div
            className="absolute pointer-events-auto flex items-center justify-between px-3"
            data-testid="terminal-sheet-header"
            style={{
              top: SHEET_TOP,
              left: 10,
              right: 10,
              height: SHEET_HEADER,
              background: "color-mix(in srgb, var(--ct-bg, #0d1117) 92%, black 8%)",
              border: "1px solid color-mix(in srgb, var(--ct-muted-fg, #8b949e) 30%, transparent)",
              borderBottom: "none",
              borderRadius: "14px 14px 0 0",
              boxShadow: "0 -8px 40px rgba(0,0,0,0.5)",
              animation: "ct-sheet-in 240ms cubic-bezier(0.32, 0.72, 0, 1)",
            }}
          >
            <div
              className="absolute left-1/2 -translate-x-1/2 top-1.5 h-1 w-9 rounded-full"
              style={{ background: "color-mix(in srgb, var(--ct-muted-fg, #8b949e) 35%, transparent)" }}
            />
            <span className="flex items-center gap-1.5 text-xs font-mono pt-1.5" style={{ color: "var(--ct-fg, #c9d1d9)" }}>
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: "var(--ct-green, #3fb950)" }} />
              <span>terminal</span>
            </span>
            <button
              type="button"
              data-testid="terminal-sheet-done"
              ref={fallbackCloseRef}
              aria-label="Close terminal"
              className="mt-1 flex h-8 items-center gap-1 rounded-full px-3 text-[13px] font-semibold select-none touch-manipulation transition-transform active:scale-95"
              style={{
                background: "color-mix(in srgb, var(--ct-accent, #58a6ff) 18%, transparent)",
                border: "1px solid color-mix(in srgb, var(--ct-accent, #58a6ff) 36%, transparent)",
                color: "var(--ct-accent, #58a6ff)",
              }}
              onMouseDown={(e) => e.preventDefault()}
              onClick={closeTerminalFallback}
            >
              <X size={14} strokeWidth={2.4} />
              Done
            </button>
          </div>
          {/* Sheet footer: integrated key bar */}
          <div
            className="absolute pointer-events-auto px-3 pt-2"
            data-testid="terminal-sheet-footer"
            style={{
              bottom: "0.75rem",
              left: 10,
              right: 10,
              height: SHEET_FOOTER,
              background: "color-mix(in srgb, var(--ct-bg, #0d1117) 92%, black 8%)",
              border: "1px solid color-mix(in srgb, var(--ct-muted-fg, #8b949e) 30%, transparent)",
              borderTop: "1px solid color-mix(in srgb, var(--ct-muted-fg, #8b949e) 18%, transparent)",
              borderRadius: "0 0 14px 14px",
              boxShadow: "0 8px 40px rgba(0,0,0,0.5)",
              animation: "ct-sheet-in 240ms cubic-bezier(0.32, 0.72, 0, 1)",
            }}
          >
            {terminalKeyBar}
          </div>
        </div>
      )}

      {/* Drop-target overlay — fades in while a file or text drag is
          hovering this tab so the user gets clear "release to paste" feedback.
          pointer-events: none so the drag continues to bubble naturally. */}
      <div
        className="absolute inset-2 rounded-md flex items-center justify-center pointer-events-none"
        data-testid="terminal-drop-overlay"
        style={{
          opacity: showDropOverlay ? 1 : 0,
          transition: "opacity 120ms ease-out",
          background: "color-mix(in srgb, var(--ct-accent, #58a6ff) 12%, transparent)",
          border: "2px dashed color-mix(in srgb, var(--ct-accent, #58a6ff) 70%, transparent)",
          zIndex: 5,
        }}
      >
        <div
          className="px-3 py-1.5 rounded text-[12px] font-medium"
          data-testid="terminal-drop-overlay-label"
          style={{
            background: "color-mix(in srgb, var(--ct-bg, #0d1117) 80%, transparent)",
            color: "var(--ct-fg, #c9d1d9)",
            border: "1px solid color-mix(in srgb, var(--ct-accent, #58a6ff) 50%, transparent)",
          }}
        >
          Drop to paste
        </div>
      </div>

      {/* Loading overlay */}
      {!isChatBackend && terminalVisible && !ptyPromptTerminalVisible && !(tab?.boot_stage === "awaiting_owner_prompt" && tab.pending_prompt) && <TabBootOverlay
        tabId={tabId}
        view={bootOverlay}
        workspace={tabWorkspace}
        cwd={tab?.cwd}
        shellReady={shell.shellReady}
        overlayVisible={shell.overlayVisible}
        onRetry={retryAgent}
        onStartFreshAgent={startFreshAgent}
        {...newSessionAction}
        onKeepShell={keepShell}
      />}
      {providerSwitchDialog}

      {/* Context menu */}
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          actions={contextMenuActions}
          onClose={() => setContextMenu(null)}
        />
      )}

      {/* Tab completion popup */}
      {completion.completionItems.length > 0 && (
        <CompletionPopup
          items={completion.completionItems}
          anchorX={completion.completionAnchor.x}
          anchorY={completion.completionAnchor.y}
          onAccept={completion.acceptCompletion}
          onDismiss={completion.dismissCompletions}
        />
      )}
    </div>
  );
});
