import React, { useState } from 'react';
import { IconPhoto, IconPlayerPlay, IconX } from '@tabler/icons-react';

export interface PosterVideoPreviewProps {
  posterUrl: string | null;
  videoUrl: string | null;
  alt: string;
  isGrey?: boolean;
  className?: string;
}

/**
 * Contract-compliant embed media preview (§4 Media & Short Clip Preview Rule):
 * - Always renders a static poster <img> first (zero <video> mounted at rest).
 * - Mounts <video> ONLY after an explicit owner Play click (never preloads or autoplays).
 */
export const PosterVideoPreview: React.FC<PosterVideoPreviewProps> = ({
  posterUrl,
  videoUrl,
  alt,
  isGrey = false,
  className,
}) => {
  const [playingVideo, setPlayingVideo] = useState(false);
  const [imgError, setImgError] = useState(false);

  if (playingVideo && videoUrl) {
    return (
      <div className={className ? `vs-embed-media ${className}` : 'vs-embed-media'}>
        <video
          src={videoUrl}
          poster={posterUrl ?? undefined}
          controls
          playsInline
          autoPlay
          className="vs-embed-media-el"
          style={isGrey ? { filter: 'grayscale(1)' } : undefined}
          onEnded={() => setPlayingVideo(false)}
        />
        <button
          type="button"
          className="vs-embed-media-close"
          aria-label={`Stop preview for ${alt}`}
          title="Return to poster"
          onClick={(e) => {
            e.stopPropagation();
            setPlayingVideo(false);
          }}
        >
          <IconX size={12} stroke={2} />
        </button>
      </div>
    );
  }

  return (
    <div className={className ? `vs-embed-media ${className}` : 'vs-embed-media'}>
      {posterUrl && !imgError ? (
        <img
          src={posterUrl}
          alt={alt}
          loading="lazy"
          className="vs-embed-media-el"
          style={isGrey ? { filter: 'grayscale(1)' } : undefined}
          onError={() => setImgError(true)}
        />
      ) : (
        <div className="vs-embed-media-placeholder" aria-hidden="true">
          <IconPhoto size={18} stroke={1.6} />
        </div>
      )}

      {videoUrl && (
        <button
          type="button"
          className="vs-embed-play-btn"
          data-testid="embed-play-video-btn"
          aria-label={`Play preview for ${alt}`}
          title="Play preview"
          onClick={(e) => {
            e.stopPropagation();
            setPlayingVideo(true);
          }}
        >
          <IconPlayerPlay size={14} stroke={2} />
        </button>
      )}
    </div>
  );
};

export default PosterVideoPreview;
