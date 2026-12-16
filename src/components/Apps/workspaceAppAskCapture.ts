import { invoke } from "../../lib/bridge";
import { nativeBridge } from "../../lib/nativeBridge";
import { parseCompositeTabId } from "../../lib/remoteTabTransport";
import { composerAttachmentHandoff } from "../Terminal/composerAttachmentHandoff";
import {
  APP_ASK_IMAGE_MAX_BYTES,
  APP_ASK_NO_SCREENSHOT_NOTE,
  toWindowCaptureRect,
  type AppAskRegion,
  type WindowRegionCaptureRect,
} from "./workspaceAppAskModel";

export interface AppAskCapturedScreenshot {
  bytes: number[];
  thumbnail: string | null;
}

export interface AppAskCaptureOutcome {
  screenshot: AppAskCapturedScreenshot | null;
  note: string | null;
}

export interface AppAskCaptureDeps {
  captureWindowRegion?: ((rect: WindowRegionCaptureRect) => Promise<number[]>) | null;
  createThumbnail?: (bytes: number[]) => Promise<string | null>;
}

const THUMB_MAX_SIDE = 64;

function bytesToBase64(bytes: readonly number[]): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.slice(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return typeof btoa === "function" ? btoa(binary) : "";
}

async function buildThumbnailFromPng(bytes: number[]): Promise<string | null> {
  if (bytes.length === 0) return null;
  if (typeof Blob === "undefined" || typeof document === "undefined") {
    const encoded = bytesToBase64(bytes);
    return encoded ? `data:image/png;base64,${encoded}` : null;
  }
  try {
    const blob = new Blob([new Uint8Array(bytes)], { type: "image/png" });
    if (typeof createImageBitmap === "function") {
      const bitmap = await createImageBitmap(blob);
      try {
        const scale = Math.min(1, THUMB_MAX_SIDE / Math.max(1, bitmap.width, bitmap.height));
        const canvas = document.createElement("canvas");
        try {
          canvas.width = Math.max(1, Math.round(bitmap.width * scale));
          canvas.height = Math.max(1, Math.round(bitmap.height * scale));
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            return canvas.toDataURL("image/jpeg", 0.65);
          }
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
      } finally {
        bitmap.close();
      }
    }
  } catch {
    // Fall back to direct PNG data URL when canvas/bitmap decode is unavailable.
  }
  const encoded = bytesToBase64(bytes);
  return encoded ? `data:image/png;base64,${encoded}` : null;
}

export async function captureWorkspaceAppRegion(
  target: Pick<HTMLElement, "getBoundingClientRect"> | null,
  region: AppAskRegion,
  deps?: AppAskCaptureDeps,
): Promise<AppAskCaptureOutcome> {
  const captureFn =
    deps && "captureWindowRegion" in deps
      ? deps.captureWindowRegion
      : nativeBridge.captureWindowRegion;
  if (!captureFn || !target) {
    return { screenshot: null, note: APP_ASK_NO_SCREENSHOT_NOTE };
  }
  const viewport = {
    width: typeof window !== "undefined" ? window.innerWidth : region.frameWidth,
    height: typeof window !== "undefined" ? window.innerHeight : region.frameHeight,
  };
  const rect = toWindowCaptureRect(target.getBoundingClientRect(), region, viewport);
  if (!rect) {
    return { screenshot: null, note: APP_ASK_NO_SCREENSHOT_NOTE };
  }
  try {
    const raw = await captureFn(rect);
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > APP_ASK_IMAGE_MAX_BYTES) {
      return { screenshot: null, note: APP_ASK_NO_SCREENSHOT_NOTE };
    }
    const makeThumb = deps?.createThumbnail ?? buildThumbnailFromPng;
    const thumbnail = await makeThumb(raw).catch(() => null);
    return { screenshot: { bytes: raw, thumbnail }, note: null };
  } catch {
    return { screenshot: null, note: APP_ASK_NO_SCREENSHOT_NOTE };
  }
}

export async function persistWorkspaceAppAskImage(
  bytes: number[],
  targetSendTabId: string,
): Promise<string> {
  if (bytes.length === 0 || bytes.length > APP_ASK_IMAGE_MAX_BYTES) {
    throw new Error("Screenshot exceeds the size limit");
  }
  const localPath = await invoke<string>("save_clipboard_image", { bytes, ext: "png" });
  const remote = parseCompositeTabId(targetSendTabId);
  if (!remote) return localPath;
  const transferred = await composerAttachmentHandoff.transfer({
    peerId: remote.peerId,
    ordinaryTabId: remote.remoteTabId,
    path: localPath,
    kind: "file",
  });
  return transferred.path;
}
