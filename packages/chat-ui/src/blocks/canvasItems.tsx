import { createContext, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { msg, t, type DsCanvasItem } from "@codeterm/chat-core";
import { buildHtmlPreviewDocument, HTML_PREVIEW_MESSAGE_SOURCE, sanitizeLocalHtml, SandboxedHtmlFrame, type HtmlPreviewDocumentAttrs, type ThemeVars } from "../HtmlPreviewBlock";
import { CameraRestContext, sharpFrameZoom } from "../canvasRest";
import { loadLocalArtifact } from "../localArtifactLoader";
import { loadHtmlFile } from "../htmlFileLoader";
import { useLocalArtifactTabId } from "../LocalArtifactScope";
import { RichMarkdown } from "../MarkdownBody";
import { canvasItemLabel, isLiveFrameItem, type PlacedCanvasItem } from "./canvasBlockModel";
import type { CanvasItemEdit } from "./canvasEditing";
import { AudioBlock } from "./AudioBlock";
import { VideoBlock } from "./VideoBlock";
import { Model3dBlock } from "./Model3dBlock";
import { CompareBlock } from "./CompareBlock";

/** The `<ds-canvas src>` file whose items are being read; its items are authorized through it. */
export const CanvasSourceContext = createContext<string | undefined>(undefined);

type FileContent =
  | { kind: "image"; src: string }
  | { kind: "text"; text: string; markdown: boolean }
  | { kind: "html"; html: string; attrs?: HtmlPreviewDocumentAttrs };
type FileState = { status: "loading" } | { status: "ready"; content: FileContent } | { status: "error"; reason: string; retry(): void };

const isMarkdownPath = (path: string) => /\.(md|markdown)$/i.test(path);
const isMediaCanvasItem = (kind: DsCanvasItem["kind"]) => kind === "audio" || kind === "video" || kind === "model3d" || kind === "compare";
const FAILURE_TEXT: Record<DsCanvasItem["kind"], string> = {
  image: msg("This image is not available."),
  page: msg("This page is not available."),
  document: msg("This document is not available."),
  html: msg("This HTML is not available."),
  note: msg("This note is not available."),
  audio: msg("This audio is not available."),
  video: msg("This video is not available."),
  model3d: msg("This 3D model is not available."),
  compare: msg("This comparison is not available."),
};

async function readItemFile(kind: DsCanvasItem["kind"], src: string, tabId: string | undefined, canvas: string | undefined, signal: AbortSignal): Promise<FileContent> {
  if (kind === "image") {
    const file = await loadLocalArtifact(src, "image", tabId, canvas, signal);
    if (!file.data.startsWith("data:image/")) throw new Error("The file is not an image.");
    return { kind: "image", src: file.data };
  }
  if (kind === "page" && !isMarkdownPath(src)) {
    const sanitized = sanitizeLocalHtml(await loadHtmlFile(src, tabId, canvas, signal));
    return {
      kind: "html",
      html: sanitized.html,
      attrs: { htmlClass: sanitized.htmlClass, bodyClass: sanitized.bodyClass, bodyStyle: sanitized.bodyStyle },
    };
  }
  const file = await loadLocalArtifact(src, "document", tabId, canvas, signal);
  return { kind: "text", text: file.data, markdown: file.media_type === "text/markdown" };
}

/** Keyed by the file, not the item object, so moving or resizing an item never reloads it. */
function useItemFile(item: DsCanvasItem): FileState | null {
  const tabId = useLocalArtifactTabId();
  const canvas = useContext(CanvasSourceContext);
  const src = "src" in item && !isMediaCanvasItem(item.kind) ? item.src : null;
  const kind = item.kind;
  const [state, setState] = useState<{ key: string; value: FileState } | null>(null);
  const key = `${kind}:${src}:${tabId ?? ""}:${canvas ?? ""}`;
  useEffect(() => {
    if (src === null) return;
    let current = true;
    const controller = new AbortController();
    let reading = false;
    const read = () => {
      if (!current || reading) return;
      reading = true;
      setState({ key, value: { status: "loading" } });
      void readItemFile(kind, src, tabId, canvas, controller.signal).then(
        (content) => { if (current) setState({ key, value: { status: "ready", content } }); },
        (error: unknown) => {
          if (!current) return;
          setState({ key, value: { status: "error", reason: error instanceof Error ? error.message : String(error), retry: read } });
        },
      ).finally(() => { reading = false; });
    };
    read();
    return () => { current = false; controller.abort(); };
  }, [key, kind, src, tabId, canvas]);
  if (src === null) return null;
  return state?.key === key ? state.value : { status: "loading" };
}

/** Lets a selected scroll box scroll instead of zooming the canvas behind it. */
function useOwnWheel(enabled: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!enabled || !element) return;
    const keep = (event: WheelEvent) => event.stopPropagation();
    element.addEventListener("wheel", keep, { passive: true });
    return () => element.removeEventListener("wheel", keep);
  }, [enabled]);
  return ref;
}

