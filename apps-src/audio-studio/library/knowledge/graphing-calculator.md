---
id: graphing-calculator
title: "Graphing calculator pitch curves"
tags: ["dune", "braam", "formula", "motor", "dive"]
---

# Graphing calculator pitch curves

Use x in beats and y in octaves relative to D3, so f = 146.83 × 2^y Hz. A decaying exponential makes a kick pitch drop; a clamped interpolation connects chord roots; gated repeated notes form a motor; quadratic pitch curves make dives. Build a sparse low pulse, slow chord layer and moving upper layer, then let each section develop. The slide transcriptions are pitch functions, not a copied timbre or finished processor.

Reference: TikTok @stereo.drift, Desmos slides; formulas transcribed, implementation original.

## In Audio Studio

The five processor recipes are [kick](../essences/dune-kick.json), [braam](../essences/dune-braam.json), [motor](../essences/dune-motor.json), [dive](../essences/dune-dive.json) and [rise](../essences/dune-rise.json). See [the four supplied slide transcriptions](calculator-slides.md) for pitch equations; they differ in places from the existing processor and are not yet expression recipes.

An independently playable [exponential pitch-drop bass](../essences/pitch-drop-808.json) applies a related falling pitch trajectory to a single hit.

Recipe variation control: `knob: wam:dune-calc.gain`.
