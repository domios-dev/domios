import React, { useEffect, useMemo, useRef, useState } from 'react';
import { API_ROUTES } from '../../shared/api-contract';
import {
  DESTINATION_SAFE_ZONES,
  type AspectRatio,
  type CaptionCue,
  type CaptionWordTiming,
  type ClipOverlay,
  type StudioTheme,
} from '../../shared/schema';
import './overlays.css';

export interface OverlayRenderSafeArea {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface OverlayRenderContext {
  timeSec: number;
  cues: CaptionCue[];
  activeCues: CaptionCue[];
  words: CaptionWordTiming[];
  width: number;
  height: number;
  safeArea: OverlayRenderSafeArea;
  aspect: AspectRatio;
  theme: StudioTheme;
  fps: number;
  previewFallback: boolean;
}

export interface OverlayClipHostProps {
  clipId: string;
  projectSlug: string;
  overlay: ClipOverlay;
  timeSec: number;
  width: number;
  height: number;
  aspect: AspectRatio;
  theme: StudioTheme;
  fps: number;
  cues: readonly CaptionCue[];
  activeCues: readonly CaptionCue[];
  captureMode?: boolean;
  /** The project canvas. The overlay renders at this size and is scaled down to the stage, so it lays out
   *  exactly as it will export; a template that floors its own scale would otherwise grow on a small stage. */
  designWidth?: number;
  designHeight?: number;
}

const overlayHtmlCache = new Map<string, string>();
const overlayFetchInflight = new Map<string, Promise<string | null>>();

const SANDBOX_CSP_META =
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:;" />`;

const BRIDGE_SCRIPT = `<script>(function(){
  var pending = null;
  function invoke(payload) {
    if (!payload) return;
    if (typeof window.render === 'function') {
      try {
        window.render(payload.t, payload.params, payload.ctx);
      } catch (err) {
        // swallow overlay script errors cleanly inside sandbox
      }
    } else {
      pending = payload;
    }
  }
  window.addEventListener('message', function(ev) {
    var d = ev && ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'vs-overlay-render') {
      invoke(d);
    }
  });
  function signalReady() {
    if (pending) {
      var p = pending;
      pending = null;
      invoke(p);
    } else if (window.__VS_INITIAL_RENDER__) {
      invoke(window.__VS_INITIAL_RENDER__);
    }
    try {
      window.parent.postMessage({ type: 'vs-overlay-ready', clipId: window.__VS_OVERLAY_CLIP_ID__ || '' }, '*');
    } catch (e) {}
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', signalReady, { once: true });
  } else {
    signalReady();
  }
})();</script>`;

function escapeInlineJson(obj: unknown): string {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function buildSandboxedSrcDoc(
  rawHtml: string,
  clipId: string,
  initialPayload: { t: number; params: Record<string, unknown>; ctx: OverlayRenderContext },
): string {
  const transparentPrelude = `<style>html,body{background:transparent!important;margin:0;padding:0;}</style>`;
  const bootstrap = `<script>window.__VS_OVERLAY_CLIP_ID__=${escapeInlineJson(
    clipId,
  )};window.__VS_INITIAL_RENDER__=${escapeInlineJson(initialPayload)};</script>`;

  let html = rawHtml;
  if (/<head[^>]*>/i.test(html)) {
    html = html.replace(/<head([^>]*)>/i, `<head$1>${SANDBOX_CSP_META}${transparentPrelude}${bootstrap}`);
  } else {
    html = `${SANDBOX_CSP_META}${transparentPrelude}${bootstrap}${html}`;
  }

  if (/<\/body>/i.test(html)) {
    html = html.replace(/<\/body>/i, `${BRIDGE_SCRIPT}</body>`);
  } else {
    html = `${html}${BRIDGE_SCRIPT}`;
  }
  return html;
}

export function resolveMergedOverlayParams(overlay: ClipOverlay): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const def of overlay.manifest.params ?? []) {
    if (def.default !== undefined) {
      merged[def.key] = def.default;
    }
  }
  if (overlay.params && typeof overlay.params === 'object') {
    for (const [k, v] of Object.entries(overlay.params)) {
      if (v !== undefined) merged[k] = v;
    }
  }
  return merged;
}