export function CanvasItemFailure({ text, reason, retry, label }: { text: string; reason?: string; retry?: () => void; label?: string }) {
  return (
    <div role="note" data-canvas-failure="" className="flex h-full w-full flex-col items-center justify-center gap-1 border border-[var(--ct-border)] p-4 text-center text-xs" style={{ color: "var(--ct-muted-fg)", background: "var(--ct-bg)" }}>
      <p className="m-0">{text}</p>
      {reason && <details className="relative z-[1] max-w-full text-[11px] opacity-80"><summary className="cursor-pointer select-none">Details</summary><p className="m-0 mt-1 break-words">{reason}</p></details>}
      {retry && <button type="button" aria-label={t("Retry {label}", { label: label ?? "" })} className="relative z-[1] cursor-pointer rounded border border-[var(--ct-border)] px-2 py-1" onPointerDown={(event) => event.stopPropagation()} onClick={(event) => { event.stopPropagation(); retry(); }}>Retry</button>}
    </div>
  );
}

function FramePlaceholder({ label }: { label: string }) {
  return <div data-canvas-frame-idle="" className="flex h-full w-full items-center justify-center border border-[var(--ct-border)] p-4 text-xs" style={{ color: "var(--ct-muted-fg)", background: "var(--ct-bg)" }}><span className="truncate">{label}</span></div>;
}

/** At rest the frame is counter-scaled and its content zoomed, so the engine rasterizes it at screen size instead of stretching it. */
function CanvasFrame({ doc, label, active }: { doc: string; label: string; active: boolean }) {
  const zoom = sharpFrameZoom(useContext(CameraRestContext));
  const ref = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    const frame = ref.current;
    if (!frame) return;
    const send = () => frame.contentWindow?.postMessage({ source: HTML_PREVIEW_MESSAGE_SOURCE, zoom }, "*");
    send();
    frame.addEventListener("load", send);
    return () => frame.removeEventListener("load", send);
  }, [zoom, doc]);
  const sharp: CSSProperties = zoom === 1 ? {} : { width: `${zoom * 100}%`, height: `${zoom * 100}%`, transform: `scale(${1 / zoom})`, transformOrigin: "0 0" };
  const style: CSSProperties = { display: "block", width: "100%", height: "100%", border: "1px solid var(--ct-border)", boxSizing: "border-box", background: "var(--ct-bg)", pointerEvents: active ? "auto" : "none", ...sharp };
  return <SandboxedHtmlFrame ref={ref} doc={doc} title={label} testId="chat-canvas-frame" style={style} />;
}

function Markdown({ text }: { text: string }) {
  return <RichMarkdown text={text} localArtifacts={false} interactivePreviews={false} />;
}

function TextBox({ children, scrolls, fill }: { children: ReactNode; scrolls: boolean; fill: boolean }) {
  const ref = useOwnWheel(scrolls);
  return (
    <div ref={ref} className={`h-full w-full p-3 text-xs [&_p+p]:mt-[0.5em] [&_a]:pointer-events-auto [&_a]:cursor-pointer [&_a]:relative [&_a]:z-[1] ${scrolls ? "overflow-auto" : "overflow-hidden"} ${fill ? "rounded-md" : "border border-[var(--ct-border)]"}`}
      style={{ background: fill ? "var(--ct-surface)" : "var(--ct-bg)", color: "var(--ct-fg)", pointerEvents: scrolls ? "auto" : "none" }}>
      {children}
    </div>
  );
}

