---
id: psychoacoustics
title: "Masking, loudness and headroom"
tags: ["mix", "masking", "loudness", "bass", "crest factor"]
---

# Masking, loudness and headroom

A strong sound can obscure nearby frequencies; separate competing parts with arrangement, timing and modest EQ. Equal-loudness contours change with level, so check quietly and at a consistent monitoring level. Keep the deepest bass centred and check mono, since stereo phase differences can cancel. Crest factor is the difference between peak and RMS level; limiting can reduce it, but excessive gain reduction flattens transients and raises distortion.

Reference: Harvey Fletcher and Wilden A. Munson, Loudness, Its Definition, Measurement and Calculation, 1933.

## Working parameters

Masking depends on level, spectrum and time, so first separate conflicting notes or transients, then use narrow cuts only where needed. Equal-loudness contours describe perception of isolated tones and are not an automatic EQ curve. Low-frequency stereo cancellation is a phase issue, not a rule that all bass instruments must be completely mono. Crest factor and peak are useful warning signs, but neither proves a mix sounds good.

## In Audio Studio

Compare [clean sub](../essences/clean-sub.json) with [driven bass](../essences/driven-bass.json) and leave room for [FM kick](../essences/fm-kick.json). Inspect stem balance and `aus listen` metrics, then check the full mix at low monitor level and in mono.

Recipe variation control: `knob: native:subtractive.filter.cutoff`.