export function computeOverlaySafeArea(
  aspect: AspectRatio,
  width: number,
  height: number,
): OverlayRenderSafeArea {
  const zone =
    aspect === '9:16'
      ? DESTINATION_SAFE_ZONES.short_9x16_cut
      : aspect === '4:5'
        ? DESTINATION_SAFE_ZONES.instagram_4x5_feed
        : aspect === '1:1'
          ? DESTINATION_SAFE_ZONES.square_1x1
          : DESTINATION_SAFE_ZONES.hero_16x9_master;

  const scaleX = width / Math.max(1, zone.width);
  const scaleY = height / Math.max(1, zone.height);
  return {
    top: Math.round(zone.topPx * scaleY),
    right: Math.round(zone.rightPx * scaleX),
    bottom: Math.round(zone.bottomPx * scaleY),
    left: Math.round(zone.leftPx * scaleX),
  };
}

function collectWordsFromCues(cues: readonly CaptionCue[]): CaptionWordTiming[] {
  const words: CaptionWordTiming[] = [];
  for (const cue of cues) {
    if (Array.isArray(cue.words) && cue.words.length > 0) {
      words.push(...cue.words);
    }
  }
  return words;
}

async function loadOverlayHtml(url: string): Promise<string | null> {
  const fetchUrl = url.includes('inline=1') ? url : `${url}${url.includes('?') ? '&' : '?'}inline=1`;
  const cached = overlayHtmlCache.get(fetchUrl);
  if (cached !== undefined) return cached;
  const inflight = overlayFetchInflight.get(fetchUrl);
  if (inflight) return inflight;

  const promise = fetch(fetchUrl)
    .then(async (res) => {
      if (!res.ok) return null;
      const text = await res.text();
      overlayHtmlCache.set(fetchUrl, text);
      return text;
    })
    .catch(() => null)
    .finally(() => {
      overlayFetchInflight.delete(fetchUrl);
    });

  overlayFetchInflight.set(fetchUrl, promise);
  return promise;
}

/**
 * The overlay lays out at the project canvas and is scaled down to the stage, so preview matches export.
 * Without this a template sees a ~300 px wide "frame", floors its own scale for legibility, and its text
 * comes out several times too large for the picture.
 */
export function overlayStageLayout(
  width: number,
  height: number,
  designWidth?: number,
  designHeight?: number,
): { layoutWidth: number; layoutHeight: number; frameStyle: React.CSSProperties } {
  const layoutWidth = designWidth && designWidth > 0 ? designWidth : width;
  const layoutHeight = designHeight && designHeight > 0 ? designHeight : height;
  if (layoutWidth === width && layoutHeight === height) return { layoutWidth, layoutHeight, frameStyle: {} };
  return {
    layoutWidth,
    layoutHeight,
    frameStyle: {
      width: `${layoutWidth}px`,
      height: `${layoutHeight}px`,
      transform: `scale(${width / Math.max(1, layoutWidth)})`,
      transformOrigin: '0 0',
    },
  };
}

