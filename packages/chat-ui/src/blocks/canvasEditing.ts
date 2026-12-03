import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { DS_CANVAS_ITEM_LIMIT, nextDsCanvasNoteId, type DsCanvas, type DsCanvasEdit } from "@codeterm/chat-core";
import type { ViewportBox } from "@codeterm/canvas-camera";
import { CANVAS_DRAG_THRESHOLD, CANVAS_NOTE_SIZE, CANVAS_NUDGE, noteSpot, resizeFrame, type CanvasLayout, type PlacedCanvasItem } from "./canvasBlockModel";
import {
  popOwnerUndo,
  pushOwnerUndo,
  selectionUnionBox,
  type CanvasTool,
  type OwnerFrameUndoStep,
} from "./canvasToolsModel";

/** What the owner of a file canvas may do; read-only canvases have none. */
export interface CanvasEditor {
  commit(edit: DsCanvasEdit): boolean;
  /** Commits multiple edits as one atomic ops batch and one revision when supported. */
  commitBatch?(edits: readonly DsCanvasEdit[]): boolean;
  undo(): boolean;
  redo(): boolean;
  /** Holds file updates until the returned release runs. */
  hold(): () => void;
  retry(): void;
  failure: string | null;
}

export interface CanvasItemEdit {
  dragging: boolean;
  draft: string | null;
  onBodyPointerDown(event: ReactPointerEvent<HTMLElement>): void;
  onResizePointerDown(event: ReactPointerEvent<HTMLElement>): void;
  onOpenNote(): void;
  onDraft(text: string): void;
  onDraftDone(commit: boolean): void;
}

type Frame = { x: number; y: number; w: number; h: number };
export interface Gesture {
  id: string;
  mode: "move" | "resize";
  startX: number;
  startY: number;
  scale: number;
  start: Frame;
  groupStarts: ReadonlyArray<{ id: string; start: Frame }>;
  keepAspect: boolean;
  moved: boolean;
  release: (() => void) | null;
}

/** The item's frame with the pointer at a screen point, from the gesture's own start. */
export function gestureFrame(gesture: Gesture, clientX: number, clientY: number): Frame {
  const dx = (clientX - gesture.startX) / gesture.scale, dy = (clientY - gesture.startY) / gesture.scale;
  if (gesture.mode === "move") return { ...gesture.start, x: gesture.start.x + dx, y: gesture.start.y + dy };
  return { ...gesture.start, ...resizeFrame(gesture.start, dx, dy, gesture.keepAspect) };
}

/** The edit a released single-item gesture commits; a press that never passed the threshold commits nothing. */
export function gestureEdit(gesture: Gesture, clientX: number, clientY: number): DsCanvasEdit | null {
  if (!gesture.moved) return null;
  const frame = gestureFrame(gesture, clientX, clientY);
  return { kind: "frame", id: gesture.id, frame: gesture.mode === "move" ? { x: frame.x, y: frame.y } : { w: frame.w, h: frame.h } };
}

/** All frame edits a released single-item or group gesture commits, plus the inverse owner undo step. */
function gestureCommitPayload(
  gesture: Gesture,
  clientX: number,
  clientY: number,
): { edits: Extract<DsCanvasEdit, { kind: "frame" }>[]; undoStep: OwnerFrameUndoStep } | null {
  if (!gesture.moved) return null;
  if (gesture.mode === "resize") {
    const frame = gestureFrame(gesture, clientX, clientY);
    return {
      edits: [{ kind: "frame", id: gesture.id, frame: { w: frame.w, h: frame.h } }],
      undoStep: { edits: [{ kind: "frame", id: gesture.id, frame: { w: gesture.start.w, h: gesture.start.h } }] },
    };
  }
  const dx = (clientX - gesture.startX) / gesture.scale;
  const dy = (clientY - gesture.startY) / gesture.scale;
  const entries = gesture.groupStarts.length > 0 ? gesture.groupStarts : [{ id: gesture.id, start: gesture.start }];
  return {
    edits: entries.map(({ id, start }) => ({
      kind: "frame",
      id,
      frame: { x: start.x + dx, y: start.y + dy },
    })),
    undoStep: {
      edits: entries.map(({ id, start }) => ({
        kind: "frame",
        id,
        frame: { x: start.x, y: start.y },
      })),
    },
  };
}

