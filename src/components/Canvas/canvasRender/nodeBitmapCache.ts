import type { HitRegion } from "./drawCard";

export type PaintFn = (ctx: CanvasRenderingContext2D) => HitRegion[];

export interface CachedBitmap {
  canvas: HTMLCanvasElement;
  w: number;
  h: number;
  pixels: number;
  signature: string;
  dpr: number;
  regions: HitRegion[];
}

const RESIZE_TOLERANCE = 0.14;
/** Hard pixel budget (~96 MB RGBA) across cached offscreen node bitmaps. */
export const MAX_NODE_BITMAP_PIXELS = 24_000_000;

function releaseCanvasBacking(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

export class NodeBitmapCache {
  private map = new Map<string, CachedBitmap>();
  private pixelCount = 0;
  private readonly maxPixels: number;

  constructor(maxPixels = MAX_NODE_BITMAP_PIXELS) {
    this.maxPixels = maxPixels;
  }

  get size(): number {
    return this.map.size;
  }

  totalPixels(): number {
    return this.pixelCount;
  }

  private touch(id: string, entry: CachedBitmap): CachedBitmap {
    this.map.delete(id);
    this.map.set(id, entry);
    return entry;
  }

  private remove(id: string): void {
    const entry = this.map.get(id);
    if (!entry) return;
    this.pixelCount = Math.max(0, this.pixelCount - entry.pixels);
    this.map.delete(id);
    releaseCanvasBacking(entry.canvas);
  }

  private enforceBudget(keepId: string): void {
    for (const id of this.map.keys()) {
      if (this.pixelCount <= this.maxPixels) break;
      if (id === keepId) continue;
      this.remove(id);
    }
  }

  get(id: string): CachedBitmap | undefined {
    const entry = this.map.get(id);
    return entry ? this.touch(id, entry) : undefined;
  }

  private render(id: string, signature: string, w: number, h: number, dpr: number, paint: PaintFn): CachedBitmap {
    const previous = this.map.get(id);
    const canvas = previous?.canvas ?? document.createElement("canvas");
    if (previous) this.pixelCount = Math.max(0, this.pixelCount - previous.pixels);
    const pw = Math.max(1, Math.ceil(w * dpr));
    const ph = Math.max(1, Math.ceil(h * dpr));
    if (canvas.width !== pw) canvas.width = pw;
    if (canvas.height !== ph) canvas.height = ph;
    const ctx = canvas.getContext("2d");
    let regions: HitRegion[] = [];
    if (ctx) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      regions = paint(ctx);
    }
    const pixels = pw * ph;
    const entry: CachedBitmap = { canvas, w, h, pixels, signature, dpr, regions };
    this.map.delete(id);
    this.map.set(id, entry);
    this.pixelCount += pixels;
    this.enforceBudget(id);
    return entry;
  }

  // alone (a zoom gesture scale-blits the existing bitmap, staying smooth).
  ensure(id: string, signature: string, w: number, h: number, dpr: number, paint: PaintFn): CachedBitmap {
    const cur = this.map.get(id);
    if (cur && cur.signature === signature && cur.dpr === dpr) return this.touch(id, cur);
    return this.render(id, signature, w, h, dpr, paint);
  }

  // tolerance, restoring 1:1 crispness after a continuous zoom.
  resharpen(id: string, signature: string, w: number, h: number, dpr: number, paint: PaintFn): CachedBitmap {
    const cur = this.map.get(id);
    const sizeOk = cur && Math.abs(cur.w - w) <= cur.w * RESIZE_TOLERANCE && Math.abs(cur.h - h) <= cur.h * RESIZE_TOLERANCE;
    if (cur && cur.signature === signature && cur.dpr === dpr && sizeOk) return this.touch(id, cur);
    return this.render(id, signature, w, h, dpr, paint);
  }

  prune(keep: Set<string>): void {
    if (this.map.size <= keep.size + 16 && this.pixelCount <= this.maxPixels) return;
    for (const id of Array.from(this.map.keys())) {
      if (!keep.has(id)) this.remove(id);
    }
  }

  clear(): void {
    for (const entry of this.map.values()) releaseCanvasBacking(entry.canvas);
    this.map.clear();
    this.pixelCount = 0;
  }
}
