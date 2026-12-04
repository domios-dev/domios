---
id: capabilities-additive
title: "Additive engine controls"
tags: ["capabilities","additive","patch"]
---

# Additive engine controls

### Additive (additive)

| Reference | Type / range | Unit | Default | DSP graph bindings | Description |
| --- | --- | --- | --- | --- | --- |
| `native:additive.amp.gain` | -60..12 | dB | `-6` | vca.gain | Output gain |
| `native:additive.amp.env` | envelope | — | `{"a":0.005,"d":0.2,"s":0.7,"r":0.3,"curve":"exp"}` | env.adsr.env | Amplitude envelope |
| `native:additive.amp.velocity` | 0..1 | — | `0.8` | vca.velocity | Velocity sensitivity |
| `native:additive.pitch.tune` | -1200..1200 | c | `0` | osc.additive.tune | Fine tuning in cents |
| `native:additive.pitch.glide` | 0..2 | s | `0` | voice-allocator.ts parameter read | Portamento glide time |
| `native:additive.voices` | 1..32 | — | `8` | voice-allocator.ts parameter read | Maximum polyphony |
| `native:additive.filter.type` | off, lowpass, highpass, bandpass, notch | — | `"off"` | filter.svf.type | Filter mode |
| `native:additive.filter.cutoff` | 20..20000 | Hz | `20000` | filter.svf.cutoff | Filter cutoff frequency |
| `native:additive.filter.q` | 0.1..20 | — | `0.7` | filter.svf.q | Filter resonance Q |
| `native:additive.filter.env` | envelope | — | `{"a":0,"d":0,"s":1,"r":0,"curve":"exp"}` | env.adsr.env | Filter cutoff envelope |
| `native:additive.filter.env_amount` | -96..96 | st | `0` | filter.svf.envAmount | Filter envelope depth in semitones |
| `native:additive.filter.keytrack` | 0..1 | — | `0` | filter.svf.keytrack | Filter cutoff keyboard tracking |
| `native:additive.noise.level` | 0..1 | — | `0` | noise.level | Noise generator mix level |
| `native:additive.noise.color` | white, pink, brown | — | `"white"` | noise.color | Noise spectral color |
| `native:additive.noise.band` | 20..20000 | Hz | `{"lo":20,"hi":20000}` | noise.band | Noise passband frequency range |
| `native:additive.noise.env` | envelope | — | `{"a":0.005,"d":0.2,"s":0.7,"r":0.3,"curve":"exp"}` | env.adsr.env | Noise amplitude envelope (follows amp.env by default) |
| `native:additive.lfo.target` | off, pitch, cutoff, amp | — | `"off"` | lfo.target | LFO modulation target |
| `native:additive.lfo.rate` | 0.01..40 | Hz | `5` | lfo.rate | LFO rate |
| `native:additive.lfo.depth` | 0..1 | — | `0` | lfo.depth | LFO modulation depth |
| `native:additive.partials` | list | — | `[[1,1],[2,0.4],[3,0.2],[4,0.1]]` | osc.additive.partials | Harmonic/inharmonic partials as ratio:amp[:t60] |
| `native:additive.partials.phase` | zero, seeded | — | `"zero"` | osc.additive.phase | Initial partial phase mode |
| `native:additive.voice.mode` | poly, mono, legato | — | `"poly"` | voice-allocator.ts parameter read | Voice allocation mode |
