import { NEUTRAL_MANNER, REST, type Body, type Manner, type MoodColor } from "./emotions";
import { ADDITIVE, MULTIPLY, type Gesture } from "./gestures";
import { Swarm } from "./swarm";

type RGB = [number, number, number];

/** The palette, read from the live Domios tokens so the metal reflects the active theme. */
export interface Palette { bg: RGB; fg: RGB; accent: RGB; alt1: RGB; alt2: RGB; warm: RGB; good: RGB; red: RGB; blue: RGB }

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
    red: v("--ct-red", [0.97, 0.32, 0.29]), blue: v("--ct-blue", [0.35, 0.55, 1]),
  };
}

const mixRGB = (a: RGB, b: RGB, k: number): RGB => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];

/** Common emotion-colour associations (joy yellow, sadness blue, worry orange…), each from the theme's palette. */
export function moodColor(p: Palette, mood: MoodColor): RGB {
  switch (mood) {
    case "joy": return p.warm;
    case "excite": return mixRGB(p.warm, p.red, 0.35);
    case "good": return p.good;
    case "play": return p.alt1;
    case "calm": return p.alt2;
    case "focus": return p.blue;
    case "surprise": return mixRGB(p.alt2, p.fg, 0.35);
    case "unsure": return mixRGB(p.alt1, p.bg, 0.4);
    case "worry": return mixRGB(p.warm, p.red, 0.55);
    case "sad": return mixRGB(p.blue, p.bg, 0.15);
    case "sleep": return mixRGB(p.blue, p.bg, 0.55);
    case "fire": return mixRGB(p.red, p.warm, 0.3);
    default: return p.accent;
  }
}

