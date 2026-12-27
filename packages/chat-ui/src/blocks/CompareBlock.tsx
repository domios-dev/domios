import React, { useRef, useState, type CSSProperties } from "react";
import { t } from "@codeterm/chat-core";
import { Columns2, MoveHorizontal, RefreshCw } from "lucide-react";
import { useLocalArtifactTabId } from "../LocalArtifactScope";
import { useFullscreenViewer } from "../FullscreenOverlay";
import { useMediaLease } from "./mediaLease";
import { MediaLoading, MediaUnavailable, useMediaReveal } from "../media/MediaPlaceholder";
import { stageRatio } from "../media/mediaSizeModel";
import { rememberMediaSize, useMediaSize, useShownSize } from "../media/mediaSizeStore";
import {
  MediaFullscreenLightbox,
  MediaHeaderActions,
  mediaTitle,
  useMediaInspectAction,
} from "./mediaBlockShared";
import "./mediaBlocks.css";

export interface CompareBlockProps {
  before: string;
  after: string;
  label?: string;
  meta?: string;
  pick?: string;
  bare?: boolean;
  inspector?: boolean;
  onOpen?: () => void;
  source?: string;
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

export function CompareBlock({
  before,
  after,
  label,
  meta,
  bare = false,
  inspector = false,
  onOpen,
  source,
}: CompareBlockProps) {
  const tabId = useLocalArtifactTabId();
  const inFullscreen = Boolean(useFullscreenViewer());
  const title = mediaTitle(label, after);
  const beforeLease = useMediaLease(before);
  const afterLease = useMediaLease(after);
  const cardRef = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const [percent, setPercent] = useState(50);
  const [fullscreen, setFullscreen] = useState(false);
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null);
  const inspectAction = useMediaInspectAction("compare");

