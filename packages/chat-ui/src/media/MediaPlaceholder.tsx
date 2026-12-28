import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Image, ImageOff } from "lucide-react";
import { t } from "@codeterm/chat-core";
import { DeferredLoader } from "../DeferredLoader";
import "./mediaPlaceholder.css";

/**
 * Whether media at `src` is on screen yet. It shows as soon as it is decoded, and cross-fades
 * only when the loading animation was actually visible.
 */
export function useMediaReveal(src: string | null | undefined) {
  const [decoded, setDecoded] = useState<string | null>(null);
  const [faded, setFaded] = useState<string | null>(null);
  const waited = useRef(false);
  const revealed = Boolean(src) && decoded === src;
  const fading = revealed && waited.current && faded !== src;
  return {
    revealed,
    /** The placeholder stays under the media until the fade ends. */
    covered: !revealed || fading,
    fading,
    className: revealed ? (fading ? "ct-media-reveal ct-media-reveal--fading" : "ct-media-reveal") : "ct-media-reveal ct-media-reveal--held",
    onDecoded: () => setDecoded(src ?? null),
    onWaited: () => { waited.current = true; },
    onFaded: () => { waited.current = false; setFaded(src ?? null); },
  };
}

/**
 * Fills its positioned parent; it shows only after the usual loader delay. Without a `label`, or
 * while the media fades in over it, it is decoration that assistive tech skips.
 */
export function MediaLoading({ label, onShown, leaving = false }: { label?: string; onShown?: () => void; leaving?: boolean }) {
  const announced = Boolean(label) && !leaving;
  return (
    <DeferredLoader
      state="present"
      role={announced ? "status" : undefined}
      aria-label={announced && label ? t("Loading {label}", { label }) : undefined}
      aria-hidden={announced ? undefined : true}
      className="ct-media-loading"
      onAnimationStart={(event) => { if (event.target === event.currentTarget) onShown?.(); }}
    >
      <Image size={24} aria-hidden className="opacity-40" />
    </DeferredLoader>
  );
}

/** The same box when the media cannot be shown: a still icon and a calm reason. */
export function MediaUnavailable({ name, kind = "Image", reason, title, children, style }: {
  name: string;
  kind?: "Image" | "Video" | "Comparison";
  reason?: string;
  title?: string;
  children?: ReactNode;
  style?: CSSProperties;
}) {
  return (
    <span role="status" aria-label={t("{name} not available", { name })} title={title ?? reason} className="ct-media-unavailable" style={style}>
      <ImageOff size={18} aria-hidden className="shrink-0 opacity-70" />
      <span style={{ color: "var(--ct-fg)" }}>{kind === "Video" ? t("Video not available") : kind === "Comparison" ? t("Comparison not available") : t("Image not available")}</span>
      {reason && <span role="alert" className="ct-media-unavailable__reason">{reason}</span>}
      {children}
    </span>
  );
}
