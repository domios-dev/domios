import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { ArrowUpRight, Pencil, Square, Type, Undo2 } from "lucide-react";
import { loadLocalArtifact } from "@codeterm/chat-ui";
import { BusyState } from "../shared/BusyState";
import { Button } from "../shared/Button";
import { ErrorNotice } from "../shared/ErrorNotice";
import { FormDialog } from "../shared/FormDialog";
import { Segmented, type SegmentedOption } from "../shared/Segmented";
import { validatedStore } from "./composerUploadModel";
import {
  DEFAULT_MARKUP_COLOR, DEFAULT_MARKUP_SIZE, extendMark, imagePoint, isDrawn, markedCopyName, markedCopyType, MARKUP_COLOR, MARKUP_FONT, markupScale, startMark,
  type MarkupMark, type MarkupPoint, type MarkupTool,
} from "./imageMarkupModel";
import { drawMarks } from "./imageMarkupRenderer";
import { storeBlob } from "./voice/audio";

const TOOLS: readonly SegmentedOption<MarkupTool>[] = [
  { value: "pen", label: "Pen", icon: <Pencil size={14} aria-hidden /> },
  { value: "arrow", label: "Arrow", icon: <ArrowUpRight size={14} aria-hidden /> },
  { value: "rectangle", label: "Rectangle", icon: <Square size={14} aria-hidden /> },
  { value: "text", label: "Text", icon: <Type size={14} aria-hidden /> },
];

async function renderMarkedCopy(image: HTMLImageElement, marks: readonly MarkupMark[], type: string): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("This window cannot draw on images.");
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  drawMarks(ctx, marks, markupScale(canvas.width, canvas.height));
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.92));
  if (!blob) throw new Error("The image is too large to draw on.");
  return blob;
}

