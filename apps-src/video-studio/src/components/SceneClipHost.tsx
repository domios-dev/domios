import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { API_ROUTES } from '../shared/api-contract';
import type { MediaAsset, StudioTheme } from '../shared/schema';

export interface SceneRenderContext {
  width: number;
  height: number;
  durationSec: number;
  theme: StudioTheme;
  props: Record<string, unknown>;
}

interface EmbeddedSceneApi {
  render?: (localTime: number, ctx: SceneRenderContext) => void | Promise<void>;
  dispose?: () => void;
}

interface EmbeddedSceneWindow extends Window {
  __STUDIO_SCENE__?: EmbeddedSceneApi;
  render?: (localTime: number, ctx: SceneRenderContext) => void | Promise<void>;
}

export interface SceneClipHostProps {
  clipId: string;
  projectSlug: string;
  asset: MediaAsset;
  localTime: number;
  durationSec: number;
  width: number;
  height: number;
  theme: StudioTheme;
  sceneProps?: Record<string, unknown>;
  className?: string;
}

type BuiltinVariant = 'hero-orbit' | 'studio-prism' | 'data-ribbon';

function isBuiltinScene(asset: MediaAsset): boolean {
  const rel = asset.relPath || '';
  if (rel.startsWith('builtin:')) return true;
  if (!rel.endsWith('.html') && !rel.endsWith('.htm')) return true;
  return false;
}

function resolveBuiltinVariant(
  asset: MediaAsset,
  props?: Record<string, unknown>,
): BuiltinVariant {
  const fromProps = typeof props?.variant === 'string' ? props.variant : '';
  const candidate = fromProps || asset.sceneId || asset.relPath.replace(/^builtin:/, '');
  if (candidate.includes('prism')) return 'studio-prism';
  if (candidate.includes('ribbon') || candidate.includes('data')) return 'data-ribbon';
  return 'hero-orbit';
}

