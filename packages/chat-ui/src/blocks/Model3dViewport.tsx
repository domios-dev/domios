import React, { useEffect, useId, useRef, useState } from "react";
import { msg, t } from "@codeterm/chat-core";
import type * as ThreeTypes from "three";
import { Pause, Play, X } from "lucide-react";
import { mediaCoordinator } from "./mediaCoordinator";
import { loadThreeRuntime } from "./threeLoader";
import { MediaErrorNotice } from "./mediaBlockShared";
import { observeElementVisibility } from "../motion/elementVisibilityObserver";

export type LightingPreset = "Studio" | "Bright" | "Deakins";
export type ShadingMode = "PBR" | "Clay" | "Wire";

const LIGHTING_PRESETS: readonly LightingPreset[] = ["Studio", "Bright", "Deakins"];
const SHADING_MODES: readonly ShadingMode[] = ["PBR", "Clay", "Wire"];
const LIGHTING_LABELS: Record<LightingPreset, string> = {
  Studio: msg("Studio"),
  Bright: msg("Bright"),
  Deakins: msg("Deakins"),
};
const SHADING_LABELS: Record<ShadingMode, string> = {
  PBR: msg("PBR"),
  Clay: msg("Clay"),
  Wire: msg("Wire"),
};

interface LightingRig {
  key: ThreeTypes.DirectionalLight;
  fill: ThreeTypes.DirectionalLight;
  rim: ThreeTypes.DirectionalLight;
  ambient: ThreeTypes.AmbientLight;
}

interface ViewerController {
  applyLighting(preset: LightingPreset): void;
  applyShading(mode: ShadingMode): void;
  selectClip(index: number): void;
  setAnimationPlaying(playing: boolean): void;
  captureSnapshot(): string | null;
  dispose(): void;
}

function disposeMaterial(material: ThreeTypes.Material): void {
  const record = material as unknown as Record<string, unknown>;
  for (const key of ["map", "normalMap", "roughnessMap", "metalnessMap", "aoMap", "emissiveMap", "alphaMap", "envMap"]) {
    const tex = record[key];
    if (tex && typeof (tex as { dispose?: () => void }).dispose === "function") {
      (tex as { dispose: () => void }).dispose();
    }
  }
  material.dispose();
}

function resolveDefaultClipIndex(names: readonly string[], requested: string | undefined): number {
  if (!names.length) return -1;
  if (!requested) return 0;
  const exact = names.indexOf(requested);
  if (exact >= 0) return exact;
  const lower = requested.toLowerCase();
  const fuzzy = names.findIndex((name) => name.toLowerCase() === lower);
  return fuzzy >= 0 ? fuzzy : 0;
}

function configureLightingRig(rig: LightingRig, renderer: ThreeTypes.WebGLRenderer, preset: LightingPreset): void {
  if (preset === "Bright") {
    renderer.toneMappingExposure = 1.35;
    rig.ambient.intensity = 1.1;
    rig.key.intensity = 2.6;
    rig.key.position.set(4, 7, 5);
    rig.fill.intensity = 1.4;
    rig.fill.position.set(-5, 4, 3);
    rig.rim.intensity = 0.9;
    rig.rim.position.set(0, 5, -5);
    return;
  }
  if (preset === "Deakins") {
    renderer.toneMappingExposure = 0.92;
    rig.ambient.intensity = 0.18;
    rig.key.intensity = 3.2;
    rig.key.position.set(6, 5, 2);
    rig.fill.intensity = 0.25;
    rig.fill.position.set(-4, 2, 4);
    rig.rim.intensity = 2.4;
    rig.rim.position.set(-3, 5, -6);
    return;
  }
  renderer.toneMappingExposure = 1.05;
  rig.ambient.intensity = 0.45;
  rig.key.intensity = 2.0;
  rig.key.position.set(5, 6, 4);
  rig.fill.intensity = 0.85;
  rig.fill.position.set(-4, 3, 4);
  rig.rim.intensity = 1.15;
  rig.rim.position.set(0, 4, -5);
}

export interface Model3dViewportProps {
  url: string;
  clip?: string;
  title: string;
  onSuspend: (snapshot: string | null) => void;
}

