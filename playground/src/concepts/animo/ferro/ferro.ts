import { REST, type Body, type MoodColor } from "./emotions";
import type { Gesture } from "./gestures";

type RGB = [number, number, number];

/** The palette, read from the live Domios tokens so the metal reflects the active theme. */
export interface Palette { bg: RGB; fg: RGB; accent: RGB; alt1: RGB; alt2: RGB; warm: RGB; good: RGB }

function parse(value: string, fallback: RGB): RGB {
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx || !value.trim()) return fallback;
  ctx.fillStyle = "#000";
  ctx.fillStyle = value.trim();
  const hex = String(ctx.fillStyle);
  if (/^#[0-9a-f]{6}$/i.test(hex)) return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as RGB;
  const match = hex.match(/rgba?\(([^)]+)\)/);
  return match ? match[1].split(",").slice(0, 3).map((n) => Number(n) / 255) as RGB : fallback;
}

export function readPalette(el: Element): Palette {
  const s = getComputedStyle(el);
  const v = (name: string, fb: RGB) => parse(s.getPropertyValue(name), fb);
  return {
    bg: v("--ct-bg", [0.05, 0.07, 0.09]), fg: v("--ct-fg", [0.8, 0.82, 0.85]), accent: v("--ct-accent", [0.35, 0.65, 1]),
    alt1: v("--ct-magenta", [0.74, 0.55, 1]), alt2: v("--ct-cyan", [0.34, 0.83, 0.87]), warm: v("--ct-yellow", [0.82, 0.6, 0.13]), good: v("--ct-green", [0.25, 0.73, 0.31]),
  };
}

const mixRGB = (a: RGB, b: RGB, k: number): RGB => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];

export function moodColor(p: Palette, mood: MoodColor): RGB {
  switch (mood) {
    case "joy": return mixRGB(p.warm, p.alt1, 0.45);
    case "good": return mixRGB(p.good, p.fg, 0.2);
    case "warm": return p.warm;
    case "cool": return mixRGB(p.alt2, p.accent, 0.5);
    case "muted": return mixRGB(p.accent, p.bg, 0.55);
    default: return p.accent;
  }
}

/** Springs every body parameter towards its target, so feelings blend into each other instead of switching. */
export class FerroDriver {
  body: Body = { ...REST };
  private target: Body = { ...REST };
  private velocity: Record<string, number> = {};
  mood: RGB = [0.35, 0.65, 1];
  private moodTarget: RGB = [0.35, 0.65, 1];
  phase = 0;
  time = 0;
  burst = 0;
  private last = 0;

  private gesture: { g: Gesture; t0: number; a: number } | null = null;

  feel(body: Body, mood: RGB, burst = false) {
    this.target = body;
    this.moodTarget = mood;
    if (burst) this.burst = 1;
  }

  play(g: Gesture, amount: number) {
    this.gesture = { g, t0: this.time, a: amount };
  }

  /** The felt posture with the current gesture blended over it. */
  effective(): { body: Body; burst: number } {
    if (!this.gesture) return { body: this.body, burst: this.burst };
    const k = (this.time - this.gesture.t0) / this.gesture.g.duration;
    if (k >= 1) { this.gesture = null; return { body: this.body, burst: this.burst }; }
    const frame = this.gesture.g.frame(k, this.gesture.a, this.body);
    const body = { ...this.body };
    for (const key of Object.keys(frame.set) as (keyof Body)[]) body[key] = body[key] + (frame.set[key]! - body[key]) * frame.w;
    return { body, burst: Math.max(this.burst, frame.burst ?? 0) };
  }

