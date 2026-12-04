---
id: capabilities-subtractive
title: "Subtractive engine controls"
tags: ["capabilities","subtractive","patch"]
---

# Subtractive engine controls

### Subtractive (subtractive)

| Reference | Type / range | Unit | Default | DSP graph bindings | Description |
| --- | --- | --- | --- | --- | --- |
| `native:subtractive.amp.gain` | -60..12 | dB | `-6` | vca.gain | Output gain |
| `native:subtractive.amp.env` | envelope | — | `{"a":0.005,"d":0.2,"s":0.7,"r":0.3,"curve":"exp"}` | env.adsr.env | Amplitude envelope |
| `native:subtractive.amp.velocity` | 0..1 | — | `0.8` | vca.velocity | Velocity sensitivity |
| `native:subtractive.pitch.tune` | -1200..1200 | c | `0` | osc.basic.tune, osc.basic.tune, osc.basic.tune | Fine tuning in cents |
| `native:subtractive.pitch.glide` | 0..2 | s | `0` | voice-allocator.ts parameter read | Portamento glide time |
| `native:subtractive.voices` | 1..32 | — | `8` | voice-allocator.ts parameter read | Maximum polyphony |
| `native:subtractive.filter.type` | off, lowpass, highpass, bandpass, notch, lp12, lp24, ladder | — | `"off"` | filter.svf.type | Filter mode; ladder is a driven resonant four-pole lowpass |
| `native:subtractive.filter.cutoff` | 20..20000 | Hz | `20000` | filter.svf.cutoff | Filter cutoff frequency |
| `native:subtractive.filter.q` | 0.1..20 | — | `0.7` | filter.svf.q | Filter resonance Q |
| `native:subtractive.filter.drive` | 0..1 | — | `0` | filter.svf.drive | Ladder input saturation amount |
| `native:subtractive.filter.env` | envelope | — | `{"a":0,"d":0,"s":1,"r":0,"curve":"exp"}` | env.adsr.env | Filter cutoff envelope |
| `native:subtractive.filter.env_amount` | -96..96 | st | `0` | filter.svf.envAmount | Filter envelope depth in semitones |
| `native:subtractive.filter.keytrack` | 0..1 | — | `0` | filter.svf.keytrack | Filter cutoff keyboard tracking |
| `native:subtractive.unison.voices` | 1..7 | — | `1` | osc.basic.unisonVoices | Number of deterministic oscillator voices |
| `native:subtractive.unison.detune` | 0..100 | c | `0` | osc.basic.unisonDetune | Unison detune spread in cents |
| `native:subtractive.unison.spread` | 0..1 | — | `0` | osc.basic.unisonSpread | Unison stereo width |
| `native:subtractive.drift` | 0..1 | — | `0` | osc.basic.drift | Seeded slow pitch drift |
| `native:subtractive.pitch.env` | envelope | — | `{"a":0,"d":0,"s":0,"r":0,"curve":"exp"}` | env.adsr.env | Pitch envelope |
| `native:subtractive.pitch.env_amount` | -48..48 | st | `0` | osc.basic.pitchEnvAmount | Pitch envelope depth in semitones |
| `native:subtractive.noise.level` | 0..1 | — | `0` | noise.level | Noise generator mix level |
| `native:subtractive.noise.color` | white, pink, brown | — | `"white"` | noise.color | Noise spectral color |
| `native:subtractive.noise.band` | 20..20000 | Hz | `{"lo":20,"hi":20000}` | noise.band | Noise passband frequency range |
| `native:subtractive.noise.env` | envelope | — | `{"a":0.005,"d":0.2,"s":0.7,"r":0.3,"curve":"exp"}` | env.adsr.env | Noise amplitude envelope (follows amp.env by default) |
| `native:subtractive.lfo.target` | off, pitch, cutoff, amp | — | `"off"` | lfo.target | LFO modulation target |
| `native:subtractive.lfo.rate` | 0.01..40 | Hz | `5` | lfo.rate | LFO rate |
| `native:subtractive.lfo.depth` | 0..1 | — | `0` | lfo.depth | LFO modulation depth |
| `native:subtractive.osc1.wave` | sine, triangle, saw, square, pulse | — | `"saw"` | osc.basic.wave | Oscillator 1 waveform |
| `native:subtractive.osc1.level` | 0..1 | — | `0.8` | osc.basic.level | Oscillator 1 mix level |
| `native:subtractive.osc1.octave` | -3..3 | — | `0` | osc.basic.octave | Oscillator 1 octave shift |
| `native:subtractive.osc1.detune` | -100..100 | c | `0` | osc.basic.detune | Oscillator 1 detune in cents |
| `native:subtractive.osc1.pw` | 0.05..0.95 | — | `0.5` | osc.basic.pw | Oscillator 1 pulse width |
| `native:subtractive.osc2.wave` | sine, triangle, saw, square, pulse | — | `"saw"` | osc.basic.wave | Oscillator 2 waveform |
| `native:subtractive.osc2.level` | 0..1 | — | `0` | osc.basic.level | Oscillator 2 mix level |
| `native:subtractive.osc2.octave` | -3..3 | — | `0` | osc.basic.octave | Oscillator 2 octave shift |
| `native:subtractive.osc2.detune` | -100..100 | c | `0` | osc.basic.detune | Oscillator 2 detune in cents |
| `native:subtractive.osc2.ratio` | 0.01..32 | — | `1` | osc.basic.ratio | Oscillator 2 frequency ratio |
| `native:subtractive.osc2.sync` | boolean | — | `false` | osc.basic.sync | Hard sync oscillator 2 to oscillator 1 |
| `native:subtractive.osc2.sync_env` | -48..48 | st | `0` | osc.basic.syncEnv | Filter envelope depth for sync oscillator ratio |
| `native:subtractive.osc2.pw` | 0.05..0.95 | — | `0.5` | osc.basic.pw | Oscillator 2 pulse width |
| `native:subtractive.sub.level` | 0..1 | — | `0` | osc.basic.level | Sub-oscillator level (sine one octave down) |
| `native:subtractive.voice.mode` | poly, mono, legato | — | `"poly"` | voice-allocator.ts parameter read | Voice allocation mode |