export default function Model3dViewport({ url, clip, title, onSuspend }: Model3dViewportProps) {
  const viewerId = useId();
  const hostRef = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<ViewerController | null>(null);
  const onSuspendRef = useRef(onSuspend);
  onSuspendRef.current = onSuspend;

  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState<string | null>(null);
  const [lighting, setLighting] = useState<LightingPreset>("Studio");
  const [shading, setShading] = useState<ShadingMode>("PBR");
  const [clipNames, setClipNames] = useState<string[]>([]);
  const [activeClip, setActiveClip] = useState<number>(-1);
  const [animPlaying, setAnimPlaying] = useState(true);

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;
    let disposed = false;

    const suspendAndRelease = () => {
      if (disposed) return;
      disposed = true;
      const snapshot = controllerRef.current?.captureSnapshot() ?? null;
      controllerRef.current?.dispose();
      controllerRef.current = null;
      mediaCoordinator.releaseWebGl(viewerId);
      onSuspendRef.current(snapshot);
    };

    mediaCoordinator.claimWebGl(viewerId, suspendAndRelease);
    const stopOffscreen = mediaCoordinator.observeOffscreen(container, suspendAndRelease);

    let cancelInit = false;

    void loadThreeRuntime().then((runtime) => {
      if (cancelInit || disposed) return;
      const { THREE, OrbitControls, GLTFLoader, RoomEnvironment } = runtime;
      const width = Math.max(container.clientWidth || 480, 160);
      const height = Math.max(container.clientHeight || 320, 160);

      const renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: true,
        preserveDrawingBuffer: true,
      });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setSize(width, height, false);
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.domElement.style.width = "100%";
      renderer.domElement.style.height = "100%";
      renderer.domElement.style.display = "block";
      container.replaceChildren(renderer.domElement);

      const scene = new THREE.Scene();
      const pmrem = new THREE.PMREMGenerator(renderer);
      const envScene = new RoomEnvironment();
      const envTarget = pmrem.fromScene(envScene, 0.04);
      scene.environment = envTarget.texture;
      envScene.dispose();
      pmrem.dispose();

      const camera = new THREE.PerspectiveCamera(40, width / height, 0.01, 1000);
      camera.position.set(2.5, 1.8, 3.2);

      const controls = new OrbitControls(camera, renderer.domElement);
      controls.enableDamping = true;
      controls.dampingFactor = 0.08;

      const rig: LightingRig = {
        ambient: new THREE.AmbientLight(0xffffff, 0.45),
        key: new THREE.DirectionalLight(0xfff8ee, 2.0),
        fill: new THREE.DirectionalLight(0xdbe8ff, 0.85),
        rim: new THREE.DirectionalLight(0xffffff, 1.15),
      };
      scene.add(rig.ambient, rig.key, rig.fill, rig.rim);
      configureLightingRig(rig, renderer, "Studio");

      const clayMaterial = new THREE.MeshStandardMaterial({ color: 0xc9c6bf, roughness: 0.85, metalness: 0.05 });
      const wireMaterial = new THREE.MeshBasicMaterial({ color: 0x6cb6ff, wireframe: true });
      const originalMaterials = new Map<ThreeTypes.Mesh, ThreeTypes.Material | ThreeTypes.Material[]>();

      let loadedRoot: ThreeTypes.Object3D | null = null;
      let mixer: ThreeTypes.AnimationMixer | null = null;
      let clips: ThreeTypes.AnimationClip[] = [];
      let currentAction: ThreeTypes.AnimationAction | null = null;
      let playing = true;
      let rafId = 0;
      let inRender = false;
      let onScreen = true;
      let controlsActive = false;
      const clock = new THREE.Clock();
      const prevPos = new THREE.Vector3();
      const prevQuat = new THREE.Quaternion();

      const hasContinuousClip = () => Boolean(mixer && playing && clips.length > 0);
      const canDraw = () => !disposed && onScreen && (typeof document === "undefined" || !document.hidden);

      const renderFrame = () => {
        rafId = 0;
        if (!canDraw()) return;
        let cameraMoved = false;
        inRender = true;
        try {
          const delta = clock.getDelta();
          if (hasContinuousClip()) mixer!.update(delta);
          prevPos.copy(camera.position);
          prevQuat.copy(camera.quaternion);
          controls.update();
          cameraMoved =
            prevPos.distanceToSquared(camera.position) > 1e-8 ||
            Math.abs(prevQuat.dot(camera.quaternion)) < 0.9999999;
          renderer.render(scene, camera);
        } finally {
          inRender = false;
        }
        if (rafId === 0 && canDraw() && (hasContinuousClip() || controlsActive || cameraMoved)) {
          rafId = requestAnimationFrame(renderFrame);
        }
      };

      const requestRender = () => {
        if (inRender || !canDraw() || rafId !== 0) return;
        clock.getDelta();
        rafId = requestAnimationFrame(renderFrame);
      };

      const onControlStart = () => {
        controlsActive = true;
        requestRender();
      };
      const onControlEnd = () => {
        controlsActive = false;
        requestRender();
      };
      controls.addEventListener("start", onControlStart);
      controls.addEventListener("change", requestRender);
      controls.addEventListener("end", onControlEnd);

      const stopVisibility = observeElementVisibility(container, (visible) => {
        onScreen = visible;
        if (!visible && rafId !== 0) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        } else if (visible) {
          requestRender();
        }
      });
      const onDocVisibility = () => {
        if (document.hidden) {
          if (rafId !== 0) {
            cancelAnimationFrame(rafId);
            rafId = 0;
          }
        } else {
          requestRender();
        }
      };
      document.addEventListener("visibilitychange", onDocVisibility);

      const applyShading = (mode: ShadingMode) => {
        if (!loadedRoot) return;
        loadedRoot.traverse((node) => {
          const mesh = node as ThreeTypes.Mesh;
          if (!mesh.isMesh) return;
          if (!originalMaterials.has(mesh)) originalMaterials.set(mesh, mesh.material);
          if (mode === "PBR") mesh.material = originalMaterials.get(mesh)!;
          else if (mode === "Clay") mesh.material = clayMaterial;
          else mesh.material = wireMaterial;
        });
        requestRender();
      };

      const selectClip = (index: number) => {
        if (!mixer || index < 0 || index >= clips.length) return;
        currentAction?.stop();
        const action = mixer.clipAction(clips[index]);
        action.reset();
        action.play();
        action.paused = !playing;
        currentAction = action;
        requestRender();
      };

      const resize = () => {
        if (disposed) return;
        const w = Math.max(container.clientWidth || width, 1);
        const h = Math.max(container.clientHeight || height, 1);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h, false);
        requestRender();
      };

      const resizeObserver = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : null;
      resizeObserver?.observe(container);
      requestRender();

      const controller: ViewerController = {
        applyLighting: (preset) => {
          configureLightingRig(rig, renderer, preset);
          requestRender();
        },
        applyShading,
        selectClip,
        setAnimationPlaying: (nextPlaying) => {
          playing = nextPlaying;
          if (currentAction) currentAction.paused = !nextPlaying;
          requestRender();
        },
        captureSnapshot: () => {
          try {
            renderer.render(scene, camera);
            return renderer.domElement.toDataURL("image/png");
          } catch {
            return null;
          }
        },
        dispose: () => {
          if (rafId !== 0) {
            cancelAnimationFrame(rafId);
            rafId = 0;
          }
          stopVisibility();
          document.removeEventListener("visibilitychange", onDocVisibility);
          controls.removeEventListener("start", onControlStart);
          controls.removeEventListener("change", requestRender);
          controls.removeEventListener("end", onControlEnd);
          resizeObserver?.disconnect();
          mixer?.stopAllAction();
          controls.dispose();
          if (loadedRoot) {
            loadedRoot.traverse((node) => {
              const mesh = node as ThreeTypes.Mesh;
              if (!mesh.isMesh) return;
              mesh.geometry?.dispose();
              const original = originalMaterials.get(mesh) ?? mesh.material;
              if (Array.isArray(original)) original.forEach(disposeMaterial);
              else if (original) disposeMaterial(original);
            });
          }
          originalMaterials.clear();
          clayMaterial.dispose();
          wireMaterial.dispose();
          envTarget.dispose();
          renderer.dispose();
          renderer.domElement.remove();
        },
      };
      controllerRef.current = controller;

      const loader = new GLTFLoader();
      loader.load(
        url,
        (gltf) => {
          if (cancelInit || disposed) return;
          loadedRoot = gltf.scene;
          scene.add(loadedRoot);

          const box = new THREE.Box3().setFromObject(loadedRoot);
          const size = box.getSize(new THREE.Vector3());
          const center = box.getCenter(new THREE.Vector3());
          const maxDim = Math.max(size.x, size.y, size.z, 0.001);
          const fovRad = (camera.fov * Math.PI) / 180;
          const distance = (maxDim / (2 * Math.tan(fovRad / 2))) * 1.45;
          camera.position.set(center.x + distance * 0.55, center.y + distance * 0.35, center.z + distance);
          camera.near = Math.max(maxDim / 1000, 0.005);
          camera.far = Math.max(maxDim * 100, 100);
          camera.updateProjectionMatrix();
          controls.target.copy(center);
          controls.update();

          clips = gltf.animations ?? [];
          if (clips.length > 0) {
            mixer = new THREE.AnimationMixer(loadedRoot);
            const names = clips.map((entry, idx) => entry.name || t("Clip {index}", { index: idx + 1 }));
            const initial = resolveDefaultClipIndex(names, clip);
            setClipNames(names);
            setActiveClip(initial);
            selectClip(initial);
          } else {
            setClipNames([]);
            setActiveClip(-1);
          }

          setStatus("ready");
          requestRender();
        },
        undefined,
        (loadError: unknown) => {
          if (cancelInit || disposed) return;
          setError(loadError instanceof Error ? loadError.message : t("Failed to load 3D model."));
          setStatus("error");
        },
      );
    }).catch((initError: unknown) => {
      if (cancelInit || disposed) return;
      setError(initError instanceof Error ? initError.message : t("Failed to initialize 3D viewer."));
      setStatus("error");
    });

    return () => {
      cancelInit = true;
      stopOffscreen();
      if (!disposed) {
        disposed = true;
        controllerRef.current?.dispose();
        controllerRef.current = null;
        mediaCoordinator.releaseWebGl(viewerId);
      }
    };
  }, [url, clip, viewerId]);

  const handleLighting = (preset: LightingPreset) => {
    setLighting(preset);
    controllerRef.current?.applyLighting(preset);
  };

  const handleShading = (mode: ShadingMode) => {
    setShading(mode);
    controllerRef.current?.applyShading(mode);
  };

  const handleClipChange = (event: React.ChangeEvent<HTMLSelectElement>) => {
    const idx = Number(event.target.value);
    setActiveClip(idx);
    controllerRef.current?.selectClip(idx);
  };

  const toggleAnim = () => {
    setAnimPlaying((current) => {
      const next = !current;
      controllerRef.current?.setAnimationPlaying(next);
      return next;
    });
  };

  const handleCloseViewer = () => {
    const snapshot = controllerRef.current?.captureSnapshot() ?? null;
    controllerRef.current?.dispose();
    controllerRef.current = null;
    mediaCoordinator.releaseWebGl(viewerId);
    onSuspend(snapshot);
  };

  return (
    <div className="ct-media-3d__stage" data-testid="model3d-viewport" aria-label={t("Interactive 3D viewer: {title}", { title })}>
      <div ref={hostRef} className="ct-media-3d__canvas-host" />
      {status === "loading" && (
        <div role="status" className="relative z-[1] rounded-full border border-[var(--ct-border)] bg-[var(--ct-surface)] px-3 py-1.5 text-xs text-[var(--ct-muted-fg)]">
          Loading 3D model…
        </div>
      )}
      {error && (
        <div className="relative z-[2] max-w-[90%]">
          <MediaErrorNotice message={error} />
        </div>
      )}
      <div
        className="ct-media-3d__toolbar"
        onPointerDown={(event) => event.stopPropagation()}
        onWheel={(event) => event.stopPropagation()}
      >
        <div role="group" aria-label="Lighting preset" className="ct-media-3d__group">
          {LIGHTING_PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              className={`ct-media-btn${lighting === preset ? " ct-media-btn--active" : ""}`}
              aria-pressed={lighting === preset}
              onClick={() => handleLighting(preset)}
            >
              {t(LIGHTING_LABELS[preset])}
            </button>
          ))}
        </div>
        <div role="group" aria-label="Shading mode" className="ct-media-3d__group">
          {SHADING_MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              className={`ct-media-btn${shading === mode ? " ct-media-btn--active" : ""}`}
              aria-pressed={shading === mode}
              onClick={() => handleShading(mode)}
            >
              {t(SHADING_LABELS[mode])}
            </button>
          ))}
        </div>
        {clipNames.length > 0 && (
          <div className="ct-media-3d__group">
            <select
              aria-label="Animation clip"
              className="ct-media-3d__select"
              value={activeClip}
              onChange={handleClipChange}
            >
              {clipNames.map((name, index) => (
                <option key={`${name}-${index}`} value={index}>{name}</option>
              ))}
            </select>
            <button
              type="button"
              className="ct-media-btn"
              aria-label={animPlaying ? t("Pause animation") : t("Play animation")}
              aria-pressed={animPlaying}
              onClick={toggleAnim}
            >
              {animPlaying ? <Pause size={12} aria-hidden /> : <Play size={12} aria-hidden />}
            </button>
          </div>
        )}
        <button
          type="button"
          className="ct-media-btn ml-auto"
          aria-label={t("Close 3D viewer for {title}", { title })}
          onClick={handleCloseViewer}
        >
          <X size={12} aria-hidden />
          <span>Unload 3D</span>
        </button>
      </div>
    </div>
  );
}