  advance(now: number) {
    if (now === this.last) return;
    const dt = this.last ? Math.min(0.05, (now - this.last) / 1000) : 0.016;
    this.last = now;
    this.time += dt;
    const omega = 5;
    for (const key of Object.keys(this.body) as (keyof Body)[]) {
      const x = this.body[key] - this.target[key];
      const v = this.velocity[key] ?? 0;
      const next = v + (-omega * omega * x - 2 * omega * v) * dt;
      this.velocity[key] = next;
      this.body[key] += next * dt;
    }
    this.mood = mixRGB(this.mood, this.moodTarget, Math.min(1, dt * 3));
    this.burst = Math.max(0, this.burst - dt * 2.2);
    this.phase += dt * this.body.speed;
  }
}

const VERTEX = "attribute vec2 p; void main(){ gl_Position = vec4(p, 0.0, 1.0); }";

/* A raymarched ferrofluid drop: a glossy black body whose surface reflects a small studio lit in the theme's
   colours. Spikes rise along a fixed set of directions; one tendril can reach towards the user. */
const FRAGMENT = `
precision highp float;
uniform vec2 uRes; uniform float uPhase; uniform float uTime;
uniform float uRadius, uSquash, uRise, uLean, uSpike, uSharp, uTremor, uBounce, uSway, uReach, uHesitate, uSplit, uGlow, uBreath, uBurst, uShift, uSides;
uniform vec2 uReachDir;
uniform vec3 uBg, uFg, uAccent, uAlt1, uAlt2, uMood;

const int SPIKES = 14;
vec3 spikeDir(int i){
  float fi = float(i);
  float y = 1.0 - (fi + 0.5) / float(SPIKES) * 1.6;
  float r = sqrt(max(0.0, 1.0 - y * y));
  float a = fi * 2.39996;
  return normalize(vec3(cos(a) * r, y, sin(a) * r * 0.6 + 0.55));
}
float smin(float a, float b, float k){ float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0); return mix(b, a, h) - k * h * (1.0 - h); }
// A segment whose radius tapers from ra to rb: tendrils and arms.
float taper(vec3 p, vec3 a, vec3 b, float ra, float rb){ vec3 pa = p - a, ba = b - a; float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0); return length(pa - ba * h) - mix(ra, rb, h); }

vec3 bodyCenter(){
  float hop = abs(sin(uPhase * 3.0));
  return vec3(sin(uPhase * 1.3) * uSway + uShift, uRise + hop * uBounce - 0.04, 0.0);
}

float map(vec3 p){
  vec3 c = bodyCenter();
  float hop = abs(sin(uPhase * 3.0));
  float squash = uSquash * (1.0 + (hop - 0.5) * uBounce * 1.4);
  vec3 q = p - c;
  q.y /= squash;
  q.xz *= sqrt(squash);
  q.x -= q.y * (uLean + cos(uPhase * 1.3) * uSway * 0.25);
  float r = uRadius * (1.0 + 0.03 * sin(uTime * 1.1) * uBreath);
  vec3 n = normalize(q);
  float s = 0.0;
  float sharp = max(uSharp, mix(uSharp, 90.0, uBurst));
  float spike = uSpike + uBurst * 0.42;
  for (int i = 0; i < SPIKES; i++) {
    float fi = float(i);
    float a = spike * (0.55 + 0.45 * sin(uPhase * (2.0 + fract(fi * 0.37) * 3.0) + fi * 1.7));
    s += a * pow(max(dot(n, spikeDir(i)), 0.0), sharp);
  }
  float d = length(q) - r - s;
  // Trembling is a fast, small shiver of the whole surface, never a fine pattern on it.
  d += uTremor * 0.012 * sin(uTime * 38.0 + q.y * 5.0 + q.x * 3.0);
  // One tendril reaching out, thin and tapering, with a soft curl; while hesitant it extends and pulls back.
  float reach = uReach * mix(1.0, 0.25 + 0.75 * (0.5 + 0.5 * sin(uPhase * 1.6)), uHesitate) * (0.92 + 0.08 * sin(uPhase * 4.0));
  if (reach > 0.01) {
    vec3 dir = normalize(vec3(uReachDir.x + sin(uPhase * 1.7) * 0.1, uReachDir.y + sin(uPhase * 2.3) * 0.06, 0.35));
    vec3 side = normalize(cross(dir, vec3(0.0, 0.0, 1.0)));
    vec3 base = c + dir * r * 0.55;
    float len = reach * mix(0.95, 0.72, clamp(dir.y, 0.0, 1.0));
    vec3 mid = base + dir * len * 0.55 + side * len * 0.12 * sin(uPhase * 1.9);
    vec3 tip = base + dir * len + side * len * 0.22 * sin(uPhase * 1.9 + 0.8);
    float tendril = min(taper(p, base, mid, 0.16, 0.085), taper(p, mid, tip, 0.085, 0.035));
    d = smin(d, tendril, 0.14);
  }
  // Two arms that lift in a shrug or open wide.
  if (uSides > 0.01) {
    for (int k = 0; k < 2; k++) {
      float sgn = k == 0 ? 1.0 : -1.0;
      vec3 dir = normalize(vec3(sgn, 0.55, 0.15));
      vec3 base = c + dir * r * 0.6;
      vec3 tip = base + dir * uSides * 0.6 + vec3(0.0, uSides * 0.12, 0.0);
      d = smin(d, taper(p, base, tip, 0.13, 0.045), 0.12);
    }
  }
  if (uSplit > 0.01) {
    vec3 c2 = c + vec3(cos(uPhase * 1.2) * 0.95, 0.12 + sin(uPhase * 2.4) * 0.12, sin(uPhase * 1.2) * 0.35) * uSplit;
    d = smin(d, length(p - c2) - 0.2 * uSplit, 0.28);
  }
  return d * 0.55;
}

vec3 normalAt(vec3 p){
  vec2 e = vec2(0.0015, -0.0015);
  return normalize(e.xyy * map(p + e.xyy) + e.yyx * map(p + e.yyx) + e.yxy * map(p + e.yxy) + e.xxx * map(p + e.xxx));
}

// A small studio lit in the theme's colours: the black metal only shows what it reflects.
vec3 studio(vec3 d){
  // Lights are directions, not angles, so the reflection has no seam anywhere on the drop.
  vec3 col = mix(uBg * 0.5, mix(uAccent, uAlt1, 0.5) * 0.22, smoothstep(-0.3, 0.8, d.y));
  col += mix(uFg, uAccent, 0.25) * 1.5 * pow(max(dot(d, normalize(vec3(0.55, 0.65, 0.5))), 0.0), 18.0);
  col += uAlt2 * 0.85 * pow(max(dot(d, normalize(vec3(-0.9, 0.15, -0.3))), 0.0), 5.0);
  col += uAlt1 * 0.7 * pow(max(dot(d, normalize(vec3(0.75, 0.05, -0.65))), 0.0), 5.0);
  col += uFg * 1.8 * pow(max(dot(d, normalize(vec3(-0.25, 1.0, 0.35))), 0.0), 70.0);
  col += uMood * (0.25 + uGlow * 0.6) * exp(-pow(d.y * 1.8 + 0.15, 2.0)) * (0.7 + 0.3 * d.x);
  return col;
}

void main(){
  vec2 p = (gl_FragCoord.xy - 0.5 * uRes) / uRes.y;
  vec3 ro = vec3(0.0, 0.08, 2.3);
  vec3 rd = normalize(vec3(p, -1.0));
  // Background: the card itself, with a soft aura of the current mood behind the drop and a contact shadow below it.
  vec3 c = bodyCenter();
  vec2 cp = vec2(c.x, c.y - 0.08) / 2.3;
  float aura = exp(-dot(p - cp, p - cp) * 5.0) * uGlow;
  vec3 col = uBg + uMood * aura * 0.45;
  float floorY = (-uRadius * 1.02 - 0.04 - 0.08) / 2.3;
  float lift = max(0.0, c.y + 0.04);
  float shadow = exp(-pow((p.x - cp.x) * 2.4 / (1.0 + lift * 2.0), 2.0) - pow((p.y - floorY) * 16.0, 2.0)) * 0.55 / (1.0 + lift * 4.0);
  col *= 1.0 - shadow;
  // March only rays that can reach the drop.
  float t = 1.0;
  bool hit = false;
  for (int i = 0; i < 80; i++) {
    vec3 pos = ro + rd * t;
    float d = map(pos);
    if (d < 0.0008) { hit = true; break; }
    t += d;
    if (t > 4.0) break;
  }
  if (hit) {
    vec3 pos = ro + rd * t;
    vec3 n = normalAt(pos);
    vec3 r = reflect(rd, n);
    float fres = 0.06 + 0.94 * pow(1.0 - max(dot(n, -rd), 0.0), 4.0);
    vec3 metal = studio(r) * mix(0.42, 1.0, fres);
    metal += uMood * pow(max(dot(n, -rd), 0.0), 12.0) * 0.06 * uGlow;
    col = mix(uBg * 0.35, metal, 0.94);
  }
  // Fade at the edges so the drop sits in its space without a frame.
  vec2 uv = gl_FragCoord.xy / uRes;
  float edge = smoothstep(0.0, 0.04, uv.x) * smoothstep(1.0, 0.96, uv.x) * smoothstep(0.0, 0.06, uv.y) * smoothstep(1.0, 0.94, uv.y);
  gl_FragColor = vec4(mix(uBg, col, edge), 1.0);
}`;