/** Keeps pointer drag, wheel zoom, and touch gestures inside interactive media items from panning or zooming the canvas behind them. */
function MediaCanvasSurface({ active, children, className }: { active: boolean; children: ReactNode; className: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!active || !element) return;
    const keepWheel = (event: WheelEvent) => event.stopPropagation();
    const keepTouch = (event: TouchEvent) => event.stopPropagation();
    element.addEventListener("wheel", keepWheel, { passive: true });
    element.addEventListener("touchstart", keepTouch, { passive: true });
    element.addEventListener("touchmove", keepTouch, { passive: true });
    return () => {
      element.removeEventListener("wheel", keepWheel);
      element.removeEventListener("touchstart", keepTouch);
      element.removeEventListener("touchmove", keepTouch);
    };
  }, [active]);
  const stop = active ? (event: { stopPropagation(): void }) => event.stopPropagation() : undefined;
  return (
    <div
      ref={ref}
      data-canvas-media-surface=""
      className={className}
      onMouseDown={stop}
      onPointerDown={stop}
      onDoubleClick={stop}
    >
      {children}
    </div>
  );
}

function ItemContent({ item, live, active, interactive, theme }: { item: DsCanvasItem; live: boolean; active: boolean; interactive: boolean; theme: ThemeVars }) {
  const file = useItemFile(item);
  const label = canvasItemLabel(item);
  const html = item.kind === "html" ? item.html : null;
  const inlineDoc = useMemo(() => html === null ? null : buildHtmlPreviewDocument(html, theme), [html, theme]);
  const pageDoc = useMemo(
    () => (file?.status === "ready" && file.content.kind === "html" ? buildHtmlPreviewDocument(file.content.html, theme, undefined, file.content.attrs) : null),
    [file, theme],
  );
  if (item.kind === "note") return <TextBox scrolls={active} fill><Markdown text={item.markdown} /></TextBox>;
  if (item.kind === "audio") return <MediaCanvasSurface active={active} className="h-full w-full overflow-auto"><AudioBlock src={item.src} label={item.label} meta={item.meta} bare /></MediaCanvasSurface>;
  if (item.kind === "video") return <MediaCanvasSurface active={active} className="h-full w-full overflow-hidden"><VideoBlock src={item.src} poster={item.poster} label={item.label} meta={item.meta} bare /></MediaCanvasSurface>;
  if (item.kind === "model3d") return <MediaCanvasSurface active={active} className="h-full w-full overflow-hidden"><Model3dBlock src={item.src} poster={item.poster} clip={item.clip} label={item.label} meta={item.meta} bare /></MediaCanvasSurface>;
  if (item.kind === "compare") return <MediaCanvasSurface active={active} className="h-full w-full overflow-hidden"><CompareBlock before={item.before} after={item.after} label={item.label} meta={item.meta} bare /></MediaCanvasSurface>;
  if (file?.status === "error") return <CanvasItemFailure text={t(FAILURE_TEXT[item.kind])} reason={file.reason} retry={interactive ? file.retry : undefined} label={label} />;
  if (file?.status === "loading") return <div role="status" aria-label={t("Loading {label}", { label })} className="h-full w-full" />;
  const doc = inlineDoc ?? pageDoc;
  if (doc !== null) return live ? <CanvasFrame doc={doc} label={label} active={active} /> : <FramePlaceholder label={label} />;
  const content = file?.status === "ready" ? file.content : null;
  if (content?.kind === "image") return <ImageContent src={content.src} label={label} />;
  if (content?.kind === "text") return <TextBox scrolls={active} fill={false}>{content.markdown ? <Markdown text={content.text} /> : <pre className="m-0 whitespace-pre-wrap break-words">{content.text}</pre>}</TextBox>;
  return <CanvasItemFailure text={t(FAILURE_TEXT[item.kind])} />;
}

