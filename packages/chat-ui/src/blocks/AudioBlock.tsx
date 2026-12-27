import React, { useEffect, useId, useRef, useState } from "react";
import { t } from "@codeterm/chat-core";
import { Pause, Play, Volume2 } from "lucide-react";
import { useLocalArtifactTabId } from "../LocalArtifactScope";
import { mediaCoordinator } from "./mediaCoordinator";
import { useMediaLease } from "./mediaLease";
import { formatMediaTime, MediaErrorNotice, MediaHeaderActions, mediaTitle } from "./mediaBlockShared";
import "./mediaBlocks.css";

export interface AudioBlockProps {
  src: string;
  label?: string;
  meta?: string;
  pick?: string;
  bare?: boolean;
  onOpen?: () => void;
  source?: string;
}

export function AudioBlock({ src, label, meta, bare = false, onOpen }: AudioBlockProps) {
  const id = useId();
  const tabId = useLocalArtifactTabId();
  const title = mediaTitle(label, src);
  const lease = useMediaLease(src);
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playbackError, setPlaybackError] = useState<string | null>(null);

  useEffect(() => {
    const unregister = mediaCoordinator.registerPlayback({
      id,
      kind: "audio",
      pause: () => {
        const element = audioRef.current;
        if (element && !element.paused) element.pause();
        setPlaying(false);
      },
    });
    return () => {
      audioRef.current?.pause();
      unregister();
    };
  }, [id]);

  const togglePlayback = () => {
    const element = audioRef.current;
    if (!element || !lease.url) return;
    if (!element.paused) {
      element.pause();
      setPlaying(false);
      return;
    }
    setPlaybackError(null);
    mediaCoordinator.notifyPlay(id);
    onOpen?.();
    const attempt = element.play();
    if (attempt && typeof attempt.catch === "function") {
      void attempt.catch((failure: unknown) => {
        setPlaying(false);
        setPlaybackError(failure instanceof Error ? failure.message : String(failure));
      });
    }
  };

  const handleSeek = (event: React.ChangeEvent<HTMLInputElement>) => {
    const next = Number(event.target.value);
    setCurrentTime(next);
    if (audioRef.current && Number.isFinite(next)) {
      audioRef.current.currentTime = next;
    }
  };

  return (
    <section
      data-testid="chat-ds-audio"
      aria-label={t("Audio: {title}", { title })}
      className={`ct-media-card ct-media-audio${bare ? " ct-media-card--bare" : ""}`}
    >
      <audio
        ref={audioRef}
        src={lease.url ?? undefined}
        preload="metadata"
        onPlay={() => {
          mediaCoordinator.notifyPlay(id);
          setPlaying(true);
        }}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onLoadedMetadata={(event) => setDuration(event.currentTarget.duration || 0)}
        onDurationChange={(event) => setDuration(event.currentTarget.duration || 0)}
        onTimeUpdate={(event) => setCurrentTime(event.currentTarget.currentTime || 0)}
        onError={() => { if (!lease.renew()) setPlaybackError(t("Audio playback failed.")); }}
      />
      <div className="ct-media-audio__body">
        <button
          type="button"
          className="ct-media-audio__play"
          disabled={lease.status !== "ready"}
          aria-label={playing ? t("Pause {title}", { title }) : t("Play {title}", { title })}
          aria-pressed={playing}
          onClick={togglePlayback}
        >
          {playing ? <Pause size={14} aria-hidden /> : <Play size={14} aria-hidden />}
        </button>
        <div className="ct-media-audio__track">
          <div className="ct-media-audio__row">
            <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
              <Volume2 size={13} aria-hidden className="shrink-0 opacity-70" />
              <span className="truncate" title={src}>{title}</span>
            </span>
            <span className="ct-media-audio__time">
              {formatMediaTime(currentTime)} / {formatMediaTime(duration)}
            </span>
          </div>
          <input
            type="range"
            className="ct-media-audio__scrub"
            aria-label={t("Seek {title}", { title })}
            min={0}
            max={duration > 0 ? duration : 0}
            step={0.1}
            value={Math.min(currentTime, duration > 0 ? duration : 0)}
            disabled={lease.status !== "ready"}
            onChange={handleSeek}
          />
          {meta && <span className="ct-media-card__meta">{meta}</span>}
        </div>
        {!bare && (
          <MediaHeaderActions label={title} path={src} tabId={tabId} onRefresh={lease.retry} />
        )}
      </div>
      {lease.status === "error" && <MediaErrorNotice message={lease.error} onRetry={lease.retry} />}
      {playbackError && <MediaErrorNotice message={playbackError} />}
    </section>
  );
}