/** The parts that say what it means: they arrive first, ahead of the slower posture around them. */
const FAST_KEYS = new Set<keyof Body>(["question", "exclaim", "reach", "sides", "tear", "sweat", "bubbles", "sparkle"]);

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

  /** Gestures in flight. A new one does not cut the previous one: the old fades out under it. */
  private gestures: Array<{ g: Gesture; k: number; a: number; fade: number; fading: boolean }> = [];
  /** The feeling's manner, sprung like the body so a change of mood re-times gestures smoothly. */
  manner: Manner = { ...NEUTRAL_MANNER };
  private mannerTarget: Manner = { ...NEUTRAL_MANNER };

  private burstRising = false;

  feel(body: Body, mood: RGB, burst = false, manner: Manner = NEUTRAL_MANNER) {
    this.target = body;
    this.moodTarget = mood;
    this.mannerTarget = { ...manner };
    // A burst rises over a tenth of a second rather than appearing in one frame.
    if (burst) this.burstRising = true;
  }

  /** Plays a gesture in the current feeling's manner; returns how long it will take at that tempo. */
  play(g: Gesture, intensity: number): number {
    for (const active of this.gestures) active.fading = true;
    this.gestures.push({ g, k: 0, a: intensity, fade: 1, fading: false });
    if (this.gestures.length > 3) this.gestures.shift();
    return g.duration / Math.max(0.3, this.mannerTarget.tempo);
  }

  /** The user acted: whatever it was performing fades out at once and any pointing lets go. */
  interrupt() {
    for (const active of this.gestures) active.fading = true;
    this.pointing = null;
  }

  /** Seconds a gesture takes in the manner of the feeling now being targeted. */
  durationOf(g: Gesture) {
    return g.duration / Math.max(0.3, this.mannerTarget.tempo);
  }

  /** Come apart into droplets: a figure (like, heart, check, star), a splash on the floor, or a buzzing swarm. */
  swarmEvent: { id: number; kind: string; t0: number } | null = null;
  private swarmSeq = 0;
  swarm(kind: string) {
    this.swarmEvent = { id: ++this.swarmSeq, kind, t0: this.time };
  }

  /**
   * Choices that live in its world: liquid-metal pills it pulls out of itself. Positions are normalised to
   * the surface (u across, v up from the bottom) and sizes to its height, so each surface maps them to its own
   * world. They are born fast (about a quarter of a second) and are clickable from the first frame.
   */
  pills: Array<{ u: number; v: number; w: number; h: number; born: number; target: number; hover: number; hoverTarget: number; chosen: number }> = [];

  /** Choices appear at once, in place and full size; the drop reacts to them afterwards, never before. */
  setPills(list: Array<{ u: number; v: number; w: number; h: number }>) {
    this.pills = list.slice(0, 3).map((pill) => ({ ...pill, born: 1, target: 1, hover: 0, hoverTarget: 0, chosen: 0 }));
  }

  /** The user hovers a choice: it lifts and brightens, and the drop turns towards it. */
  hoverPill(index: number | null) {
    this.pills.forEach((pill, i) => { pill.hoverTarget = i === index ? 1 : 0; });
  }

  /** The user picks a choice: it flashes, the others melt back in, then it follows. */
  choosePill(index: number) {
    this.pills.forEach((pill, i) => { pill.chosen = i === index ? 1 : 0; if (i !== index) pill.target = 0; });
    window.setTimeout(() => this.pills.forEach((pill) => { pill.target = 0; }), 650);
  }

  /** Point at one of the two choices under it: -1 the left one, 1 the right one. */
  pointing: { side: number; t0: number; dur: number } | null = null;
  point(side: number, dur = 1.3) {
    this.pointing = { side, t0: this.time, dur };
  }
  /** A quick, decisive point: in within a fifth of a second, a short hold, and back. */
  pointFrame(): { w: number; side: number } {
    if (!this.pointing) return { w: 0, side: 0 };
    const t = this.time - this.pointing.t0;
    if (t > this.pointing.dur) { this.pointing = null; return { w: 0, side: 0 }; }
    const s = (x: number) => x * x * (3 - 2 * x);
    const w = s(Math.min(1, t / 0.18)) * s(Math.min(1, (this.pointing.dur - t) / 0.3));
    return { w, side: this.pointing.side };
  }

  /**
   * The felt posture with every gesture in flight layered over it, in the feeling's manner:
   * positions add to the posture, proportions multiply it, the rest blends towards the gesture.
   */
  effective(): { body: Body; burst: number } {
    let burst = this.burst;
    if (!this.gestures.length) return { body: this.body, burst };
    const body = { ...this.body };
    const amp = this.manner.amp;
    for (const active of this.gestures) {
      const frame = active.g.frame(Math.min(1, active.k), Math.min(1.6, active.a * amp));
      const w = frame.w * active.fade;
      if (w <= 0) continue;
      for (const key of Object.keys(frame.set) as (keyof Body)[]) {
        const value = frame.set[key]!;
        if (ADDITIVE.includes(key)) body[key] += value * w;
        else if (MULTIPLY.includes(key)) body[key] *= 1 + (value - 1) * w;
        else body[key] += (value - body[key]) * w;
      }
      // A nervous manner makes every gesture shiver a little.
      body.tremor += this.manner.shake * 0.6 * w;
      body.shift += Math.sin(this.time * 37) * 0.01 * this.manner.shake * w;
      burst = Math.max(burst, (frame.burst ?? 0) * active.fade);
    }
    return { body, burst };
  }

  advance(now: number) {
    if (now === this.last) return;
    const dt = this.last ? Math.min(0.05, (now - this.last) / 1000) : 0.016;
    this.last = now;
    this.time += dt;
    for (const key of Object.keys(this.body) as (keyof Body)[]) {
      // Postures settle in about a third of a second; symbols and limbs, which carry the meaning, faster still.
      const omega = FAST_KEYS.has(key) ? 13 : 8.5;
      const x = this.body[key] - this.target[key];
      const v = this.velocity[key] ?? 0;
      const next = v + (-omega * omega * x - 2 * omega * v) * dt;
      this.velocity[key] = next;
      this.body[key] += next * dt;
    }
    this.mood = mixRGB(this.mood, this.moodTarget, Math.min(1, dt * 6));
    const ease = Math.min(1, dt * 8);
    this.manner.tempo += (this.mannerTarget.tempo - this.manner.tempo) * ease;
    this.manner.amp += (this.mannerTarget.amp - this.manner.amp) * ease;
    this.manner.shake += (this.mannerTarget.shake - this.manner.shake) * ease;
    // Gestures advance at the feeling's tempo; superseded ones fade out over a third of a second.
    for (const active of this.gestures) {
      active.k += (dt * this.manner.tempo) / active.g.duration;
      if (active.fading) active.fade = Math.max(0, active.fade - dt * 3);
    }
    this.gestures = this.gestures.filter((active) => active.k < 1 && active.fade > 0);
    // Pills are born and melt quickly, hover lifts faster still; a chosen flash fades on its own.
    for (const pill of this.pills) {
      pill.born += (pill.target - pill.born) * Math.min(1, dt * (pill.target ? 9 : 7));
      pill.hover += (pill.hoverTarget - pill.hover) * Math.min(1, dt * 14);
      pill.chosen = Math.max(0, pill.chosen - dt * 1.4);
    }
    this.pills = this.pills.filter((pill) => pill.target > 0 || pill.born > 0.01);
    if (this.burstRising) {
      this.burst = Math.min(1, this.burst + dt * 9);
      if (this.burst >= 1) this.burstRising = false;
    } else {
      this.burst = Math.max(0, this.burst - dt * 2.2);
    }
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
uniform float uQuestion, uExclaim, uTear, uSweat, uBubbles, uSparkle, uRipple, uTilt, uPace;
uniform vec4 uDrops[48]; uniform float uDropR; uniform float uBodyMix; uniform float uHalfW;
uniform vec4 uPill[3]; uniform vec3 uPillState[3]; uniform float uPillCount;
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
float sdSeg2(vec2 p, vec2 a, vec2 b){ vec2 pa = p - a, ba = b - a; float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0); return length(pa - ba * h); }
// A segment whose radius tapers from ra to rb: tendrils and arms.
float taper(vec3 p, vec3 a, vec3 b, float ra, float rb){ vec3 pa = p - a, ba = b - a; float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0); return length(pa - ba * h) - mix(ra, rb, h); }

