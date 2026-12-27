import { Suspense, lazy, useRef, useState } from "react";
import { t } from "@codeterm/chat-core";
import { Box, Play } from "lucide-react";
import { useLocalArtifactTabId } from "../LocalArtifactScope";
import { useFullscreenViewer } from "../FullscreenOverlay";
import { useMediaLease } from "./mediaLease";
import {
  MediaErrorNotice,
  MediaFullscreenLightbox,
  MediaHeaderActions,
  mediaTitle,
  useMediaInspectAction,
} from "./mediaBlockShared";
import "./mediaBlocks.css";

let viewportModulePromise: Promise<typeof import("./Model3dViewport")> | null = null;

export function preloadModel3dViewport(): Promise<typeof import("./Model3dViewport")> {
  if (!viewportModulePromise) {
    viewportModulePromise = import("./Model3dViewport").catch((error) => {
      viewportModulePromise = null;
      throw error;
    });
  }
  return viewportModulePromise;
}

const LazyModel3dViewport = lazy(preloadModel3dViewport);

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
  bare = false,
  inspector = false,
  autoMount = false,
  onOpen,
  source,
}: Model3dBlockProps) {
  const tabId = useLocalArtifactTabId();
  const inFullscreen = Boolean(useFullscreenViewer());
  const title = mediaTitle(label, src);
  const cardRef = useRef<HTMLElement>(null);
  const [mounted, setMounted] = useState(Boolean(autoMount));
  const [fullscreen, setFullscreen] = useState(false);
  const [snapshot, setSnapshot] = useState<string | null>(null);
  const posterLease = useMediaLease(poster, Boolean(poster) && !snapshot && !mounted);
  const modelLease = useMediaLease(src, mounted);
  const inspectAction = useMediaInspectAction("model3d");

  const previewImage = snapshot ?? posterLease.url;

  const handleMount = () => {
    setMounted(true);
    onOpen?.();
  };

  const handleInspect = () => {
    setMounted(false);
    inspectAction.inspect({ kind: "model3d", tabId, src, poster, clip, label, meta, source });
  };

  const handleFullscreen = () => {
    setMounted(false);
    setFullscreen(true);
    onOpen?.();
  };

  return (
    <section
      ref={cardRef}
      data-testid="chat-ds-model3d"
      aria-label={t("3D model: {title}", { title })}
      className={`ct-media-card${bare ? " ct-media-card--bare" : ""}${inspector ? " ct-media-card--inspector" : ""}`}
    >
      {!bare && (
        <header className="ct-media-card__header">
          <Box size={14} aria-hidden className="shrink-0 opacity-70" />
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
              setSnapshot(null);
              if (mounted) modelLease.retry();
              else if (poster) posterLease.retry();
            }}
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
          <div className="ct-media-3d__stage">
            <MediaErrorNotice message={modelLease.error} onRetry={modelLease.retry} />
          </div>
        ) : (
          <div role="status" className="ct-media-3d__stage text-xs text-[var(--ct-muted-fg)]">Preparing 3D stream…</div>
        )
      ) : (
        <div className="ct-media-3d__stage" data-testid="model3d-poster-card">
          {previewImage ? (
            <>
              <img className="ct-media-3d__poster" src={previewImage} alt={t("Preview of {title}", { title })} draggable={false} onLoad={posterLease.loaded} onError={posterLease.renew} />
              <div className="ct-media-3d__overlay">
                <button
                  type="button"
                  className="ct-media-btn ct-media-btn--primary ct-media-3d__launch"
                  aria-label={t("Load 3D viewer for {title}", { title })}
                  onClick={handleMount}
                >
                  <Play size={12} fill="currentColor" aria-hidden />
                  <span>3D</span>
                </button>
              </div>
            </>
          ) : (
            <div className="ct-media-3d__placeholder">
              <Box size={32} aria-hidden />
              <span className="text-xs font-medium text-[var(--ct-fg)]">{title}</span>
              <button
                type="button"
                className="ct-media-btn ct-media-btn--primary ct-media-3d__launch"
                aria-label={t("Load 3D viewer for {title}", { title })}
                onClick={handleMount}
              >
                <Play size={12} fill="currentColor" aria-hidden />
                <span>3D</span>
              </button>
            </div>
          )}
        </div>
      )}
      {!bare && !inspector && !inFullscreen && fullscreen && (
        <MediaFullscreenLightbox
          open={fullscreen}
          onClose={() => setFullscreen(false)}
          returnFocusRef={cardRef}
          icon={<Box size={14} />}
          label={title}
          meta={meta}
          path={src}
          tabId={tabId}
        >
          <Model3dBlock src={src} poster={poster} clip={clip} label={label} meta={meta} bare inspector autoMount source={source} />
        </MediaFullscreenLightbox>
      )}
    </section>
  );
}
