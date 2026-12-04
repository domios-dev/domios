---
id: antialiasing
title: "Oscillator antialiasing and ladder filters"
tags: ["polyblep", "aliasing", "filter", "ladder"]
---

# Oscillator antialiasing and ladder filters

Sharp waveform discontinuities contain energy above Nyquist that folds into audible aliases. A polynomial bandlimited step correction smooths each discontinuity locally; validate hard sync and pulse edges as well as saws. A ladder filter uses cascaded nonlinear stages with feedback: cutoff, resonance and drive interact, and high resonance can become piercing or unstable. Start with the ladder-bass preset and compare pitches at different registers.

Reference: Vesa Välimäki and Jussi Pekonen, Perceptually Informed Synthesis of Bandlimited Classical Waveforms Using Integrated Polynomial Interpolation, 2012; Antti Huovilainen, Non-Linear Digital Implementation of the Moog Ladder Filter, 2004.

## Working parameters

A periodic saw has discontinuities once per cycle; pulse and sync oscillators have additional edges. The correction must be placed at each actual edge and scaled for the discontinuity, otherwise high notes and rapid sync sweeps fold energy down. Resonant ladder feedback and nonlinear drive change level as well as color, so check both self-oscillation and headroom.

## In Audio Studio

Compare [sync sweep](../essences/sync-sweep.json), [pulse lead](../essences/pulse-lead.json), and [driven ladder bass](../essences/driven-bass.json) at low and high notes. The calculator processor uses PolyBLEP saws; [moving pulse width](../essences/pwm-motion.json) applies edge correction to both pulse transitions. [Phase distortion](../essences/phase-distortion.json) averages its piecewise phase warp over the sample interval. This note does not assert that every native oscillator uses the same method.

Recipe variation control: `knob: native:subtractive.osc2.sync_env`.
