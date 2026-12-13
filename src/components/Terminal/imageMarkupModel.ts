export type MarkupTool = "pen" | "arrow" | "rectangle" | "text";
export interface MarkupPoint { x: number; y: number }
export type MarkupMark =
  | { tool: "pen"; points: MarkupPoint[] }
  | { tool: "arrow" | "rectangle"; from: MarkupPoint; to: MarkupPoint }
  | { tool: "text"; at: MarkupPoint; text: string };
export interface MarkupScale { stroke: number; font: number }

export const MARKUP_COLOR = "#ff2d2d";
export const MARKUP_FONT = "system-ui, sans-serif";
const OUTLINE = "rgba(255, 255, 255, 0.9)";

/** Marks keep the same apparent size on a small crop and on a 4K screenshot. */
export function markupScale(width: number, height: number): MarkupScale {
  const longest = Math.max(width, height);
  return { stroke: Math.max(3, longest / 320), font: Math.max(16, longest / 45) };
}

export function imagePoint(client: MarkupPoint, box: { left: number; top: number; width: number; height: number }, size: { width: number; height: number }): MarkupPoint {
  const along = (offset: number, shown: number, full: number) => Math.min(full, Math.max(0, shown > 0 ? offset * full / shown : 0));
  return { x: along(client.x - box.left, box.width, size.width), y: along(client.y - box.top, box.height, size.height) };
}

export function startMark(tool: Exclude<MarkupTool, "text">, at: MarkupPoint): MarkupMark {
  return tool === "pen" ? { tool, points: [at] } : { tool, from: at, to: at };
}

/** Moves the open end in place: a long pen stroke must not copy itself on every move. */
export function extendMark(mark: MarkupMark, to: MarkupPoint): void {
  if (mark.tool === "pen") mark.points.push(to);
  else if (mark.tool !== "text") mark.to = to;
}

/** A click with the arrow or rectangle tool draws nothing. */
export function isDrawn(mark: MarkupMark, scale: MarkupScale): boolean {
  if (mark.tool === "pen") return true;
  if (mark.tool === "text") return mark.text.trim().length > 0;
  return Math.hypot(mark.to.x - mark.from.x, mark.to.y - mark.from.y) >= scale.stroke * 2;
}

export function arrowBarbs(from: MarkupPoint, to: MarkupPoint, scale: MarkupScale): [MarkupPoint, MarkupPoint] {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const length = Math.min(scale.stroke * 6, Math.hypot(to.x - from.x, to.y - from.y) / 2);
  const barb = (turn: number) => ({ x: to.x - length * Math.cos(angle + turn), y: to.y - length * Math.sin(angle + turn) });
  return [barb(Math.PI / 6), barb(-Math.PI / 6)];
}

function traceMark(ctx: CanvasRenderingContext2D, mark: Exclude<MarkupMark, { tool: "text" }>, scale: MarkupScale): void {
  ctx.beginPath();
  if (mark.tool === "pen") {
    ctx.moveTo(mark.points[0].x, mark.points[0].y);
    for (const point of mark.points) ctx.lineTo(point.x, point.y);
  } else if (mark.tool === "rectangle") {
    ctx.rect(mark.from.x, mark.from.y, mark.to.x - mark.from.x, mark.to.y - mark.from.y);
  } else {
    const [left, right] = arrowBarbs(mark.from, mark.to, scale);
    ctx.moveTo(mark.from.x, mark.from.y);
    ctx.lineTo(mark.to.x, mark.to.y);
    ctx.moveTo(left.x, left.y);
    ctx.lineTo(mark.to.x, mark.to.y);
    ctx.lineTo(right.x, right.y);
  }
}

/** Every mark gets a light outline so it stays readable on dark and on red screenshots. */
export function drawMarks(ctx: CanvasRenderingContext2D, marks: readonly MarkupMark[], scale: MarkupScale): void {
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.font = `600 ${scale.font}px ${MARKUP_FONT}`;
  ctx.textBaseline = "top";
  ctx.fillStyle = MARKUP_COLOR;
  for (const mark of marks) {
    ctx.strokeStyle = OUTLINE;
    if (mark.tool === "text") {
      ctx.lineWidth = scale.font / 5;
      ctx.strokeText(mark.text, mark.at.x, mark.at.y);
      ctx.fillText(mark.text, mark.at.x, mark.at.y);
      continue;
    }
    traceMark(ctx, mark, scale);
    ctx.lineWidth = scale.stroke * 1.8;
    ctx.stroke();
    ctx.strokeStyle = MARKUP_COLOR;
    ctx.lineWidth = scale.stroke;
    ctx.stroke();
  }
}

/** Photos stay JPEG so a marked copy does not outgrow the upload limit; everything else becomes lossless PNG. */
export function markedCopyType(src: string): "image/jpeg" | "image/png" {
  return src.startsWith("data:image/jpeg") ? "image/jpeg" : "image/png";
}

export function markedCopyName(path: string, type: "image/jpeg" | "image/png"): string {
  const stem = (path.split(/[\\/]/).pop() ?? "").replace(/\.[^.]*$/, "").replace(/^[a-f\d]{32}-/i, "").replace(/-marked$/, "");
  return `${stem || "image"}-marked.${type === "image/jpeg" ? "jpg" : "png"}`;
}
