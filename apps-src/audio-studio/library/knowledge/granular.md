---
id: granular
title: "Granular synthesis"
tags: ["granular", "texture", "cloud"]
---

# Granular synthesis

A cloud sums short windowed grains taken from a source or oscillator. Grain length sets time-frequency resolution, density sets overlap, and position and pitch variation set motion. Hard grain boundaries click; too much density can mask the mix or clip. The bundled oscillator-grain implementation is deterministic; it does not read an external sample.

Reference: Curtis Roads, Microsound, 2001.

## Working parameters

A window such as w(u) = 0.5 - 0.5 cos(2πu), 0 ≤ u ≤ 1, tapers each grain to reduce clicks. Grain rate times duration approximates overlap; source position, pitch and stereo distribution determine the cloud. Too many simultaneous grains raise level and blur transients. Seed random choices for reproducible renders.

## In Audio Studio

**Implemented:** [windowed grain cloud](../essences/grain-cloud.json) overlaps oscillator grains; it is not a sample-granulator. The [ensemble pad](../essences/ensemble-pad.json) is a different modulated sustained sound.

Recipe variation control: `knob: wam:essence-lab.color`.