function ImageContent({ src, label }: { src: string; label: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <CanvasItemFailure text={t(FAILURE_TEXT.image)} reason={t("The image data could not be decoded.")} />;
  return <img src={src} alt={label} draggable={false} onError={() => setFailed(true)} className="block h-full w-full object-contain" />;
}

export const CANVAS_SELECTION_RING_OFFSET = 2;
const ITEM_RING = "outline-offset-[2px]";
/** Items with their own hairline recolour it on hover instead of drawing a second line around it. */
const HOVER_OUTSIDE = "hover:outline hover:outline-1 hover:outline-[var(--ct-border)]";
const HOVER_ON_BORDER = "hover:outline hover:outline-1 hover:-outline-offset-1 hover:outline-[var(--ct-muted-fg)]";
const hasOwnBorder = (item: DsCanvasItem) => item.kind === "html" || item.kind === "page" || item.kind === "document";

/** Corner radius of a canvas card; filled note cards use `--radius-md` so CSS outline hugs them at radius + 2px offset. */
export function canvasItemBorderRadius(kind: DsCanvasItem["kind"]): string | undefined {
  return kind === "note" ? "var(--radius-md, 6px)" : undefined;
}

/** A note in edit mode: its Markdown source on the same soft surface, with no extra border. */
function NoteEditor({ text, edit }: { text: string; edit: CanvasItemEdit }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { ref.current?.focus({ preventScroll: true }); }, []);
  const stop = (event: { stopPropagation(): void }) => event.stopPropagation();
  return (
    <textarea ref={ref} value={text} aria-label="Note text" data-canvas-note-editor=""
      className="block h-full w-full resize-none rounded-md border-0 p-3 text-xs outline-none"
      style={{ background: "var(--ct-surface)", color: "var(--ct-fg)", fontFamily: "inherit", letterSpacing: "inherit", margin: 0 }}
      onChange={(event) => edit.onDraft(event.target.value)}
      onBlur={() => edit.onDraftDone(true)}
      onKeyDown={(event) => {
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); edit.onDraftDone(true); }
      }}
      onPointerDown={stop} onMouseDown={stop} onDoubleClick={stop} onWheel={stop} />
  );
}

/** World distance from the item edge to the centre line of its selection ring (2px offset + half of 2px). */
const RING_CENTRE = CANVAS_SELECTION_RING_OFFSET + 1;
const coarsePointer = () => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

/**
 * One 8px square centred on the selection ring's bottom-right corner, with a 16px hit area (24px
 * for coarse pointers); counter-scaled so it keeps its screen size at every zoom.
 */
function ResizeHandle({ edit }: { edit: CanvasItemEdit }) {
  const rest = useContext(CameraRestContext);
  const lastScale = useRef(1);
  if (rest !== null && rest > 0) lastScale.current = rest;
  const inverse = 1 / lastScale.current;
  const hit = (coarsePointer() ? 24 : 16) * inverse;
  const square = 8 * inverse;
  const offset = -(RING_CENTRE + hit / 2);
  return (
    <div aria-hidden data-canvas-resize="" onPointerDown={edit.onResizePointerDown} onMouseDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}
      className="absolute flex items-center justify-center" style={{ right: offset, bottom: offset, width: hit, height: hit, cursor: "nwse-resize", touchAction: "none" }}>
      <span className="block" style={{ width: square, height: square, background: "var(--ct-accent)" }} />
    </div>
  );
}

