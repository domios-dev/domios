import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Hand, MousePointer2, StickyNote, X } from "lucide-react";
import { t, type DsCanvas } from "@codeterm/chat-core";
import type { ViewportBox, ViewportTransform } from "@codeterm/canvas-camera";
import { CanvasGlyph } from "../CanvasGlyph";
import { CanvasHeader } from "../CanvasHeader";
import { CANVAS_BOTTOM_BUTTON, CANVAS_BOTTOM_SEPARATOR, CANVAS_GHOST_BUTTON } from "../CanvasToolbar";
import { ZoomCanvas } from "../ZoomCanvas";
import { readThemeVars, type ThemeVars } from "../HtmlPreviewBlock";
import { CanvasNoticeBody } from "./CanvasNotice";
import { CanvasRegionsLayer } from "./CanvasRegionsLayer";
import { CanvasItemView } from "./canvasItems";
import { useCanvasEditing, type CanvasEditor, type CanvasItemEdit } from "./canvasEditing";
import { useVisibleIds } from "./useVisibleIds";
import {
  CANVAS_DRAG_THRESHOLD,
  canvasPagerLabel,
  canvasPagerTargets,
  canvasViewTarget,
  chooseLiveFrames,
  isLiveFrameItem,
  layoutCanvas,
  reconcilePager,
  stepCanvasPager,
  type CanvasLayout,
  type CanvasPagerPosition,
  type PlacedCanvasItem,
} from "./canvasBlockModel";
import {
  activeToolIconColor,
  canvasToolTooltips,
  loadCanvasTool,
  marqueeHitIds,
  saveCanvasTool,
  selectionLiveMessage,
  type CanvasTool,
} from "./canvasToolsModel";

const isTypingFocus = (target: EventTarget | null) =>
  target instanceof Element &&
  (Boolean(target.closest("textarea, input, select, [contenteditable='true']")) ||
    (target.tagName === "IFRAME" && Boolean(target.closest("[data-canvas-item]"))));

/** Escape inside a selected item returns it to the canvas before a modal viewer may close. */
function useSelectionEscape(selectedCount: RefObject<number>, root: RefObject<HTMLDivElement | null>, release: () => void) {
  const latest = useRef(release);
  latest.current = release;
  useEffect(() => {
    const handled = (event: Event) => {
      event.stopImmediatePropagation();
      event.preventDefault();
      latest.current();
    };
    const onKey = (event: KeyboardEvent) => {
      if (selectedCount.current > 0 && (event.code === "Escape" || event.key === "Escape")) handled(event);
    };
    const onFrame = (event: MessageEvent) => {
      if (selectedCount.current <= 0 || event.data?.source !== "ct-html-preview" || event.data?.action !== "close" || event.source === null) return;
      if (Array.from(root.current?.querySelectorAll("iframe") ?? []).some((frame) => frame.contentWindow === event.source)) handled(event);
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("message", onFrame);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("message", onFrame);
    };
  }, [selectedCount, root]);
}