interface Draft { id: string; text: string; release: () => void }

const typing = (target: EventTarget | null) =>
  target instanceof Element &&
  (Boolean(target.closest("textarea, input, select, [contenteditable='true']")) ||
    (target.tagName === "IFRAME" && Boolean(target.closest("[data-canvas-item]"))));

const inToolbar = (target: EventTarget | null) =>
  target instanceof Element && Boolean(target.closest("[data-graph-toolbar]"));

/** The world point at the centre of the visible canvas, read from the camera layer that holds `root`. */
function viewCentre(root: HTMLElement | null, fallback: ViewportBox): { x: number; y: number } {
  const container = root?.closest<HTMLElement>("[aria-label='Zoomable canvas']");
  const layer = root?.parentElement;
  const scale = Number(/matrix\(([^,]+)/.exec(layer ? getComputedStyle(layer).transform : "")?.[1]);
  if (!container || !layer || !Number.isFinite(scale) || scale <= 0) return { x: fallback.x + fallback.width / 2, y: fallback.y + fallback.height / 2 };
  const box = container.getBoundingClientRect(), origin = layer.getBoundingClientRect();
  return { x: (box.left + box.width / 2 - origin.left) / scale, y: (box.top + box.height / 2 - origin.top) / scale };
}

function commitEdits(editor: CanvasEditor, edits: readonly DsCanvasEdit[]): boolean {
  if (edits.length === 0) return false;
  if (edits.length === 1) return editor.commit(edits[0]);
  if (editor.commitBatch) return editor.commitBatch(edits);
  let ok = true;
  for (const edit of edits) {
    if (!editor.commit(edit)) ok = false;
  }
  return ok;
}

export function useCanvasEditing({
  editor,
  canvas,
  layout,
  selectedIds,
  setSelectedIds,
  tool = "select",
  boardKey,
  rootRef,
}: {
  editor: CanvasEditor | undefined;
  canvas: DsCanvas;
  layout: CanvasLayout;
  selectedIds: readonly string[];
  setSelectedIds: (ids: string[]) => void;
  tool?: CanvasTool;
  boardKey?: string;
  rootRef: RefObject<HTMLElement | null>;
}) {
  const [previews, setPreviews] = useState<ReadonlyMap<string, Frame> | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const undoStackRef = useRef<OwnerFrameUndoStep[]>([]);
  const latest = useRef({ editor, layout, selectedIds, draft, setSelectedIds, tool });
  latest.current = { editor, layout, selectedIds, draft, setSelectedIds, tool };
  const gesture = useRef<Gesture | null>(null);
  const stopGesture = useRef<(() => void) | null>(null);
  const lastDragMovedRef = useRef(false);

  // Clear owner-local move/resize undo stack when switching boards.
  useEffect(() => {
    undoStackRef.current = [];
  }, [boardKey]);

  const placedOf = (id: string) => latest.current.layout.items.find((placed) => placed.item.id === id);

  const finishDraft = (commit: boolean) => {
    const current = latest.current.draft;
    if (!current) return;
    // A blur from the unmounting editor must not commit a draft that Escape just cancelled.
    latest.current.draft = null;
    setDraft(null);
    const placed = placedOf(current.id);
    if (commit && placed?.item.kind === "note" && placed.item.markdown !== current.text) {
      latest.current.editor?.commit({ kind: "text", id: current.id, markdown: current.text });
    }
    current.release();
  };

  const openDraft = (id: string, text?: string) => {
    const active = latest.current.editor;
    const placed = placedOf(id);
    if (!active || latest.current.draft) return;
    const markdown = text ?? (placed?.item.kind === "note" ? placed.item.markdown : null);
    if (markdown === null) return;
    const next = { id, text: markdown, release: active.hold() };
    latest.current.draft = next;
    setDraft(next);
  };

  const begin = (event: ReactPointerEvent<HTMLElement>, placed: PlacedCanvasItem, mode: Gesture["mode"]) => {
    if (
      !latest.current.editor ||
      latest.current.tool === "hand" ||
      event.button !== 0 ||
      gesture.current ||
      latest.current.draft?.id === placed.item.id
    ) {
      return;
    }
    event.stopPropagation();
    lastDragMovedRef.current = false;
    const rect = event.currentTarget.closest<HTMLElement>("[data-canvas-item]")?.getBoundingClientRect();
    const scale = rect && rect.width > 0 ? rect.width / placed.w : 1;
    const currentSelected = latest.current.selectedIds;
    const isInSelection = currentSelected.includes(placed.item.id);
    const moveIds = mode === "move" && isInSelection && currentSelected.length > 1
      ? currentSelected
      : [placed.item.id];
    const groupStarts = moveIds
      .map((id) => placedOf(id))
      .filter((entry): entry is PlacedCanvasItem => Boolean(entry))
      .map((entry) => ({ id: entry.item.id, start: { x: entry.x, y: entry.y, w: entry.w, h: entry.h } }));

    const active: Gesture = {
      id: placed.item.id,
      mode,
      startX: event.clientX,
      startY: event.clientY,
      scale,
      start: { x: placed.x, y: placed.y, w: placed.w, h: placed.h },
      groupStarts,
      keepAspect: placed.item.kind === "image",
      moved: false,
      release: null,
    };
    gesture.current = active;

    const move = (next: PointerEvent) => {
      if (!active.moved && Math.hypot(next.clientX - active.startX, next.clientY - active.startY) < CANVAS_DRAG_THRESHOLD) return;
      if (!active.moved) {
        active.moved = true;
        lastDragMovedRef.current = true;
        active.release = latest.current.editor?.hold() ?? null;
      }
      if (active.mode === "resize") {
        setPreviews(new Map([[active.id, gestureFrame(active, next.clientX, next.clientY)]]));
      } else {
        const dx = (next.clientX - active.startX) / active.scale;
        const dy = (next.clientY - active.startY) / active.scale;
        const map = new Map<string, Frame>();
        for (const entry of active.groupStarts) {
          map.set(entry.id, { ...entry.start, x: entry.start.x + dx, y: entry.start.y + dy });
        }
        setPreviews(map);
      }
    };

    /** Every way a gesture ends goes through here, so its hold is always released. */
    const stop = (last: PointerEvent | null) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      if (gesture.current === active) gesture.current = null;
      stopGesture.current = null;
      try {
        const payload = last && last.type === "pointerup" ? gestureCommitPayload(active, last.clientX, last.clientY) : null;
        if (payload && latest.current.editor) {
          if (commitEdits(latest.current.editor, payload.edits)) {
            undoStackRef.current = pushOwnerUndo(undoStackRef.current, payload.undoStep);
          }
        }
      } finally {
        if (last) setPreviews(null);
        active.release?.();
        active.release = null;
      }
    };
    const end = (last: PointerEvent) => stop(last);
    stopGesture.current = () => stop(null);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  };

  useEffect(() => () => stopGesture.current?.(), []);

  useEffect(() => {
    if (!editor) return;
    const onKey = (event: KeyboardEvent) => {
      const { editor: active, selectedIds: ids, draft: open, setSelectedIds: setIds, layout: currentLayout } = latest.current;
      if (!active || open || typing(event.target) || typing(document.activeElement)) return;
      const modifier = event.ctrlKey || event.metaKey;
      const handled = () => { event.preventDefault(); event.stopPropagation(); };

      if (modifier && !event.altKey && event.code === "KeyZ") {
        handled();
        if (event.shiftKey) {
          active.redo();
        } else {
          const liveIds = new Set(currentLayout.items.map((entry) => entry.item.id));
          const popped = popOwnerUndo(undoStackRef.current, liveIds);
          if (popped.edits.length > 0) {
            undoStackRef.current = popped.nextStack;
            commitEdits(active, popped.edits);
          } else {
            active.undo();
          }
        }
        return;
      }
      if (modifier && !event.altKey && event.code === "KeyY") {
        handled();
        active.redo();
        return;
      }
      if (ids.length === 0 || modifier || event.altKey || inToolbar(event.target) || inToolbar(document.activeElement)) return;

      const selectedPlaced = ids
        .map((id) => placedOf(id))
        .filter((entry): entry is PlacedCanvasItem => Boolean(entry));
      if (selectedPlaced.length === 0) return;

      if (event.key === "Delete" || event.key === "Backspace") {
        handled();
        const deletes: DsCanvasEdit[] = selectedPlaced.map((entry) => ({ kind: "delete", id: entry.item.id }));
        if (commitEdits(active, deletes)) setIds([]);
        return;
      }
      if (event.key === "Enter" && selectedPlaced.length === 1 && selectedPlaced[0].item.kind === "note") {
        handled();
        openDraft(selectedPlaced[0].item.id);
        return;
      }

      const step = event.shiftKey ? CANVAS_NUDGE.shift : CANVAS_NUDGE.step;
      const nudge: Record<string, [number, number]> = {
        ArrowLeft: [-step, 0],
        ArrowRight: [step, 0],
        ArrowUp: [0, -step],
        ArrowDown: [0, step],
      };
      const delta = nudge[event.key];
      if (!delta) return;
      handled();
      const edits: Extract<DsCanvasEdit, { kind: "frame" }>[] = selectedPlaced.map((entry) => ({
        kind: "frame",
        id: entry.item.id,
        frame: { x: entry.x + delta[0], y: entry.y + delta[1] },
      }));
      const undoStep: OwnerFrameUndoStep = {
        edits: selectedPlaced.map((entry) => ({
          kind: "frame",
          id: entry.item.id,
          frame: { x: entry.x, y: entry.y },
        })),
      };
      if (commitEdits(active, edits)) {
        undoStackRef.current = pushOwnerUndo(undoStackRef.current, undoStep);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [editor]);

  useEffect(() => () => { latest.current.draft?.release(); }, []);

  const displayLayout = useMemo<CanvasLayout>(() => {
    if (!previews || previews.size === 0) return layout;
    return {
      ...layout,
      items: layout.items.map((placed) => {
        const frame = previews.get(placed.item.id);
        return frame ? { ...placed, ...frame } : placed;
      }),
    };
  }, [layout, previews]);

  const groupDragBounds = useMemo<ViewportBox | null>(() => {
    if (!previews || previews.size <= 1) return null;
    return selectionUnionBox(displayLayout.items, new Set(previews.keys()));
  }, [displayLayout.items, previews]);

  const itemEdit = (placed: PlacedCanvasItem): CanvasItemEdit | undefined =>
    editor && {
      dragging: Boolean(previews?.has(placed.item.id)),
      draft: draft?.id === placed.item.id ? draft.text : null,
      onBodyPointerDown: (event) => begin(event, placed, "move"),
      onResizePointerDown: (event) => begin(event, placed, "resize"),
      onOpenNote: () => {
        if (latest.current.tool === "hand") return;
        setSelectedIds([placed.item.id]);
        openDraft(placed.item.id);
      },
      onDraft: (text) => setDraft((current) => current && { ...current, text }),
      onDraftDone: finishDraft,
    };

  const addNote = () => {
    if (!editor || latest.current.draft) return;
    const id = nextDsCanvasNoteId(canvas);
    const spot = noteSpot(viewCentre(rootRef.current, layout.bounds), layout.items);
    if (!editor.commit({ kind: "insert", index: canvas.items.length, item: { id, kind: "note", markdown: "", ...spot, ...CANVAS_NOTE_SIZE } })) return;
    setSelectedIds([id]);
    openDraft(id, "");
  };

  /** Escape closes an open note editor, restoring its text, before it releases the selection. */
  const escape = () => {
    if (!latest.current.draft) return false;
    finishDraft(false);
    return true;
  };

  const consumeDragMoved = () => {
    if (!lastDragMovedRef.current) return false;
    lastDragMovedRef.current = false;
    return true;
  };

  return {
    displayLayout,
    groupDragBounds,
    itemEdit,
    addNote,
    escape,
    consumeDragMoved,
    canAddNote: Boolean(editor) && canvas.items.length < DS_CANVAS_ITEM_LIMIT,
  };
}
