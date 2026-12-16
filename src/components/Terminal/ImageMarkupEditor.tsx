import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle } from "lucide-react";
import { FullscreenOverlay, loadLocalArtifact } from "@codeterm/chat-ui";
import { formatLayerTransform } from "@codeterm/canvas-camera";
import { BusyState } from "../shared/BusyState";
import { Button } from "../shared/Button";
import { CloseConfirmDialog } from "../shared/CloseConfirmDialog";
import { validatedStore } from "./composerUploadModel";
import {
  canRedo,
  canUndo,
  clearHistory,
  contrastEdgeColor,
  createHistory,
  hasUnsavedMarks,
  isFreehandTool,
  markedCopyName,
  markedCopyType,
  MARKER_OPACITY,
  MARKUP_FONT,
  markupScale,
  pushMark,
  redoHistory,
  stepMarkupSize,
  toolBaseWidth,
  undoHistory,
  visibleMarks,
  type DrawingTool,
  type MarkupHistory,
  type MarkupMark,
  type MarkupPoint,
  type MarkupTool,
} from "./imageMarkupModel";
import {
  loadImageMarkupPrefs,
  saveImageMarkupPrefs,
  withRecentColor,
  withToolSize,
  type ImageMarkupPrefs,
} from "./imageMarkupPrefs";
import { renderMarkedCopy } from "./imageMarkupRenderer";
import { ImageMarkupToolbar } from "./ImageMarkupToolbar";
import { useImageMarkupStage } from "./useImageMarkupStage";
import { storeBlob } from "./voice/audio";
import "./imageMarkupEditor.css";

const PHONE_QUERY = "(max-width: 640px)";

function usePhoneViewport(): boolean {
  const [phone, setPhone] = useState(() =>
    typeof window !== "undefined" && Boolean(window.matchMedia?.(PHONE_QUERY).matches),
  );
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia(PHONE_QUERY);
    const update = () => setPhone(mq.matches);
    update();
    mq.addEventListener?.("change", update);
    return () => mq.removeEventListener?.("change", update);
  }, []);
  return phone;
}

export interface ImageMarkupEditorProps {
  tabId?: string;
  path?: string;
  src?: string;
  label: string;
  onMarked: (path: string) => void;
  onClose: () => void;
}