/** Draws on a copy of an attached image. The marked copy is stored as a new file; the source file is only read. */
export function ImageMarkupDialog({ tabId, path, label, onMarked, onClose }: {
  tabId: string;
  path: string;
  label: string;
  onMarked: (path: string) => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const imageRef = useRef<HTMLImageElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const strokeRef = useRef<MarkupMark | null>(null);
  const openRef = useRef(true);
  const [src, setSrc] = useState<string | null>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [tool, setTool] = useState<MarkupTool>("pen");
  const [marks, setMarks] = useState<readonly MarkupMark[]>([]);
  const [typing, setTyping] = useState<{ at: MarkupPoint; text: string; shownFont: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    openRef.current = true;
    return () => { openRef.current = false; };
  }, []);

  useEffect(() => {
    let current = true;
    loadLocalArtifact(path, "image-original", tabId).then(
      (file) => { if (current) setSrc(file.data); },
      (cause: unknown) => { if (current) setError(cause); },
    );
    return () => { current = false; };
  }, [path, tabId]);

  const paint = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    drawMarks(ctx, strokeRef.current ? [...marks, strokeRef.current] : marks, markupScale(canvas.width, canvas.height));
  };
  useLayoutEffect(paint, [marks, size]);

  const pointAt = (event: { clientX: number; clientY: number; currentTarget: HTMLCanvasElement }) =>
    imagePoint({ x: event.clientX, y: event.clientY }, event.currentTarget.getBoundingClientRect(), event.currentTarget);

  const withTyping = (): readonly MarkupMark[] => typing?.text.trim()
    ? [...marks, { tool: "text", color: DEFAULT_MARKUP_COLOR, size: DEFAULT_MARKUP_SIZE, at: typing.at, text: typing.text.trim() }]
    : marks;
  const commitTyping = () => {
    if (!typing) return;
    setMarks(withTyping());
    setTyping(null);
  };
  const undo = () => setMarks((current) => current.slice(0, -1));

  const beginStroke = (event: PointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0 || tool === "text" || tool === "eyedropper" || saving || strokeRef.current) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const pt = pointAt(event);
    strokeRef.current = startMark(tool, { ...pt, pressure: 0.5, t: event.timeStamp });
    paint();
  };
  const moveStroke = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!strokeRef.current) return;
    const pt = pointAt(event);
    extendMark(strokeRef.current, { ...pt, pressure: 0.5, t: event.timeStamp });
    paint();
  };
  const endStroke = (event: PointerEvent<HTMLCanvasElement>) => {
    const stroke = strokeRef.current;
    if (!stroke) return;
    strokeRef.current = null;
    if (isDrawn(stroke, markupScale(event.currentTarget.width, event.currentTarget.height))) setMarks((current) => [...current, stroke]);
    else paint();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.code !== "KeyZ" || !(event.ctrlKey || event.metaKey) || event.shiftKey || event.target instanceof HTMLInputElement) return;
    event.preventDefault();
    if (!saving) undo();
  };

  const attach = async () => {
    const image = imageRef.current;
    const drawn = withTyping();
    if (!image || !src || saving || drawn.length === 0) return;
    setSaving(true);
    setError(null);
    try {
      const type = markedCopyType(src);
      const marked = await validatedStore(storeBlob, await renderMarkedCopy(image, drawn, type), markedCopyName(path, type));
      if (!openRef.current) return;
      onMarked(marked);
      onClose();
    } catch (cause) {
      if (openRef.current) setError(cause);
    } finally {
      if (openRef.current) setSaving(false);
    }
  };

  return (
    <FormDialog titleId={titleId} onCancel={onClose} className="max-w-5xl" keepCentered initialFocusRef={canvasRef} data-testid="image-markup"
      onSubmit={(event) => { event.preventDefault(); event.stopPropagation(); void attach(); }}>
      <div className="flex min-w-0 flex-col gap-3" onKeyDown={onKeyDown}>
        <h2 id={titleId} className="text-sm font-medium">Draw on {label}</h2>
        <div className="flex flex-wrap items-center gap-2">
          <Segmented aria-label="Drawing tool" value={tool} options={TOOLS} onChange={setTool} />
          <Button size="compact" aria-label="Undo" title="Undo" disabled={marks.length === 0 || saving} onClick={undo}><Undo2 size={14} aria-hidden /></Button>
        </div>
        <div className="grid min-h-40 place-items-center overflow-hidden rounded-md bg-[var(--ct-bg)]">
          {!size && !error && <BusyState inline label="Loading image" />}
          {src && (
            <div className={size ? "relative" : "hidden"}>
              <img ref={imageRef} src={src} alt={label} draggable={false} className="block max-h-[calc(100dvh-14rem)] max-w-full"
                onLoad={({ currentTarget: { naturalWidth: width, naturalHeight: height } }) => {
                  if (width && height) setSize({ width, height });
                  else setError(new Error("This image has no pixel size to draw on."));
                }}
                onError={() => setError(new Error("This image format cannot be drawn on."))} />
              {size && (
                <canvas ref={canvasRef} width={size.width} height={size.height} tabIndex={0} aria-label={`Drawing area for ${label}`}
                  className="absolute inset-0 h-full w-full touch-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ct-accent)]"
                  style={{ cursor: tool === "text" ? "text" : "crosshair" }}
                  onPointerDown={beginStroke} onPointerMove={moveStroke} onPointerUp={endStroke}
                  onPointerCancel={() => { strokeRef.current = null; paint(); }}
                  onClick={(event) => {
                    if (tool !== "text" || saving) return;
                    const shown = event.currentTarget.getBoundingClientRect().width / size.width;
                    setTyping({ at: pointAt(event), text: "", shownFont: markupScale(size.width, size.height).font * shown });
                  }} />
              )}
              {size && typing && (
                <input autoFocus aria-label="Text on image" value={typing.text}
                  onChange={(event) => setTyping({ ...typing, text: event.target.value })}
                  onBlur={commitTyping}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || (event.code !== "Enter" && event.code !== "NumpadEnter" && event.code !== "Escape")) return;
                    event.preventDefault();
                    event.stopPropagation();
                    if (event.code === "Escape") setTyping(null);
                    else commitTyping();
                  }}
                  className="absolute border-0 bg-transparent p-0 outline-dashed outline-1"
                  style={{ left: `${typing.at.x / size.width * 100}%`, top: `${typing.at.y / size.height * 100}%`, right: 0,
                    color: MARKUP_COLOR, outlineColor: MARKUP_COLOR, font: `600 ${typing.shownFont}px/1 ${MARKUP_FONT}` }} />
              )}
            </div>
          )}
        </div>
        {error ? <ErrorNotice compact error={error} role="alert" /> : null}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" loading={saving} disabled={marks.length === 0 && !typing?.text.trim()}>Attach marked image</Button>
        </div>
      </div>
    </FormDialog>
  );
}
