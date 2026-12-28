import { useRef, useState, type CSSProperties, type ImgHTMLAttributes } from "react";
import { t } from "@codeterm/chat-core";
import { useChatRowUiScope } from "./chatRowUiState";
import { dataImageSize } from "./media/dataImageSize";
import { MediaReservations, singleImageBox } from "./media/mediaSizeModel";
import { MediaUnavailable } from "./media/MediaPlaceholder";
import "./chatImageFrame.css";

interface ImageSize {
  width: number;
  height: number;
}

const MAX_REMEMBERED_IMAGE_SIZES = 512;
const rememberedImageSizes = new Map<string, ImageSize>();
const reservations = new MediaReservations();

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
  reservations.clear();
}

/** Locks an image's current rendered height until its load/error settles through the viewport transaction. */
export function lockPendingChatImage(target: HTMLElement, force = false): boolean {
  if (target.tagName !== "IMG" || target.hasAttribute("data-chat-img-fixed")) return false;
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
  if (target.hasAttribute("data-chat-img-fixed")) return false;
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
  const row = useChatRowUiScope();
  const source = typeof props.src === "string" ? props.src.trim() : "";
  const width = Number(props.width);
  const height = Number(props.height);
  const givenWidth = style?.width ?? (Number.isFinite(width) && width > 0 ? width : undefined);
  const givenHeight = style?.height ?? (Number.isFinite(height) && height > 0 ? height : undefined);
  const exact = givenWidth !== undefined || givenHeight !== undefined;
  const reservationKey = `${row ?? ""}\0${source}`;
  const key = `${reservationKey}\0${givenWidth ?? ""}\0${givenHeight ?? ""}\0${style?.aspectRatio ?? ""}`;
  const held = useRef<{ key: string; size: ImageSize | null; exact: boolean; layout: Pick<CSSProperties, "width" | "height" | "aspectRatio"> } | null>(null);
  if (held.current?.key !== key) {
    const remembered = rememberedImageSizes.get(source) ?? dataImageSize(source);
    const known = row && (givenWidth === undefined || givenHeight === undefined)
      ? reservations.reserve(exact ? key : reservationKey, remembered)
      : remembered;
    const ratio = width > 0 && height > 0 ? width / height : known ? known.width / known.height : 16 / 9;
    const derivedWidth = givenHeight === undefined ? undefined : typeof givenHeight === "number" ? givenHeight * ratio : `calc(${givenHeight} * ${ratio})`;
    held.current = { key, size: known, exact,
      layout: { width: givenWidth ?? derivedWidth, height: givenHeight, aspectRatio: style?.aspectRatio ?? (exact ? ratio : undefined) } };
  }
  const size = held.current.size;
  const layout = held.current.layout;
  const box = held.current.exact
    ? { width: size?.width, ratio: size ? size.width / size.height : 16 / 9, minHeight: null }
    : singleImageBox(held.current.size);
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const broken = failed === source;
  const name = props.alt || t("Image");
  return <span className="ct-markdown-image-frame" style={{ width: layout.width ?? box.width, aspectRatio: layout.aspectRatio ?? box.ratio ?? undefined, minHeight: box.minHeight ?? undefined, height: layout.height }}>
    <img
      key={attempt}
      data-chat-img-fixed
      className={`ct-chat-image-edge ${className ?? ""}`}
      {...props}
      style={{ ...style, position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "contain", visibility: broken ? "hidden" : undefined }}
      onLoad={(event) => {
        const img = event.currentTarget;
        const activeSource = img.getAttribute("src")?.trim() || source;
        rememberChatImageSize(activeSource, img.naturalWidth, img.naturalHeight);
        onLoad?.(event);
      }}
      onError={(event) => { setFailed(source); onError?.(event); }}
    />
    {broken && <MediaUnavailable name={name}>
      <button type="button" className="ct-media-btn" onClick={() => { setFailed(null); setAttempt(value => value + 1); }}>{t("Try again")}</button>
    </MediaUnavailable>}
  </span>;
}
