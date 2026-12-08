---
id: fm
title: "FM synthesis"
tags: ["fm", "bell", "bass"]
---

# FM synthesis

A carrier phase is displaced by a modulator: s(t) = A sin(2πfc t + I(t) sin(2πfm t)). The frequency ratio and modulation index shape the sidebands; an index envelope makes a bright attack settle into a softer sustain. High index or high ratios generate sidebands beyond Nyquist, so lower the index or register when they become harsh. In Audio Studio start with the fm-bell or fm-epiano preset and change operator ratios and envelopes while listening.

Reference: John M. Chowning, The Synthesis of Complex Audio Spectra by Means of Frequency Modulation, 1973.

## Working parameters

Frequency ratio determines the spacing of sidebands; the index sets their breadth, and a decaying index moves the attack from bright to warm. Carrier and modulator envelopes should be considered separately. At high notes, lower the index or ratios if sidebands fold back into the audible range.

## In Audio Studio

Start with [FM bell](../essences/fm-bell.json), [electric piano](../essences/fm-electric-piano.json) or [FM bass](../essences/fm-bass.json). Audition at the intended register; vary the operator levels rather than assuming one index suits every note.

Recipe variation control: `knob: native:fm.op2.level`.