  const updateFromClientX = (clientX: number) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    setPercent(clampPercent(((clientX - rect.left) / rect.width) * 100));
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    draggingRef.current = true;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    updateFromClientX(event.clientX);
    onOpen?.();
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    updateFromClientX(event.clientX);
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 1 : 5;
    if (event.key === "ArrowLeft" || event.code === "ArrowLeft") {
      event.preventDefault();
      setPercent((current) => clampPercent(current - step));
    } else if (event.key === "ArrowRight" || event.code === "ArrowRight") {
      event.preventDefault();
      setPercent((current) => clampPercent(current + step));
    } else if (event.key === "Home" || event.code === "Home") {
      event.preventDefault();
      setPercent(0);
    } else if (event.key === "End" || event.code === "End") {
      event.preventDefault();
      setPercent(100);
    }
  };

  const ready = beforeLease.status === "ready" && afterLease.status === "ready";
  const failed = beforeLease.status === "error" ? beforeLease : afterLease.status === "error" ? afterLease : null;
  const undecodable = ready && (brokenUrl === beforeLease.url || brokenUrl === afterLease.url);
  // The stage takes the "after" picture's shape and keeps it from loading to failure.
  const sized = useMediaSize(after, "original");
  const pair = ready ? `${beforeLease.url} ${afterLease.url}` : undefined;
  const shown = useMediaReveal(pair);
  const size = useShownSize(sized.size, shown.revealed);
  const decoded = useRef(new Set<string>());
  const reason = undecodable ? t("This image could not be shown. It may be damaged or in an unsupported format.") : failed?.error;
  const stageStyle = { "--ct-media-ratio": stageRatio(size) } as CSSProperties;

  const handleLoaded = (url: string | null) => {
    if (url) decoded.current.add(url);
    if ([beforeLease.url, afterLease.url].every((each) => each && decoded.current.has(each))) shown.onDecoded();
  };

  const handleInspect = () => {
    inspectAction.inspect({ kind: "compare", tabId, before, after, label, meta, source });
  };

  const retryBoth = () => {
    setBrokenUrl(null);
    beforeLease.retry();
    afterLease.retry();
  };

  return (
    <section
      ref={cardRef}
      data-testid="chat-ds-compare"
      aria-label={t("Compare: {title}", { title })}
      className={`ct-media-card${bare ? " ct-media-card--bare" : ""}${inspector ? " ct-media-card--inspector" : ""}`}
    >
      {!bare && (
        <header className="ct-media-card__header">
          <Columns2 size={14} aria-hidden className="shrink-0 opacity-70" />
          <span className="ct-media-card__title" title={t("{before} vs {after}", { before, after })}>{title}</span>
          {meta && <span className="ct-media-card__meta">{meta}</span>}
          <MediaHeaderActions
            label={title}
            path={after}
            tabId={tabId}
            showInspect={!inspector && !inFullscreen && inspectAction.canInspect}
            onInspect={handleInspect}
            showFullscreen={!inspector && !inFullscreen}
            onFullscreen={() => {
              setFullscreen(true);
              onOpen?.();
            }}
            onRefresh={retryBoth}
          />
        </header>
      )}
      {reason ? (
        <div className="ct-media-compare__stage ct-media-compare__stage--unavailable" style={stageStyle}>
          <MediaUnavailable name={title} kind="Comparison" reason={reason}>
            <button type="button" className="ct-media-btn" onClick={retryBoth} aria-label="Retry loading media">
              <RefreshCw size={12} aria-hidden />
              <span>Retry</span>
            </button>
          </MediaUnavailable>
        </div>
      ) : (
        <div
          ref={stageRef}
          className={`ct-media-compare__stage${sized.unsized && !shown.revealed ? " ct-media-frame--unsized" : ""}`}
          style={stageStyle}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
        >
          {shown.covered && <MediaLoading label={title} leaving={shown.fading} onShown={shown.onWaited} />}
          {ready && (
            <div className={`absolute inset-0 ${shown.className}`} onAnimationEnd={shown.onFaded}>
              <img
                className="ct-media-compare__img"
                src={afterLease.url}
                alt={t("After: {title}", { title })}
                draggable={false}
                onLoad={(event) => {
                  afterLease.loaded();
                  const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
                  rememberMediaSize("original", tabId, after, { width, height });
                  handleLoaded(afterLease.url);
                }}
                onError={() => { if (!afterLease.renew()) setBrokenUrl(afterLease.url); }}
              />
              <div
                className="ct-media-compare__before"
                style={{ clipPath: `inset(0 ${100 - percent}% 0 0)` }}
              >
                <img
                  className="ct-media-compare__img"
                  src={beforeLease.url}
                  alt={t("Before: {title}", { title })}
                  draggable={false}
                  onLoad={() => { beforeLease.loaded(); handleLoaded(beforeLease.url); }}
                  onError={() => { if (!beforeLease.renew()) setBrokenUrl(beforeLease.url); }}
                />
              </div>
              <span className="ct-media-compare__badge ct-media-compare__badge--before">Before</span>
              <span className="ct-media-compare__badge ct-media-compare__badge--after">After</span>
              <div className="ct-media-compare__divider" style={{ left: `${percent}%` }} aria-hidden />
              <div
                role="slider"
                tabIndex={0}
                aria-label={t("Compare {title}", { title })}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(percent)}
                className="ct-media-compare__handle"
                style={{ left: `${percent}%` }}
                onKeyDown={handleKeyDown}
              >
                <MoveHorizontal size={14} aria-hidden />
              </div>
            </div>
          )}
        </div>
      )}
      {!bare && !inspector && !inFullscreen && fullscreen && (
        <MediaFullscreenLightbox
          open={fullscreen}
          onClose={() => setFullscreen(false)}
          returnFocusRef={cardRef}
          icon={<Columns2 size={14} />}
          label={title}
          meta={meta}
          path={after}
          tabId={tabId}
          onRefresh={retryBoth}
        >
          <CompareBlock before={before} after={after} label={label} meta={meta} bare inspector source={source} />
        </MediaFullscreenLightbox>
      )}
    </section>
  );
}
