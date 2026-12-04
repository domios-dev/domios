import * as THREE from "three";

/**
 * Animo: the small living presence of an owner's assistant (an orb with eyes). Moves are ready-made and
 * picked by name, so a move costs no tokens. One WebGL renderer draws every face on the page: each face is a
 * plain 2D canvas that receives a copy of its frame, so a gallery with dozens of faces stays far below the
 * browser's WebGL context limit.
 */

export const ANIMO_MOVES = ["blink", "wink", "smile", "wave", "think", "done", "oracle", "celebrate", "sleep", "wake"] as const;
export type AnimoMove = typeof ANIMO_MOVES[number];

export const ANIMO_STRENGTHS = { soft: 0.45, normal: 1, strong: 1.7 } as const;
export type AnimoStrength = keyof typeof ANIMO_STRENGTHS;

export function isAnimoMove(value: string): value is AnimoMove {
  return (ANIMO_MOVES as readonly string[]).includes(value);
}

type EyeKind = "open" | "closed" | "happy" | "sleep";
interface Face { left: EyeKind; right: EyeKind; open: number; lookX: number; lookY: number; mouth: boolean }
interface Pose { sx: number; sy: number; rotY: number; rotZ: number; posY: number; energy: number; glow: number }
interface Fx { think: number; check: number; checkScale: number; sparks: number; sparkDist: number; zzz: number; oracle: number; eyes: number }
interface MoveSpec { dur: number; at(k: number, pose: Pose, face: Face, fx: Fx): void }

const ease = (x: number) => 1 - Math.pow(1 - x, 3);
const bell = (x: number) => Math.sin(Math.PI * Math.min(1, Math.max(0, x)));

export const ANIMO_MOVE_SPECS: Record<AnimoMove, MoveSpec> = {
  blink: { dur: 0.35, at: (k, _p, f) => { f.open = Math.abs(1 - 2 * k); } },
  wink: { dur: 0.9, at: (k, p, f) => { f.right = k > 0.15 && k < 0.7 ? "closed" : "open"; f.mouth = true; p.rotZ = -0.12 * bell(k); } },
  smile: { dur: 1.4, at: (k, p, f) => { f.left = f.right = "happy"; p.sx += 0.06 * bell(k); p.sy -= 0.05 * bell(k); p.glow += 0.3 * bell(k); } },
  wave: { dur: 1.6, at: (k, p, f) => { f.left = f.right = "happy"; p.rotZ = Math.sin(k * Math.PI * 5) * 0.22 * bell(k); p.posY = 0.06 * bell(k); } },
  think: { dur: 2.6, at: (k, p, f, x) => { f.lookX = 0.7; f.lookY = -0.6; x.think = bell(k); p.energy = 0.7; p.rotY = 0.18 * bell(k); } },
  done: {
    dur: 1.6,
    at: (k, p, f, x) => {
      f.left = f.right = "happy";
      x.check = bell(Math.min(1, k * 1.3));
      x.checkScale = 0.6 + 0.5 * ease(Math.min(1, k * 2));
      p.posY = 0.14 * bell(Math.min(1, k * 2));
      p.glow = 1.25;
    },
  },
  oracle: {
    dur: 3.2,
    // The magic 8-ball: the orb turns its face away, the answer surfaces in its window, then it turns back.
    at: (k, p, f, x) => {
      const turn = k < 0.3 ? ease(k / 0.3) : k > 0.8 ? 1 - ease((k - 0.8) / 0.2) : 1;
      f.open = 1 - turn;
      x.oracle = turn > 0.6 ? (turn - 0.6) / 0.4 : 0;
      x.eyes = 1 - turn;
      p.rotY = Math.sin(turn * Math.PI) * 0.6;
      p.energy = 0.2;
      p.glow = 0.8 + 0.4 * turn;
    },
  },
  celebrate: {
    dur: 1.8,
    at: (k, p, f, x) => {
      f.left = f.right = "happy";
      x.sparks = 1 - k;
      x.sparkDist = ease(k) * 2.1;
      const swell = 0.1 * bell(k * 2);
      p.sx += swell; p.sy += swell; p.glow = 1.4;
    },
  },
  sleep: { dur: 3.2, at: (k, p, f, x) => { f.left = f.right = "sleep"; x.zzz = bell(k); p.sy -= 0.04; p.energy = 0.08; p.glow = 0.6; } },
  wake: { dur: 1, at: (k, p, f) => { f.open = k < 0.5 ? k * 2 : 1; p.posY = 0.1 * bell(k); p.glow = 0.7 + 0.5 * k; } },
};

