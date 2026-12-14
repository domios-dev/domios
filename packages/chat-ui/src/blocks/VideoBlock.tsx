import { useEffect, useId, useRef, useState } from "react";
import { Film } from "lucide-react";
import { useLocalArtifactTabId } from "../LocalArtifactScope";
import { useFullscreenViewer } from "../FullscreenOverlay";
import { mediaCoordinator } from "./mediaCoordinator";
import { useMediaLease } from "./mediaLease";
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
      aria-label={`Video: ${title}`}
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
      <div className="ct-media-video__stage">
        {videoLease.status === "loading" && (
          <div role="status" className="p-6 text-xs text-[var(--ct-muted-fg)]">Loading video…</div>
        )}
        {videoLease.status === "ready" && (
          <video
            ref={videoRef}
            className="ct-media-video__player"
            src={videoLease.url}
            poster={posterLease.url ?? undefined}
            controls
            preload="metadata"
            playsInline
            aria-label={title}
            onPlay={() => {
              setPlaybackError(null);
              mediaCoordinator.notifyPlay(id);
              onOpen?.();
            }}
            onLoadedMetadata={videoLease.loaded}
            onError={() => { if (!videoLease.renew()) setPlaybackError("Video playback failed."); }}
          />
        )}
      </div>
      {videoLease.status === "error" && <MediaErrorNotice message={videoLease.error} onRetry={videoLease.retry} />}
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