function CanvasStageItems({
  layout,
  selectedSet,
  groupDragBounds,
  tool,
  onSelect,
  release,
  root,
  itemEdit,
  theme,
}: {
  layout: CanvasLayout;
  selectedSet: ReadonlySet<string>;
  groupDragBounds: ViewportBox | null;
  tool: CanvasTool;
  onSelect: (id: string, modifiers: { shift: boolean; toggle: boolean }) => void;
  release: () => void;
  root: RefObject<HTMLDivElement | null>;
  itemEdit: (placed: PlacedCanvasItem) => CanvasItemEdit | undefined;
  theme: ThemeVars;
}) {
  const selectedCountRef = useRef(selectedSet.size);
  selectedCountRef.current = selectedSet.size;
  useSelectionEscape(selectedCountRef, root, release);
  const { observe, isVisible } = useVisibleIds();
  const frames = layout.items.filter((placed) => isLiveFrameItem(placed.item)).map((placed) => ({ id: placed.item.id, visible: isVisible(placed.item.id) }));
  const primarySelected = selectedSet.size === 1 ? Array.from(selectedSet)[0] : null;
  const live = chooseLiveFrames(frames, primarySelected);
  const showResizeHandle = selectedSet.size === 1;
  return (
    <div ref={root} data-canvas-stage="">
      <div
        aria-hidden
        onClick={tool === "select" ? release : undefined}
        style={{
          position: "absolute",
          left: layout.bounds.x - 4000,
          top: layout.bounds.y - 4000,
          width: layout.bounds.width + 8000,
          height: layout.bounds.height + 8000,
        }}
      />
      <CanvasRegionsLayer regions={layout.regions} />
      {layout.items.map((placed) => (
        <CanvasItemView
          key={placed.item.id}
          itemRef={observe(placed.item.id)}
          placed={placed}
          live={live.has(placed.item.id)}
          selected={selectedSet.has(placed.item.id)}
          showResizeHandle={showResizeHandle}
          tool={tool}
          interactive
          theme={theme}
          onSelect={onSelect}
          edit={itemEdit(placed)}
        />
      ))}
      {groupDragBounds && (
        <div
          aria-hidden="true"
          data-canvas-group-bounds=""
          style={{
            position: "absolute",
            left: groupDragBounds.x - 4,
            top: groupDragBounds.y - 4,
            width: groupDragBounds.width + 8,
            height: groupDragBounds.height + 8,
            border: "1px solid var(--ct-accent)",
            pointerEvents: "none",
            boxSizing: "border-box",
            zIndex: 2,
          }}
        />
      )}
    </div>
  );
}

/** Overlays the top of the stage on the header's surface, so the board and camera never shift. */
function HeaderStrip({ text, reason, action, kind }: { text: string; reason?: string; action?: ReactNode; kind: "save-failure" | "notice" }) {
  return (
    <div
      role="status"
      data-canvas-strip={kind}
      className="absolute inset-x-0 top-full z-10 border-b border-[var(--ct-border)] px-3 py-1 text-xs"
      style={{ color: "var(--ct-muted-fg)", background: "var(--ct-bg)" }}
    >
      <CanvasNoticeBody text={text} reason={reason} action={action} />
    </div>
  );
}

interface MarqueeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface CanvasBoardSurfaceProps {
  canvas: DsCanvas;
  /** Optional precomputed layout; computed from `canvas` when omitted. */
  layout?: CanvasLayout;
  title?: string;
  /** A named view the surface opens on. */
  view?: string;
  /** Editor surface for interactive canvas apps; read-only surfaces omit this. */
  editor?: CanvasEditor;
  /** Quiet status banner overlaid under the header without shifting the camera. */
  notice?: { text: string; reason?: string };
  /** `"modal"` renders inside chat's fullscreen overlay with a close button; `"app"` fills its viewport with no modal close button. */
  mode?: "modal" | "app";
  /** Resets the camera when switching boards in app mode while preserving camera across live updates. */
  cameraKey?: string;
  /** Names this board instance so a handheld keeps its camera across remounts and reloads. */
  memoryKey?: string;
  /** Optional leading header slot (such as a board selector in app mode). */
  headerLeading?: ReactNode;
  /** Optional right-hand header actions slot (such as a help button in app mode). */
  headerActions?: ReactNode;
  /** Shows the Canvas glyph inside the board header; defaults to true in standalone modal mode and false inside a host app frame. */
  showHeaderIcon?: boolean;
  /** Modal close callback (rendered only in `"modal"` mode). */
  onClose?: () => void;
  /** Optional theme tokens override for live theme updates inside sandboxed HTML frames. */
  theme?: ThemeVars;
  /** Optional platform override for shortcut tooltips in tests. */
  mac?: boolean;
  /** Optional test id override. */
  testId?: string;
  /** Optional extra classes for the outer flex container. */
  className?: string;
}

