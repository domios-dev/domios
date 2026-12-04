// SPDX-License-Identifier: MIT
// Original, deterministic single-voice synthesis studies for Audio Studio.
const TAU = Math.PI * 2;
function logcosh(t) { return Math.abs(t) + Math.log1p(Math.exp(-2 * Math.abs(t))) - Math.LN2; }
function adaaTanh(x, previous) { const delta = x - previous; return Math.abs(delta) < 1e-5 ? Math.tanh((x + previous) * 0.5) : (logcosh(x) - logcosh(previous)) / delta; }
// Integral of the piecewise phase-warped sine over [0, p].
function blep(p, step) {
  if (p < step) { const t = p / step; return t + t - t * t - 1; }
  if (p > 1 - step) { const t = (p - 1) / step; return t * t + t + t + 1; }
  return 0;
}
function phaseIntegral(p, d) {
  if (p < d) return d / Math.PI * (1 - Math.cos(Math.PI * p / d));
  return 2 * d / Math.PI - (1 - d) / Math.PI * (1 - Math.cos(Math.PI * (p - d) / (1 - d)));
}
class EssenceLab extends AudioWorkletProcessor {
  constructor(options) {
    super(); Object.assign(this, options.processorOptions);
    this.params = { mode: 0, gain: 0.3, color: 0.5, rate: 0.3 };
    this.events = []; this.delay = new Float64Array(8192); this.phases = new Float64Array(8);
    this.formantZ1 = new Float64Array(3); this.formantZ2 = new Float64Array(3); this.formantC = new Float64Array(3);
    this.grainPhase = new Float64Array(8); this.grainAge = new Float64Array(8); this.grainFreq = new Float64Array(8);
    this.room = new Float64Array(Math.ceil(sampleRate * 0.06) + 1); this.roomIndex = 0; this.early1 = Math.round(sampleRate * 0.025); this.early2 = Math.round(sampleRate * 0.046); this.drumNote = 36; this.noiseLow = 0; this.cab = 0; this.ampPrev = 0; this.bowPrev = 0;
    this.seed = 1234567; this.frequency = 146.8324; this.phase = 0; this.second = 0;
    this.delayLength = 100; this.delayIndex = 0; this.env = 0; this.gate = 0; this.time = 0;
    this.body1 = 0; this.body2 = 0;
    this.bodyRadius = Math.exp(-Math.PI * 85 / sampleRate);
    this.bodyCoefficient = 2 * this.bodyRadius * Math.cos(TAU * 180 / sampleRate);
    this.prevFold = 0; this.grainClock = 0; this.nextGrain = 0;
    for (let i = 0; i < 8; i++) this.grainAge[i] = 2;
    webAudioModules.addWam(this);
    this.port.onmessage = ({ data }) => {
      if (data.destroy) { this.destroy(); return; }
      if (data.request === 'set/state') for (const k in this.params) if (typeof data.content.state?.[k] === 'number') this.params[k] = data.content.state[k];
      if (data.request === 'add/event') this.scheduleEvents(data.content.event);
      if (data.request) this.port.postMessage({ id: data.id, response: data.request });
    };
  }
  random() { let x = this.seed; x ^= x << 13; x ^= x >>> 17; x ^= x << 5; this.seed = x | 0; return (x >>> 0) / 4294967296; }
  scheduleEvents(...events) { this.events.push(...events); this.events.sort((a, b) => a.time - b.time); }
  clearEvents() { this.events.length = 0; }
  emitEvents(...events) { webAudioModules.emitEvents(this, ...events); }
  getCompensationDelay() { return 0; }
  destroy() { webAudioModules.removeWam(this); this.port.close(); }
  start(note, velocity) {
    this.drumNote = note; this.room.fill(0); this.roomIndex = 0; this.noiseLow = 0; this.cab = 0; this.ampPrev = 0; this.bowPrev = 0;
    this.frequency = 440 * 2 ** ((note - 69) / 12); this.gate = velocity / 127; this.time = 0;
    this.delayLength = Math.max(2, Math.min(this.delay.length - 1, Math.round(sampleRate / this.frequency - 0.5)));
    this.delayIndex = 0; this.phase = 0; this.second = 0; this.prevFold = 0; this.body1 = 0; this.body2 = 0;
    for (let i = 0; i < this.delayLength; i++) this.delay[i] = (this.random() * 2 - 1) * 0.5;
    for (let i = 0; i < 8; i++) { this.phases[i] = 0; this.grainAge[i] = 2; }
    this.grainClock = 0; this.nextGrain = 0;
    this.formantZ1.fill(0); this.formantZ2.fill(0);
  }
  process(inputs, outputs) {
    const out = outputs[0], left = out[0], right = out[1] ?? left, p = this.params;
    const modeAtStart = Math.round(p.mode);
    if (modeAtStart === 8 || modeAtStart === 9 || modeAtStart === 15) {
      const morph = modeAtStart === 8 || modeAtStart === 15 ? p.color : 0.5 + 0.45 * Math.sin(TAU * p.rate * this.time);
      this.formantC[0] = 2 * Math.exp(-Math.PI * 110 / sampleRate) * Math.cos(TAU * (800 - 500 * morph) / sampleRate);
      this.formantC[1] = 2 * Math.exp(-Math.PI * 110 / sampleRate) * Math.cos(TAU * (1200 + 1000 * morph) / sampleRate);
      this.formantC[2] = 2 * Math.exp(-Math.PI * 110 / sampleRate) * Math.cos(TAU * (2600 + 400 * morph) / sampleRate);
    }
    for (let i = 0; i < left.length; i++) {
      while (this.events.length && Math.round(this.events[0].time * sampleRate) <= currentFrame + i) {
        const e = this.events.shift();
        if (e.type === 'wam-automation' && e.data.id in p) p[e.data.id] = e.data.value;
        if (e.type === 'wam-midi') {
          const [status, note, velocity] = e.data.bytes;
          if ((status & 240) === 144 && velocity) this.start(note, velocity);
          else if ((status & 240) === 128 || (status & 240) === 144) this.gate = 0;
        }
      }
      const mode = Math.round(p.mode), color = Math.max(0, Math.min(1, p.color));
      this.env += (this.gate - this.env) * (this.gate ? (mode === 15 ? 0.00015 : 0.003) : 0.0007);
      let value = 0, pitchHz = this.frequency;
      if (mode === 0 || mode === 1 || mode === 11 || mode === 13 || mode === 16) {
        const j = this.delayIndex, next = j + 1 === this.delayLength ? 0 : j + 1;
        const v = this.delay[j], filtered = 0.5 * (v + this.delay[next]);
        // Bounded nonlinear bow force feeds the same lossy delay resonator.
        const force = (0.16 - v) * (2 + 5 * color);
        const bow = mode === 16 ? adaaTanh(force, this.bowPrev) * this.env * 0.035 : mode === 1 ? Math.tanh(force) * this.env * 0.035 : 0;
        if (mode === 16) this.bowPrev = force;
        const feedback = filtered * (mode === 1 || mode === 16 ? 0.996 : 0.994 + 0.005 * color) + bow;
        this.delay[j] = mode === 11 || mode === 13 || mode === 16 ? feedback : Math.tanh(feedback);
        this.delayIndex = next; value = v * 1.8;
        if (mode === 11) {
          // Stable 180 Hz body resonance, mixed with the string for a woody pizzicato.
          const radius = this.bodyRadius;
          const body = (1 - radius) * v + this.bodyCoefficient * this.body1 - radius * radius * this.body2;
          this.body2 = this.body1; this.body1 = body;
          value = v * 1.2 + body * 0.1;
        }
        if (mode === 13) {
          // First-order ADAA tanh amplifier, followed by a one-pole cabinet roll-off.
          const x = v * (3 + 8 * color);
          const amp = adaaTanh(x, this.ampPrev);
          this.ampPrev = x; this.cab += 0.22 * (amp - this.cab); value = this.cab;
        }
      } else if (mode === 12) {
        // Inharmonic modal string partials with velocity-like hammer and damper decay.
        for (let n = 1; n <= 8; n++) {
          const frequency = this.frequency * n * Math.sqrt(1 + 0.00012 * n * n);
          if (frequency < sampleRate * 0.45) value += Math.sin(TAU * frequency * this.time) * Math.exp(-this.time * (0.65 + n * 0.7)) / (n * n);
        }
        value += (this.random() * 2 - 1) * 0.08 * Math.exp(-this.time * 160);
      } else if (mode === 14) {
        const t = this.time, noise = this.random() * 2 - 1;
        this.noiseLow += 0.13 * (noise - this.noiseLow);
        if (this.drumNote === 36) { pitchHz = 48 + 110 * Math.exp(-t * 35); value = Math.sin(TAU * this.phase) * Math.exp(-t * 5); }
        else if (this.drumNote === 38) { pitchHz = 180; value = 0.45 * Math.sin(TAU * this.phase) * Math.exp(-t * 15) + 0.5 * noise * Math.exp(-t * 12); }
        else if (this.drumNote === 41) { pitchHz = 115 + 70 * Math.exp(-t * 20); value = Math.sin(TAU * this.phase) * Math.exp(-t * 8) * 0.75; }
        else { const decay = this.drumNote === 42 ? 32 : this.drumNote === 46 ? 6 : 3; value = (noise - this.noiseLow) * Math.exp(-t * decay) * 0.5; }
        const pos = this.roomIndex, early = this.room[(pos + this.room.length - this.early1) % this.room.length] * 0.18 + this.room[(pos + this.room.length - this.early2) % this.room.length] * 0.12;
        this.room[pos] = value; this.roomIndex = (pos + 1) % this.room.length; value += early;
      } else if (mode === 2) {
        for (let n = 0; n < 6; n++) {
          const u = (this.time * p.rate * 0.12 + n / 6) % 1;
          const f = this.frequency * 2 ** (u * 6 - 3);
          this.phases[n] = (this.phases[n] + Math.min(f / sampleRate, 0.45)) % 1;
          const window = Math.sin(Math.PI * u);
          if (f < sampleRate * 0.45) value += Math.sin(TAU * this.phases[n]) * window * window / 3;
        }
      } else if (mode === 3) {
        // First-order ADAA for sin(x): antiderivative -cos(x).
        const x = Math.sin(TAU * this.phase) * (1 + 6 * color);
        const delta = x - this.prevFold;
        value = Math.abs(delta) < 1e-5 ? Math.sin((x + this.prevFold) * 0.5) : (Math.cos(this.prevFold) - Math.cos(x)) / delta;
        this.prevFold = x;
      } else if (mode === 4) {
        const d = 0.15 + 0.7 * color, step = Math.min(this.frequency / sampleRate, 0.45), end = this.phase + step;
        value = end < 1 ? (phaseIntegral(end, d) - phaseIntegral(this.phase, d)) / step
          : (phaseIntegral(1, d) - phaseIntegral(this.phase, d) + phaseIntegral(end - 1, d)) / step;
      } else if (mode === 5) {
        value = Math.sin(TAU * this.phase) * Math.sin(TAU * this.second);
        this.second = (this.second + Math.min(this.frequency * (1 + color * 3), sampleRate * 0.45 - this.frequency) / sampleRate) % 1;
      } else if (mode === 6) {
        this.grainClock -= 1 / sampleRate;
        if (this.grainClock <= 0) {
          const j = this.nextGrain; this.nextGrain = (j + 1) % 8;
          this.grainAge[j] = 0; this.grainPhase[j] = 0;
          this.grainFreq[j] = Math.min(sampleRate * 0.45, this.frequency * 2 ** ((this.random() - 0.5) * color * 0.12));
          this.grainClock += 0.04 + 0.06 / (1 + p.rate);
        }
        for (let n = 0; n < 8; n++) if (this.grainAge[n] < 1) {
          const window = 0.5 - 0.5 * Math.cos(TAU * this.grainAge[n]);
          value += Math.sin(TAU * this.grainPhase[n]) * window * 0.33;
          this.grainPhase[n] = (this.grainPhase[n] + this.grainFreq[n] / sampleRate) % 1;
          this.grainAge[n] += 1 / (0.25 * sampleRate);
        }
      } else if (mode === 7) {
        const step = Math.min(this.frequency / sampleRate, 0.45);
        const width = 0.5 + 0.35 * color * Math.sin(TAU * p.rate * this.time);
        const shifted = (this.phase - width + 1) % 1;
        value = (this.phase < width ? 1 : -1) + blep(this.phase, step) - blep(shifted, step);
      } else if (mode === 8 || mode === 9 || mode === 15) {
        const step = Math.min(this.frequency / sampleRate, 0.45);
        const source = 2 * this.phase - 1 - blep(this.phase, step);
        const radius = Math.exp(-Math.PI * 110 / sampleRate), decay = radius * radius;
        for (let n = 0; n < 3; n++) {
          const y = (1 - radius) * source + this.formantC[n] * this.formantZ1[n] - decay * this.formantZ2[n];
          this.formantZ2[n] = this.formantZ1[n]; this.formantZ1[n] = y;
          value += y * (n === 0 ? 0.35 : 0.18);
        }
      } else {
        pitchHz = this.frequency * 2 ** (1.5 * Math.exp(-14 * this.time));
        value = Math.sin(TAU * this.phase) * Math.exp(-3.5 * this.time);
      }
      this.phase = (this.phase + Math.min(pitchHz / sampleRate, 0.45)) % 1; this.time += 1 / sampleRate;
      const y = (mode === 11 || mode === 12 || mode === 13 || mode === 14 || mode === 15 || mode === 16 ? value * 0.8 : Math.tanh(value * 0.8)) * this.env * p.gain;
      left[i] = y; if (right !== left) right[i] = y;
    }
    return true;
  }
}
registerProcessor('essence-lab', EssenceLab);
