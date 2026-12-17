import type { ScreenRect } from "./captureModel";

export interface CapturedDisplayFrame {
  imageUrl: string;
  width: number;
  height: number;
  canvas: HTMLCanvasElement;
  dispose: () => void;
}

/**
 * Acquires one frozen frame via `getDisplayMedia` and stops all stream tracks immediately
 * so nothing keeps recording while the person selects an area.
 */
export async function captureWebDisplayFrame(): Promise<CapturedDisplayFrame | null> {
  if (typeof navigator === "undefined" || typeof navigator.mediaDevices?.getDisplayMedia !== "function") {
    return null;
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: false,
    });
  } catch (error) {
    if (error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "AbortError")) {
      return null;
    }
    throw error;
  }

  try {
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    await new Promise<void>((resolve, reject) => {
      video.onloadeddata = () => resolve();
      video.onerror = () => reject(new Error("Could not read screen frame"));
      void video.play().catch(reject);
    });
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (width < 1 || height < 1) {
      return null;
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, width, height);
    video.srcObject = null;

    const blob = await canvasToPngBlob(canvas);
    const imageUrl = URL.createObjectURL(blob);
    return {
      imageUrl,
      width,
      height,
      canvas,
      dispose: () => {
        URL.revokeObjectURL(imageUrl);
        canvas.width = 0;
        canvas.height = 0;
      },
    };
  } finally {
    for (const track of stream.getTracks()) track.stop();
  }
}

export async function cropCanvasToPngBlob(
  source: HTMLCanvasElement,
  crop: ScreenRect,
): Promise<Blob> {
  const x = Math.max(0, Math.round(crop.x));
  const y = Math.max(0, Math.round(crop.y));
  const width = Math.max(1, Math.min(source.width - x, Math.round(crop.width)));
  const height = Math.max(1, Math.min(source.height - y, Math.round(crop.height)));
  const target = document.createElement("canvas");
  target.width = width;
  target.height = height;
  try {
    const ctx = target.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D context unavailable");
    ctx.drawImage(source, x, y, width, height, 0, 0, width, height);
    return await canvasToPngBlob(target);
  } finally {
    target.width = 0;
    target.height = 0;
  }
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("Failed to encode screenshot PNG"));
    }, "image/png");
  });
}