vec3 bodyCenter(){
  float hop = abs(sin(uPhase * 3.0));
  return vec3(sin(uPhase * 1.3) * uSway + uShift + sin(uPhase * 3.4) * uPace, uRise + hop * uBounce - 0.04, 0.0);
}

float sdRoundRect(vec2 p, vec2 b, float r){ vec2 q = abs(p) - b + r; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r; }

// Choice pills of the same liquid metal. While being born they are pulled out of the drop on a liquid bridge,
// and on hover they lift towards the viewer. Returns (distance, hover, chosen) of the nearest pill.
vec3 pills(vec3 p, vec3 c){
  vec3 best = vec3(1e3, 0.0, 0.0);
  for (int i = 0; i < 3; i++) {
    if (float(i) >= uPillCount) break;
    vec4 pl = uPill[i];
    vec3 st = uPillState[i];
    float e = st.x * st.x * (3.0 - 2.0 * st.x);
    if (e < 0.01) continue;
    vec2 center = mix(c.xy, pl.xy, e);
    vec2 size = pl.zw * mix(0.2, 1.0, e) * (1.0 + 0.04 * st.y + 0.08 * st.z);
    float d2 = sdRoundRect(p.xy - center, size, min(size.y, 0.18));
    vec2 w = vec2(d2, abs(p.z - 0.06 * st.y) - 0.035);
    float d = min(max(w.x, w.y), 0.0) + length(max(w, 0.0)) - 0.03;
    // The bridge to the drop thins away as the pill finishes being born.
    float bridge = smin(length(p - c) - uRadius * 0.4, d, 0.32 * (1.0 - e) + 0.001);
    d = mix(bridge, d, e);
    if (d < best.x) best = vec3(d, st.y, st.z);
  }
  return best;
}

