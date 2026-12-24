import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ImageOff } from "lucide-react";
import { t } from "@codeterm/chat-core";
import { DeferredLoader } from "../DeferredLoader";
import "./mediaPlaceholder.css";

const NODES: [number, number][] = [
  [36, 96], [70, 52], [92, 126], [128, 84], [152, 34], [166, 138], [192, 76],
  [214, 120], [236, 44], [208, 158], [258, 96], [282, 140], [296, 62], [324, 104],
];
const LINKS: [number, number][] = [
  [0, 1], [0, 2], [1, 3], [2, 3], [1, 4], [3, 4], [3, 5], [2, 5], [3, 6], [4, 6], [4, 8], [6, 7],
  [5, 7], [6, 8], [6, 10], [7, 10], [7, 9], [5, 9], [8, 12], [8, 10], [10, 12], [10, 11], [10, 13], [11, 13], [12, 13],
];
/** The light crosses from the first node to the last in this share of its 2.4 s turn. */
const SWEEP_SECONDS = 1.6;

const Constellation = (
  <svg className="ct-media-net" viewBox="0 0 360 192" aria-hidden focusable="false">
    <path className="ct-media-net__links" d={LINKS.map(([a, b]) => `M${NODES[a].join(" ")}L${NODES[b].join(" ")}`).join("")} />
    {NODES.map(([x, y]) => (
      <g key={`${x}-${y}`}>
        <circle className="ct-media-net__dot" cx={x} cy={y} r={2.2} />
        <g className="ct-media-net__light" style={{ animationDelay: `${(((x - 36) / 288) * SWEEP_SECONDS).toFixed(2)}s` }}>
          <circle className="ct-media-net__halo" cx={x} cy={y} r={7.5} />
          <circle className="ct-media-net__core" cx={x} cy={y} r={2.4} />
        </g>
      </g>
    ))}
  </svg>
);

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
      {Constellation}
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
