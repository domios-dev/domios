import type { PresenceDriver, ThemePalette, RGB } from "./kit";

/**
 * Murmuration: a flock of light that drifts like starlings, and briefly gathers into a meaning before it lets
 * go again: a ring while it thinks, a conveyor wave while it works, a check when done, an arrow towards what
 * needs you, dust settling when quiet.
 */
export class Murmuration {
  private ctx: CanvasRenderingContext2D;
  private x: Float32Array;
  private y: Float32Array;
  private vx: Float32Array;
  private vy: Float32Array;
  private seed: Float32Array;

  constructor(private canvas: HTMLCanvasElement, private count = 700) {
    this.ctx = canvas.getContext("2d")!;
    this.x = new Float32Array(count);
    this.y = new Float32Array(count);
    this.vx = new Float32Array(count);
    this.vy = new Float32Array(count);
    this.seed = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      this.x[i] = Math.random();
      this.y[i] = Math.random();
      this.seed[i] = Math.random();
    }
  }

  /** A point on a polyline (in 0..1 of its length), for gathering the flock into a pictogram. */
  private onPath(points: [number, number][], k: number): [number, number] {
    const lengths: number[] = [];
    let total = 0;
    for (let i = 1; i < points.length; i++) {
      const l = Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
      lengths.push(l);
      total += l;
    }
    let d = k * total;
    for (let i = 1; i < points.length; i++) {
      if (d <= lengths[i - 1]) {
        const t = d / lengths[i - 1];
        return [points[i - 1][0] + (points[i][0] - points[i - 1][0]) * t, points[i - 1][1] + (points[i][1] - points[i - 1][1]) * t];
      }
      d -= lengths[i - 1];
    }
    return points[points.length - 1];
  }

  draw(driver: PresenceDriver, theme: ThemePalette, dt: number) {
    const { canvas, ctx } = this;
    const w = canvas.width;
    const h = canvas.height;
    const aspect = w / h;
    const p = driver.value;
    const state = driver.state;
    const t = driver.phase;
    const form = state !== "idle";

    // Each frame is drawn fresh; motion reads from short streaks between the previous and current position.
    ctx.clearRect(0, 0, w, h);
    ctx.lineCap = "round";

    const fx = p.focusX;
    const fy = p.focusY;
    const size = 0.32; // pictogram height as a share of the space
    for (let i = 0; i < this.count; i++) {
      const s = this.seed[i];
      let tx = NaN;
      let ty = NaN;
      if (form) {
        if (state === "thinking") {
          // Three small swarms, swelling in turn like typing dots.
          const dot = Math.floor(s * 3);
          const swell = 0.45 + 0.55 * Math.max(0, Math.sin(driver.time * 4 - dot * 1.1));
          const a = s * 997;
          const rr = Math.sqrt((s * 31.7) % 1) * size * 0.32 * swell;
          tx = fx + ((dot - 1) * size * 0.85 + Math.cos(a) * rr) / aspect;
          ty = fy + Math.sin(a) * rr;
        } else if (state === "working") {
          // The flock lays itself into a line that grows left to right with the work's progress.
          const reach = Math.max(0.02, driver.progress);
          tx = 0.08 + 0.84 * reach * s;
          ty = 0.5 + Math.sin(s * 60 + t * 3) * 0.012;
        } else if (state === "done") {
          const [cx, cy] = this.onPath([[-0.5, 0], [-0.15, 0.38], [0.55, -0.42]], s);
          tx = fx + (cx * size * 1.4) / aspect;
          ty = fy + cy * size * 1.4;
        } else if (state === "needs") {
          const pts: [number, number][] = s < 0.55
            ? [[-0.9, 0], [0.5, 0]]
            : s < 0.78 ? [[0.1, -0.45], [0.55, 0]] : [[0.1, 0.45], [0.55, 0]];
          const k = s < 0.55 ? s / 0.55 : s < 0.78 ? (s - 0.55) / 0.23 : (s - 0.78) / 0.22;
          const [cx, cy] = this.onPath(pts, k);
          // It beats twice, rests, and beats again, like a heart: something is waiting on you.
          const beat = 1 + 0.16 * Math.max(0, Math.sin(driver.time * 7)) * (Math.sin(driver.time * 3.5) > 0 ? 1 : 0);
          tx = fx - 0.08 + (cx * size * beat) / aspect;
          ty = fy + cy * size * beat;
        } else if (state === "quiet") {
          tx = (s * 1.7 + 0.13) % 1;
          ty = 0.86 + Math.sin(s * 40) * 0.03;
        }
      }
      if (Number.isNaN(tx)) {
        // Loose cloud around its attention: every bird keeps its own place in a slowly turning ellipse,
        // and gathering only tightens the cloud instead of collapsing it to a point.
        const spread = 1 - Math.min(0.85, Math.max(0, p.gather));
        const a = s * 97.3 + t * 0.12 * (s < 0.5 ? 1 : -1);
        const rr = Math.sqrt((s * 7.31) % 1);
        tx = fx + (Math.cos(a) * rr * 0.42 * spread * 1.6) / Math.max(1, aspect * 0.55);
        ty = fy + Math.sin(a) * rr * 0.36 * spread;
      }

      // A drifting flow field keeps the flock alive between pictograms.
      const angle = Math.sin(this.x[i] * 5.1 + t * 0.8) + Math.cos(this.y[i] * 6.3 - t * 0.6) + s * 0.6;
      const flow = 0.00045 * (0.3 + p.energy);
      this.vx[i] += Math.cos(angle) * flow;
      this.vy[i] += Math.sin(angle) * flow * aspect;
      const pull = state === "quiet" ? 0.012 : form ? 0.08 : 0.012;
      this.vx[i] += (tx - this.x[i]) * pull;
      this.vy[i] += (ty - this.y[i]) * pull;
      const damping = state === "quiet" ? 0.8 : 0.88;
      this.vx[i] *= damping;
      this.vy[i] *= damping;
      const px = this.x[i];
      const py = this.y[i];
      this.x[i] += this.vx[i] * dt * 60;
      this.y[i] += this.vy[i] * dt * 60;
      this.x[i] = Math.min(1, Math.max(0, this.x[i]));
      this.y[i] = Math.min(1, Math.max(0, this.y[i]));

      const c = hueAt(theme, s + t * 0.02, p.warm, p.good);
      const edge = Math.min(1, this.x[i] / 0.06, (1 - this.x[i]) / 0.06, this.y[i] / 0.08, (1 - this.y[i]) / 0.08);
      ctx.strokeStyle = `rgba(${c[0] * 255},${c[1] * 255},${c[2] * 255},${(0.35 + 0.65 * p.bright) * Math.max(0, edge)})`;
      ctx.lineWidth = (0.9 + s * 1.2) * (window.devicePixelRatio || 1);
      // A short streak, stretched backwards along the motion, reads as flight.
      ctx.beginPath();
      ctx.moveTo(px * w - (this.x[i] - px) * w * 2, py * h - (this.y[i] - py) * h * 2);
      ctx.lineTo(this.x[i] * w + 0.01, this.y[i] * h);
      ctx.stroke();
    }
  }
}

function mixRGB(a: RGB, b: RGB, k: number): RGB {
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
}

function hueAt(theme: ThemePalette, t: number, warm: number, good: number): RGB {
  const k = ((t % 1) + 1) % 1;
  let c = k < 1 / 3 ? mixRGB(theme.accent, theme.alt1, k * 3) : k < 2 / 3 ? mixRGB(theme.alt1, theme.alt2, (k - 1 / 3) * 3) : mixRGB(theme.alt2, theme.accent, (k - 2 / 3) * 3);
  c = mixRGB(c, theme.warm, Math.min(1, warm) * 0.85);
  return mixRGB(c, theme.good, Math.min(1, good) * 0.75);
}
