import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { t } from "@codeterm/chat-core";
import { Film, RefreshCw } from "lucide-react";
import { useLocalArtifactTabId } from "../LocalArtifactScope";
import { useFullscreenViewer } from "../FullscreenOverlay";
import { mediaCoordinator } from "./mediaCoordinator";
import { useMediaLease } from "./mediaLease";
import { MediaLoading, MediaUnavailable, useMediaReveal } from "../media/MediaPlaceholder";
import { stageRatio } from "../media/mediaSizeModel";
import { rememberMediaSize, useMediaSize } from "../media/mediaSizeStore";
import {
  MediaErrorNotice,
  MediaFullscreenLightbox,
  MediaHeaderActions,
  mediaTitle,
  useMediaInspectAction,
} from "./mediaBlockShared";
import "./mediaBlocks.css";

export interface VideoBlockProps {
  src: string;
  poster?: string;
  label?: string;
  meta?: string;
  pick?: string;
  bare?: boolean;
  inspector?: boolean;
  onOpen?: () => void;
  source?: string;
}

export function VideoBlock({
  src,
  poster,
  label,
  meta,
  bare = false,
  inspector = false,
  onOpen,
  source,
}: VideoBlockProps) {
  const id = useId();
  const tabId = useLocalArtifactTabId();
  const inFullscreen = Boolean(useFullscreenViewer());
  const title = mediaTitle(label, src);
  const videoLease = useMediaLease(src);
  const posterLease = useMediaLease(poster, Boolean(poster));
  // A video keeps its first-paint shape for the whole view: 16:9 until its size is remembered.
  const sized = useMediaSize(src, "original", true);
  const shown = useMediaReveal(videoLease.url);
  const cardRef = useRef<HTMLElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const inspectAction = useMediaInspectAction("video");

  useEffect(() => {
    const unregister = mediaCoordinator.registerPlayback({
      id,
      kind: "video",
      pause: () => {
        const element = videoRef.current;
        if (element && !element.paused) element.pause();
      },
    });
    return () => {
      videoRef.current?.pause();
      unregister();
    };
  }, [id]);

  useEffect(() => {
    const container = cardRef.current;
    if (!container) return;
    return mediaCoordinator.observeOffscreen(container, () => {
      const element = videoRef.current;
      if (element && !element.paused) element.pause();
    });
  }, []);

  const handleInspect = () => {
    videoRef.current?.pause();
    inspectAction.inspect({ kind: "video", tabId, src, poster, label, meta, source });
  };

  const handleFullscreen = () => {
    videoRef.current?.pause();
    setFullscreen(true);
    onOpen?.();
  };

  return (
    <section
      ref={cardRef}
      data-testid="chat-ds-video"
      aria-label={t("Video: {title}", { title })}
      className={`ct-media-card${bare ? " ct-media-card--bare" : ""}${inspector ? " ct-media-card--inspector" : ""}`}
    >
      {!bare && (
        <header className="ct-media-card__header">
          <Film size={14} aria-hidden className="shrink-0 opacity-70" />
          <span className="ct-media-card__title" title={src}>{title}</span>
          {meta && <span className="ct-media-card__meta">{meta}</span>}
          <MediaHeaderActions
            label={title}
            path={src}
            tabId={tabId}
            showInspect={!inspector && !inFullscreen && inspectAction.canInspect}
            onInspect={handleInspect}
            showFullscreen={!inspector && !inFullscreen}
            onFullscreen={handleFullscreen}
            onRefresh={() => {
              videoLease.retry();
              if (poster) posterLease.retry();
            }}
          />
        </header>
      )}
      <div className="ct-media-video__stage" style={{ "--ct-media-ratio": stageRatio(sized.size) } as CSSProperties}>
        {videoLease.status === "error" ? (
          <MediaUnavailable name={title} kind={t("Video")} reason={videoLease.error}>
            <button type="button" className="ct-media-btn" onClick={videoLease.retry} aria-label="Retry loading media">
              <RefreshCw size={12} aria-hidden />
              <span>Retry</span>
            </button>
          </MediaUnavailable>
        ) : (
          <>
            {shown.covered && <MediaLoading label={title} leaving={shown.fading} onShown={shown.onWaited} />}
            {videoLease.status === "ready" && (
              // Held transparent until its first frame, so controls never draw over the animation.
              <video
                ref={videoRef}
                className={`ct-media-video__player ${shown.className}`}
                src={videoLease.url}
                poster={posterLease.url ?? undefined}
                controls
                preload="metadata"
                playsInline
                aria-label={title}
                onLoadedMetadata={(event) => {
                  const { videoWidth: width, videoHeight: height } = event.currentTarget;
                  rememberMediaSize("original", tabId, src, { width, height });
                }}
                onLoadedData={shown.onDecoded}
                // With `preload="metadata"` some engines stop before the first frame and fire only this.
                onSuspend={(event) => { if (event.currentTarget.readyState >= 1) shown.onDecoded(); }}
                onAnimationEnd={shown.onFaded}
                onPlay={() => {
                  shown.onDecoded();
                  setPlaybackError(null);
                  mediaCoordinator.notifyPlay(id);
                  onOpen?.();
                }}
                onError={() => { if (!videoLease.renew()) { shown.onDecoded(); setPlaybackError(t("Video playback failed.")); } }}
              />
            )}
          </>
        )}
      </div>
      {playbackError && <MediaErrorNotice message={playbackError} />}
      {!bare && !inspector && !inFullscreen && fullscreen && (
        <MediaFullscreenLightbox
          open={fullscreen}
          onClose={() => setFullscreen(false)}
          returnFocusRef={cardRef}
          icon={<Film size={14} />}
          label={title}
          meta={meta}
          path={src}
          tabId={tabId}
          onRefresh={() => {
            videoLease.retry();
            if (poster) posterLease.retry();
          }}
        >
          <VideoBlock src={src} poster={poster} label={label} meta={meta} bare inspector source={source} />
        </MediaFullscreenLightbox>
      )}
    </section>
  );
}
