---
id: capabilities-analysis
title: "Analysis metrics"
tags: ["capabilities","analysis","loudness","masking"]
---

# Analysis metrics

`aus master analyze` measures sections; `aus listen` reports loudness, peak, bands, clipping and masking; `aus look` shows arrangement, pattern, mix or sample visualizations; `aus plugin probe` reports waveform, spectrogram, peak, pitch, crest and an oversampled-reference residual aliasing proxy.

- LUFS: integrated K-weighted gated loudness. EBU R 128 recommends −23 LUFS for broadcast programme loudness, not a universal music target ([EBU R 128](https://tech.ebu.ch/publications/r128/)).
- Short-max: maximum ungated three-second K-weighted loudness sampled every 100 ms; unavailable for sections shorter than three seconds. Compare sections rather than treating a fixed number as healthy.
- PLR: sample peak dBFS minus integrated LUFS. Crest: sample peak minus RMS level in dB. Higher values indicate greater peak-to-average contrast; there is no universal healthy value.
- Low-corr: left/right correlation after a 150 Hz low-pass, −1 to +1; negative values suggest low-frequency cancellation in mono.
- Pump: mean fractional attenuation on qualifying key-hit samples, when telemetry exists. GR-avg/max: average and maximum limiter gain reduction in dB; large sustained reduction may flatten transients. Judge by listening and context.
- Centroid: power-weighted spectral centre of mass in Hz; rolloff85: frequency below which 85% of spectral power lies; flatness: geometric-to-arithmetic spectral power ratio, near 0 tonal and near 1 noise-like. Desired values depend on the material.
- Masking: a heuristic, not a perceptual proof: active stems with dominant octave bands within 3 dB of one another are flagged. Audition the overlap before changing arrangement, timing or EQ.
