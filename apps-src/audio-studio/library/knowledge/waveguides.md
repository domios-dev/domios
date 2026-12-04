---
id: waveguides
title: "Digital waveguides"
tags: ["string", "bow", "physical modelling"]
---

# Digital waveguides

A waveguide models waves travelling in opposite directions along a resonator using delay lines and reflection filters. Delay controls pitch; losses control decay and a nonlinear bow interaction can maintain energy. Fractional delays and stable loop gain matter for tuning and avoiding runaway oscillation. Use this model when implementing a dedicated string processor; the native pluck preset is an approximation, not a waveguide.

Reference: Julius O. Smith III, Physical Audio Signal Processing, 2010.

## Working parameters

A round trip through two delay paths determines the resonant period; reflection filters model frequency-dependent losses. A bow is a nonlinear energy source, so bow velocity and pressure alter both stability and timbre. Fractional delay, dispersion and numerical stability become especially audible in long notes.

## In Audio Studio

**Implemented:** [bowed delay string](../essences/bowed-string.json) drives a lossy delay with bounded nonlinear feedback. It is a compact bowed-string approximation, not a complete calibrated physical model.

Recipe variation control: `knob: wam:essence-lab.color`.