export const OverlayClipHost: React.FC<OverlayClipHostProps> = ({
  clipId,
  projectSlug,
  overlay,
  timeSec,
  width,
  height,
  aspect,
  theme,
  fps,
  cues,
  activeCues,
  captureMode = false,
  designWidth,
  designHeight,
}) => {
  const { layoutWidth, layoutHeight, frameStyle } = overlayStageLayout(width, height, designWidth, designHeight);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [rawHtml, setRawHtml] = useState<string | null>(() => {
    const assetUrl = API_ROUTES.overlayAsset(
      projectSlug,
      overlay.overlayId,
      overlay.manifest.entry || 'overlay.html',
    );
    return overlayHtmlCache.get(assetUrl) ?? null;
  });
  const [iframeReady, setIframeReady] = useState(false);

  const assetUrl = useMemo(
    () =>
      API_ROUTES.overlayAsset(
        projectSlug,
        overlay.overlayId,
        overlay.manifest.entry || 'overlay.html',
      ),
    [projectSlug, overlay.overlayId, overlay.manifest.entry],
  );

  useEffect(() => {
    let cancelled = false;
    const cached = overlayHtmlCache.get(assetUrl);
    if (cached !== undefined) {
      setRawHtml(cached);
      return;
    }
    void loadOverlayHtml(assetUrl).then((html) => {
      if (!cancelled && html) {
        setRawHtml(html);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [assetUrl]);

  const mergedParams = useMemo(() => resolveMergedOverlayParams(overlay), [overlay]);

  const renderCtx = useMemo<OverlayRenderContext>(() => {
    const safeArea = computeOverlaySafeArea(aspect, layoutWidth, layoutHeight);
    return {
      timeSec,
      cues: [...cues],
      activeCues: [...activeCues],
      words: collectWordsFromCues(activeCues.length > 0 ? activeCues : cues),
      width: layoutWidth,
      height: layoutHeight,
      safeArea,
      aspect,
      theme,
      fps,
      previewFallback: !captureMode,
    };
  }, [timeSec, cues, activeCues, layoutWidth, layoutHeight, aspect, theme, fps, captureMode]);

  const latestPayloadRef = useRef({ t: timeSec, params: mergedParams, ctx: renderCtx });
  latestPayloadRef.current = { t: timeSec, params: mergedParams, ctx: renderCtx };

  // Build srcDoc only when the HTML source or overlayId changes so scrubbing uses zero-reload postMessage
  const srcDoc = useMemo(() => {
    if (!rawHtml) return null;
    return buildSandboxedSrcDoc(rawHtml, clipId, latestPayloadRef.current);
  }, [rawHtml, clipId]);

  useEffect(() => {
    setIframeReady(false);
  }, [srcDoc]);

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const iframeWin = iframeRef.current?.contentWindow;
      if (!iframeWin || ev.source !== iframeWin) return;
      const data = ev.data as { type?: string; clipId?: string } | null;
      if (data?.type === 'vs-overlay-ready') {
        setIframeReady(true);
        const latest = latestPayloadRef.current;
        iframeWin.postMessage(
          { type: 'vs-overlay-render', t: latest.t, params: latest.params, ctx: latest.ctx },
          '*',
        );
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // Deterministic render push on every playhead tick, param change, resize, or theme/cue change
  useEffect(() => {
    const iframeWin = iframeRef.current?.contentWindow;
    if (!iframeWin || !srcDoc) return;
    try {
      iframeWin.postMessage(
        {
          type: 'vs-overlay-render',
          t: timeSec,
          params: mergedParams,
          ctx: renderCtx,
        },
        '*',
      );
    } catch {
      // iframe not ready yet; vs-overlay-ready will flush latestPayloadRef
    }
  }, [timeSec, mergedParams, renderCtx, srcDoc, iframeReady]);

  if (!srcDoc) {
    return null;
  }

  return (
    <div
      className="vs-overlay-host"
      data-testid={`overlay-host-${clipId}`}
      data-overlay-id={overlay.overlayId}
      data-agent-id={clipId}
      data-overlay-ready={iframeReady ? 'true' : 'false'}
    >
      <iframe
        ref={iframeRef}
        title={overlay.manifest.name || overlay.overlayId}
        sandbox="allow-scripts"
        srcDoc={srcDoc}
        className="vs-overlay-iframe"
        style={{
          background: 'transparent', backgroundColor: 'transparent', colorScheme: 'normal',
          ...frameStyle,
        }}
        onLoad={() => {
          const iframeWin = iframeRef.current?.contentWindow;
          if (!iframeWin) return;
          const latest = latestPayloadRef.current;
          try {
            iframeWin.postMessage(
              { type: 'vs-overlay-render', t: latest.t, params: latest.params, ctx: latest.ctx },
              '*',
            );
          } catch {
            // ignore
          }
        }}
      />
    </div>
  );
};

export default OverlayClipHost;