export class FerroRenderer {
  private gl: WebGLRenderingContext;
  private program: WebGLProgram;
  private loc = new Map<string, WebGLUniformLocation | null>();

  constructor(private canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl", { antialias: false, premultipliedAlpha: false });
    if (!gl) throw new Error("WebGL is unavailable");
    this.gl = gl;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "shader");
      return s;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERTEX));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FRAGMENT));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? "link");
    this.program = prog;
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const at = gl.getAttribLocation(prog, "p");
    gl.enableVertexAttribArray(at);
    gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
  }

  private u(name: string) {
    if (!this.loc.has(name)) this.loc.set(name, this.gl.getUniformLocation(this.program, name));
    return this.loc.get(name) ?? null;
  }

  draw(driver: FerroDriver, palette: Palette) {
    const { gl, canvas } = this;
    const { body: b, burst } = driver.effective();
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.useProgram(this.program);
    gl.uniform2f(this.u("uRes"), canvas.width, canvas.height);
    gl.uniform1f(this.u("uPhase"), driver.phase);
    gl.uniform1f(this.u("uTime"), driver.time);
    const f = (name: string, value: number) => gl.uniform1f(this.u(name), value);
    f("uRadius", b.radius); f("uSquash", Math.max(0.4, b.squash)); f("uRise", b.rise); f("uLean", b.lean);
    f("uSpike", Math.max(0, b.spike)); f("uSharp", Math.max(4, b.sharp)); f("uTremor", Math.max(0, b.tremor)); f("uBounce", Math.max(0, b.bounce));
    f("uSway", b.sway); f("uReach", Math.max(0, b.reach)); f("uHesitate", Math.max(0, b.hesitate)); f("uSplit", Math.max(0, b.split));
    f("uGlow", Math.max(0, b.glow)); f("uBreath", b.breath); f("uBurst", burst);
    f("uShift", b.shift); f("uSides", Math.max(0, b.sides));
    gl.uniform2f(this.u("uReachDir"), b.reachX, b.reachY);
    gl.uniform3fv(this.u("uBg"), palette.bg);
    gl.uniform3fv(this.u("uFg"), palette.fg);
    gl.uniform3fv(this.u("uAccent"), palette.accent);
    gl.uniform3fv(this.u("uAlt1"), palette.alt1);
    gl.uniform3fv(this.u("uAlt2"), palette.alt2);
    gl.uniform3fv(this.u("uMood"), driver.mood);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}
