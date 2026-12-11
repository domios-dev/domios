---
id: shepard
title: "Shepard and Risset glissandi"
tags: ["shepard", "risset", "glissando", "motion"]
---

# Shepard and Risset glissandi

Octave-spaced tones move together under a fixed spectral amplitude window; each voice fades out at one end and reappears at the other. The overlapping register changes encourage the impression of endless ascent or descent. Fade widths, rate and phase alignment determine whether the reset is exposed. The bundled processor coordinates the octave voices and their amplitude window.

Reference: Roger N. Shepard, Circularity in Judgments of Relative Pitch, 1964; Jean-Claude Risset, An Introductory Catalog of Computer Synthesized Sounds, 1969.

## Working parameters

For voices separated by octaves, fᵢ(t) = f₀ × 2^(i + rt). A fixed amplitude window across log frequency fades voices near the top and bottom as they wrap. Rate and fade width must be coordinated; a narrow window or abrupt reset reveals individual voices instead of a continuous illusion.

## In Audio Studio

**Implemented:** [Shepard glissando](../essences/shepard-gliss.json) overlaps octave-spaced voices under a fixed window. [Calculator rise](../essences/dune-rise.json) is a finite rise.

Recipe variation control: `knob: wam:essence-lab.rate`.