function resolveExternalSceneUrl(projectSlug: string, asset: MediaAsset): string {
  const rel = (asset.relPath || '').replace(/^\/+/, '');
  const sceneId = asset.sceneId || asset.id;

  // Strip leading "scenes/<sceneId>/" if already included in relPath
  const prefix = `scenes/${sceneId}/`;
  const subPath = rel.startsWith(prefix)
    ? rel.slice(prefix.length)
    : rel.startsWith('scenes/')
      ? rel.slice('scenes/'.length).replace(/^[^/]+\//, '') || 'index.html'
      : rel || 'index.html';

  return API_ROUTES.sceneAsset(projectSlug, sceneId, subPath);
}

interface ThreeSceneRuntime {
  canvas: HTMLCanvasElement;
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  group: THREE.Group;
  orbitRings: THREE.Mesh[];
  satellites: THREE.Mesh[];
  variantMeshes: Record<BuiltinVariant, { hero: THREE.Mesh; wire: THREE.Mesh }>;
  grid: THREE.GridHelper;
  keyLight: THREE.DirectionalLight;
  rimLight: THREE.PointLight;
  ambientLight: THREE.AmbientLight;
  disposed: boolean;
  activeOwner: symbol | null;
  renderAt: (localTime: number, variant: BuiltinVariant, ctx: SceneRenderContext) => void;
  dispose: () => void;
}

let pooledThreeRuntime: ThreeSceneRuntime | null = null;
let pageUnloadRegistered = false;

function disposePooledThreeRuntime(): void {
  if (!pooledThreeRuntime) return;
  const rt = pooledThreeRuntime;
  pooledThreeRuntime = null;
  rt.dispose();
}

function acquireThreeRuntime(
  owner: symbol,
  initialTheme: StudioTheme,
  accentHex: string,
): { runtime: ThreeSceneRuntime; isPooled: boolean } | null {
  if (typeof window !== 'undefined' && !pageUnloadRegistered) {
    pageUnloadRegistered = true;
    window.addEventListener('pagehide', disposePooledThreeRuntime);
  }

  if (pooledThreeRuntime && !pooledThreeRuntime.disposed && !pooledThreeRuntime.activeOwner) {
    pooledThreeRuntime.activeOwner = owner;
    return { runtime: pooledThreeRuntime, isPooled: true };
  }

  if (!pooledThreeRuntime || pooledThreeRuntime.disposed) {
    const canvas = document.createElement('canvas');
    canvas.style.display = 'block';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    const created = createThreeRuntime(canvas, initialTheme, accentHex);
    if (!created) return null;
    created.activeOwner = owner;
    pooledThreeRuntime = created;
    return { runtime: created, isPooled: true };
  }

  // Concurrent second built-in 3D scene mounted simultaneously: allocate dedicated instance
  const canvas = document.createElement('canvas');
  canvas.style.display = 'block';
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  const dedicated = createThreeRuntime(canvas, initialTheme, accentHex);
  if (!dedicated) return null;
  dedicated.activeOwner = owner;
  return { runtime: dedicated, isPooled: false };
}

function resolveCssTokenColor(value: string, fallback: string): string {
  if (!value) return fallback;
  if (!value.startsWith('var(')) return value;
  if (typeof document === 'undefined' || !document.body) return fallback;
  const probe = document.createElement('span');
  probe.style.display = 'none';
  probe.style.color = value;
  document.body.appendChild(probe);
  const computed = getComputedStyle(probe).color;
  probe.remove();
  return computed || fallback;
}

function getScenePalette(theme: StudioTheme, accentInput: string) {
  const accentHex = resolveCssTokenColor(
    accentInput,
    theme === 'light' ? '#2563eb' : '#3b82f6',
  );
  if (theme === 'light') {
    return {
      bg: '#eef2f9',
      gridMain: '#94a3b8',
      gridSub: '#cbd5e1',
      heroColor: accentHex || '#2563eb',
      wireColor: '#0f172a',
      ringColor: '#334155',
      satColor: '#0284c7',
      ambientIntensity: 0.95,
      keyIntensity: 1.6,
      rimIntensity: 1.2,
      textPrimary: '#0f172a',
      textSecondary: '#334155',
      badgeBg: 'rgba(255, 255, 255, 0.88)',
      badgeBorder: 'rgba(15, 23, 42, 0.16)',
    };
  }
  return {
    bg: '#090e1a',
    gridMain: '#1e3a5f',
    gridSub: '#132036',
    heroColor: accentHex || '#3b82f6',
    wireColor: '#93c5fd',
    ringColor: '#60a5fa',
    satColor: '#38bdf8',
    ambientIntensity: 0.55,
    keyIntensity: 1.8,
    rimIntensity: 2.2,
    textPrimary: '#f8fafc',
    textSecondary: '#cbd5e1',
    badgeBg: 'rgba(15, 23, 42, 0.78)',
    badgeBorder: 'rgba(148, 163, 184, 0.25)',
  };
}

function createThreeRuntime(
  canvas: HTMLCanvasElement,
  initialTheme: StudioTheme,
  accentHex: string,
): ThreeSceneRuntime | null {
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: true,
    });
  } catch {
    return null;
  }

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const palette = getScenePalette(initialTheme, accentHex);
  const scene = new THREE.Scene();
  const bgColor = new THREE.Color(palette.bg);
  scene.background = bgColor;

  const camera = new THREE.PerspectiveCamera(42, 16 / 9, 0.1, 100);
  camera.position.set(0, 1.4, 5.4);
  camera.lookAt(0, 0, 0);

  const ambientLight = new THREE.AmbientLight('#ffffff', palette.ambientIntensity);
  scene.add(ambientLight);

  const keyLight = new THREE.DirectionalLight('#ffffff', palette.keyIntensity);
  keyLight.position.set(4, 6, 5);
  scene.add(keyLight);

  const rimLight = new THREE.PointLight(palette.heroColor, palette.rimIntensity, 18);
  rimLight.position.set(-3.5, 2.2, -2.5);
  scene.add(rimLight);

  const grid = new THREE.GridHelper(16, 20, palette.gridMain, palette.gridSub);
  grid.position.y = -1.75;
  if (!Array.isArray(grid.material)) {
    grid.material.transparent = true;
    grid.material.opacity = initialTheme === 'light' ? 0.38 : 0.72;
  }
  scene.add(grid);

  const group = new THREE.Group();
  scene.add(group);

  const heroMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(palette.heroColor),
    metalness: 0.35,
    roughness: 0.25,
  });
  const wireMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(palette.wireColor),
    wireframe: true,
    transparent: true,
    opacity: initialTheme === 'light' ? 0.35 : 0.26,
  });

  const makeVariantPair = (geom: THREE.BufferGeometry, visible: boolean) => {
    const hero = new THREE.Mesh(geom, heroMat);
    const wire = new THREE.Mesh(geom, wireMat);
    wire.scale.setScalar(1.06);
    hero.visible = visible;
    wire.visible = visible;
    group.add(hero);
    group.add(wire);
    return { hero, wire };
  };

  // Pre-build all 3 built-in scene geometries once so clip cuts never stall WebGL shader compilation
  const variantMeshes: Record<BuiltinVariant, { hero: THREE.Mesh; wire: THREE.Mesh }> = {
    'hero-orbit': makeVariantPair(new THREE.IcosahedronGeometry(1.05, 1), true),
    'studio-prism': makeVariantPair(new THREE.OctahedronGeometry(1.15, 0), false),
    'data-ribbon': makeVariantPair(new THREE.TorusKnotGeometry(0.85, 0.26, 96, 16), false),
  };

  const orbitRings: THREE.Mesh[] = [];
  const ringRadii = [1.75, 2.35];
  for (let i = 0; i < ringRadii.length; i++) {
    const ringGeo = new THREE.TorusGeometry(ringRadii[i], 0.022, 12, 72);
    const ringMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(palette.ringColor),
      metalness: 0.5,
      roughness: 0.35,
    });
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.rotation.x = Math.PI * (0.35 + i * 0.22);
    ring.rotation.y = i * 0.6;
    group.add(ring);
    orbitRings.push(ring);
  }

  const satellites: THREE.Mesh[] = [];
  const satGeo = new THREE.SphereGeometry(0.11, 16, 16);
  for (let i = 0; i < 6; i++) {
    const satMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(palette.satColor),
      metalness: 0.3,
      roughness: 0.2,
    });
    const sat = new THREE.Mesh(satGeo, satMat);
    group.add(sat);
    satellites.push(sat);
  }

  let lastW = 0;
  let lastH = 0;
  let disposed = false;

  const renderAt = (localTime: number, variant: BuiltinVariant, ctx: SceneRenderContext) => {
    if (disposed) return;

    const safeW = Math.max(64, Math.round(ctx.width));
    const safeH = Math.max(64, Math.round(ctx.height));
    if (safeW !== lastW || safeH !== lastH) {
      lastW = safeW;
      lastH = safeH;
      renderer.setSize(safeW, safeH, false);
      camera.aspect = safeW / safeH;
      camera.updateProjectionMatrix();
    }

    const accent =
      typeof ctx.props.accentColor === 'string' && ctx.props.accentColor
        ? ctx.props.accentColor
        : accentHex;
    const speed =
      typeof ctx.props.speed === 'number' && Number.isFinite(ctx.props.speed)
        ? ctx.props.speed
        : 1;
    const pal = getScenePalette(ctx.theme, accent);

    bgColor.set(pal.bg);
    heroMat.color.set(pal.heroColor);
    wireMat.color.set(pal.wireColor);
    wireMat.opacity = ctx.theme === 'light' ? 0.32 : 0.24;
    ambientLight.intensity = pal.ambientIntensity;
    keyLight.intensity = pal.keyIntensity;
    rimLight.color.set(pal.heroColor);
    rimLight.intensity = pal.rimIntensity;
    if (!Array.isArray(grid.material)) {
      grid.material.opacity = ctx.theme === 'light' ? 0.38 : 0.72;
    }

    // Pure deterministic f(localTime) animation — identical at any seek order!
    const t = Math.max(0, localTime) * speed;
    const isPortrait = safeH > safeW;
    const camRadius = isPortrait ? 6.6 : 5.2;

    camera.position.x = Math.sin(t * 0.42) * 0.9;
    camera.position.y = 1.25 + Math.cos(t * 0.35) * 0.35;
    camera.position.z = camRadius + Math.sin(t * 0.25) * 0.35;
    camera.lookAt(0, 0, 0);

    (Object.keys(variantMeshes) as BuiltinVariant[]).forEach((key) => {
      const pair = variantMeshes[key];
      const active = key === variant;
      pair.hero.visible = active;
      pair.wire.visible = active;
      if (active) {
        pair.hero.rotation.x = t * 0.55;
        pair.hero.rotation.y = t * 0.85;
        pair.hero.position.y = Math.sin(t * 1.4) * 0.14;
        pair.wire.rotation.copy(pair.hero.rotation);
        pair.wire.position.copy(pair.hero.position);
      }
    });

    orbitRings.forEach((ring, idx) => {
      ring.rotation.z = t * (idx === 0 ? 0.55 : -0.38);
      ring.rotation.y = idx * 0.7 + Math.sin(t * 0.6 + idx) * 0.25;
      (ring.material as THREE.MeshStandardMaterial).color.set(pal.ringColor);
    });

    satellites.forEach((sat, idx) => {
      const angle = t * (0.7 + (idx % 3) * 0.25) + (idx * Math.PI * 2) / satellites.length;
      const radius = idx % 2 === 0 ? 1.75 : 2.35;
      sat.position.set(
        Math.cos(angle) * radius,
        Math.sin(angle * 1.3 + idx) * 0.55,
        Math.sin(angle) * radius,
      );
      (sat.material as THREE.MeshStandardMaterial).color.set(pal.satColor);
    });

    grid.position.z = (t * 0.6) % 0.8;

    renderer.render(scene, camera);
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    scene.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry?.dispose();
        if (Array.isArray(obj.material)) {
          obj.material.forEach((m) => m.dispose());
        } else {
          obj.material?.dispose();
        }
      }
    });
    grid.geometry.dispose();
    if (Array.isArray(grid.material)) {
      grid.material.forEach((m) => m.dispose());
    } else {
      grid.material.dispose();
    }
    const gl = renderer.getContext();
    renderer.dispose();
    try {
      const loseCtx = gl?.getExtension('WEBGL_lose_context');
      loseCtx?.loseContext();
    } catch {
      // ignore if context already lost
    }
  };

  return {
    canvas,
    renderer,
    scene,
    camera,
    group,
    orbitRings,
    satellites,
    variantMeshes,
    grid,
    keyLight,
    rimLight,
    ambientLight,
    get disposed() {
      return disposed;
    },
    activeOwner: null,
    renderAt,
    dispose,
  };
}