export default function ImageMarkupEditor({
  tabId,
  path,
  src: suppliedSrc,
  label,
  onMarked,
  onClose,
}: ImageMarkupEditorProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const committedRef = useRef<HTMLCanvasElement>(null);
  const activeRef = useRef<HTMLCanvasElement>(null);
  const topLeftRef = useRef<HTMLDivElement>(null);
  const topRightRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const loupeRef = useRef<HTMLCanvasElement>(null);
  const justCommittedTextRef = useRef(false);
  const openRef = useRef(true);
  const sizeBubbleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const phone = usePhoneViewport();
  const [prefs, setPrefs] = useState<ImageMarkupPrefs>(() => loadImageMarkupPrefs());
  const [tool, setTool] = useState<MarkupTool>(prefs.tool);
  const [colorOpen, setColorOpen] = useState(false);
  const [sizeBubbleVisible, setSizeBubbleVisible] = useState(false);
  const [history, setHistory] = useState<MarkupHistory>(() => createHistory());
  const [typing, setTyping] = useState<{ at: MarkupPoint; text: string } | null>(null);
  const typingRef = useRef<{ at: MarkupPoint; text: string } | null>(null);
  typingRef.current = typing;
  const justCommittedTextTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [src, setSrc] = useState<string | null>(suppliedSrc ?? null);
  const [imageSize, setImageSize] = useState<{ width: number; height: number } | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const fullscreenSupported = typeof document !== "undefined" && Boolean(document.fullscreenEnabled);

  useEffect(() => {
    openRef.current = true;
    return () => {
      openRef.current = false;
      if (sizeBubbleTimerRef.current) clearTimeout(sizeBubbleTimerRef.current);
      if (justCommittedTextTimerRef.current) clearTimeout(justCommittedTextTimerRef.current);
      if (typeof document !== "undefined" && document.fullscreenElement) {
        void document.exitFullscreen?.().catch(() => undefined);
      }
    };
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  useEffect(() => {
    if (suppliedSrc) {
      setSrc(suppliedSrc);
      setLoadError(null);
      return;
    }
    if (!path) {
      setLoadError("No image source was provided.");
      return;
    }
    let current = true;
    setLoadError(null);
    loadLocalArtifact(path, "image-original", tabId).then(
      (file) => {
        if (current) setSrc(file.data);
      },
      (cause: unknown) => {
        if (current) setLoadError(cause instanceof Error ? cause.message : String(cause));
      },
    );
    return () => {
      current = false;
    };
  }, [path, suppliedSrc, tabId, loadAttempt]);

  const activeDrawingTool: DrawingTool = tool === "eyedropper" ? prefs.tool : tool;
  const activeSize = prefs.sizes[activeDrawingTool];
  const marks = useMemo(() => visibleMarks(history), [history]);
  const dirty = hasUnsavedMarks(history) || Boolean(typing?.text.trim());

  const persistPrefs = useCallback((updater: (prev: ImageMarkupPrefs) => ImageMarkupPrefs) => {
    setPrefs((prev) => {
      const next = updater(prev);
      saveImageMarkupPrefs(next);
      return next;
    });
  }, []);

  const selectTool = useCallback((nextTool: DrawingTool) => {
    setTool(nextTool);
    setColorOpen(false);
    persistPrefs((prev) => ({ ...prev, tool: nextTool }));
  }, [persistPrefs]);

  const selectColor = useCallback((hex: string, closePopover = false) => {
    persistPrefs((prev) => withRecentColor(prev, hex));
    if (closePopover) setColorOpen(false);
  }, [persistPrefs]);

  const hideSizeBubble = useCallback(() => {
    if (sizeBubbleTimerRef.current) {
      clearTimeout(sizeBubbleTimerRef.current);
      sizeBubbleTimerRef.current = null;
    }
    setSizeBubbleVisible(false);
  }, []);

  const showSizeBubbleBriefly = useCallback(() => {
    setSizeBubbleVisible(true);
    if (sizeBubbleTimerRef.current) clearTimeout(sizeBubbleTimerRef.current);
    sizeBubbleTimerRef.current = setTimeout(() => {
      sizeBubbleTimerRef.current = null;
      setSizeBubbleVisible(false);
    }, 350);
  }, []);

  const updateSize = useCallback((nextSize: number, showBubble = false) => {
    persistPrefs((prev) => withToolSize(prev, activeDrawingTool, nextSize));
    if (showBubble) showSizeBubbleBriefly();
  }, [activeDrawingTool, persistPrefs, showSizeBubbleBriefly]);

  const commitTyping = useCallback(() => {
    const current = typingRef.current;
    if (!current) return;
    typingRef.current = null;
    setTyping(null);
    const trimmed = current.text.trim();
    if (trimmed) {
      setHistory((prev) => pushMark(prev, {
        tool: "text",
        color: prefs.color,
        size: prefs.sizes.text,
        at: current.at,
        text: trimmed,
      }));
    }
  }, [prefs.color, prefs.sizes.text]);

  const handleCommitMark = useCallback((mark: MarkupMark) => {
    setHistory((prev) => pushMark(prev, mark));
  }, []);

  const handleUndo = useCallback(() => {
    if (saving) return;
    setHistory((prev) => undoHistory(prev));
  }, [saving]);

  const handleRedo = useCallback(() => {
    if (saving) return;
    setHistory((prev) => redoHistory(prev));
  }, [saving]);

  const handleClear = useCallback(() => {
    if (saving) return;
    setTyping(null);
    setHistory((prev) => clearHistory(prev));
  }, [saving]);

  const handlePickColor = useCallback((hex: string) => {
    selectColor(hex, true);
    setTool(prefs.tool);
  }, [prefs.tool, selectColor]);

  const stage = useImageMarkupStage({
    stageRef,
    imageRef,
    committedRef,
    activeRef,
    topLeftRef,
    topRightRef,
    dockRef,
    imageSize,
    phone,
    tool,
    color: prefs.color,
    size: activeSize,
    marks,
    saving,
    onCommitMark: handleCommitMark,
    onPickColor: handlePickColor,
    onUndo: handleUndo,
    onRedo: handleRedo,
  });

  useEffect(() => {
    const canvas = loupeRef.current;
    const image = imageRef.current;
    if (!canvas || !image || tool !== "eyedropper" || !stage.cursor.visible) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const patch = 7;
    const half = Math.floor(patch / 2);
    const sx = Math.floor(stage.cursor.imageX) - half;
    const sy = Math.floor(stage.cursor.imageY) - half;
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, sx, sy, patch, patch, 0, 0, canvas.width, canvas.height);
    if (committedRef.current) {
      ctx.drawImage(committedRef.current, sx, sy, patch, patch, 0, 0, canvas.width, canvas.height);
    }
    const cell = canvas.width / patch;
    const cx = half * cell;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.9)";
    ctx.lineWidth = 1;
    ctx.strokeRect(cx + 0.5, cx + 0.5, cell - 1, cell - 1);
    ctx.strokeStyle = "rgba(0, 0, 0, 0.65)";
    ctx.strokeRect(cx - 0.5, cx - 0.5, cell + 1, cell + 1);
  }, [stage.cursor.imageX, stage.cursor.imageY, stage.cursor.visible, tool]);

  const requestClose = useCallback(() => {
    if (typing) {
      setTyping(null);
      return;
    }
    if (colorOpen) {
      setColorOpen(false);
      return;
    }
    if (tool === "eyedropper") {
      setTool(prefs.tool);
      return;
    }
    if (dirty && !saving) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  }, [colorOpen, dirty, onClose, prefs.tool, saving, tool, typing]);

  const toggleFullscreen = useCallback(() => {
    if (!fullscreenSupported) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen?.().catch(() => undefined);
    } else {
      void document.documentElement.requestFullscreen?.().catch(() => undefined);
    }
  }, [fullscreenSupported]);

  const attach = useCallback(async () => {
    const image = imageRef.current;
    const allMarks: MarkupMark[] = typing?.text.trim()
      ? [...marks, { tool: "text", color: prefs.color, size: prefs.sizes.text, at: typing.at, text: typing.text.trim() }]
      : marks;
    if (!image || !src || !imageSize || saving || allMarks.length === 0) return;
    setSaving(true);
    setSaveError(null);
    try {
      const type = markedCopyType(src);
      const blob = await renderMarkedCopy(image, allMarks, type, markupScale(imageSize.width, imageSize.height));
      const marked = await validatedStore(storeBlob, blob, markedCopyName(path ?? label, type));
      if (!openRef.current) return;
      onMarked(marked);
      onClose();
    } catch (cause) {
      if (openRef.current) {
        setSaveError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (openRef.current) setSaving(false);
    }
  }, [imageSize, label, marks, onClose, onMarked, path, prefs.color, prefs.sizes.text, saving, src, typing]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (confirmDiscard) return;
      const target = event.target as HTMLElement | null;
      const inInput = Boolean(target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA"));
      const mod = event.ctrlKey || event.metaKey;

      if (mod && (event.code === "Enter" || event.code === "NumpadEnter")) {
        event.preventDefault();
        void attach();
        return;
      }
      if (inInput) return;

      if (mod && event.code === "KeyZ") {
        event.preventDefault();
        if (event.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if (mod && event.code === "KeyY") {
        event.preventDefault();
        handleRedo();
        return;
      }
      if (mod && (event.code === "Digit1" || event.code === "Numpad1")) {
        event.preventDefault();
        stage.natural();
        return;
      }
      if (mod || event.altKey) return;

      switch (event.code) {
        case "Digit1":
          event.preventDefault();
          selectTool("pen");
          break;
        case "Digit2":
          event.preventDefault();
          selectTool("marker");
          break;
        case "Digit3":
          event.preventDefault();
          selectTool("brush");
          break;
        case "KeyE":
          event.preventDefault();
          selectTool("eraser");
          break;
        case "KeyA":
          event.preventDefault();
          selectTool("arrow");
          break;
        case "KeyR":
          event.preventDefault();
          selectTool("rectangle");
          break;
        case "KeyT":
          event.preventDefault();
          selectTool("text");
          break;
        case "KeyI":
          event.preventDefault();
          setTool((prev) => (prev === "eyedropper" ? prefs.tool : "eyedropper"));
          break;
        case "KeyC":
          event.preventDefault();
          setColorOpen((prev) => !prev);
          break;
        case "BracketLeft":
          event.preventDefault();
          updateSize(stepMarkupSize(activeSize, -1, event.shiftKey), true);
          break;
        case "BracketRight":
          event.preventDefault();
          updateSize(stepMarkupSize(activeSize, 1, event.shiftKey), true);
          break;
        case "Digit0":
        case "Numpad0":
          event.preventDefault();
          stage.fit();
          break;
        case "Equal":
        case "NumpadAdd":
          event.preventDefault();
          stage.zoomBy(1.25);
          break;
        case "Minus":
        case "NumpadSubtract":
          event.preventDefault();
          stage.zoomBy(0.8);
          break;
        case "KeyF":
          if (fullscreenSupported) {
            event.preventDefault();
            toggleFullscreen();
          }
          break;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeSize,
    attach,
    confirmDiscard,
    fullscreenSupported,
    handleRedo,
    handleUndo,
    prefs.tool,
    selectTool,
    stage,
    toggleFullscreen,
    updateSize,
  ]);

  const reticleSize = useMemo(() => {
    if (!imageSize || !isFreehandTool(tool)) return 0;
    const scale = markupScale(imageSize.width, imageSize.height);
    return Math.max(6, toolBaseWidth(tool, activeSize, scale) * stage.transform.scale);
  }, [activeSize, imageSize, stage.transform.scale, tool]);

  const stageCursor = stage.panning
    ? "grabbing"
    : stage.spaceHeld
      ? "grab"
      : tool === "text"
        ? "text"
        : tool === "eyedropper" || isFreehandTool(tool)
          ? "none"
          : "crosshair";

  const textFontPx = imageSize
    ? toolBaseWidth("text", prefs.sizes.text, markupScale(imageSize.width, imageSize.height))
    : 22;

  return (
    <FullscreenOverlay
      panelRef={panelRef}
      variant="lightbox"
      closeButton={false}
      label={`Draw on ${label}`}
      onClose={requestClose}
    >
      <div className="ct-markup-root" data-testid="image-markup">
        {!imageSize && !loadError && (
          <>
            <header className="ct-markup-header">
              <div />
              <div className="ct-glass-pill" style={{ padding: "4px" }}>
                <button type="button" className="ct-glass-btn" onClick={onClose}>
                  Cancel
                </button>
              </div>
            </header>
            <div className="grid flex-1 place-items-center">
              <BusyState inline label="Loading image" />
            </div>
          </>
        )}

        {loadError && (
          <>
            <header className="ct-markup-header">
              <div />
              <div className="ct-glass-pill" style={{ padding: "4px" }}>
                <button type="button" className="ct-glass-btn" onClick={onClose}>
                  Close
                </button>
              </div>
            </header>
            <div className="grid flex-1 place-items-center p-4">
              <div className="ct-markup-error-card" role="alert">
                <div className="flex items-center gap-2 text-sm font-medium">
                  <AlertCircle size={18} className="shrink-0 text-[var(--ct-red,var(--ct-err))]" aria-hidden="true" />
                  <span>Couldn't open this image.</span>
                </div>
                <p className="mt-1.5 text-xs text-[var(--ct-muted-fg)]">
                  Try again or close to choose another image.
                </p>
                <details className="mt-2 text-xs text-[var(--ct-muted-fg)]">
                  <summary className="cursor-pointer select-none hover:text-[var(--ct-fg)]">Details</summary>
                  <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-[11px]">{loadError}</pre>
                </details>
                <div className="mt-3.5 flex items-center gap-2">
                  <Button variant="ghost" onClick={() => setLoadAttempt((n) => n + 1)}>Retry</Button>
                  <Button variant="outline" onClick={onClose}>Close</Button>
                </div>
              </div>
            </div>
          </>
        )}

        {src && !loadError && (
          <div
            ref={stageRef}
            className="ct-markup-stage"
            style={{ cursor: stageCursor }}
            {...stage.handlers}
            onClick={(event) => {
              if (!stage.consumeBackdropClickAllowed()) return;
              if (event.target === event.currentTarget && !dirty && !saving) {
                onClose();
              }
            }}
          >
            <div
              className={imageSize ? "ct-markup-surface" : "hidden"}
              style={imageSize ? {
                width: imageSize.width,
                height: imageSize.height,
                transform: formatLayerTransform(stage.transform),
              } : undefined}
            >
              <img
                ref={imageRef}
                src={src}
                alt={label}
                draggable={false}
                className="block h-full w-full select-none"
                onLoad={({ currentTarget: { naturalWidth: width, naturalHeight: height } }) => {
                  if (width && height) setImageSize({ width, height });
                  else setLoadError("This image has no pixel size to draw on.");
                }}
                onError={() => setLoadError("This image format cannot be drawn on.")}
              />
              {imageSize && (
                <>
                  <canvas
                    ref={committedRef}
                    width={imageSize.width}
                    height={imageSize.height}
                    className="ct-markup-canvas pointer-events-none"
                  />
                  <canvas
                    ref={activeRef}
                    width={imageSize.width}
                    height={imageSize.height}
                    tabIndex={0}
                    data-fullscreen-autofocus=""
                    aria-label={`Drawing area for ${label}`}
                    className="ct-markup-canvas"
                    style={{ opacity: tool === "marker" && !stage.eraserTipActive ? MARKER_OPACITY : 1 }}
                    onClick={(event) => {
                      if (tool !== "text" || saving) return;
                      if (justCommittedTextRef.current) {
                        justCommittedTextRef.current = false;
                        return;
                      }
                      const rect = event.currentTarget.getBoundingClientRect();
                      const at = rect.width > 0 && rect.height > 0
                        ? {
                          x: Math.min(imageSize.width, Math.max(0, ((event.clientX - rect.left) / rect.width) * imageSize.width)),
                          y: Math.min(imageSize.height, Math.max(0, ((event.clientY - rect.top) / rect.height) * imageSize.height)),
                        }
                        : { x: 0, y: 0 };
                      setTyping({ at, text: "" });
                    }}
                  />
                </>
              )}
              {imageSize && typing && (
                <textarea
                  autoFocus
                  rows={Math.max(1, typing.text.split("\n").length)}
                  aria-label="Text on image"
                  value={typing.text}
                  onChange={(event) => setTyping({ ...typing, text: event.target.value })}
                  onBlur={() => {
                    justCommittedTextRef.current = true;
                    if (justCommittedTextTimerRef.current) clearTimeout(justCommittedTextTimerRef.current);
                    justCommittedTextTimerRef.current = setTimeout(() => {
                      justCommittedTextTimerRef.current = null;
                      justCommittedTextRef.current = false;
                    }, 0);
                    commitTyping();
                  }}
                  onPointerDown={(event) => event.stopPropagation()}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) return;
                    if (event.code === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      setTyping(null);
                      return;
                    }
                    if ((event.code === "Enter" || event.code === "NumpadEnter") && !event.shiftKey) {
                      event.preventDefault();
                      event.stopPropagation();
                      commitTyping();
                    }
                  }}
                  className="ct-markup-text-editor"
                  style={{
                    left: `${(typing.at.x / imageSize.width) * 100}%`,
                    top: `${(typing.at.y / imageSize.height) * 100}%`,
                    color: prefs.color,
                    font: `600 ${textFontPx}px/1.22 ${MARKUP_FONT}`,
                    WebkitTextStroke: `${Math.max(1.5, textFontPx * 0.06)}px ${contrastEdgeColor(prefs.color)}`,
                    paintOrder: "stroke fill",
                  }}
                />
              )}
            </div>

            {imageSize && stage.cursor.visible && !stage.spaceHeld && !stage.panning && isFreehandTool(tool) && (
              <span
                className="ct-markup-reticle"
                aria-hidden="true"
                style={{
                  left: stage.cursor.x,
                  top: stage.cursor.y,
                  width: reticleSize,
                  height: reticleSize,
                }}
              />
            )}

            {imageSize && stage.cursor.visible && tool === "eyedropper" && stage.cursor.pickedHex && (
              <canvas
                ref={loupeRef}
                width={56}
                height={56}
                className="ct-markup-loupe"
                aria-hidden="true"
                style={{
                  left: stage.cursor.x,
                  top: stage.cursor.y,
                  border: `4px solid ${stage.cursor.pickedHex}`,
                }}
              />
            )}
          </div>
        )}

        {imageSize && !loadError && (
          <ImageMarkupToolbar
            phone={phone}
            tool={tool}
            activeDrawingTool={activeDrawingTool}
            color={prefs.color}
            recentColors={prefs.recentColors}
            size={activeSize}
            sizeBubbleVisible={sizeBubbleVisible}
            scale={stage.transform.scale}
            zoomMode={stage.zoomMode}
            canUndo={canUndo(history)}
            canRedo={canRedo(history)}
            canClear={marks.length > 0}
            canAttach={dirty}
            saving={saving}
            drawingChromeHidden={stage.drawingChromeHidden}
            nearTopLeft={stage.proximity.topLeft}
            nearTopRight={stage.proximity.topRight}
            nearDock={stage.proximity.dock}
            eraserTipActive={stage.eraserTipActive}
            colorOpen={colorOpen}
            fullscreenSupported={fullscreenSupported}
            isFullscreen={isFullscreen}
            topLeftRef={topLeftRef}
            topRightRef={topRightRef}
            dockRef={dockRef}
            onSelectTool={selectTool}
            onSelectColor={selectColor}
            onToggleColorOpen={() => setColorOpen((prev) => !prev)}
            onCloseColor={() => setColorOpen(false)}
            onToggleEyedropper={() => setTool((prev) => (prev === "eyedropper" ? prefs.tool : "eyedropper"))}
            onSizeChange={updateSize}
            onSizeDragEnd={showSizeBubbleBriefly}
            onHideSizeBubble={hideSizeBubble}
            onUndo={handleUndo}
            onRedo={handleRedo}
            onClear={handleClear}
            onZoomIn={() => stage.zoomBy(1.25)}
            onZoomOut={() => stage.zoomBy(0.8)}
            onToggleFitNatural={stage.toggleFitNatural}
            onToggleFullscreen={toggleFullscreen}
            onCancel={requestClose}
            onAttach={() => void attach()}
          />
        )}

        {saveError && (
          <div className="pointer-events-none fixed inset-x-0 top-16 z-30 flex justify-center px-4">
            <p role="alert" className="ct-glass-pill ct-glass-pill--alert m-0 text-xs">
              {saveError}
            </p>
          </div>
        )}

        {confirmDiscard && (
          <CloseConfirmDialog
            title="Discard drawing?"
            consequence="Your unsaved strokes will be lost."
            cancelLabel="Keep drawing"
            confirmLabel="Discard"
            confirmVariant="dangerSolid"
            onCancel={() => setConfirmDiscard(false)}
            onConfirm={() => {
              setConfirmDiscard(false);
              onClose();
            }}
          />
        )}
      </div>
    </FullscreenOverlay>
  );
}
