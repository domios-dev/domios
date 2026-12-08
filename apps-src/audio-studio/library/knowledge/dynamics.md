---
id: dynamics
title: "Multiband dynamics and loudness"
tags: ["compression", "ott", "mix", "master"]
---

# Multiband dynamics and loudness

Multiband dynamics split the spectrum and apply different gain control to each band. Downward compression reduces levels above a threshold; upward compression raises quieter material below one. Aggressive settings raise noise and room tails, change transients and create pumping; crossovers and makeup gain also alter tone. Compare at matched loudness, preserve headroom and use listen metrics alongside ears.

Reference: Udo Zölzer (ed.), DAFX: Digital Audio Effects, 2nd edition, 2011.

## Working parameters

Threshold, ratio, attack, release and makeup gain interact: short attacks can flatten a kick, while slow releases can carry gain reduction into the next hit. Upward compression can lift quiet details and noise; aggressive multiband processing can skew the spectrum and exaggerate crossovers. Compare bypassed and processed signals at matched loudness.

## In Audio Studio

Begin with [driven bass](../essences/driven-bass.json) and the existing lane compressor, then check peak and loudness with `aus listen`. This is not an OTT preset; adjust the mix in context.

Recipe variation control: `knob: native:subtractive.filter.cutoff`.
