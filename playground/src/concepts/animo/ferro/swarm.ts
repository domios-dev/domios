import type { FerroDriver } from "./ferro";

/**
 * The drop can come apart into a swarm of droplets and come back together. Each surface runs its own swarm,
 * because walls and floor depend on that surface's shape; the shared driver only says what to do and when.
 *   figure  — droplets fly out, gather into a shape (like, heart, check, star) and flow back
 *   splash  — it spills on the floor, droplets slam into the edges and run back together
 *   swarm   — it breaks into a buzzing cloud for a moment and reassembles
 */

export const DROPS = 48;

type Pt = [number, number];

function sample(points: Pt[], n: number, closed: boolean): Pt[] {
  const path = closed ? [...points, points[0]] : points;
  const lengths: number[] = [];
  let total = 0;
  for (let i = 1; i < path.length; i++) {
    const l = Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
    lengths.push(l);
    total += l;
  }
  const out: Pt[] = [];
  for (let k = 0; k < n; k++) {
    let d = (closed ? k / n : k / (n - 1)) * total;
    for (let i = 1; i < path.length; i++) {
      if (d <= lengths[i - 1] || i === path.length - 1) {
        const t = Math.min(1, d / lengths[i - 1]);
        out.push([path[i - 1][0] + (path[i][0] - path[i - 1][0]) * t, path[i - 1][1] + (path[i][1] - path[i - 1][1]) * t]);
        break;
      }
      d -= lengths[i - 1];
    }
  }
  return out;
}

const heart: Pt[] = Array.from({ length: 48 }, (_, i) => {
  const t = (i / 48) * Math.PI * 2;
  return [Math.pow(Math.sin(t), 3) * 0.5, (13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t)) / 32 + 0.05];
});
const star: Pt[] = Array.from({ length: 10 }, (_, i) => {
  const a = Math.PI / 2 + (i / 10) * Math.PI * 2;
  const r = i % 2 === 0 ? 0.55 : 0.23;
  return [Math.cos(a) * r, Math.sin(a) * r];
});
// A thumbs-up silhouette: the fist with its knuckles on the right and the thumb standing up.
const thumb: Pt[] = [
  [-0.26, -0.5], [0.3, -0.5], [0.38, -0.38], [0.33, -0.27], [0.4, -0.15], [0.34, -0.03], [0.38, 0.09], [0.3, 0.19],
  [0.04, 0.2], [0.09, 0.44], [0.05, 0.62], [-0.08, 0.66], [-0.14, 0.5], [-0.2, 0.28], [-0.26, 0.2],
];
const check: Pt[] = [[-0.45, 0.02], [-0.15, -0.3], [0.5, 0.42]];

export const FIGURES: Record<string, { points: Pt[] }> = {
  like: { points: sample(thumb, DROPS, true) },
  heart: { points: sample(heart, DROPS, true) },
  star: { points: sample(star, DROPS, true) },
  check: { points: sample(check, DROPS, false) },
};

export const SWARM_DURATION: Record<string, number> = { like: 3.4, heart: 3.4, star: 3.4, check: 3, splash: 3.8, swarm: 3 };

export class Swarm {
  readonly positions = new Float32Array(DROPS * 3);
  private vx = new Float32Array(DROPS);
  private vy = new Float32Array(DROPS);
  private seed = Float32Array.from({ length: DROPS }, () => Math.random());
  bodyMix = 1;
  dropR = 0;
  private seen = 0;
  private kind = "";
  private t0 = 0;
  private active = false;

  constructor(private halfW: number, private halfH = 1.15) {}