// Distance to an arc of radius R around o (in the xy plane), between angles a0 and a1 (radians, a0 < a1).
float arc2(vec2 p, vec2 o, float R, float a0, float a1){
  vec2 d = p - o;
  float a = atan(d.y, d.x);
  if (a >= a0 && a <= a1) return abs(length(d) - R);
  vec2 e0 = o + R * vec2(cos(a0), sin(a0));
  vec2 e1 = o + R * vec2(cos(a1), sin(a1));
  return min(length(p - e0), length(p - e1));
}

// Symbols made of the same liquid, floating above the drop, which becomes their dot.
float symbols(vec3 p, vec3 c, float r){
  float d = 1e3;
  float top = c.y + r * uSquash;
  if (uQuestion > 0.01) {
    float s = 0.35 + 0.65 * uQuestion;
    float wob = sin(uPhase * 2.2) * 0.08 * (1.0 - uQuestion * 0.5);
    vec3 q = p - vec3(c.x, top + 0.14, 0.0);
    q.xy = mat2(cos(wob), -sin(wob), sin(wob), cos(wob)) * q.xy;
    q /= s;
    // The hook: an arc over the top, a short curve back to the middle, then the stem down.
    vec2 o = vec2(0.0, 0.62);
    float hook = arc2(q.xy, o, 0.27, -0.75, 2.75);
    vec2 e = o + 0.27 * vec2(cos(-0.75), sin(-0.75));
    float neck = sdSeg2(q.xy, e, vec2(0.0, 0.2));
    float stem = sdSeg2(q.xy, vec2(0.0, 0.2), vec2(0.0, 0.06));
    float curve = min(hook, min(neck, stem));
    d = min(d, (length(vec2(curve, q.z)) - 0.075) * s);
  }
  if (uExclaim > 0.01) {
    float h = 0.75 * uExclaim;
    vec3 a = vec3(c.x, top + 0.16, 0.0);
    d = min(d, taper(p, a, a + vec3(0.0, h, 0.0), 0.06 * uExclaim, 0.11 * uExclaim));
  }
  if (uTear > 0.01) {
    float t = fract(uTime * 0.42);
    vec3 anchor = c + vec3(-r * 0.62, -r * 0.4 * uSquash, r * 0.55);
    float fall = max(0.0, t - 0.45);
    vec3 drop = anchor + vec3(-0.02, -fall * fall * 7.0, 0.0);
    float size = (t < 0.45 ? t / 0.45 : 1.0) * 0.09 * uTear;
    d = min(d, length(p - drop) - size);
  }
  if (uSweat > 0.01) {
    float t = fract(uTime * 0.38);
    float ang = mix(1.15, 0.15, min(1.0, t / 0.75));
    vec3 bead = c + vec3(cos(ang) * r * 1.02, sin(ang) * r * uSquash * 1.02, 0.28);
    if (t > 0.75) bead.y -= (t - 0.75) * (t - 0.75) * 9.0;
    d = min(d, length(p - bead) - 0.055 * uSweat);
  }
  if (uBubbles > 0.01) {
    for (int i = 0; i < 3; i++) {
      float fi = float(i);
      float t = fract(uTime * 0.22 + fi / 3.0);
      vec3 b = c + vec3(0.18 + sin(t * 6.0 + fi * 2.0) * 0.08, r * uSquash + 0.05 + t * 0.85, 0.0);
      d = min(d, length(p - b) - (0.03 + 0.06 * t) * (1.0 - smoothstep(0.75, 1.0, t)) * uBubbles);
    }
  }
  if (uSparkle > 0.01) {
    for (int i = 0; i < 5; i++) {
      float fi = float(i);
      float t = fract(uTime * 0.75 + fi * 0.21);
      float dir = (fi - 2.0) * 0.42;
      vec3 s = c + vec3(dir * t * 0.9, top - 0.05 + t * 1.5 - t * t * 1.6, 0.15);
      d = min(d, length(p - s) - 0.045 * (1.0 - t) * uSparkle);
    }
  }
  return d;
}

