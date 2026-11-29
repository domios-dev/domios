import { useEffect, useId, useRef, useState } from "react";
import { Film } from "lucide-react";
import { useLocalArtifactTabId } from "../LocalArtifactScope";
import { useFullscreenViewer } from "../FullscreenOverlay";
import { mediaCoordinator } from "./mediaCoordinator";
import { useMediaLease } from "./mediaLease";
import { MediaActionButtons, MediaErrorNotice, mediaTitle, useMediaInspectAction, useMediaPickAction } from "./mediaBlockShared";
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

export function VideoBlock({ src, poster, label, meta, pick, bare = false, inspector = false, onOpen, source }: VideoBlockProps) {
  const id = useId();
  const tabId = useLocalArtifactTabId();
  const inFullscreen = Boolean(useFullscreenViewer());
  const title = mediaTitle(label, src);
  const videoLease = useMediaLease(src);
  const posterLease = useMediaLease(poster, Boolean(poster));
  const cardRef = useRef<HTMLElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const pickState = useMediaPickAction("video", pick, title, source);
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
    inspectAction.inspect({ kind: "video", tabId, src, poster, label, meta, pick, source });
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
          <MediaActionButtons
            label={title}
            pick={pick}
            pickState={pickState}
            showInspect={!inspector && !inFullscreen && inspectAction.canInspect}
            onInspect={handleInspect}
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
            onError={() => setPlaybackError("Video playback failed.")}
          />
        )}
      </div>
      {videoLease.status === "error" && <MediaErrorNotice message={videoLease.error} onRetry={videoLease.retry} />}
      {playbackError && <MediaErrorNotice message={playbackError} />}
      {pickState.error && <MediaErrorNotice message={pickState.error} />}
    </section>
  );
}
