import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { ActiveAppInstance } from "../../lib/workspaceApps";
import { askPopoverPosition, type AreaRect, type PopoverAnchor } from "../shared/areaAsk/areaAskModel";
import { isProvenAdmissionRefusal, sendTrackedChatMessage } from "../Terminal/chatSendStatus";
import { addChatSend, failChatSendRequest } from "../Terminal/chatSendStore";
import {
  captureWorkspaceAppRegion,
  persistWorkspaceAppAskImage,
  type AppAskCaptureDeps,
  type AppAskCapturedScreenshot,
} from "./workspaceAppAskCapture";
import {
  APP_ASK_INSPECT_TIMEOUT_MS,
  buildWorkspaceAppAskMessage,
  createAppAskClientToken,
  createAppAskSendId,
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
}

export interface UseWorkspaceAppAreaAskParams {
  app: ActiveAppInstance;
  peerId: string | null;
  agentTabs: readonly AppAskTabCandidate[];
  generalTab?: AppAskTabCandidate | null;
  iframeRef: RefObject<HTMLIFrameElement | null>;
  containerRef?: RefObject<HTMLElement | null>;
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
  agentTabs,
  generalTab = null,
  iframeRef,
  containerRef,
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
  const onBeforeToggleRef = useRef(onBeforeToggle);
  onBeforeToggleRef.current = onBeforeToggle;

  const targetResolution = useMemo(
    () => resolveWorkspaceAppAskTarget(app, agentTabs, { peerId, generalTab }),
    [app, agentTabs, peerId, generalTab],
  );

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

        const [captureOutcome, inspectSnapshot] = await Promise.all([
          captureWorkspaceAppRegion(iframeRef.current, region, captureDepsRef.current),
          requestInspectSnapshot(APP_ASK_INSPECT_TIMEOUT_MS).catch(() => null),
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
        });
        setPhase("composing");
      })();
    },
    [iframeRef, requestInspectSnapshot],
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

          const content = buildWorkspaceAppAskMessage({
            app,
            region: currentDraft.region,
            question: comment,
            imagePath,
            elements: currentDraft.elements,
            elementsTruncated: currentDraft.elementsTruncated,
          });
          const sendId = createAppAskSendId();
          const clientToken = createAppAskClientToken();
          addChatSend(recipient.sendTabId, {
            id: sendId,
            correlationId: clientToken,
            content,
            sentAtMs: Date.now(),
          });
          try {
            await sendTrackedChatMessage(recipient.sendTabId, clientToken, content);
          } catch (error) {
            if (isProvenAdmissionRefusal(error)) {
              failChatSendRequest(recipient.sendTabId, clientToken, error);
            }
            throw error;
          }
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
    [app, draft, activeTarget, onNotice, onError],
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