/** One placed item; the viewer adds hover and selection, the inline preview never takes input. */
export function CanvasItemView({
  placed,
  live,
  selected = false,
  showResizeHandle = true,
  tool = "select",
  interactive,
  theme,
  onSelect,
  itemRef,
  edit,
}: {
  itemRef?: (element: HTMLDivElement | null) => void;
  placed: PlacedCanvasItem;
  live: boolean;
  selected?: boolean;
  showResizeHandle?: boolean;
  tool?: "select" | "hand";
  interactive: boolean;
  theme: ThemeVars;
  onSelect?: (id: string, modifiers: { shift: boolean; toggle: boolean }) => void;
  /** Owner editing; html and page frames then stay non-interactive so a drag always moves. */
  edit?: CanvasItemEdit;
}) {
  const { item } = placed;
  const label = canvasItemLabel(item);
  const handMode = tool === "hand";
  const directMediaInput = interactive && !handMode && !edit && isMediaCanvasItem(item.kind);
  const takesInput = !handMode && (directMediaInput || (interactive && selected && !(edit && isLiveFrameItem(item))));
  const itemRadius = canvasItemBorderRadius(item.kind);
  const outline: CSSProperties = selected
    ? { outline: "2px solid var(--ct-accent)", outlineOffset: `${CANVAS_SELECTION_RING_OFFSET}px` }
    : {};
  // The selected or moving item draws above its neighbours, so its ring and handle stay in sight; file order is unchanged.
  const raised = selected || Boolean(edit?.dragging);
  const editing = edit?.draft !== null && edit?.draft !== undefined;
  const editStyle: CSSProperties = handMode
    ? { cursor: "inherit", userSelect: "none" }
    : edit
      ? { cursor: editing ? "text" : "move", userSelect: "none", touchAction: "none" }
      : {};
  const hoverClass =
    interactive && !handMode && !selected
      ? hasOwnBorder(item)
        ? HOVER_ON_BORDER
        : `${ITEM_RING} ${HOVER_OUTSIDE}`
      : ITEM_RING;
  return (
    <div
      ref={itemRef}
      data-canvas-item={item.id}
      data-agent-id={`item:${item.id}`}
      data-zoom-target={interactive && !handMode ? placed.index : undefined}
      data-selected={selected || undefined}
      role={interactive ? "group" : undefined}
      aria-label={interactive ? label : undefined}
      className={hoverClass}
      style={{
        position: "absolute",
        left: placed.x,
        top: placed.y,
        width: placed.w,
        height: placed.h,
        borderRadius: itemRadius,
        zIndex: raised ? 1 : undefined,
        ...outline,
        ...editStyle,
      }}
      onPointerDown={edit && !editing && !handMode ? (event) => {
        if ((event.target as Element | null)?.closest?.("a[href]")) return;
        edit.onBodyPointerDown(event);
      } : undefined}
      onMouseDown={edit && !handMode ? (event) => event.stopPropagation() : undefined}
      onDoubleClick={edit && !handMode && item.kind === "note" ? (event) => { event.stopPropagation(); edit.onOpenNote(); } : undefined}
      onClick={
        interactive && !handMode
          ? (event) => {
              if ((event.target as Element | null)?.closest?.("a[href]")) return;
              event.stopPropagation();
              onSelect?.(item.id, { shift: event.shiftKey, toggle: event.ctrlKey || event.metaKey });
            }
          : undefined
      }
    >
      {editing ? <NoteEditor text={edit!.draft!} edit={edit!} /> : <ItemContent item={item} live={live && isLiveFrameItem(item)} active={takesInput} interactive={interactive} theme={theme} />}
      {item.author?.label && (
        <span
          data-canvas-item-author={item.author.label}
          className="pointer-events-none absolute -top-5 left-0 max-w-full truncate rounded px-1.5 py-0.5 text-[10px] leading-none"
          style={{
            background: "color-mix(in srgb, var(--ct-surface) 92%, transparent)",
            color: "var(--ct-muted-fg)",
            border: "1px solid var(--ct-border)",
          }}
        >
          {item.author.label}
        </span>
      )}
      {interactive && !handMode && !selected && !directMediaInput && (
        <button
          type="button"
          aria-label={t("Select {label}", { label })}
          data-canvas-select=""
          className="absolute inset-0 border-0 bg-transparent p-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[2px] focus-visible:outline-[var(--ct-accent)]"
          style={{ cursor: "inherit", borderRadius: itemRadius }}
        />
      )}
      {edit && selected && showResizeHandle && !editing && !handMode && <ResizeHandle edit={edit} />}
    </div>
  );
}
