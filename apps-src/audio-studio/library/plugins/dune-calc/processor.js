// SPDX-License-Identifier: MIT
// dune-calc: music written as functions of time, in the spirit of "composing on a graphing calculator".
// Every layer is a pitch curve y(t) in octaves relative to D3 (y = semitones / 12), turned into sound.
// One plugin, five layers, picked by the note like a drum map (C2 kick, D2 braam, E2 motor, F2 dive, G2 rise)
// or by the `layer` param; lane clips gate each layer, so the arrangement stays editable.
//
//   0 kick   y = 1.5·e^(−14h) − 2.1             h = time since the hit (s)   sine body + click
//   1 braam  y = chord voice gliding into the next chord via clamp((q − 0.85)/0.15)   saw stacks
//   2 motor  y = −1 + a/12, gate frac(2x) < 0.55 + 0.3a, a = 3 on accents       pulse ostinato
//   3 dive   y = i/12 − 1 − (w/0.55)²  for w < 0.55, w = frac(x/8)              falling howl
//   4 rise   y = (i + 2(w − 0.5))/12   for 0.5 < w < 0.97                     rising strings
//
// x = beats since the song start; q = frac(x/8) is the position inside a two-bar chord.
// Deterministic: no randomness; oscillators are PolyBLEP to keep the highs clean.

const REF = 146.8324; // D3
const TAU = Math.PI * 2;
// Two-bar chords in semitones from D3: Dm | Eb/D | Bb | A — Phrygian colour, a tense dominant at the end.
const CHORDS = [
  [-12, -5, 0, 3, 7],
  [-12, -2, 1, 5, 8],
  [-16, -4, 0, 3, 8],
  [-17, -5, -1, 2, 7],
];
const NOTE_LAYER = { 36: 0, 38: 1, 40: 2, 41: 3, 43: 4 };
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const frac = (v) => v - Math.floor(v);
const hz = (y) => REF * Math.pow(2, y);

function blep(t, dt) {
  if (t < dt) { t /= dt; return t + t - t * t - 1; }
  if (t > 1 - dt) { t = (t - 1) / dt; return t * t + t + t + 1; }
  return 0;
}

class Svf {
  constructor() { this.z = new Float64Array(5); }
  set(fc, q) {
    const g = Math.tan(Math.PI * clamp(fc, 20, sampleRate * 0.45) / sampleRate), k = 1 / q, z = this.z;
    z[2] = 1 / (1 + g * (g + k)); z[3] = g * z[2]; z[4] = g * z[3];
  }
  lp(x) {
    const z = this.z, ic1 = z[0], ic2 = z[1], v3 = x - ic2;
    const v1 = z[2] * ic1 + z[3] * v3, v2 = ic2 + z[3] * ic1 + z[4] * v3;
    z[0] = 2 * v1 - ic1; z[1] = 2 * v2 - ic2;
    return v2;
  }
}

class StudioProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    Object.assign(this, options.processorOptions);
    this.events = [];
    this.params = { layer: 1, bpm: 84, gain: 0.5, bright: 0.5 };
    this.gate = 0; this.level = 0; this.lastOn = -1e9; this.vel = 1;
    this.ph = new Float64Array(32);
    this.filtL = Array.from({ length: 6 }, () => new Svf());
    this.filtR = Array.from({ length: 6 }, () => new Svf());
    this.counter = 0;
    webAudioModules.addWam(this);
    this.port.onmessage = ({ data }) => {
      if (data.destroy) { this.destroy(); return; }
      if (data.request === 'set/state') for (const k in this.params) if (typeof data.content.state?.[k] === 'number') this.params[k] = data.content.state[k];
      if (data.request === 'add/event') this.scheduleEvents(data.content.event);
      if (data.request) this.port.postMessage({ id: data.id, response: data.request });
    };
  }
  scheduleEvents(...events) { this.events.push(...events); this.events.sort((a, b) => a.time - b.time); }
  clearEvents() { this.events = []; }
  emitEvents(...events) { webAudioModules.emitEvents(this, ...events); }
  getCompensationDelay() { return 0; }
  destroy() { webAudioModules.removeWam(this); this.port.close(); }

  // PolyBLEP saw for oscillator slot j at frequency f
  saw(j, f) {
    const dt = f / sampleRate, p = this.ph[j];
    this.ph[j] = frac(p + dt);
    return 2 * p - 1 - blep(p, dt);
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const L = out[0], R = out[1] ?? out[0];
    const frames = L.length;
    const P = this.params, bps = P.bpm / 60, gain = P.gain * 2;
    for (let i = 0; i < frames; i++) {
      const frame = currentFrame + i;
      const layer = this.noteLayer ?? Math.round(P.layer);
      while (this.events.length && Math.round(this.events[0].time * sampleRate) <= frame) {
        const e = this.events.shift();
        if (e.type === 'wam-automation' && e.data.id in P) P[e.data.id] = e.data.value;
        if (e.type === 'wam-midi') {
          const [st, note, vel] = e.data.bytes;
          if ((st & 240) === 144 && vel) { this.gate = 1; this.vel = vel / 127; this.lastOn = frame; if (note in NOTE_LAYER) this.noteLayer = NOTE_LAYER[note]; }
          else if ((st & 240) === 128 || (st & 240) === 144) this.gate = 0;
        }
      }
      const t = frame / sampleRate, x = t * bps;
      // smooth gate: slow swell for pads, instant for percussive layers
      const att = layer === 0 || layer === 2 ? 0.02 : 0.0004, rel = layer === 0 ? 0.02 : 0.00012;
      this.level += ((this.gate ? this.vel : 0) - this.level) * (this.gate ? att : rel);
      let l = 0, r = 0;

      if (layer === 0) {
        // kick on every half note: y = 1.5e^(−14h) − 2.1 octaves; h in beats since the half-note grid line
        const hb = frac(x / 2) * 2, h = hb / bps;
        if (hb < 1.2) {
          const y = 1.5 * Math.exp(-14 * h) - 2.1;
          this.ph[0] = frac(this.ph[0] + hz(y) / sampleRate);
          const body = Math.sin(TAU * this.ph[0]) * Math.exp(-4.5 * h);
          const click = Math.exp(-h * 900) * 0.6;
          l = r = Math.tanh((body + click) * 1.8) * 0.9;
        } else this.ph[0] = 0;
      } else if (layer === 1) {
        // braam chords: 5 voices × 3 detuned saws, each voice glides to the next chord in the last 15% of a chord
        const cx = x / 8, k = Math.floor(cx) % CHORDS.length, q = frac(cx);
        const g = clamp((q - 0.85) / 0.15, 0, 1), glide = g * g * (3 - 2 * g);
        const A = CHORDS[k], B = CHORDS[(k + 1) % CHORDS.length];
        // filter swell at each chord start: the "braam" opening, then it settles
        const since = q * 8 / bps;
        const cutoff = 220 + (900 + 2400 * P.bright) * (1 - Math.exp(-since * 5)) * (0.55 + 0.45 * Math.exp(-since * 1.2));
        if ((this.counter++ & 31) === 0) for (let v = 0; v < 5; v++) { this.filtL[v].set(cutoff, 0.9); this.filtR[v].set(cutoff * 1.03, 0.9); }
        for (let v = 0; v < 5; v++) {
          const y = (A[v] + (B[v] - A[v]) * glide) / 12, f = hz(y);
          const s1 = this.saw(v * 3, f * 0.9965), s2 = this.saw(v * 3 + 1, f), s3 = this.saw(v * 3 + 2, f * 1.0035);
          const w = v === 0 ? 1.3 : 0.8;
          l += this.filtL[v].lp((s1 * 0.8 + s2 + s3 * 0.3) * w);
          r += this.filtR[v].lp((s1 * 0.3 + s2 + s3 * 0.8) * w);
        }
        l = Math.tanh(l * 0.45) * 0.8; r = Math.tanh(r * 0.45) * 0.8;
      } else if (layer === 2) {
        // motor: eighth pulses, m = (floor(2x) + 16) mod 8, accent a on m ∈ {0,3,6}
        const m = (Math.floor(2 * x) + 16) % 8, a = m === 0 || m === 3 || m === 6 ? 1 : 0;
        const y = -1 + (a * 3) / 12, f = hz(y);
        const ph = frac(2 * x), on = ph < 0.55 + 0.3 * a ? 1 : 0;
        const env = on * Math.exp(-ph * (a ? 2.2 : 4.5));
        if ((this.counter++ & 31) === 0) { this.filtL[0].set(300 + 1600 * env * (0.6 + P.bright), 1.4); this.filtR[0].set(300 + 1700 * env * (0.6 + P.bright), 1.4); }
        const s = this.saw(0, f) + this.saw(1, f * 2.003) * 0.35;
        l = this.filtL[0].lp(s) * env * 0.4; r = this.filtR[0].lp(s) * env * 0.4;
      } else if (layer === 3) {
        // dive: y = i/12 − 1 − (w/0.55)², two voices (root and fifth) falling an octave over 55% of two bars
        const w = frac(x / 8);
        if (w < 0.55) {
          const fall = (w / 0.55) ** 2, env = Math.sin(Math.PI * Math.min(1, w / 0.55)) ** 0.6;
          if ((this.counter++ & 31) === 0) { this.filtL[0].set(1800 - 1200 * fall, 2.2); this.filtR[0].set(1900 - 1250 * fall, 2.2); }
          for (const [n, iv] of [[0, 0], [1, 7]]) {
            const f = hz(iv / 12 - 1 - fall + 1);
            const s = this.saw(n * 2, f) * 0.6 + Math.sin(TAU * this.ph[20 + n]) * 0.8;
            this.ph[20 + n] = frac(this.ph[20 + n] + f / sampleRate);
            l += n === 0 ? s : s * 0.6; r += n === 1 ? s : s * 0.6;
          }
          l = this.filtL[0].lp(l) * env * 0.28; r = this.filtR[0].lp(r) * env * 0.28;
        }
      } else {
        // rise: y = (i + 2(w − 0.5))/12 for 0.5 < w < 0.97, three string voices bending up a whole tone
        const w = frac(x / 8);
        if (w > 0.5 && w < 0.97) {
          const env = Math.sin(Math.PI * (w - 0.5) / 0.47) ** 0.8;
          if ((this.counter++ & 31) === 0) { this.filtL[0].set(1200 + 2600 * env * (0.4 + P.bright), 0.8); this.filtR[0].set(1250 + 2700 * env * (0.4 + P.bright), 0.8); }
          for (const [n, iv] of [[0, 3], [1, 7], [2, 12]]) {
            const f = hz((iv + 2 * (w - 0.5)) / 12);
            const s = this.saw(n * 2, f * 0.998) + this.saw(n * 2 + 1, f * 1.002);
            l += n === 2 ? s * 0.4 : s * 0.7; r += n === 0 ? s * 0.4 : s * 0.7;
          }
          l = this.filtL[0].lp(l) * env * 0.35; r = this.filtR[0].lp(r) * env * 0.35;
        }
      }
      L[i] = l * this.level * gain;
      if (R !== L) R[i] = r * this.level * gain;
    }
    return true;
  }
}
registerProcessor("dune-calc", StudioProcessor);
