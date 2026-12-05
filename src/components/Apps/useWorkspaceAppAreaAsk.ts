import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { askWorkspaceApp, type ActiveAppInstance } from "../../lib/workspaceApps";
import { askPopoverPosition, type AreaRect, type PopoverAnchor } from "../shared/areaAsk/areaAskModel";
import {
  captureWorkspaceAppRegion,
  persistWorkspaceAppAskImage,
  type AppAskCaptureDeps,
  type AppAskCapturedScreenshot,
} from "./workspaceAppAskCapture";
import {
  APP_ASK_INSPECT_TIMEOUT_MS,
  filterInspectElementsInRegion,
  isAppAskShortcut,
  normalizeAppAskRegion,
  resolveWorkspaceAppAskTarget,
  type AppAskElement,
  type AppAskRegion,
  type AppAskTabCandidate,
  type AppAskTarget,
  type AppAskTargetResolution,
  type AppInspectSnapshot,
} from "./workspaceAppAskModel";
import { loadPeerAskInventory, type AppAskPeerDeps, type PeerAskInventory } from "./workspaceAppAskPeer";

export type AppAskPhase = "idle" | "selecting" | "capturing" | "composing";

export interface AppAskDraft {
  region: AppAskRegion;
  frame: AreaRect;
  position: { left: number; top: number };
  screenshot: AppAskCapturedScreenshot | null;
  screenshotNote: string | null;
  elements: AppAskElement[];
  elementsTruncated: number;
  imageKept: boolean;
  useGeneral: boolean;
  peer: PeerAskInventory | null;
}

export interface UseWorkspaceAppAreaAskParams {
  app: ActiveAppInstance;
  peerId: string | null;
  /** Set for an app on a paired machine: its agents are looked up there, not in `agentTabs`. */
  askPeerId?: string | null;
  peerDeps?: AppAskPeerDeps;
  agentTabs: readonly AppAskTabCandidate[];
  generalTab?: AppAskTabCandidate | null;
  iframeRef: RefObject<HTMLIFrameElement | null>;
  captureTargetRef?: RefObject<HTMLElement | null>;
  containerRef?: RefObject<HTMLElement | null>;
  stateOverride?: unknown;
  enabled?: boolean;
  allowUnfocusedDocumentShortcut?: boolean;
  onBeforeToggle?: () => void;
  requestInspectSnapshot: (timeoutMs?: number) => Promise<AppInspectSnapshot | null>;
  onNotice: (text: string) => void;
  onError: (text: string) => void;
  captureDeps?: AppAskCaptureDeps;
}

export interface WorkspaceAppAreaAskState {
  phase: AppAskPhase;
  active: boolean;
  draft: AppAskDraft | null;
  sending: boolean;
  targetResolution: AppAskTargetResolution;
  activeTarget: AppAskTarget | null;
  askButtonRef: RefObject<HTMLButtonElement | null>;
  toggleAsk: () => void;
  cancelAsk: (options?: { restoreFocus?: boolean }) => void;
  handleSnipFinish: (rect: AreaRect, anchor: PopoverAnchor, frame: AreaRect) => void;
  handleRemoveImage: () => void;
  handleUseGeneral: () => void;
  handleSend: (comment: string) => void;
}