  step(dt: number, driver: FerroDriver, cx: number, cy: number, radius: number) {
    const ev = driver.swarmEvent;
    if (ev && ev.id !== this.seen) {
      this.seen = ev.id;
      this.kind = ev.kind;
      this.t0 = ev.t0;
      this.active = true;
      for (let i = 0; i < DROPS; i++) {
        const a = this.seed[i] * Math.PI * 2 + i;
        const rr = radius * Math.sqrt(((this.seed[i] * 7.3) % 1));
        this.positions[i * 3] = cx + Math.cos(a) * rr;
        this.positions[i * 3 + 1] = cy + Math.sin(a) * rr;
        this.positions[i * 3 + 2] = 0;
        const speed = this.kind === "splash" ? 0 : 1.6 + this.seed[i] * 1.6;
        this.vx[i] = Math.cos(a) * speed;
        this.vy[i] = Math.sin(a) * speed;
        if (this.kind === "splash") {
          this.positions[i * 3 + 1] = cy - radius * 0.7;
          this.vx[i] = (i % 2 ? 1 : -1) * (1.2 + this.seed[i] * 3.6);
          this.vy[i] = 0.6 + this.seed[i] * 2.4;
        }
      }
    }
    if (!this.active) {
      this.bodyMix = Math.min(1, this.bodyMix + dt * 4);
      this.dropR = Math.max(0, this.dropR - dt);
      return;
    }
    const dur = SWARM_DURATION[this.kind] ?? 3;
    const k = (driver.time - this.t0) / dur;
    if (k >= 1) { this.active = false; return; }

    const smooth = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
    // The body hands its volume to the droplets at the start and takes it back at the end.
    this.bodyMix = 1 - smooth(0, 0.1, k) + smooth(0.8, 0.97, k);
    this.dropR = 0.064 * (smooth(0, 0.08, k) - smooth(0.84, 0.98, k));
    // The floor is where the drop itself rests, so the splash stays in view.
    const floor = -0.6;
    const wall = this.halfW - 0.12;
    const gathering = k > 0.72;
    const figure = FIGURES[this.kind];
    const sc = Math.min(0.95, this.halfH * 0.82);

    for (let i = 0; i < DROPS; i++) {
      let x = this.positions[i * 3];
      let y = this.positions[i * 3 + 1];
      let tx: number;
      let ty: number;
      let pull = 38;
      if (gathering) {
        tx = cx; ty = cy; pull = 30;
      } else if (figure && k > 0.1) {
        const [fx, fy] = figure.points[i];
        tx = cx + fx * sc * 1.5; ty = 0.02 + fy * sc * 1.5;
      } else if (this.kind === "swarm") {
        const a = driver.time * (1.2 + this.seed[i]) + this.seed[i] * 40;
        tx = cx + Math.cos(a) * (0.6 + this.seed[i] * 0.5) * Math.min(1.6, this.halfW * 0.5);
        ty = cy + Math.sin(a * 1.3) * 0.45;
        pull = 10;
      } else {
        tx = NaN; ty = NaN;
      }

      if (this.kind === "splash" && !gathering) {
        // Ballistic: gravity, the floor and the side walls, losing energy at each hit.
        this.vy[i] -= 9 * dt;
        this.vx[i] *= Math.exp(-0.6 * dt);
      } else if (!Number.isNaN(tx)) {
        this.vx[i] += (tx - x) * pull * dt;
        this.vy[i] += (ty - y) * pull * dt;
        const damp = Math.exp(-(gathering ? 7 : 6.5) * dt);
        this.vx[i] *= damp;
        this.vy[i] *= damp;
      } else {
        const damp = Math.exp(-2.5 * dt);
        this.vx[i] *= damp;
        this.vy[i] *= damp;
      }
      x += this.vx[i] * dt;
      y += this.vy[i] * dt;
      if (this.kind === "splash" && !gathering) {
        if (y < floor) { y = floor; this.vy[i] = Math.abs(this.vy[i]) * 0.35; this.vx[i] *= 0.85; }
        if (x > wall) { x = wall; this.vx[i] = -Math.abs(this.vx[i]) * 0.55; }
        if (x < -wall) { x = -wall; this.vx[i] = Math.abs(this.vx[i]) * 0.55; }
      }
      this.positions[i * 3] = x;
      this.positions[i * 3 + 1] = y;
    }
  }
}
