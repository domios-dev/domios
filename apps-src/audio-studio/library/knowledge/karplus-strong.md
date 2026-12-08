---
id: karplus-strong
title: "Karplus–Strong plucked strings"
tags: ["pluck", "string", "waveguide"]
---

# Karplus–Strong plucked strings

A short noise burst circulates through a delay and a loss filter. Roughly, frequency is sample rate divided by delay length; feedback and filtering control decay and brightness. Integer delay lengths limit tuning accuracy, and feedback at or above unity can become unstable. Audio Studio has a pluck preset as a starting point; a true delay-loop implementation needs a suitable processor.

Reference: Kevin Karplus and Alex Strong, Digital Synthesis of Plucked-String and Drum Timbres, 1983.

## Working parameters

The feedback delay is approximately sampleRate / frequency samples, adjusted for phase delay in the loss filter. Shorter delays raise pitch; loop damping and feedback control brightness and decay. Interpolation helps tuning between integer delay lengths. Avoid loop gain at or above one unless a stable energy-limiting design is intentional.

## In Audio Studio

**Implemented:** [Karplus–Strong pluck](../essences/ks-pluck.json) uses the bundled lossy delay-loop processor. The older native pluck preset is a subtractive approximation.

Recipe variation control: `knob: wam:essence-lab.color`.
