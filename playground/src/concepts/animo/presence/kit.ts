/**
 * Shared kit for the presence sketches: theme colours read from the live Domios tokens, critically damped
 * springs so every state change glides (no jumps), and a tiny WebGL helper for full-area fragment shaders.
 */

export type RGB = [number, number, number];

export interface ThemePalette {
  bg: RGB; fg: RGB; accent: RGB; alt1: RGB; alt2: RGB; warm: RGB; good: RGB;
}

function parseColor(value: string, fallback: RGB): RGB {
  const probe = document.createElement("canvas").getContext("2d");
  if (!probe || !value.trim()) return fallback;
  probe.fillStyle = "#000";
  probe.fillStyle = value.trim();
  const hex = probe.fillStyle as string;
  if (hex.startsWith("#") && hex.length === 7) {
    return [parseInt(hex.slice(1, 3), 16) / 255, parseInt(hex.slice(3, 5), 16) / 255, parseInt(hex.slice(5, 7), 16) / 255];
  }
  const match = hex.match(/rgba?\(([^)]+)\)/);
  if (!match) return fallback;
  const [r, g, b] = match[1].split(",").map((part) => Number(part.trim()) / 255);
  return [r, g, b];
}

/** Reads the palette from the element's computed Domios tokens, so every sketch follows the active theme. */
export function readTheme(element: Element = document.documentElement): ThemePalette {
  const style = getComputedStyle(element);
  const v = (name: string, fallback: RGB) => parseColor(style.getPropertyValue(name), fallback);
  return {
    bg: v("--ct-bg", [0.05, 0.07, 0.09]),
    fg: v("--ct-fg", [0.79, 0.82, 0.85]),
    accent: v("--ct-accent", [0.35, 0.65, 1]),
    alt1: v("--ct-magenta", [0.74, 0.55, 1]),
    alt2: v("--ct-cyan", [0.34, 0.83, 0.87]),
    warm: v("--ct-yellow", [0.82, 0.6, 0.13]),
    good: v("--ct-green", [0.25, 0.73, 0.31]),
  };
}

export const PRESENCE_STATES = ["idle", "thinking", "working", "done", "needs", "quiet"] as const;
export type PresenceState = typeof PRESENCE_STATES[number];

export const PRESENCE_GESTURES = ["point", "nod", "exhale"] as const;
export type PresenceGesture = typeof PRESENCE_GESTURES[number];

/** The parameters every sketch reads. Each concept interprets them in its own material. */
export interface PresenceParams {
  energy: number;   // how fast and turbulent the material moves
  gather: number;   // 0 spread across its space, 1 drawn into the focus
  focusX: number;   // where its attention sits, 0..1 across its space
  focusY: number;
  warm: number;     // pull towards the theme's warning colour (needs you)
  good: number;     // pull towards the theme's success colour (done)
  bright: number;   // overall presence
}

const TARGETS: Record<PresenceState, PresenceParams> = {
  idle: { energy: 0.25, gather: 0.25, focusX: 0.3, focusY: 0.5, warm: 0, good: 0, bright: 0.62 },
  thinking: { energy: 0.5, gather: 0.9, focusX: 0.3, focusY: 0.5, warm: 0, good: 0, bright: 0.78 },
  working: { energy: 1, gather: 0.15, focusX: 0.55, focusY: 0.5, warm: 0, good: 0, bright: 0.88 },
  done: { energy: 0.35, gather: 0.05, focusX: 0.5, focusY: 0.5, warm: 0, good: 1, bright: 1 },
  needs: { energy: 0.6, gather: 0.7, focusX: 0.86, focusY: 0.5, warm: 1, good: 0, bright: 0.9 },
  quiet: { energy: 0.06, gather: 0.1, focusX: 0.5, focusY: 0.75, warm: 0, good: 0, bright: 0.22 },
};

/** Critically damped springs: fast to start, no overshoot, settle smoothly. */
export class PresenceDriver {
  value: PresenceParams = { ...TARGETS.idle };
  private velocity: Record<keyof PresenceParams, number> = { energy: 0, gather: 0, focusX: 0, focusY: 0, warm: 0, good: 0, bright: 0 };
  private target: PresenceParams = { ...TARGETS.idle };
  /** A one-shot pulse (0..1) that decays; sketches use it for done flashes and gestures. */
  pulse = 0;
  gesture: { name: PresenceGesture; t0: number } | null = null;
  phase = 0;
  time = 0;
  state: PresenceState = "idle";

  setState(state: PresenceState) {
    this.state = state;
    this.target = { ...TARGETS[state] };
    if (state === "done") this.pulse = 1;
  }

  play(name: PresenceGesture) {
    this.gesture = { name, t0: this.time };
    if (name === "exhale") this.pulse = 1;
  }

  /** Gesture offsets on top of the state, as a function of the gesture's own clock. */
  private gestureOffset(): Partial<PresenceParams> {
    if (!this.gesture) return {};
    const k = (this.time - this.gesture.t0) / 1.8;
    if (k >= 1) { this.gesture = null; return {}; }
    const bell = Math.sin(Math.PI * k);
    // Point: attention travels to the far edge of its space (where the thing that needs you is) and back.
    if (this.gesture.name === "point") return { focusX: (0.95 - this.target.focusX) * bell, gather: (0.85 - this.target.gather) * bell };
    if (this.gesture.name === "nod") return { focusY: 0.18 * Math.sin(k * Math.PI * 4) * bell, bright: 0.2 * bell };
    return { gather: -0.6 * bell, energy: 0.5 * bell, bright: 0.25 * bell };
  }