/**
 * Deterministic Canvas2D fallback when WebGL is unavailable in the host browser.
 */
function drawFallback2dScene(
  canvas: HTMLCanvasElement,
  localTime: number,
  ctxData: SceneRenderContext,
): void {
  const w = Math.max(64, Math.round(ctxData.width));
  const h = Math.max(64, Math.round(ctxData.height));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const c = canvas.getContext('2d');
  if (!c) return;

  const accent =
    typeof ctxData.props.accentColor === 'string' && ctxData.props.accentColor
      ? ctxData.props.accentColor
      : '#3b82f6';
  const pal = getScenePalette(ctxData.theme, accent);

  c.fillStyle = pal.bg;
  c.fillRect(0, 0, w, h);

  const cx = w / 2;
  const cy = h / 2;
  const baseR = Math.min(w, h) * 0.22;

  // Deterministic orbit rings
  c.save();
  c.translate(cx, cy);
  c.strokeStyle = pal.ringColor;
  c.lineWidth = 2;
  for (let i = 0; i < 2; i++) {
    c.save();
    c.rotate(localTime * (i === 0 ? 0.5 : -0.35) + i * 0.7);
    c.beginPath();
    c.ellipse(0, 0, baseR * (1.2 + i * 0.35), baseR * (0.45 + i * 0.15), 0, 0, Math.PI * 2);
    c.stroke();
    c.restore();
  }

  // Rotating polygon
  c.rotate(localTime * 0.7);
  c.fillStyle = pal.heroColor;
  c.strokeStyle = pal.wireColor;
  c.lineWidth = 2;
  c.beginPath();
  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI * 2) / 6;
    const x = Math.cos(a) * baseR * 0.65;
    const y = Math.sin(a) * baseR * 0.65;
    if (i === 0) c.moveTo(x, y);
    else c.lineTo(x, y);
  }
  c.closePath();
  c.fill();
  c.stroke();
  c.restore();
}