float map(vec3 p){
  vec3 c = bodyCenter();
  float hop = abs(sin(uPhase * 3.0));
  float squash = uSquash * (1.0 + (hop - 0.5) * uBounce * 1.4);
  vec3 q = p - c;
  q.y /= squash;
  q.xz *= sqrt(squash);
  q.x -= q.y * (uLean + cos(uPhase * 1.3) * uSway * 0.25 + sin(uPhase * 1.4) * uTilt);
  float r = uRadius * (1.0 + 0.03 * sin(uTime * 1.1) * uBreath) * max(uBodyMix, 0.001);
  vec3 n = normalize(q);
  float s = 0.0;
  float sharp = max(uSharp, mix(uSharp, 90.0, uBurst));
  float spike = uSpike + uBurst * 0.42;
  for (int i = 0; i < SPIKES; i++) {
    float fi = float(i);
    float a = spike * uBodyMix * (0.55 + 0.45 * sin(uPhase * (2.0 + fract(fi * 0.37) * 3.0) + fi * 1.7));
    s += a * pow(max(dot(n, spikeDir(i)), 0.0), sharp);
  }
  float d = length(q) - r - s;
  // Trembling is a fast, small shiver of the whole surface, never a fine pattern on it.
  d += uTremor * 0.012 * sin(uTime * 38.0 + q.y * 5.0 + q.x * 3.0);
  // One tendril reaching out, thin and tapering, with a soft curl; while hesitant it extends and pulls back.
  float reach = uReach * uBodyMix * mix(1.0, 0.25 + 0.75 * (0.5 + 0.5 * sin(uPhase * 1.6)), uHesitate) * (0.92 + 0.08 * sin(uPhase * 4.0));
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
  if (uBodyMix > 0.5) d = smin(d, symbols(p, c, r), 0.035);
  if (uPillCount > 0.5) d = min(d, pills(p, c).x);
  // Droplets of the swarm, softly bridged so shapes read as one liquid stroke.
  if (uDropR > 0.002) {
    float dd = 1e3;
    for (int i = 0; i < 48; i++) { if (uDrops[i].w > 0.003) dd = smin(dd, length(p - uDrops[i].xyz) - uDrops[i].w, 0.09); }
    d = smin(d, dd, 0.2);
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
  // The side lights drift slowly through the theme's hues, so the metal is never quite the same colour twice.
  float drift = uTime * 0.12;
  vec3 left = mix(mix(uAlt2, uAlt1, 0.5 + 0.5 * sin(drift)), uAccent, 0.5 + 0.5 * sin(drift * 0.7 + 2.0));
  vec3 right = mix(mix(uAlt1, uAccent, 0.5 + 0.5 * sin(drift + 1.7)), uAlt2, 0.5 + 0.5 * sin(drift * 0.6 + 4.0));
  col += left * 0.85 * pow(max(dot(d, normalize(vec3(-0.9, 0.15, -0.3))), 0.0), 5.0);
  col += right * 0.7 * pow(max(dot(d, normalize(vec3(0.75, 0.05, -0.65))), 0.0), 5.0);
  col += uFg * 1.8 * pow(max(dot(d, normalize(vec3(-0.25, 1.0, 0.35))), 0.0), 70.0);
  col += uMood * (0.25 + uGlow * 0.6) * exp(-pow(d.y * 1.8 + 0.15, 2.0)) * (0.7 + 0.3 * d.x);
  // The mood also lights the room from behind, so the metal's rim carries its colour.
  col += uMood * (0.3 + uGlow * 0.9) * pow(max(dot(d, normalize(vec3(0.0, 0.2, -1.0))), 0.0), 2.0);
  return col;
}

void main(){
  vec2 p = (gl_FragCoord.xy - 0.5 * uRes) / uRes.y;
  vec3 ro = vec3(0.0, 0.08, 2.3);
  vec3 rd = normalize(vec3(p, -1.0));
  // The canvas is transparent: the page shows through, and the mood's glow is a soft layer behind it in the
  // page itself, so light is never boxed in by the canvas edges. Here only the contact shadow and floor rings.
  vec3 c = bodyCenter();
  vec2 cp = vec2(c.x, c.y - 0.08) / 2.3;
  vec4 outc = vec4(0.0);
  float floorY = (-uRadius * 1.02 - 0.04 - 0.08) / 2.3;
  float lift = max(0.0, c.y + 0.04);
  float shadow = exp(-pow((p.x - cp.x) * 2.4 / (1.0 + lift * 2.0), 2.0) - pow((p.y - floorY) * 16.0, 2.0)) * 0.45 / (1.0 + lift * 4.0);
  outc = vec4(vec3(0.0), shadow);
  // Calm: rings spread slowly on the floor under the drop.
  if (uRipple > 0.01) {
    vec2 fp = (p - vec2(cp.x, (-uRadius * uSquash - 0.12) / 2.3)) * vec2(1.0, 4.5);
    for (int i = 0; i < 2; i++) {
      float rt = fract(uTime * 0.3 + float(i) * 0.5);
      float ring = exp(-pow((length(fp) - rt * 0.55) * 40.0, 2.0)) * (1.0 - rt) * 0.45 * uRipple;
      outc = vec4(mix(outc.rgb, uMood, ring / max(outc.a + ring, 1e-3)), max(outc.a, ring));
    }
  }
  // March only rays that can reach the drop.
  float t = 1.0;
  bool hit = false;
  // Skip rays that pass far from the drop and its symbols; most of a wide space is empty.
  vec3 oc = ro - (c + vec3(0.0, 0.3, 0.0));
  float bb = dot(oc, rd);
  float bound = uDropR > 0.002 || uPillCount > 0.5 ? 1e3 : 1.75;
  if (dot(oc, oc) - bb * bb > bound * bound) t = 99.0;
  for (int i = 0; i < 72; i++) {
    if (t > 4.0) break;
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
    // A hovered pill lights up in the accent, a chosen one flashes; the drop's own metal is untouched.
    if (uPillCount > 0.5) {
      vec3 pill = pills(pos, c);
      if (pill.x < 0.01) metal += uAccent * (0.22 * pill.y + 0.6 * pill.z) + uAccent * 0.35 * pill.y * pow(1.0 - max(dot(n, -rd), 0.0), 2.0);
    }
    outc = vec4(mix(uBg * 0.35, metal, 0.94), 1.0);
  }
  // Only the floor marks fade towards the canvas edges; the metal itself is never cut off by a frame.
  vec2 uv = gl_FragCoord.xy / uRes;
  float edge = smoothstep(0.0, 0.04, uv.x) * smoothstep(1.0, 0.96, uv.x) * smoothstep(0.0, 0.06, uv.y) * smoothstep(1.0, 0.94, uv.y);
  if (!hit) outc.a *= edge;
  gl_FragColor = outc;
}`;

export class FerroRenderer {
  private gl: WebGLRenderingContext;
  private program: WebGLProgram;
  private loc = new Map<string, WebGLUniformLocation | null>();

  constructor(private canvas: HTMLCanvasElement, private readonly withPills = false) {
    const gl = canvas.getContext("webgl", { antialias: false, alpha: true, premultipliedAlpha: false });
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
    gl.useProgram(prog);
    this.halfW = 1.15 * (canvas.width / canvas.height);
    this.swarm = new Swarm(this.halfW);
  }

  private u(name: string) {
    if (!this.loc.has(name)) this.loc.set(name, this.gl.getUniformLocation(this.program, name));
    return this.loc.get(name) ?? null;
  }

  readonly swarm: Swarm;
  private readonly halfW: number;
  private lastTime = 0;

  draw(driver: FerroDriver, palette: Palette) {
    const { gl, canvas } = this;
    const { body: felt, burst } = driver.effective();
    const b = { ...felt };
    // Pills in this surface's world: normalised positions and sizes become world units for its own shape.
    const aspect = canvas.width / canvas.height;
    const pills = this.withPills ? driver.pills.map((pill) => ({
      x: (pill.u - 0.5) * aspect * 2.3, y: (pill.v - 0.5) * 2.3 + 0.08, hx: pill.w * 1.15, hy: pill.h * 1.15, pill,
    })) : [];
    // Pointing knows this surface's shape: it reaches for the choice on that side, or that side's third.
    const point = driver.pointFrame();
    if (point.w > 0) {
      const sided = pills.filter((pill) => Math.sign(pill.x) === point.side).sort((a, c) => Math.abs(c.x) - Math.abs(a.x))[0];
      const targetX = sided ? sided.x : point.side * this.halfW * 0.4;
      const targetY = sided ? sided.y : -1.2;
      // A medium reach towards it, not all the way: the drop leans a little and the tendril indicates.
      const cx = b.shift + targetX * 0.22 * point.w;
      b.shift = cx;
      b.reach = b.reach + (0.5 - b.reach) * point.w;
      b.reachX = b.reachX + ((targetX - cx) - b.reachX) * point.w;
      b.reachY = b.reachY + ((targetY - b.rise) * 1.4 - b.reachY) * point.w;
      b.lean = b.lean + (point.side * 0.12 - b.lean) * point.w;
      b.hesitate *= 1 - point.w;
    }
    // It feels the user's hover: turns and reaches a little towards the hovered choice, never touching it.
    const hovered = pills.reduce<(typeof pills)[number] | null>((best, pill) => (pill.pill.hover > (best?.pill.hover ?? 0.02) ? pill : best), null);
    if (hovered && point.w < 0.5) {
      const h = hovered.pill.hover;
      b.lean += Math.sign(hovered.x - b.shift) * 0.1 * h;
      b.shift += (hovered.x - b.shift) * 0.08 * h;
      b.reach = b.reach + (0.22 - b.reach) * h;
      b.reachX = b.reachX + ((hovered.x - b.shift) - b.reachX) * h;
      b.reachY = b.reachY + ((hovered.y - b.rise) - b.reachY) * h;
      b.glow += 0.25 * h;
    }
    gl.uniform1f(this.u("uPillCount"), pills.length);
    if (pills.length) {
      const geometry = new Float32Array(12);
      const state = new Float32Array(9);
      pills.forEach((pill, i) => {
        geometry.set([pill.x, pill.y, pill.hx, pill.hy], i * 4);
        state.set([pill.pill.born, pill.pill.hover, pill.pill.chosen], i * 3);
      });
      gl.uniform4fv(this.u("uPill"), geometry);
      gl.uniform3fv(this.u("uPillState"), state);
    }
    const dt = Math.min(0.05, Math.max(0, driver.time - this.lastTime));
    this.lastTime = driver.time;
    const cx = b.shift + Math.sin(driver.phase * 1.3) * b.sway + Math.sin(driver.phase * 3.4) * b.pace;
    this.swarm.step(dt, driver, cx, b.rise - 0.04, b.radius);
    gl.uniform4fv(this.u("uDrops"), this.swarm.positions);
    gl.uniform1f(this.u("uDropR"), this.swarm.dropR);
    gl.uniform1f(this.u("uBodyMix"), this.swarm.bodyMix);
    gl.uniform1f(this.u("uHalfW"), this.halfW);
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
    f("uQuestion", Math.max(0, b.question)); f("uExclaim", Math.max(0, b.exclaim)); f("uTear", Math.max(0, b.tear));
    f("uSweat", Math.max(0, b.sweat)); f("uBubbles", Math.max(0, b.bubbles)); f("uSparkle", Math.max(0, b.sparkle));
    f("uRipple", Math.max(0, b.ripple)); f("uTilt", b.tilt); f("uPace", b.pace);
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