  step(dt: number) {
    this.time += dt;
    const omega = 4.2;
    const offset = this.gestureOffset();
    for (const key of Object.keys(this.value) as (keyof PresenceParams)[]) {
      const goal = this.target[key] + (offset[key] ?? 0);
      const x = this.value[key] - goal;
      const v = this.velocity[key];
      const accel = -omega * omega * x - 2 * omega * v;
      this.velocity[key] = v + accel * dt;
      this.value[key] += this.velocity[key] * dt;
    }
    this.pulse = Math.max(0, this.pulse - dt * 0.55);
    // Phase advances with energy, so speed changes never make the material jump.
    this.phase += dt * (0.15 + this.value.energy * 1.1);
  }
}

export const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/* ---------- Minimal WebGL for one full-area fragment shader ---------- */

const VERTEX = `attribute vec2 p; varying vec2 vUv; void main(){ vUv = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }`;

export const GLSL_COMMON = `
precision highp float;
varying vec2 vUv;
uniform vec2 uRes; uniform float uPhase; uniform float uTime;
uniform float uEnergy; uniform float uGather; uniform vec2 uFocus; uniform float uWarm; uniform float uGood; uniform float uBright; uniform float uPulse;
uniform vec3 uBg; uniform vec3 uFg; uniform vec3 uAccent; uniform vec3 uAlt1; uniform vec3 uAlt2; uniform vec3 uWarmC; uniform vec3 uGoodC;
float hash(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float noise(vec2 p){ vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y); }
// Each octave is rotated, so no grid-aligned seams show through the warped smoke.
const mat2 OCTAVE = mat2(1.6, 1.2, -1.2, 1.6);
float fbm(vec2 p){ float s = 0.0, a = 0.5; for (int i = 0; i < 5; i++) { s += a * noise(p); p = OCTAVE * p + vec2(1.7, 9.2); a *= 0.5; } return s; }
// The theme's own hues, blended like an iridescent palette and pulled towards warm or good by state.
vec3 themeHue(float t){
  t = fract(t);
  vec3 c = t < 0.333 ? mix(uAccent, uAlt1, t * 3.0) : t < 0.666 ? mix(uAlt1, uAlt2, (t - 0.333) * 3.0) : mix(uAlt2, uAccent, (t - 0.666) * 3.0);
  c = mix(c, uWarmC, uWarm * 0.85);
  return mix(c, uGoodC, uGood * 0.75);
}
`;

export class ShaderStage {
  private gl: WebGLRenderingContext;
  private program: WebGLProgram;
  private uniforms = new Map<string, WebGLUniformLocation | null>();

  constructor(private canvas: HTMLCanvasElement, fragment: string) {
    const gl = canvas.getContext("webgl", { premultipliedAlpha: false, antialias: false });
    if (!gl) throw new Error("WebGL is unavailable");
    this.gl = gl;
    const compile = (type: number, source: string) => {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? "shader error");
      return shader;
    };
    const program = gl.createProgram()!;
    gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, GLSL_COMMON + fragment));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? "link error");
    this.program = program;
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const location = gl.getAttribLocation(program, "p");
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, 2, gl.FLOAT, false, 0, 0);
  }

  private u(name: string) {
    if (!this.uniforms.has(name)) this.uniforms.set(name, this.gl.getUniformLocation(this.program, name));
    return this.uniforms.get(name) ?? null;
  }

  draw(driver: PresenceDriver, theme: ThemePalette) {
    const { gl, canvas } = this;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.useProgram(this.program);
    const p = driver.value;
    gl.uniform2f(this.u("uRes"), canvas.width, canvas.height);
    gl.uniform1f(this.u("uPhase"), driver.phase);
    gl.uniform1f(this.u("uTime"), driver.time);
    gl.uniform1f(this.u("uEnergy"), p.energy);
    gl.uniform1f(this.u("uGather"), Math.max(0, Math.min(1, p.gather)));
    gl.uniform2f(this.u("uFocus"), p.focusX, p.focusY);
    gl.uniform1f(this.u("uWarm"), Math.max(0, p.warm));
    gl.uniform1f(this.u("uGood"), Math.max(0, p.good));
    gl.uniform1f(this.u("uBright"), p.bright);
    gl.uniform1f(this.u("uPulse"), driver.pulse);
    gl.uniform3fv(this.u("uBg"), theme.bg);
    gl.uniform3fv(this.u("uFg"), theme.fg);
    gl.uniform3fv(this.u("uAccent"), theme.accent);
    gl.uniform3fv(this.u("uAlt1"), theme.alt1);
    gl.uniform3fv(this.u("uAlt2"), theme.alt2);
    gl.uniform3fv(this.u("uWarmC"), theme.warm);
    gl.uniform3fv(this.u("uGoodC"), theme.good);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}
