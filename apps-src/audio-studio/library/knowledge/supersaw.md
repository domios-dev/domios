---
id: supersaw
title: "Detuned saw ensembles"
tags: ["supersaw", "pad", "detune"]
---

# Detuned saw ensembles

Several saw oscillators with small frequency offsets create slow interference and a broad harmonic field. Detune sets the beating rate and relative levels set focus; stereo spread can make the low end unstable in mono. Keep the centre fundamental clear and check mono compatibility. Try analog-unison-saw or soft-pad and adjust voicing and filtering.

Reference: Adam Szabo, How to Emulate the Supersaw, 2010.

## Working parameters

A cents offset c changes frequency by 2^(c/1200). The difference between nearby frequencies sets beating, so a fixed cents spread beats faster at higher notes. More unison and more width can reduce mono focus; check both the centre and sides before adding chorus.

## In Audio Studio

Start with [supersaw pad](../essences/supersaw-pad.json) and vary unison detune. [Ensemble pad](../essences/ensemble-pad.json) adds lane chorus for a different kind of motion.

Recipe variation control: `knob: native:subtractive.unison.detune`.