function nextPaint(): Promise<void> {
  if (typeof requestAnimationFrame !== "function") return Promise.resolve();
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useWorkspaceAppAreaAsk({
  app,
  peerId,
  askPeerId = null,
  peerDeps,
  agentTabs,
  generalTab = null,
  iframeRef,
  captureTargetRef,
  containerRef,
  stateOverride,
  enabled = true,
  allowUnfocusedDocumentShortcut = false,
  onBeforeToggle,
  requestInspectSnapshot,
  onNotice,
  onError,
  captureDeps,
}: UseWorkspaceAppAreaAskParams): WorkspaceAppAreaAskState {
  const [phase, setPhase] = useState<AppAskPhase>("idle");
  const [draft, setDraft] = useState<AppAskDraft | null>(null);
  const [sending, setSending] = useState(false);

  const askButtonRef = useRef<HTMLButtonElement | null>(null);
  const askRunRef = useRef(0);
  const sendingRef = useRef(false);
  const mountedRef = useRef(true);
  const captureDepsRef = useRef(captureDeps);
  captureDepsRef.current = captureDeps;
  const peerDepsRef = useRef(peerDeps);
  peerDepsRef.current = peerDeps;
  const onBeforeToggleRef = useRef(onBeforeToggle);
  onBeforeToggleRef.current = onBeforeToggle;

  const targetResolution = useMemo(() => {
    if (!askPeerId) return resolveWorkspaceAppAskTarget(app, agentTabs, { peerId, generalTab });
    if (!draft?.peer) return { status: "unowned" as const, generalFallback: null };
    return resolveWorkspaceAppAskTarget(app, draft.peer.tabs, {
      peerId: askPeerId,
      generalTab: draft.peer.general,
      completeInventory: true,
    });
  }, [app, agentTabs, peerId, generalTab, askPeerId, draft?.peer]);

  const activeTarget: AppAskTarget | null = useMemo(() => {
    if (targetResolution.status === "owner") return targetResolution.target;
    if (draft?.useGeneral && targetResolution.generalFallback) {
      return targetResolution.generalFallback;
    }
    return null;
  }, [targetResolution, draft?.useGeneral]);

  const cancelAsk = useCallback((options?: { restoreFocus?: boolean }) => {
    askRunRef.current += 1;
    sendingRef.current = false;
    setSending(false);
    setDraft(null);
    setPhase("idle");
    if (options?.restoreFocus !== false) {
      askButtonRef.current?.focus({ preventScroll: true });
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      askRunRef.current += 1;
    };
  }, []);

  useEffect(() => {
    cancelAsk({ restoreFocus: false });
  }, [app.app_id, cancelAsk]);

  useEffect(() => {
    if (phase !== "capturing") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      cancelAsk({ restoreFocus: true });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [phase, cancelAsk]);

  const toggleAsk = useCallback(() => {
    if (phase === "capturing" || sendingRef.current) return;
    if (phase !== "idle") {
      cancelAsk({ restoreFocus: true });
      return;
    }
    askRunRef.current += 1;
    setDraft(null);
    setPhase("selecting");
  }, [phase, cancelAsk]);

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isAppAskShortcut(event)) return;
      const container = containerRef?.current;
      if (!container) return;
      const target = event.target instanceof Node ? event.target : null;
      const active = document.activeElement;
      const focusedInside =
        (target !== null && container.contains(target)) ||
        (active !== null && container.contains(active));
      const detachedFallback =
        allowUnfocusedDocumentShortcut &&
        (active === null || active === document.body || active === document.documentElement) &&
        (target === null || target === document.body || target === document.documentElement);
      if (!focusedInside && !detachedFallback) return;
      event.preventDefault();
      event.stopPropagation();
      if (phase === "capturing" || sendingRef.current) return;
      onBeforeToggleRef.current?.();
      toggleAsk();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [enabled, containerRef, allowUnfocusedDocumentShortcut, phase, toggleAsk]);

  const handleSnipFinish = useCallback(
    (_rect: AreaRect, anchor: PopoverAnchor, frame: AreaRect) => {
      const region = normalizeAppAskRegion(
        { x: frame.x, y: frame.y },
        { x: frame.x + frame.width, y: frame.y + frame.height },
        { width: anchor.width, height: anchor.height },
      );
      if (!region) return;

      const run = ++askRunRef.current;
      const position = askPopoverPosition(anchor);
      setPhase("capturing");

      void (async () => {
        // Wait one paint so the dimmed selection overlay disappears before native capture.
        await nextPaint();
        if (!mountedRef.current || run !== askRunRef.current) return;

        const captureEl = captureTargetRef?.current ?? iframeRef.current;
        const [captureOutcome, inspectSnapshot, peer] = await Promise.all([
          captureWorkspaceAppRegion(captureEl, region, captureDepsRef.current),
          requestInspectSnapshot(APP_ASK_INSPECT_TIMEOUT_MS).catch(() => null),
          askPeerId ? (peerDepsRef.current?.loadPeerInventory ?? loadPeerAskInventory)(askPeerId) : null,
        ]);
        if (!mountedRef.current || run !== askRunRef.current) return;

        const filtered = filterInspectElementsInRegion(inspectSnapshot?.tree, region);
        setDraft({
          region,
          frame,
          position,
          screenshot: captureOutcome.screenshot,
          screenshotNote: captureOutcome.note,
          elements: filtered.elements,
          elementsTruncated: filtered.truncatedCount,
          imageKept: Boolean(captureOutcome.screenshot),
          useGeneral: false,
          peer,
        });
        setPhase("composing");
      })();
    },
    [captureTargetRef, iframeRef, requestInspectSnapshot, askPeerId],
  );

  const handleRemoveImage = useCallback(() => {
    setDraft((current) => (current ? { ...current, imageKept: false } : current));
  }, []);

  const handleUseGeneral = useCallback(() => {
    setDraft((current) => (current ? { ...current, useGeneral: true } : current));
  }, []);

  const handleSend = useCallback(
    (comment: string) => {
      if (sendingRef.current || !draft || !activeTarget) return;
      const recipient = activeTarget;
      const currentDraft = draft;
      const run = askRunRef.current;
      sendingRef.current = true;
      setSending(true);

      void (async () => {
        try {
          let imagePath: string | null = null;
          if (currentDraft.imageKept && currentDraft.screenshot) {
            imagePath = await persistWorkspaceAppAskImage(
              currentDraft.screenshot.bytes,
              recipient.sendTabId,
            );
          }
          if (!mountedRef.current || run !== askRunRef.current) return;

          await askWorkspaceApp(
            app.app_id,
            {
              question: comment,
              region: {
                x: currentDraft.region.x,
                y: currentDraft.region.y,
                width: currentDraft.region.width,
                height: currentDraft.region.height,
                frame_width: currentDraft.region.frameWidth,
                frame_height: currentDraft.region.frameHeight,
                x_pct: currentDraft.region.xPct,
                y_pct: currentDraft.region.yPct,
                w_pct: currentDraft.region.wPct,
                h_pct: currentDraft.region.hPct,
              },
              elements: currentDraft.elements.map((el) => ({
                role: el.role,
                name: el.name,
                agent_id: el.agentId,
              })),
              elements_truncated: currentDraft.elementsTruncated,
              state: stateOverride !== undefined ? stateOverride : (app.state ?? null),
              screenshot_path: imagePath,
              target_tab_id: recipient.tabId,
              use_general: currentDraft.useGeneral,
            },
            peerId,
          );
          if (!mountedRef.current || run !== askRunRef.current) return;

          onNotice(`Sent to ${recipient.label}`);
          sendingRef.current = false;
          setSending(false);
          setDraft(null);
          setPhase("idle");
          askButtonRef.current?.focus({ preventScroll: true });
        } catch (error) {
          if (!mountedRef.current || run !== askRunRef.current) return;
          sendingRef.current = false;
          setSending(false);
          onError(`Send failed: ${errorMessage(error)}`);
        }
      })();
    },
    [app, stateOverride, peerId, draft, activeTarget, onNotice, onError],
  );

  return {
    phase,
    active: phase !== "idle",
    draft,
    sending,
    targetResolution,
    activeTarget,
    askButtonRef,
    toggleAsk,
    cancelAsk,
    handleSnipFinish,
    handleRemoveImage,
    handleUseGeneral,
    handleSend,
  };
}
