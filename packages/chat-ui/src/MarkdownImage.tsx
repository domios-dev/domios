import { useLayoutEffect, useRef, type ImgHTMLAttributes } from "react";
import "./chatImageFrame.css";

interface ImageSize {
  width: number;
  height: number;
}

const MAX_REMEMBERED_IMAGE_SIZES = 512;
const rememberedImageSizes = new Map<string, ImageSize>();

export function rememberChatImageSize(src: string, width: number, height: number): void {
  if (!src || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
  rememberedImageSizes.delete(src);
  rememberedImageSizes.set(src, { width, height });
  if (rememberedImageSizes.size > MAX_REMEMBERED_IMAGE_SIZES) {
    const oldest = rememberedImageSizes.keys().next().value;
    if (oldest !== undefined) rememberedImageSizes.delete(oldest);
  }
}

export function clearRememberedChatImageSizes(): void {
  rememberedImageSizes.clear();
}

/** Locks an image's current rendered height until its load/error settles through the viewport transaction. */
export function lockPendingChatImage(target: HTMLElement, force = false): boolean {
  if (target.tagName !== "IMG") return false;
  const img = target as HTMLImageElement;
  if (img.dataset.chatImgPending != null) return false;
  if (img.hasAttribute("height") || img.style.height !== "") return false;
  const src = img.getAttribute("src")?.trim();
  const srcset = img.getAttribute("srcset")?.trim();
  if (!src && !srcset) return false;
  if (!force && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) return false;
  const currentHeight = img.getBoundingClientRect().height;
  img.dataset.chatImgPending = "pending";
  img.style.height = currentHeight > 0 ? `${currentHeight}px` : "0px";
  return true;
}

/** Releases a pending layout hold right before the chat viewport reconciles, so reveal and compensation stay atomic. */
export function unlockPendingChatImage(target: HTMLElement): boolean {
  const mode = target.dataset.chatImgPending;
  if (mode == null) return false;
  delete target.dataset.chatImgPending;
  if (mode === "pending") {
    target.style.height = "";
  } else {
    target.style.width = "";
    target.style.aspectRatio = "";
  }
  return true;
}

export function MarkdownImage({ onLoad, onError, className, style, ...props }: ImgHTMLAttributes<HTMLImageElement>) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  const source = typeof props.src === "string" ? props.src.trim() : "";
  const explicitSize = props.width != null || props.height != null || style?.height != null;

  useLayoutEffect(() => {
    const img = imgRef.current;
    if (!img || !source || explicitSize) return;
    unlockPendingChatImage(img);
    if (img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      rememberChatImageSize(source, img.naturalWidth, img.naturalHeight);
      return;
    }
    const cached = rememberedImageSizes.get(source);
    if (cached && style?.width == null && style?.aspectRatio == null) {
      img.dataset.chatImgPending = "cached";
      img.style.width = `${cached.width}px`;
      img.style.aspectRatio = `${cached.width} / ${cached.height}`;
      return;
    }
    img.dataset.chatImgPending = "pending";
    img.style.height = "0px";
  }, [explicitSize, source, style?.aspectRatio, style?.width]);

  return (
    <img
      ref={imgRef}
      className={`ct-chat-image-edge ${className ?? "my-1 inline-block h-auto max-w-full rounded"}`}
      style={style}
      {...props}
      onLoad={(event) => {
        const img = event.currentTarget;
        const activeSource = img.getAttribute("src")?.trim() || source;
        if (activeSource && img.naturalWidth > 0 && img.naturalHeight > 0) {
          rememberChatImageSize(activeSource, img.naturalWidth, img.naturalHeight);
        }
        unlockPendingChatImage(img);
        onLoad?.(event);
      }}
      onError={(event) => {
        unlockPendingChatImage(event.currentTarget);
        onError?.(event);
      }}
    />
  );
}