export interface AnimoViewOptions {
  hue?: string;
  /** A calm face only breathes: no glances, no blinks. Used while the owner is already talking to the assistant. */
  calm?: boolean;
  /** The 8-ball answer shown by `oracle`. */
  answer?: string;
}

export interface AnimoView {
  play(move: AnimoMove, strength?: AnimoStrength): void;
  set(options: AnimoViewOptions): void;
  dispose(): void;
}

interface ViewState {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  hue: THREE.Color;
  calm: boolean;
  answer: string;
  phase: number;
  nextBlink: number;
  visible: boolean;
  move: { spec: MoveSpec; amp: number; t0: number } | null;
}

const RENDER = 512;
const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

function drawEyes(ctx: CanvasRenderingContext2D, face: Face) {
  const { width: w, height: h } = ctx.canvas;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = "#0b0f16";
  ctx.strokeStyle = "#0b0f16";
  ctx.lineCap = "round";
  ctx.lineWidth = 14;
  const eye = (x: number, kind: EyeKind) => {
    const y = h / 2 + face.lookY * 10;
    const ex = x + face.lookX * 14;
    ctx.beginPath();
    if (kind === "closed") { ctx.moveTo(ex - 22, y); ctx.lineTo(ex + 22, y); ctx.stroke(); return; }
    if (kind === "happy") { ctx.arc(ex, y + 10, 22, Math.PI * 1.15, Math.PI * 1.85); ctx.stroke(); return; }
    if (kind === "sleep") { ctx.arc(ex, y - 6, 20, Math.PI * 0.15, Math.PI * 0.85); ctx.stroke(); return; }
    const open = Math.max(0.08, face.open);
    ctx.ellipse(ex, y, 13, 22 * open, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "rgba(255,255,255,.85)";
    ctx.beginPath();
    ctx.arc(ex + 4, y - 7 * open, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#0b0f16";
  };
  eye(w / 2 - 46, face.left);
  eye(w / 2 + 46, face.right);
  if (face.mouth) {
    ctx.lineWidth = 9;
    ctx.beginPath();
    ctx.arc(w / 2, h / 2 + 18, 16, Math.PI * 0.15, Math.PI * 0.85);
    ctx.stroke();
  }
}

function textTexture(draw: (g: CanvasRenderingContext2D) => void, size = 256) {
  const canvas = document.createElement("canvas");
  canvas.width = size; canvas.height = size;
  draw(canvas.getContext("2d")!);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

class AnimoEngine {
  private readonly renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(32, 1, 0.1, 50);
  private readonly uniforms = { uTime: { value: 0 }, uHue: { value: new THREE.Color() }, uEnergy: { value: 0.35 }, uGlow: { value: 1 } };
  private readonly group = new THREE.Group();
  private readonly eyesCtx: CanvasRenderingContext2D;
  private readonly eyesTex: THREE.CanvasTexture;
  private readonly eyes: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  private readonly thinkDots: THREE.Mesh<THREE.SphereGeometry, THREE.MeshBasicMaterial>[];
  private readonly sparks: { mesh: THREE.Mesh<THREE.SphereGeometry, THREE.MeshBasicMaterial>; dir: THREE.Vector3 }[];
  private readonly oracle: THREE.Mesh<THREE.CircleGeometry, THREE.MeshBasicMaterial>;
  private readonly oracleTextures = new Map<string, THREE.CanvasTexture>();
  private readonly check: THREE.Mesh<THREE.ShapeGeometry, THREE.MeshBasicMaterial>;
  private readonly zzz: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  private readonly views = new Set<ViewState>();
  private readonly start = performance.now();
  private raf = 0;

  constructor() {
    this.renderer.setPixelRatio(1);
    this.renderer.setSize(RENDER, RENDER, false);
    this.renderer.setClearColor(0x000000, 0);
    this.camera.position.set(0, 0, 4.4);

    // The body: a soft orb whose surface breathes, lit by a fresnel rim in the assistant's hue.
    const body = new THREE.Mesh(new THREE.IcosahedronGeometry(1, 24), new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      transparent: true,
      vertexShader: `
        uniform float uTime; uniform float uEnergy; varying vec3 vN; varying vec3 vV;
        void main() {
          vec3 p = position;
          float w = sin(p.x * 3.1 + uTime * 1.3) * sin(p.y * 2.7 + uTime * 1.1) * sin(p.z * 2.9 + uTime * 0.9);
          p += normal * w * 0.06 * uEnergy;
          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          vN = normalize(normalMatrix * normal); vV = normalize(-mv.xyz);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        uniform vec3 uHue; uniform float uGlow; uniform float uTime; varying vec3 vN; varying vec3 vV;
        void main() {
          float fres = pow(1.0 - max(dot(vN, vV), 0.0), 2.2);
          vec3 core = mix(uHue * 0.55, vec3(0.95), 0.18 + 0.08 * sin(uTime * 0.7));
          vec3 col = mix(core, uHue * 1.35 + 0.15, fres) * (0.85 + 0.25 * uGlow);
          gl_FragColor = vec4(col, 0.97);
        }`,
    }));
    this.group.add(body);
    this.scene.add(this.group);

    const eyesCanvas = document.createElement("canvas");
    eyesCanvas.width = 256; eyesCanvas.height = 128;
    this.eyesCtx = eyesCanvas.getContext("2d")!;
    this.eyesTex = new THREE.CanvasTexture(eyesCanvas);
    this.eyesTex.colorSpace = THREE.SRGBColorSpace;
    this.eyes = new THREE.Mesh(new THREE.PlaneGeometry(1.25, 0.62), new THREE.MeshBasicMaterial({ map: this.eyesTex, transparent: true, depthTest: false }));
    this.eyes.position.set(0, 0.08, 1.02);
    this.group.add(this.eyes);

    this.thinkDots = [0, 1, 2].map(() => {
      const dot = new THREE.Mesh(new THREE.SphereGeometry(0.09, 16, 16), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0 }));
      this.scene.add(dot);
      return dot;
    });
    // Fixed directions keep every face's celebration identical, so strengths compare side by side.
    this.sparks = Array.from({ length: 26 }, (_, i) => {
      const y = 1 - (i / 25) * 2;
      const r = Math.sqrt(1 - y * y);
      const a = i * 2.399963;
      const mesh = new THREE.Mesh(new THREE.SphereGeometry(0.035, 8, 8), new THREE.MeshBasicMaterial({ transparent: true, opacity: 0 }));
      this.scene.add(mesh);
      return { mesh, dir: new THREE.Vector3(Math.cos(a) * r, y, Math.sin(a) * r) };
    });
    // Created with a map so the shader compiles with texturing; answers only swap the texture afterwards.
    this.oracle = new THREE.Mesh(new THREE.CircleGeometry(0.62, 48), new THREE.MeshBasicMaterial({ map: this.oracleTexture("Yes"), transparent: true, opacity: 0 }));
    this.oracle.position.z = 1.03;
    this.group.add(this.oracle);

    const tick = new THREE.Shape();
    tick.moveTo(-0.32, 0.02); tick.lineTo(-0.1, -0.2); tick.lineTo(0.34, 0.24); tick.lineTo(0.27, 0.31); tick.lineTo(-0.1, -0.06); tick.lineTo(-0.25, 0.09);
    this.check = new THREE.Mesh(new THREE.ShapeGeometry(tick), new THREE.MeshBasicMaterial({ color: 0x3fb950, transparent: true, opacity: 0 }));
    this.check.position.set(0.95, 0.85, 0.6);
    this.scene.add(this.check);

    this.zzz = new THREE.Mesh(new THREE.PlaneGeometry(0.42, 0.42), new THREE.MeshBasicMaterial({
      transparent: true,
      opacity: 0,
      map: textTexture((g) => { g.fillStyle = "#c9d1d9"; g.font = "700 72px Inter, sans-serif"; g.textAlign = "center"; g.fillText("z", 64, 90); }, 128),
    }));
    this.scene.add(this.zzz);
  }

  attach(view: ViewState) {
    this.views.add(view);
    if (!this.raf) this.raf = requestAnimationFrame(this.frame);
  }

  detach(view: ViewState) {
    this.views.delete(view);
    if (!this.views.size && this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
  }

  now() { return (performance.now() - this.start) / 1000; }

  private readonly frame = () => {
    const t = this.now();
    if (!document.hidden) for (const view of this.views) if (view.visible) this.draw(view, t);
    this.raf = this.views.size ? requestAnimationFrame(this.frame) : 0;
  };

  private oracleTexture(text: string) {
    let texture = this.oracleTextures.get(text);
    if (!texture) {
      texture = textTexture((g) => {
        g.fillStyle = "#1b1440";
        g.beginPath(); g.moveTo(128, 40); g.lineTo(220, 200); g.lineTo(36, 200); g.closePath(); g.fill();
        g.fillStyle = "#c4b5fd"; g.font = "600 34px Inter, sans-serif"; g.textAlign = "center"; g.textBaseline = "middle";
        g.fillText(text, 128, 150);
      });
      this.oracleTextures.set(text, texture);
    }
    return texture;
  }

  private draw(view: ViewState, t: number) {
    const css = view.canvas.clientWidth;
    if (!css) return;
    const px = Math.min(RENDER, Math.round(css * Math.min(window.devicePixelRatio || 1, 2)));
    if (view.canvas.width !== px) { view.canvas.width = px; view.canvas.height = px; }

    const still = reducedMotion();
    const face: Face = { left: "open", right: "open", open: 1, lookX: 0, lookY: 0, mouth: false };
    const fx: Fx = { think: 0, check: 0, checkScale: 1, sparks: 0, sparkDist: 0, zzz: 0, oracle: 0, eyes: 1 };
    const breath = still ? 0 : Math.sin(t * 1.6 + view.phase) * 0.025;
    let pose: Pose = { sx: 1 + breath, sy: 1 - breath, rotY: 0, rotZ: 0, posY: 0, energy: view.calm ? 0.12 : 0.35, glow: 1 };

    // Idle life: a slow look-around and an occasional blink. A calm face keeps only its breath.
    if (!view.calm && !still) {
      face.lookX = Math.sin(t * 0.37 + view.phase) * 0.6;
      face.lookY = Math.sin(t * 0.23 + view.phase) * 0.3;
      if (t > view.nextBlink) {
        const k = t - view.nextBlink;
        face.open = k < 0.14 ? Math.abs(1 - k / 0.07) : 1;
        if (k > 0.14) view.nextBlink = t + 2.5 + Math.random() * 3;
      }
    }

    if (view.move) {
      const k = (t - view.move.t0) / view.move.spec.dur;
      if (k >= 1) view.move = null;
      else {
        // Strength scales how far a move departs from rest: soft is a hint, strong a full gesture.
        const out = { ...pose };
        view.move.spec.at(k, out, face, fx);
        const amp = view.move.amp;
        pose = Object.fromEntries(Object.entries(pose).map(([key, base]) => [key, base + (out[key as keyof Pose] - base) * amp])) as unknown as Pose;
        const presence = Math.min(1, 0.5 + 0.5 * amp);
        fx.think *= presence; fx.check *= presence; fx.sparks *= presence; fx.zzz *= presence;
        fx.sparkDist *= amp;
        fx.checkScale *= 0.75 + 0.25 * amp;
      }
    }

    this.uniforms.uTime.value = t + view.phase;
    this.uniforms.uHue.value.copy(view.hue);
    this.uniforms.uEnergy.value = pose.energy;
    this.uniforms.uGlow.value = pose.glow;
    this.group.scale.set(pose.sx, pose.sy, pose.sx);
    this.group.rotation.set(0, pose.rotY, pose.rotZ);
    this.group.position.y = pose.posY;

    drawEyes(this.eyesCtx, face);
    this.eyesTex.needsUpdate = true;
    this.eyes.material.opacity = fx.eyes;
    this.thinkDots.forEach((dot, i) => {
      const a = t * 3 + i * 2.1;
      dot.position.set(Math.cos(a) * 1.35, 0.95 + Math.sin(a * 2) * 0.08, Math.sin(a) * 0.4);
      dot.material.opacity = fx.think * (0.55 + 0.45 * Math.sin(t * 6 + i));
    });
    for (const spark of this.sparks) {
      spark.mesh.position.copy(spark.dir).multiplyScalar(fx.sparkDist);
      spark.mesh.material.color.copy(view.hue);
      spark.mesh.material.opacity = fx.sparks;
    }
    this.check.material.opacity = fx.check;
    this.check.scale.setScalar(fx.checkScale);
    this.zzz.material.opacity = fx.zzz;
    this.zzz.position.set(0.8, 0.8 + (t % 1.6) * 0.35, 0.5);
    this.oracle.material.opacity = fx.oracle;
    if (fx.oracle > 0) this.oracle.material.map = this.oracleTexture(view.answer);

    this.renderer.setViewport(0, 0, px, px);
    this.renderer.setScissor(0, 0, px, px);
    this.renderer.setScissorTest(true);
    this.renderer.clear();
    this.renderer.render(this.scene, this.camera);
    view.ctx.clearRect(0, 0, px, px);
    view.ctx.drawImage(this.renderer.domElement, 0, RENDER - px, px, px, 0, 0, px, px);
  }
}

