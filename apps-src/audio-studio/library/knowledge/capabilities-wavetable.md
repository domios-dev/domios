---
id: capabilities-wavetable
title: "Wavetable engine controls"
tags: ["capabilities","wavetable","patch"]
---

# Wavetable engine controls

### Wavetable (wavetable)

| Reference | Type / range | Unit | Default | DSP graph bindings | Description |
| --- | --- | --- | --- | --- | --- |
| `native:wavetable.amp.gain` | -60..12 | dB | `-6` | vca.gain | Output gain |
| `native:wavetable.amp.env` | envelope | — | `{"a":0.005,"d":0.2,"s":0.7,"r":0.3,"curve":"exp"}` | env.adsr.env | Amplitude envelope |
| `native:wavetable.amp.velocity` | 0..1 | — | `0.8` | vca.velocity | Velocity sensitivity |
| `native:wavetable.pitch.tune` | -1200..1200 | c | `0` | osc.wavetable.tune | Fine tuning in cents |
| `native:wavetable.pitch.glide` | 0..2 | s | `0` | voice-allocator.ts parameter read | Portamento glide time |
| `native:wavetable.voices` | 1..32 | — | `8` | voice-allocator.ts parameter read | Maximum polyphony |
| `native:wavetable.filter.type` | off, lowpass, highpass, bandpass, notch | — | `"off"` | filter.svf.type | Filter mode |
| `native:wavetable.filter.cutoff` | 20..20000 | Hz | `20000` | filter.svf.cutoff | Filter cutoff frequency |
| `native:wavetable.filter.q` | 0.1..20 | — | `0.7` | filter.svf.q | Filter resonance Q |
| `native:wavetable.filter.env` | envelope | — | `{"a":0,"d":0,"s":1,"r":0,"curve":"exp"}` | env.adsr.env | Filter cutoff envelope |
| `native:wavetable.filter.env_amount` | -96..96 | st | `0` | filter.svf.envAmount | Filter envelope depth in semitones |
| `native:wavetable.filter.keytrack` | 0..1 | — | `0` | filter.svf.keytrack | Filter cutoff keyboard tracking |
| `native:wavetable.noise.level` | 0..1 | — | `0` | noise.level | Noise generator mix level |
| `native:wavetable.noise.color` | white, pink, brown | — | `"white"` | noise.color | Noise spectral color |
| `native:wavetable.noise.band` | 20..20000 | Hz | `{"lo":20,"hi":20000}` | noise.band | Noise passband frequency range |
| `native:wavetable.noise.env` | envelope | — | `{"a":0.005,"d":0.2,"s":0.7,"r":0.3,"curve":"exp"}` | env.adsr.env | Noise amplitude envelope (follows amp.env by default) |
| `native:wavetable.lfo.target` | off, pitch, cutoff, amp | — | `"off"` | lfo.target | LFO modulation target |
| `native:wavetable.lfo.rate` | 0.01..40 | Hz | `5` | lfo.rate | LFO rate |
| `native:wavetable.lfo.depth` | 0..1 | — | `0` | lfo.depth | LFO modulation depth |
| `native:wavetable.wave.frame.1` | list | — | `[[1,1],[2,0.5],[3,0.25],[4,0.12]]` | osc.wavetable.frames[0] | Wavetable frame 1 spectrum (harmonic:amp) |
| `native:wavetable.wave.frame.2` | list | — | `[[1,1],[2,0.2],[3,0.6],[5,0.35],[7,0.2]]` | osc.wavetable.frames[1] | Wavetable frame 2 spectrum (harmonic:amp) |
| `native:wavetable.wave.frame.3` | list | — | `[]` | osc.wavetable.frames[2] | Wavetable frame 3 spectrum (harmonic:amp) |
| `native:wavetable.wave.frame.4` | list | — | `[]` | osc.wavetable.frames[3] | Wavetable frame 4 spectrum (harmonic:amp) |
| `native:wavetable.wave.frame.5` | list | — | `[]` | osc.wavetable.frames[4] | Wavetable frame 5 spectrum (harmonic:amp) |
| `native:wavetable.wave.frame.6` | list | — | `[]` | osc.wavetable.frames[5] | Wavetable frame 6 spectrum (harmonic:amp) |
| `native:wavetable.wave.frame.7` | list | — | `[]` | osc.wavetable.frames[6] | Wavetable frame 7 spectrum (harmonic:amp) |
| `native:wavetable.wave.frame.8` | list | — | `[]` | osc.wavetable.frames[7] | Wavetable frame 8 spectrum (harmonic:amp) |
| `native:wavetable.wave.scan` | enum | — | `"start=0 end=1 time=1s"` | osc.wavetable.scan | Wavetable morph scan (start=0..1 end=0..1 time=s) |
| `native:wavetable.voice.mode` | poly, mono, legato | — | `"poly"` | voice-allocator.ts parameter read | Voice allocation mode |
