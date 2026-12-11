---
id: capabilities-voice
title: "Voice engine controls"
tags: ["capabilities","voice","patch"]
---

# Voice engine controls

### Voice (voice)

| Reference | Type / range | Unit | Default | DSP graph bindings | Description |
| --- | --- | --- | --- | --- | --- |
| `native:voice.amp.gain` | -60..12 | dB | `-6` | vca.gain | Output gain |
| `native:voice.amp.env` | envelope | — | `{"a":0.008,"d":0.12,"s":0.85,"r":0.14,"curve":"exp"}` | env.adsr.env | Amplitude envelope |
| `native:voice.amp.velocity` | 0..1 | — | `0.8` | vca.velocity | Velocity sensitivity |
| `native:voice.pitch.tune` | -1200..1200 | c | `0` | voice.formant.tune | Fine tuning in cents |
| `native:voice.pitch.glide` | 0..2 | s | `0` | voice-allocator.ts parameter read | Portamento glide time |
| `native:voice.voices` | 1..32 | — | `8` | voice-allocator.ts parameter read | Maximum polyphony |
| `native:voice.formantShift` | -12..12 | st | `0` | voice.formant.formantShift | Formant frequency shift in semitones (-12 deep robot .. +12 bright) |
| `native:voice.buzz` | 0..1 | — | `0.75` | voice.formant.buzz | Carrier waveform brightness and harmonic buzz |
| `native:voice.talkbox` | 0..1 | — | `0.85` | voice.formant.talkbox | Mouth-resonance formant prominence |
| `native:voice.glideMs` | 0..300 | ms | `28` | voice.formant.glideMs | Formant transition glide time in milliseconds |
| `native:voice.consonant` | 0..1 | — | `0.45` | voice.formant.consonant | Consonant frication and plosive noise amount |
| `native:voice.vibrato` | 0..1 | — | `0.15` | voice.formant.vibrato | Pitch vibrato depth |
| `native:voice.carrier` | saw, pulse, blend | — | `"blend"` | voice.formant.carrier | Carrier oscillator waveform |
| `native:voice.filter.type` | off, lowpass, highpass, bandpass, notch | — | `"off"` | filter.svf.type | Post-formant filter mode |
| `native:voice.filter.cutoff` | 20..20000 | Hz | `20000` | filter.svf.cutoff | Post-formant filter cutoff frequency |
| `native:voice.filter.q` | 0.1..20 | — | `0.7` | filter.svf.q | Post-formant filter resonance Q |
| `native:voice.filter.env` | envelope | — | `{"a":0,"d":0,"s":1,"r":0,"curve":"exp"}` | env.adsr.env | Post-formant filter envelope |
| `native:voice.filter.env_amount` | -96..96 | st | `0` | filter.svf.envAmount | Filter envelope depth in semitones |
| `native:voice.filter.keytrack` | 0..1 | — | `0` | filter.svf.keytrack | Filter cutoff keyboard tracking |
| `native:voice.noise.level` | 0..1 | — | `0` | noise.level | Extra breath noise mix level |
| `native:voice.noise.color` | white, pink, brown | — | `"white"` | noise.color | Noise spectral color |
| `native:voice.noise.band` | 20..20000 | Hz | `{"lo":20,"hi":20000}` | noise.band | Noise passband frequency range |
| `native:voice.noise.env` | envelope | — | `{"a":0.008,"d":0.12,"s":0.85,"r":0.14,"curve":"exp"}` | env.adsr.env | Noise amplitude envelope (follows amp.env by default) |
| `native:voice.lfo.target` | off, pitch, cutoff, amp | — | `"off"` | lfo.target | LFO modulation target |
| `native:voice.lfo.rate` | 0.01..40 | Hz | `5` | lfo.rate | LFO rate |
| `native:voice.lfo.depth` | 0..1 | — | `0` | lfo.depth | LFO modulation depth |
| `native:voice.voice.mode` | poly, mono, legato | — | `"poly"` | voice-allocator.ts parameter read | Voice allocation mode |