let engine: AnimoEngine | null = null;

export function createAnimoView(canvas: HTMLCanvasElement, options: AnimoViewOptions = {}): AnimoView {
  engine ??= new AnimoEngine();
  const shared = engine;
  const state: ViewState = {
    canvas,
    ctx: canvas.getContext("2d")!,
    hue: new THREE.Color(options.hue ?? "#a78bfa"),
    calm: options.calm ?? false,
    answer: options.answer ?? "Yes",
    phase: Math.random() * 10,
    nextBlink: shared.now() + 1 + Math.random() * 3,
    visible: true,
    move: null,
  };
  const observer = new IntersectionObserver(([entry]) => { state.visible = entry?.isIntersecting ?? true; });
  observer.observe(canvas);
  shared.attach(state);
  return {
    play(move, strength = "normal") {
      state.move = { spec: ANIMO_MOVE_SPECS[move], amp: ANIMO_STRENGTHS[strength], t0: shared.now() };
    },
    set(next) {
      if (next.hue) state.hue.set(next.hue);
      if (next.calm !== undefined) state.calm = next.calm;
      if (next.answer) state.answer = next.answer;
    },
    dispose() {
      observer.disconnect();
      shared.detach(state);
    },
  };
}

/* ---------- The cue strip: a one-line, Timeline-Format-style score of moves ----------
   strip    := "@animo 1" NEWLINE "|" { step | gap } "|"
   step     := "[" move [ seconds "s" ] [ strength ] [ '"' say '"' ] "]"    e.g. [done 1.2s strong "CI is green"]
   gap      := "-" seconds "-"                                               e.g. -0.4-
   strength := "soft" | "normal" | "strong"                                                                     */