export function CanvasBoardSurface({
  canvas,
  layout: providedLayout,
  title: providedTitle,
  view,
  editor,
  notice,
  mode = "app",
  cameraKey,
  memoryKey,
  headerLeading,
  headerActions,
  showHeaderIcon = mode === "modal",
  onClose,
  theme: providedTheme,
  mac,
  testId,
  className,
}: CanvasBoardSurfaceProps) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const layout = useMemo(() => providedLayout ?? layoutCanvas(canvas), [providedLayout, canvas]);
  const title = providedTitle ?? canvas.title ?? t("Canvas");
  const defaultTheme = useMemo(() => readThemeVars(), []);
  const theme = providedTheme ?? defaultTheme;
  const targets = useMemo(() => canvasPagerTargets(canvas, layout), [canvas, layout]);
  const [initial] = useState(() => canvasViewTarget(canvas, view));
  const [position, setPosition] = useState<CanvasPagerPosition | null>(initial ? { key: `view:${view}`, index: initial.index } : null);
  const active = reconcilePager(targets, position);
  const activeKey = active === null ? null : targets[active].key;
  // A clamped pager adopts its new target, so later reloads follow that one.
  useLayoutEffect(() => {
    if (active !== null && activeKey !== null && activeKey !== position?.key) setPosition({ key: activeKey, index: active });
  }, [active, activeKey, position?.key]);

  const [focus, setFocus] = useState<{ request: number; bounds: CanvasLayout["bounds"] } | null>(initial ? { request: 1, bounds: initial.bounds } : null);
  const [tool, setTool] = useState<CanvasTool>(() => loadCanvasTool());
  const [rawSelectedIds, setRawSelectedIds] = useState<string[]>([]);
  const [marquee, setMarquee] = useState<MarqueeRect | null>(null);
  const stopMarqueeRef = useRef<(() => void) | null>(null);
  // A finished marquee drag is followed by the browser's trailing click on the stage; that click must not clear it.
  const swallowStageClickRef = useRef(false);

  const chooseTool = useCallback((next: CanvasTool) => {
    setTool(next);
    saveCanvasTool(next);
  }, []);

  const liveItemIds = useMemo(() => new Set(layout.items.map((entry) => entry.item.id)), [layout.items]);
  const selectedIds = useMemo(
    () => rawSelectedIds.filter((id) => liveItemIds.has(id)),
    [rawSelectedIds, liveItemIds],
  );
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const editing = useCanvasEditing({
    editor,
    canvas,
    layout,
    selectedIds,
    setSelectedIds: setRawSelectedIds,
    tool,
    boardKey: cameraKey,
    rootRef: stageRef,
  });

  const latestRef = useRef({
    layout: editing.displayLayout,
    selectedIds,
    canAddNote: editing.canAddNote,
    addNote: editing.addNote,
    chooseTool,
    tool,
  });
  latestRef.current = {
    layout: editing.displayLayout,
    selectedIds,
    canAddNote: editing.canAddNote,
    addNote: editing.addNote,
    chooseTool,
    tool,
  };

  useEffect(() => () => stopMarqueeRef.current?.(), []);

  // Single-letter tool/action shortcuts (V, H, N) and Ctrl/Cmd+A (select all); Ctrl/Cmd+Shift+A stays unbound for host Ask.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isTypingFocus(event.target) || isTypingFocus(document.activeElement)) return;
      const mod = event.ctrlKey || event.metaKey;
      if (mod && !event.shiftKey && !event.altKey && event.code === "KeyA") {
        event.preventDefault();
        event.stopPropagation();
        setRawSelectedIds(latestRef.current.layout.items.map((entry) => entry.item.id));
        return;
      }
      if (mod || event.altKey || event.shiftKey) return;
      if (event.code === "KeyV") {
        event.preventDefault();
        event.stopPropagation();
        latestRef.current.chooseTool("select");
      } else if (event.code === "KeyH") {
        event.preventDefault();
        event.stopPropagation();
        latestRef.current.chooseTool("hand");
      } else if (event.code === "KeyN" && latestRef.current.canAddNote) {
        event.preventDefault();
        event.stopPropagation();
        latestRef.current.addNote();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const startMarquee = useCallback(
    (
      startClientX: number,
      startClientY: number,
      pointerId: number,
      additive: boolean,
      container: HTMLDivElement,
      transform: ViewportTransform,
    ) => {
      stopMarqueeRef.current?.();
      swallowStageClickRef.current = false;
      const box = container.getBoundingClientRect();
      const originX = startClientX - box.left;
      const originY = startClientY - box.top;
      const baseSelection = additive ? latestRef.current.selectedIds : [];
      let dragged = false;

      const updateSelection = (currClientX: number, currClientY: number) => {
        const currX = currClientX - box.left;
        const currY = currClientY - box.top;
        const left = Math.min(originX, currX);
        const top = Math.min(originY, currY);
        const width = Math.abs(currX - originX);
        const height = Math.abs(currY - originY);
        setMarquee({ left, top, width, height });
        const scale = transform.scale || 1;
        const worldRect: ViewportBox = {
          x: (left - transform.x) / scale,
          y: (top - transform.y) / scale,
          width: width / scale,
          height: height / scale,
        };
        const hits = marqueeHitIds(latestRef.current.layout.items, worldRect);
        if (additive) {
          const merged = new Set([...baseSelection, ...hits]);
          setRawSelectedIds(Array.from(merged));
        } else {
          setRawSelectedIds(hits);
        }
      };

      const onMove = (next: PointerEvent) => {
        if (next.pointerId !== pointerId) return;
        if (!dragged && Math.hypot(next.clientX - startClientX, next.clientY - startClientY) < CANVAS_DRAG_THRESHOLD) return;
        dragged = true;
        updateSelection(next.clientX, next.clientY);
      };

      const finish = (last: PointerEvent | null) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        stopMarqueeRef.current = null;
        if (last && !dragged && !additive) {
          setRawSelectedIds([]);
        }
        if (last && dragged) swallowStageClickRef.current = true;
        setMarquee(null);
      };
      const onUp = (last: PointerEvent) => {
        if (last.pointerId !== pointerId) return;
        finish(last);
      };
      stopMarqueeRef.current = () => finish(null);
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [],
  );

  const handleEmptyPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>, ctx: { container: HTMLDivElement; transform: ViewportTransform }) => {
      if (latestRef.current.tool !== "select" || event.button !== 0) return;
      startMarquee(
        event.clientX,
        event.clientY,
        event.pointerId,
        event.shiftKey || event.ctrlKey || event.metaKey,
        ctx.container,
        ctx.transform,
      );
    },
    [startMarquee],
  );

  const handleEmptyTouchLongPress = useCallback(
    (point: { clientX: number; clientY: number; pointerId: number }, ctx: { container: HTMLDivElement; transform: ViewportTransform }) => {
      if (latestRef.current.tool !== "select") return;
      startMarquee(point.clientX, point.clientY, point.pointerId, false, ctx.container, ctx.transform);
    },
    [startMarquee],
  );

  const navigate = (direction: number) => {
    const next = stepCanvasPager(active, targets.length, direction);
    setPosition(next === null ? null : { key: targets[next].key, index: next });
    setFocus((previous) => ({ request: (previous?.request ?? 0) + 1, bounds: next === null ? layout.bounds : targets[next].bounds }));
  };

  const release = () => {
    if (swallowStageClickRef.current) {
      swallowStageClickRef.current = false;
      return;
    }
    if (editing.escape()) return;
    setRawSelectedIds([]);
    surfaceRef.current?.querySelector<HTMLElement>("[data-zoomable-canvas]")?.focus({ preventScroll: true });
  };

  const handleItemSelect = (id: string, modifiers: { shift: boolean; toggle: boolean }) => {
    if (tool === "hand") return;
    if (editing.consumeDragMoved()) return;
    if (modifiers.shift || modifiers.toggle) {
      setRawSelectedIds((prev) => (prev.includes(id) ? prev.filter((entry) => entry !== id) : [...prev, id]));
    } else {
      setRawSelectedIds([id]);
    }
  };

  const selectByIndex = (index: number) => {
    if (tool === "hand") return;
    const id = editing.displayLayout.items[index]?.item.id;
    setRawSelectedIds(id ? [id] : []);
  };

  const unit = canvas.views.length ? "views" : canvas.regions.length ? "regions" : "items";
  const navLabel = unit === "views" ? t("Canvas views") : unit === "regions" ? t("Canvas regions") : t("Canvas items");
  const prevUnitLabel = unit === "views" ? t("Previous view") : unit === "regions" ? t("Previous region") : t("Previous item");
  const nextUnitLabel = unit === "views" ? t("Next view") : unit === "regions" ? t("Next region") : t("Next item");
  const allUnitsLabel = unit === "views" ? t("All views") : unit === "regions" ? t("All regions") : t("All items");
  const showClose = mode === "modal" && Boolean(onClose);
  const resolvedTestId = testId ?? (mode === "modal" ? "chat-canvas-viewer" : "canvas-board-surface");
  const tooltips = canvasToolTooltips(mac);
  const activeIconColor = activeToolIconColor(theme);
  const activeToolStyle: CSSProperties = {
    background: "color-mix(in srgb, var(--ct-accent) 16%, transparent)",
    color: activeIconColor,
  };

  return (
    <div
      ref={surfaceRef}
      className={`flex min-h-0 flex-1 flex-col${className ? ` ${className}` : ""}`}
      data-canvas-mode={mode}
      data-canvas-tool={tool}
      data-testid={resolvedTestId}
      // A pinch that starts on the board chrome must not zoom the page.
      style={{ touchAction: "pan-x pan-y" }}
    >
      <ZoomCanvas
        bounds={layout.bounds}
        focus={focus}
        cameraKey={cameraKey}
        memoryKey={memoryKey}
        onNavigate={targets.length > 1 ? navigate : undefined}
        onSelect={selectByIndex}
        toolbar="bottom"
        toolbarLabel={t("Board tools")}
        toolbarAgentId="board-tools"
        tool={tool}
        mac={mac}
        followContent={!editor && mode === "modal"}
        panGestures
        onEmptyPointerDown={handleEmptyPointerDown}
        onEmptyTouchLongPress={handleEmptyTouchLongPress}
        renderHeader={() => (
          <div className="relative">
            <CanvasHeader
              title={
                <>
                  {showHeaderIcon && (
                    <CanvasGlyph size={14} data-canvas-header-icon="" className="shrink-0 @max-[560px]:hidden" />
                  )}
                  {headerLeading ?? <span className="min-w-0 truncate font-medium text-[var(--ct-fg)]">{title}</span>}
                </>
              }
              navigator={
                targets.length > 1 && (
                  <nav aria-label={navLabel} className="flex shrink-0 items-center gap-0.5 @max-[560px]:gap-0">
                    <button
                      type="button"
                      className={CANVAS_GHOST_BUTTON}
                      aria-label={prevUnitLabel}
                      onClick={() => navigate(-1)}
                    >
                      ‹
                    </button>
                    <span
                      aria-live="polite"
                      title={active === null ? allUnitsLabel : targets[active].label}
                      className="flex min-w-0 max-w-[24ch] items-baseline gap-1.5 @max-[560px]:max-w-[12ch]"
                    >
                      {active === null ? (
                        canvasPagerLabel(active, targets.length)
                      ) : (
                        <>
                          <span className="min-w-0 truncate text-[var(--ct-fg)]">{targets[active].label}</span>{" "}
                          <span className="shrink-0 tabular-nums text-[var(--ct-muted-fg)]">{canvasPagerLabel(active, targets.length)}</span>
                        </>
                      )}
                    </span>
                    <button
                      type="button"
                      className={CANVAS_GHOST_BUTTON}
                      aria-label={nextUnitLabel}
                      onClick={() => navigate(1)}
                    >
                      ›
                    </button>
                  </nav>
                )
              }
              actions={headerActions}
              close={
                showClose ? (
                  <button type="button" className={CANVAS_GHOST_BUTTON} onClick={onClose} aria-label="Close canvas">
                    <X size={13} aria-hidden />
                  </button>
                ) : undefined
              }
            />
            {editor?.failure ? (
              <HeaderStrip
                kind="save-failure"
                text={t("Couldn't save this canvas.")}
                reason={editor.failure}
                action={
                  <button type="button" className={CANVAS_GHOST_BUTTON} onClick={editor.retry}>
                    Try again
                  </button>
                }
              />
            ) : (
              notice && <HeaderStrip kind="notice" text={notice.text} reason={notice.reason} />
            )}
          </div>
        )}
        renderBottomTools={({ spaceHeld }) => {
          const effectiveTool: CanvasTool = spaceHeld ? "hand" : tool;
          const selectActive = effectiveTool === "select";
          const handActive = effectiveTool === "hand";
          return (
            <>
              <button
                type="button"
                data-testid="canvas-tool-select"
                aria-label="Select tool"
                aria-pressed={selectActive}
                title={tooltips.select}
                className={`${CANVAS_BOTTOM_BUTTON} w-8 px-0`}
                style={selectActive ? activeToolStyle : undefined}
                onClick={() => chooseTool("select")}
              >
                <MousePointer2 size={16} aria-hidden="true" />
              </button>
              <button
                type="button"
                data-testid="canvas-tool-hand"
                aria-label="Hand tool"
                aria-pressed={handActive}
                title={tooltips.hand}
                className={`${CANVAS_BOTTOM_BUTTON} w-8 px-0`}
                style={handActive ? activeToolStyle : undefined}
                onClick={() => chooseTool("hand")}
              >
                <Hand size={16} aria-hidden="true" />
              </button>
              {editing.canAddNote && (
                <>
                  <span aria-hidden="true" className={CANVAS_BOTTOM_SEPARATOR} />
                  <button
                    type="button"
                    data-testid="canvas-tool-note"
                    aria-label="Add note"
                    title={tooltips.note}
                    className={`${CANVAS_BOTTOM_BUTTON} w-8 px-0 @max-[380px]:hidden`}
                    onClick={editing.addNote}
                  >
                    <StickyNote size={16} aria-hidden="true" />
                  </button>
                </>
              )}
            </>
          );
        }}
        stageOverlay={
          <>
            {marquee && (
              <div
                aria-hidden="true"
                data-canvas-marquee=""
                style={{
                  position: "absolute",
                  left: marquee.left,
                  top: marquee.top,
                  width: marquee.width,
                  height: marquee.height,
                  border: "1px solid var(--ct-accent)",
                  background: "color-mix(in srgb, var(--ct-accent) 8%, transparent)",
                  pointerEvents: "none",
                  boxSizing: "border-box",
                  zIndex: 15,
                }}
              />
            )}
            <span className="sr-only" aria-live="polite" aria-atomic="true" data-testid="canvas-selection-live">
              {selectionLiveMessage(selectedIds.length)}
            </span>
          </>
        }
      >
        <CanvasStageItems
          layout={editing.displayLayout}
          selectedSet={selectedSet}
          groupDragBounds={editing.groupDragBounds}
          tool={tool}
          onSelect={handleItemSelect}
          release={release}
          root={stageRef}
          itemEdit={editing.itemEdit}
          theme={theme}
        />
      </ZoomCanvas>
    </div>
  );
}
