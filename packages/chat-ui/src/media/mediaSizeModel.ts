export interface MediaSize { width: number; height: number }

export const DOCUMENT_PREVIEW_HEIGHT = 320;

export class MediaReservations {
  private readonly sizes = new Map<string, MediaSize | null>();

  constructor(private readonly capacity = 2000) {}

  reserve(key: string, initial: MediaSize | null): MediaSize | null {
    if (this.sizes.has(key)) return this.sizes.get(key) ?? null;
    const size = initial ? { ...initial } : null;
    this.sizes.set(key, size);
    if (this.sizes.size > this.capacity) {
      const oldest = this.sizes.keys().next().value;
      if (oldest !== undefined) this.sizes.delete(oldest);
    }
    return size;
  }

  clear(): void { this.sizes.clear(); }
}

/** One entry of the preview check's `media` list. */
export interface ProbedMedia extends MediaSize {
  path: string;
  turned?: boolean;
  duration?: number;
}

/** `preview` is what the image read serves; `original` is the leased file. */
export type MediaVariant = "preview" | "original";

/** The image read re-encodes JPEG and PNG to this long edge and drops their EXIF rotation. */
const PREVIEW_EDGE = 2000;

export function servedSize(probed: ProbedMedia, variant: MediaVariant): MediaSize {
  const { width, height } = probed;
  if (variant === "preview" && /\.(?:png|jpe?g)$/i.test(probed.path)) {
    const scale = Math.min(1, PREVIEW_EDGE / Math.max(width, height));
    return { width: Math.round(width * scale), height: Math.round(height * scale) };
  }
  return probed.turned ? { width: height, height: width } : { width, height };
}

/** A media box before and after load: `width` px at most, never wider than its column. */
export interface MediaBox {
  width: number;
  /** Width over height; null when the height is fixed. */
  ratio: number | null;
  height: number | null;
  minHeight: number | null;
}

export const SINGLE_MAX_HEIGHT = 320;
export const SINGLE_MIN_HEIGHT = 120;
export const ROW_HEIGHT = 160;
export const RESULT_MAX_HEIGHT = 448;
/** The smallest a tile's button may be. */
const MIN_WIDTH = 44;
const UNKNOWN_RATIO = 16 / 9;

/** The box of a picture drawn at its own size within a height range; unknown sizes take 16:9. */
function fittedBox(size: MediaSize | null, maxHeight: number, minHeight: number): MediaBox {
  const height = size ? Math.min(maxHeight, Math.max(minHeight, size.height)) : maxHeight;
  const natural = size ? size.width / size.height : UNKNOWN_RATIO;
  const width = Math.max(MIN_WIDTH, Math.round(height * natural));
  return { width, ratio: width / height, height: null, minHeight: minHeight || null };
}

export function singleImageBox(size: MediaSize | null): MediaBox {
  return fittedBox(size, SINGLE_MAX_HEIGHT, SINGLE_MIN_HEIGHT);
}

export function resultImageBox(size: MediaSize | null): MediaBox {
  return fittedBox(size, RESULT_MAX_HEIGHT, 0);
}

export function viewedImageBox(size: MediaSize | null, single = true): MediaBox {
  if (!single) return { width: 192, ratio: null, height: 144, minHeight: null };
  const natural = size ?? { width: 192, height: 144 };
  const scale = Math.min(1, 280 / natural.width, 144 / natural.height);
  const width = natural.width * scale;
  return { width, ratio: null, height: 144, minHeight: null };
}

/** A gallery tile: one row height, the width follows the picture. */
export function rowImageBox(size: MediaSize | null): MediaBox {
  const natural = size ? size.width / size.height : UNKNOWN_RATIO;
  return { width: Math.max(MIN_WIDTH, Math.round(ROW_HEIGHT * natural)), ratio: null, height: ROW_HEIGHT, minHeight: null };
}

/** What CSS lays out for `box` in a column of `available` px. */
export function renderedBox(box: MediaBox, available: number): MediaSize {
  const width = Math.min(available, box.width);
  const height = box.height ?? Math.max(box.minHeight ?? 0, width / (box.ratio ?? UNKNOWN_RATIO));
  return { width, height };
}

/** `aspect-ratio` of a full-width stage (video, comparison); undefined keeps its 16:9 default. */
export function stageRatio(size: MediaSize | null): string | undefined {
  return size ? `${size.width} / ${size.height}` : undefined;
}