export type AnimoCue =
  | { kind: "move"; move: AnimoMove; seconds?: number; strength: AnimoStrength; say?: string }
  | { kind: "gap"; seconds: number };

export function parseAnimoStrip(source: string): AnimoCue[] {
  const lines = source.trim().split(/\r?\n/);
  if (!/^@animo\s+1\b/.test(lines[0] ?? "")) throw new Error("Start the strip with @animo 1");
  const body = lines.slice(1).join(" ").trim();
  if (!body.startsWith("|") || !body.endsWith("|")) throw new Error("Wrap the strip in | … |");
  const inner = body.slice(1, -1);
  const pattern = /\[\s*([a-z]+)(?:\s+([\d.]+)s)?(?:\s+(soft|normal|strong))?(?:\s+"([^"]*)")?\s*\]|-([\d.]+)-|(\S+)/g;
  const cues: AnimoCue[] = [];
  for (const match of inner.matchAll(pattern)) {
    const [, move, seconds, strength, say, gap, stray] = match;
    if (stray) throw new Error(`Can't read "${stray}"`);
    if (gap) { cues.push({ kind: "gap", seconds: Number(gap) }); continue; }
    if (!move || !isAnimoMove(move)) throw new Error(`Unknown move "${move}"`);
    cues.push({ kind: "move", move, seconds: seconds ? Number(seconds) : undefined, strength: (strength as AnimoStrength) ?? "normal", say });
  }
  if (!cues.length) throw new Error("The strip is empty");
  return cues;
}

export function formatAnimoTag(move: AnimoMove, strength: AnimoStrength, say?: string) {
  return `<animo do="${move}"${strength === "normal" ? "" : ` strength="${strength}"`}${say ? ` say="${say}"` : ""} />`;
}
