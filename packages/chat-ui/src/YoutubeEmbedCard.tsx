import React, { useEffect, useId, useState } from "react";
import { ExternalLink, Play, VideoOff, X } from "lucide-react";
import {
  formatYoutubeTimestamp,
  t,
  youtubeEmbedUrl,
  youtubeThumbnailUrl,
  youtubeWatchUrl,
  type YoutubeMarker,
} from "@codeterm/chat-core";
import { MarkdownLink } from "./MarkdownLink";
import { mediaCoordinator } from "./blocks/mediaCoordinator";

export interface YoutubeEmbedCardProps {
  marker: YoutubeMarker;
}

export const YoutubeEmbedCard = React.memo(function YoutubeEmbedCard({ marker }: YoutubeEmbedCardProps) {
  const playerId = useId();
  const [playing, setPlaying] = useState(false);
  const [thumbFailed, setThumbFailed] = useState(false);

  useEffect(() => {
    setPlaying(false);
    setThumbFailed(false);
  }, [marker.videoId]);

  useEffect(() => {
    if (!playing) return;
    mediaCoordinator.notifyPlay(playerId);
    return mediaCoordinator.registerPlayback({
      id: playerId,
      kind: "video",
      pause: () => setPlaying(false),
    });
  }, [playing, playerId]);

  const title = marker.title?.trim();
  const startSeconds = marker.startSeconds && marker.startSeconds > 0 ? marker.startSeconds : undefined;
  const timestamp = startSeconds ? formatYoutubeTimestamp(startSeconds) : null;
  const thumbUrl = youtubeThumbnailUrl(marker.videoId);
  const watchUrl = youtubeWatchUrl(marker.videoId, startSeconds);
  const embedUrl = playing ? youtubeEmbedUrl(marker.videoId, startSeconds) : null;
  const playLabel = title ? t("Play YouTube video: {title}", { title }) : t("Play YouTube video");

  return (
    <span
      data-testid="chat-youtube-card"
      data-youtube-id={marker.videoId}
      data-youtube-state={playing ? "playing" : "poster"}
      className="my-2 block w-full max-w-[520px] overflow-hidden rounded-xl border border-[var(--ct-border)] bg-[var(--ct-surface)] whitespace-normal not-italic select-none"
    >
      <span
        className="flex min-w-0 items-center gap-2 border-b px-3 py-1.5 text-xs"
        style={{
          borderColor: "var(--ct-border)",
          color: "var(--ct-fg)",
        }}
      >
        <span
          aria-hidden="true"
          className="inline-flex h-4 w-5 shrink-0 items-center justify-center rounded-[4px] bg-[#ff0033] text-white"
        >
          <Play size={9} fill="currentColor" strokeWidth={0} className="translate-x-[0.5px]" />
        </span>
        <span className="min-w-0 flex-1 truncate font-medium" title={title ?? watchUrl}>
          {/* i18n-ignore: product brand name */}
          {title ?? "YouTube"}
        </span>
        {timestamp && (
          <span
            data-testid="chat-youtube-header-timestamp"
            className="shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] tabular-nums"
            style={{
              background: "color-mix(in srgb, var(--ct-fg) 8%, transparent)",
              color: "var(--ct-muted-fg)",
            }}
          >
            {timestamp}
          </span>
        )}
        <MarkdownLink
          href={watchUrl}
          data-testid="chat-youtube-external-link"
          aria-label={t("Open on YouTube")}
          title={t("Open on YouTube")}
          className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] no-underline transition-colors hover:bg-[color-mix(in_srgb,var(--ct-fg)_10%,transparent)]"
          style={{ color: "var(--ct-muted-fg)" }}
          onClick={(event) => event.stopPropagation()}
        >
          <ExternalLink size={11} aria-hidden="true" />
          <span>Open on YouTube</span>
        </MarkdownLink>
        {playing && (
          <button
            type="button"
            data-testid="chat-youtube-unload"
            aria-label="Unload player"
            title="Unload player"
            onClick={(event) => {
              event.stopPropagation();
              setPlaying(false);
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors hover:bg-[color-mix(in_srgb,var(--ct-fg)_10%,transparent)]"
            style={{ color: "var(--ct-muted-fg)" }}
          >
            <X size={12} aria-hidden="true" />
            <span>Unload</span>
          </button>
        )}
      </span>

      <span className="relative block aspect-video w-full overflow-hidden bg-[#0c0e12]">
        {playing && embedUrl ? (
          <iframe
            data-testid="chat-youtube-iframe"
            className="block h-full w-full border-0"
            src={embedUrl}
            title={title ?? t("YouTube video player")}
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
            allowFullScreen
            referrerPolicy="strict-origin-when-cross-origin"
          />
        ) : (
          <button
            type="button"
            data-testid="chat-youtube-play"
            aria-label={playLabel}
            onClick={(event) => {
              event.stopPropagation();
              setPlaying(true);
            }}
            className="group/yt relative flex h-full w-full cursor-pointer items-center justify-center border-0 bg-transparent p-0 text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--ct-accent)]"
          >
            {!thumbFailed ? (
              <img
                data-testid="chat-youtube-thumb"
                src={thumbUrl}
                alt={title ?? t("YouTube video thumbnail")}
                loading="lazy"
                decoding="async"
                referrerPolicy="no-referrer"
                onError={() => setThumbFailed(true)}
                className="block h-full w-full object-cover transition-transform duration-200 group-hover/yt:scale-[1.02]"
              />
            ) : (
              <span
                data-testid="chat-youtube-thumb-fallback"
                className="flex h-full w-full flex-col items-center justify-center gap-2 bg-gradient-to-br from-[#161b24] via-[#10141c] to-[#0a0d12] text-xs text-white/60"
              >
                <VideoOff size={22} aria-hidden="true" className="opacity-60" />
                <span>Click to play on YouTube</span>
              </span>
            )}
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/55 via-black/15 to-black/20 transition-opacity duration-150 group-hover/yt:opacity-90"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute flex h-12 w-16 items-center justify-center rounded-2xl bg-black/75 text-white shadow-lg ring-1 ring-white/20 backdrop-blur-sm transition-all duration-150 group-hover/yt:scale-105 group-hover/yt:bg-[#ff0033]"
            >
              <Play size={22} fill="currentColor" strokeWidth={0} className="translate-x-[1.5px]" />
            </span>
            {timestamp && (
              <span
                data-testid="chat-youtube-timestamp"
                className="pointer-events-none absolute right-2.5 bottom-2.5 rounded-md bg-black/80 px-1.5 py-0.5 font-mono text-[11px] font-medium text-white tabular-nums ring-1 ring-white/10"
              >
                {timestamp}
              </span>
            )}
          </button>
        )}
      </span>
    </span>
  );
});
