---
id: capabilities-sampler
title: "Sampler engine controls"
tags: ["capabilities","sampler","patch"]
---

# Sampler engine controls

### Sampler (sampler)

| Reference | Type / range | Unit | Default | DSP graph bindings | Description |
| --- | --- | --- | --- | --- | --- |
| `native:sampler.amp.gain` | -60..12 | dB | `-6` | vca.gain | Output gain |
| `native:sampler.amp.env` | envelope | — | `{"a":0.005,"d":0.2,"s":0.7,"r":0.3,"curve":"exp"}` | env.adsr.env | Amplitude envelope |
| `native:sampler.amp.velocity` | 0..1 | — | `0.8` | vca.velocity | Velocity sensitivity |
| `native:sampler.pitch.tune` | -1200..1200 | c | `0` | sampler.tune | Fine tuning in cents |
| `native:sampler.pitch.glide` | 0..2 | s | `0` | voice-allocator.ts parameter read | Portamento glide time |
| `native:sampler.voices` | 1..32 | — | `8` | voice-allocator.ts parameter read | Maximum polyphony |
| `native:sampler.filter.type` | off, lowpass, highpass, bandpass, notch | — | `"off"` | filter.svf.type | Filter mode |
| `native:sampler.filter.cutoff` | 20..20000 | Hz | `20000` | filter.svf.cutoff | Filter cutoff frequency |
| `native:sampler.filter.q` | 0.1..20 | — | `0.7` | filter.svf.q | Filter resonance Q |
| `native:sampler.filter.env` | envelope | — | `{"a":0,"d":0,"s":1,"r":0,"curve":"exp"}` | env.adsr.env | Filter cutoff envelope |
| `native:sampler.filter.env_amount` | -96..96 | st | `0` | filter.svf.envAmount | Filter envelope depth in semitones |
| `native:sampler.filter.keytrack` | 0..1 | — | `0` | filter.svf.keytrack | Filter cutoff keyboard tracking |
| `native:sampler.noise.level` | 0..1 | — | `0` | noise.level | Noise generator mix level |
| `native:sampler.noise.color` | white, pink, brown | — | `"white"` | noise.color | Noise spectral color |
| `native:sampler.noise.band` | 20..20000 | Hz | `{"lo":20,"hi":20000}` | noise.band | Noise passband frequency range |
| `native:sampler.noise.env` | envelope | — | `{"a":0.005,"d":0.2,"s":0.7,"r":0.3,"curve":"exp"}` | env.adsr.env | Noise amplitude envelope (follows amp.env by default) |
| `native:sampler.lfo.target` | off, pitch, cutoff, amp | — | `"off"` | lfo.target | LFO modulation target |
| `native:sampler.lfo.rate` | 0.01..40 | Hz | `5` | lfo.rate | LFO rate |
| `native:sampler.lfo.depth` | 0..1 | — | `0` | lfo.depth | LFO modulation depth |
| `native:sampler.sample` | ref | — | `""` | sampler.sample | Source sample id (smpN) |
| `native:sampler.sample.root` | note | — | `60` | sampler.root | Pitch where the sample plays unshifted |
| `native:sampler.sample.range` | 0..3600 | s | `{"lo":0,"hi":0}` | sampler.range | Play region in seconds (0..0 uses full sample) |
| `native:sampler.sample.loop` | off, forward, pingpong | — | `"off"` | sampler.loop | Loop playback mode |
| `native:sampler.loop.range` | 0..3600 | s | `{"lo":0,"hi":0}` | sampler.loopRange | Loop start..end in seconds |
| `native:sampler.map` | map | — | `{}` | sampler.map | Kit mode key-to-slice map (unpitched playback) |
| `native:sampler.voice.mode` | poly, mono, legato | — | `"poly"` | voice-allocator.ts parameter read | Voice allocation mode |
