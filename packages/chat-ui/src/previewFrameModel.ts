export const DOCUMENT_PREVIEW_CAP = 176;
export const PHONE_DOCUMENT_PREVIEW_CAP = 160;
export const HTML_PREVIEW_CAP = 320;

export function previewFrameHeight(cap: number, needed?: number): number {
  return needed !== undefined && Number.isFinite(needed) && needed > 0
    ? Math.max(80, Math.min(cap, Math.ceil(needed))) : cap;
}

export function previewOverflows(scrollHeight: number, clientHeight: number, scrollTop = 0): boolean {
  return clientHeight > 0 && scrollHeight - clientHeight - Math.max(0, scrollTop) > 1;
}

export class PreviewFrameMemory {
  private readonly values = new Map<string, number>();
  constructor(private readonly capacity = 2000) {}

  read(key: string): number | undefined { return this.values.get(key); }

  remember(key: string, value: number): void {
    if (!Number.isFinite(value) || value <= 0) return;
    this.values.delete(key);
    this.values.set(key, value);
    if (this.values.size > this.capacity) {
      const oldest = this.values.keys().next().value;
      if (oldest !== undefined) this.values.delete(oldest);
    }
  }

  reserve(key: string, cap: number, needed?: number): number {
    const previous = this.read(key);
    if (previous !== undefined) return previous;
    const height = previewFrameHeight(cap, needed);
    this.remember(key, height);
    return height;
  }
}

export const previewFrameReservations = new PreviewFrameMemory();
export const htmlPreviewMeasurements = new PreviewFrameMemory();
