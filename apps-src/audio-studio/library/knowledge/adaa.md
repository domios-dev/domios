---
id: adaa
title: "Antiderivative antialiasing"
tags: ["distortion", "adaa", "aliasing"]
---

# Antiderivative antialiasing

A nonlinear waveshaper creates harmonics above Nyquist. Antiderivative antialiasing uses differences of an antiderivative over adjacent input samples to reduce folded energy; near equal inputs need a numerically stable limiting case. It does not remove all aliases, and oversampling and gain staging still matter. Compare driven and clean renders at matched loudness; current lane drive should not be assumed to implement ADAA.

Reference: Julian D. Parker, Vadim Zavalishin and Erik Le Bivic, Reducing the Aliasing of Nonlinear Waveshaping Using Continuous-Time Convolution, 2016.

## Working parameters

For a waveshaper f with antiderivative F, a first-order form uses (F(x[n]) - F(x[n-1])) / (x[n] - x[n-1]); use the limit near equal samples to avoid numerical cancellation. The method changes the effective response and needs level-matched comparisons. Oversampling and post-filtering address remaining energy but cost CPU.

## In Audio Studio

**Implemented:** [sine wavefolder](../essences/wavefold-sine.json) uses first-order antiderivative averaging. Use [driven bass](../essences/driven-bass.json) as a separate saturation reference, not as evidence that its ladder uses ADAA. Compare low and high notes and check the upper spectrum at matched output level.

Recipe variation control: `knob: wam:essence-lab.color`.
