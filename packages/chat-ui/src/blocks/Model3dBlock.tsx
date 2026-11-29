import { Suspense, lazy, useState } from "react";
import { Box, Play } from "lucide-react";
import { useLocalArtifactTabId } from "../LocalArtifactScope";
import { useFullscreenViewer } from "../FullscreenOverlay";
import { useMediaLease } from "./mediaLease";
import { MediaActionButtons, MediaErrorNotice, mediaTitle, useMediaInspectAction, useMediaPickAction } from "./mediaBlockShared";
import "./mediaBlocks.css";

const LazyModel3dViewport = lazy(() => import("./Model3dViewport"));

export interface Model3dBlockProps {
  src: string;
  poster?: string;
  clip?: string;
  label?: string;
  meta?: string;
  pick?: string;
  bare?: boolean;
  inspector?: boolean;
  autoMount?: boolean;
  onOpen?: () => void;
  source?: string;
}

export function Model3dBlock({
  src,
  poster,
  clip,
  label,
  meta,
  pick,
  bare = false,
  inspector = false,
  autoMount = false,
  onOpen,
  source,
}: Model3dBlockProps) {
  const tabId = useLocalArtifactTabId();
  const inFullscreen = Boolean(useFullscreenViewer());
  const title = mediaTitle(label, src);
  const [mounted, setMounted] = useState(Boolean(autoMount));
  const [snapshot, setSnapshot] = useState<string | null>(null);
  const posterLease = useMediaLease(poster, Boolean(poster) && !snapshot && !mounted);
  const modelLease = useMediaLease(src, mounted);
  const pickState = useMediaPickAction("model3d", pick, title, source);
  const inspectAction = useMediaInspectAction("model3d");

  const previewImage = snapshot ?? posterLease.url;

  const handleMount = () => {
    setMounted(true);
    onOpen?.();
  };

  const handleInspect = () => {
    setMounted(false);
    inspectAction.inspect({ kind: "model3d", tabId, src, poster, clip, label, meta, pick, source });
  };

  return (
    <section
      data-testid="chat-ds-model3d"
      aria-label={`3D model: ${title}`}
      className={`ct-media-card${bare ? " ct-media-card--bare" : ""}${inspector ? " ct-media-card--inspector" : ""}`}
    >
      {!bare && (
        <header className="ct-media-card__header">
          <Box size={14} aria-hidden className="shrink-0 opacity-70" />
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
      {mounted ? (
        modelLease.status === "ready" ? (
          <Suspense fallback={<div role="status" className="ct-media-3d__stage text-xs text-[var(--ct-muted-fg)]">Loading 3D engine…</div>}>
            <LazyModel3dViewport
              url={modelLease.url}
              clip={clip}
              title={title}
              onSuspend={(captured) => {
                if (captured) setSnapshot(captured);
                setMounted(false);
              }}
            />
          </Suspense>
        ) : modelLease.status === "error" ? (
          <MediaErrorNotice message={modelLease.error} onRetry={modelLease.retry} />
        ) : (
          <div role="status" className="ct-media-3d__stage text-xs text-[var(--ct-muted-fg)]">Preparing 3D stream…</div>
        )
      ) : (
        <div className="ct-media-3d__stage" data-testid="model3d-poster-card">
          {previewImage ? (
            <>
              <img className="ct-media-3d__poster" src={previewImage} alt={`Preview of ${title}`} draggable={false} />
              <div className="ct-media-3d__overlay">
                <button
                  type="button"
                  className="ct-media-btn ct-media-btn--primary"
                  aria-label={`Load 3D viewer for ${title}`}
                  onClick={handleMount}
                >
                  <Play size={12} aria-hidden />
                  <span>▶ 3D</span>
                </button>
              </div>
            </>
          ) : (
            <div className="ct-media-3d__placeholder">
              <Box size={32} aria-hidden />
              <span className="text-xs font-medium text-[var(--ct-fg)]">{title}</span>
              <button
                type="button"
                className="ct-media-btn ct-media-btn--primary"
                aria-label={`Load 3D viewer for ${title}`}
                onClick={handleMount}
              >
                <Play size={12} aria-hidden />
                <span>▶ 3D</span>
              </button>
            </div>
          )}
        </div>
      )}
      {pickState.error && <MediaErrorNotice message={pickState.error} />}
    </section>
  );
}
