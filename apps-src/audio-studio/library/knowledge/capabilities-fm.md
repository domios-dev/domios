---
id: capabilities-fm
title: "FM engine controls"
tags: ["capabilities","fm","patch"]
---

# FM engine controls

### FM (fm)

| Reference | Type / range | Unit | Default | DSP graph bindings | Description |
| --- | --- | --- | --- | --- | --- |
| `native:fm.amp.gain` | -60..12 | dB | `-6` | vca.gain | Output gain |
| `native:fm.amp.env` | envelope | — | `{"a":0.005,"d":0.2,"s":0.7,"r":0.3,"curve":"exp"}` | env.adsr.env | Amplitude envelope |
| `native:fm.amp.velocity` | 0..1 | — | `0.8` | vca.velocity | Velocity sensitivity |
| `native:fm.pitch.tune` | -1200..1200 | c | `0` | fm.operator.tune | Fine tuning in cents |
| `native:fm.pitch.glide` | 0..2 | s | `0` | voice-allocator.ts parameter read | Portamento glide time |
| `native:fm.voices` | 1..32 | — | `8` | voice-allocator.ts parameter read | Maximum polyphony |
| `native:fm.filter.type` | off, lowpass, highpass, bandpass, notch | — | `"off"` | filter.svf.type | Filter mode |
| `native:fm.filter.cutoff` | 20..20000 | Hz | `20000` | filter.svf.cutoff | Filter cutoff frequency |
| `native:fm.filter.q` | 0.1..20 | — | `0.7` | filter.svf.q | Filter resonance Q |
| `native:fm.filter.env` | envelope | — | `{"a":0,"d":0,"s":1,"r":0,"curve":"exp"}` | env.adsr.env | Filter cutoff envelope |
| `native:fm.filter.env_amount` | -96..96 | st | `0` | filter.svf.envAmount | Filter envelope depth in semitones |
| `native:fm.filter.keytrack` | 0..1 | — | `0` | filter.svf.keytrack | Filter cutoff keyboard tracking |
| `native:fm.noise.level` | 0..1 | — | `0` | noise.level | Noise generator mix level |
| `native:fm.noise.color` | white, pink, brown | — | `"white"` | noise.color | Noise spectral color |
| `native:fm.noise.band` | 20..20000 | Hz | `{"lo":20,"hi":20000}` | noise.band | Noise passband frequency range |
| `native:fm.noise.env` | envelope | — | `{"a":0.005,"d":0.2,"s":0.7,"r":0.3,"curve":"exp"}` | env.adsr.env | Noise amplitude envelope (follows amp.env by default) |
| `native:fm.lfo.target` | off, pitch, cutoff, amp | — | `"off"` | lfo.target | LFO modulation target |
| `native:fm.lfo.rate` | 0.01..40 | Hz | `5` | lfo.rate | LFO rate |
| `native:fm.lfo.depth` | 0..1 | — | `0` | lfo.depth | LFO modulation depth |
| `native:fm.fm.algorithm` | enum | — | `"2>1"` | fm.operator.algorithm | FM routing string (m>c edges; non-modulators are carriers) |
| `native:fm.op1.ratio` | 0.01..32 | — | `1` | fm.operator.operators[0].ratio | Operator 1 frequency ratio |
| `native:fm.op1.level` | 0..1 | — | `1` | fm.operator.operators[0].level | Operator 1 output level |
| `native:fm.op1.env` | envelope | — | `{"a":0.005,"d":0.3,"s":0.7,"r":0.3,"curve":"exp"}` | fm.operator.operators[0].env | Operator 1 envelope |
| `native:fm.op1.feedback` | 0..1 | — | `0` | fm.operator.operators[0].feedback | Operator 1 self-feedback |
| `native:fm.op2.ratio` | 0.01..32 | — | `2` | fm.operator.operators[1].ratio | Operator 2 frequency ratio |
| `native:fm.op2.level` | 0..1 | — | `0.4` | fm.operator.operators[1].level | Operator 2 output level |
| `native:fm.op2.env` | envelope | — | `{"a":0.005,"d":0.3,"s":0.5,"r":0.3,"curve":"exp"}` | fm.operator.operators[1].env | Operator 2 envelope |
| `native:fm.op2.feedback` | 0..1 | — | `0` | fm.operator.operators[1].feedback | Operator 2 self-feedback |
| `native:fm.op3.ratio` | 0.01..32 | — | `3` | fm.operator.operators[2].ratio | Operator 3 frequency ratio |
| `native:fm.op3.level` | 0..1 | — | `0` | fm.operator.operators[2].level | Operator 3 output level |
| `native:fm.op3.env` | envelope | — | `{"a":0.005,"d":0.3,"s":0.5,"r":0.3,"curve":"exp"}` | fm.operator.operators[2].env | Operator 3 envelope |
| `native:fm.op3.feedback` | 0..1 | — | `0` | fm.operator.operators[2].feedback | Operator 3 self-feedback |
| `native:fm.op4.ratio` | 0.01..32 | — | `4` | fm.operator.operators[3].ratio | Operator 4 frequency ratio |
| `native:fm.op4.level` | 0..1 | — | `0` | fm.operator.operators[3].level | Operator 4 output level |
| `native:fm.op4.env` | envelope | — | `{"a":0.005,"d":0.3,"s":0.5,"r":0.3,"curve":"exp"}` | fm.operator.operators[3].env | Operator 4 envelope |
| `native:fm.op4.feedback` | 0..1 | — | `0` | fm.operator.operators[3].feedback | Operator 4 self-feedback |
| `native:fm.voice.mode` | poly, mono, legato | — | `"poly"` | voice-allocator.ts parameter read | Voice allocation mode |