function disposeIframeWebGL(iframe: HTMLIFrameElement | null): void {
  if (!iframe) return;
  try {
    const win = iframe.contentWindow as EmbeddedSceneWindow | null;
    win?.__STUDIO_SCENE__?.dispose?.();
    win?.postMessage({ type: 'studio:dispose' }, '*');

    const doc = iframe.contentDocument;
    if (doc) {
      const canvases = doc.querySelectorAll('canvas');
      canvases.forEach((canvas) => {
        try {
          const gl =
            canvas.getContext('webgl2') ||
            canvas.getContext('webgl');
          gl?.getExtension('WEBGL_lose_context')?.loseContext();
        } catch {
          // ignore
        }
      });
    }
  } catch {
    // cross-origin or already detached
  }
  try {
    iframe.src = 'about:blank';
  } catch {
    // ignore
  }
}

export const SceneClipHost: React.FC<SceneClipHostProps> = ({
  clipId,
  projectSlug,
  asset,
  localTime,
  durationSec,
  width,
  height,
  theme,
  sceneProps,
  className,
}) => {
  const builtin = isBuiltinScene(asset);
  const mergedProps = useMemo(
    () => ({ ...(asset.defaultProps ?? {}), ...(sceneProps ?? {}) }),
    [asset.defaultProps, sceneProps],
  );
  const variant = useMemo(
    () => resolveBuiltinVariant(asset, mergedProps),
    [asset, mergedProps],
  );

  // --- Built-in Three.js WebGL Host (Pooled across cuts for stall-free 60fps scrub) ---
  const canvasHostRef = useRef<HTMLDivElement | null>(null);
  const fallbackCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const runtimeRef = useRef<ThreeSceneRuntime | null>(null);
  const [webglFailed, setWebglFailed] = useState(false);

  // Acquire pooled WebGL runtime on mount; release cleanly on unmount without thrashing GPU contexts
  useLayoutEffect(() => {
    if (!builtin) return;
    const host = canvasHostRef.current;
    if (!host) return;

    const owner = Symbol('scene-clip-host');
    const accent =
      typeof mergedProps.accentColor === 'string'
        ? mergedProps.accentColor
        : '#3b82f6';
    const acquired = acquireThreeRuntime(owner, theme, accent);
    if (!acquired) {
      setWebglFailed(true);
      return;
    }

    const { runtime, isPooled } = acquired;
    setWebglFailed(false);
    runtimeRef.current = runtime;

    if (runtime.canvas.parentElement !== host) {
      host.appendChild(runtime.canvas);
    }

    // Immediately render first frame synchronously so zero blank frames appear
    runtime.renderAt(localTime, variant, {
      width,
      height,
      durationSec,
      theme,
      props: mergedProps,
    });

    return () => {
      if (runtime.canvas.parentElement === host) {
        host.removeChild(runtime.canvas);
      }
      if (isPooled) {
        if (runtime.activeOwner === owner) {
          runtime.activeOwner = null;
        }
      } else {
        runtime.dispose();
      }
      if (runtimeRef.current === runtime) {
        runtimeRef.current = null;
      }
    };
    // Acquire once per mounted built-in SceneClipHost instance
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [builtin]);

  // Synchronous deterministic render(localTime) on every playhead/scrub tick
  useLayoutEffect(() => {
    if (!builtin) return;
    const ctx: SceneRenderContext = {
      width,
      height,
      durationSec,
      theme,
      props: mergedProps,
    };

    if (runtimeRef.current && !runtimeRef.current.disposed) {
      runtimeRef.current.renderAt(localTime, variant, ctx);
    } else if (webglFailed && fallbackCanvasRef.current) {
      drawFallback2dScene(fallbackCanvasRef.current, localTime, ctx);
    }
  }, [builtin, localTime, variant, durationSec, width, height, theme, mergedProps, webglFailed]);

  // --- External Sandboxed HTML/WebGL Scene Frame Host ---
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [iframeLoadedUrl, setIframeLoadedUrl] = useState<string | null>(null);
  const externalUrl = useMemo(
    () => (builtin ? '' : resolveExternalSceneUrl(projectSlug, asset)),
    [builtin, projectSlug, asset],
  );

  const driveIframeRender = (
    iframe: HTMLIFrameElement | null,
    t: number,
  ) => {
    if (!iframe?.contentWindow) return;
    const ctx: SceneRenderContext = {
      width,
      height,
      durationSec,
      theme,
      props: mergedProps,
    };
    try {
      const win = iframe.contentWindow as EmbeddedSceneWindow;
      if (typeof win.__STUDIO_SCENE__?.render === 'function') {
        void win.__STUDIO_SCENE__.render(t, ctx);
      } else if (typeof win.render === 'function') {
        void win.render(t, ctx);
      }
      win.postMessage(
        {
          type: 'studio:render',
          localTime: t,
          ...ctx,
        },
        '*',
      );
    } catch {
      // ignore if frame not yet ready
    }
  };

  useEffect(() => {
    if (builtin) return;
    const iframe = iframeRef.current;
    return () => {
      disposeIframeWebGL(iframe);
    };
  }, [builtin, clipId, externalUrl]);

  useEffect(() => {
    if (builtin) return;
    if (iframeLoadedUrl === externalUrl) {
      driveIframeRender(iframeRef.current, localTime);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [builtin, localTime, durationSec, width, height, theme, mergedProps, iframeLoadedUrl, externalUrl]);

  const headline =
    typeof mergedProps.headline === 'string' ? mergedProps.headline : '';
  const subtitle =
    typeof mergedProps.subtitle === 'string' ? mergedProps.subtitle : '';
  const accentColor =
    typeof mergedProps.accentColor === 'string' ? mergedProps.accentColor : '#3b82f6';
  const pal = getScenePalette(theme, accentColor);

  if (builtin) {
    return (
      <div
        data-scene-clip={clipId}
        data-scene-id={asset.sceneId ?? asset.id}
        data-scene-time={localTime.toFixed(3)}
        className={className}
        style={{
          position: 'relative',
          width: '100%',
          height: '100%',
          overflow: 'hidden',
          background: pal.bg,
        }}
      >
        <div
          ref={canvasHostRef}
          style={{
            position: 'relative',
            width: '100%',
            height: '100%',
          }}
        >
          {webglFailed && (
            <canvas
              ref={fallbackCanvasRef}
              style={{
                display: 'block',
                width: '100%',
                height: '100%',
              }}
            />
          )}
        </div>
        {(headline || subtitle) && (
          <div
            style={{
              position: 'absolute',
              left: '5%',
              right: '5%',
              top: '10%',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              pointerEvents: 'none',
              textAlign: 'center',
            }}
          >
            <div
              style={{
                padding: '10px 20px',
                borderRadius: '10px',
                background: pal.badgeBg,
                border: `1px solid ${pal.badgeBorder}`,
                backdropFilter: 'blur(8px)',
              }}
            >
              {headline && (
                <div
                  style={{
                    fontSize: width < height ? '20px' : '26px',
                    fontWeight: 800,
                    letterSpacing: '0.04em',
                    color: pal.textPrimary,
                  }}
                >
                  {headline}
                </div>
              )}
              {subtitle && (
                <div
                  style={{
                    marginTop: '4px',
                    fontSize: width < height ? '12px' : '14px',
                    fontWeight: 500,
                    color: pal.textSecondary,
                  }}
                >
                  {subtitle}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

  // External workspace HTML/WebGL scene with zero-blank-frame hold backdrop
  const isFrameReady = iframeLoadedUrl === externalUrl;

  return (
    <div
      data-scene-clip={clipId}
      data-scene-id={asset.sceneId ?? asset.id}
      data-scene-time={localTime.toFixed(3)}
      className={className}
      style={{
        position: 'relative',
        width: '100%',
        height: '100%',
        overflow: 'hidden',
        background: pal.bg,
      }}
    >
      {/* Hold layer prevents blank flash while external HTML/WebGL scene boots */}
      {!isFrameReady && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '8px',
            background: pal.bg,
            color: pal.textPrimary,
            padding: '16px',
            textAlign: 'center',
          }}
        >
          <div style={{ fontSize: '15px', fontWeight: 700 }}>{asset.name}</div>
          <div style={{ fontSize: '12px', color: pal.textSecondary }}>
            Loading deterministic scene ({localTime.toFixed(2)}s)...
          </div>
        </div>
      )}
      <iframe
        ref={iframeRef}
        title={`Scene: ${asset.name}`}
        src={externalUrl}
        sandbox="allow-scripts allow-same-origin"
        onLoad={() => {
          setIframeLoadedUrl(externalUrl);
          driveIframeRender(iframeRef.current, localTime);
        }}
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          border: 'none',
          opacity: isFrameReady ? 1 : 0,
          pointerEvents: 'none',
        }}
      />
    </div>
  );
};

export default SceneClipHost;
