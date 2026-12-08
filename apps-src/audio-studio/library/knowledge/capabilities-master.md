---
id: capabilities-master
title: "Master and bus controls"
tags: ["capabilities","master","bus","reverb","delay"]
---

# Master and bus controls

Master path: gain → EQ → punch → multiband → glue/parallel → pump → tape → width → clip → target/limiter. Crossovers must be ordered and the high crossover below Nyquist. Pump sources are `1/4` or an existing lane.

| Reference | Range / values | Unit | Automation target |
| --- | --- | --- | --- |
| `master.gainDb` | -60..12 | dB | master.gain |
| `master.eq.lowDb` | -18..12 | dB | — |
| `master.eq.midDb` | -18..12 | dB | — |
| `master.eq.highDb` | -18..12 | dB | — |
| `master.glue.thresholdDb` | -60..0 | dB | master.glue.threshold |
| `master.glue.ratio` | 1..20 | — | — |
| `master.limit.ceilingDb` | -6..0 | dB | — |
| `master.pump.source` | string | — | — |
| `master.pump.depth` | 0..1 | — | master.pump.depth |
| `master.pump.attackMs` | 0..1000 | ms | — |
| `master.pump.releaseMs` | 1..5000 | ms | — |
| `master.punch.attack` | -1..1 | — | master.punch.attack |
| `master.punch.sustain` | -1..1 | — | — |
| `master.parallel.thresholdDb` | -60..0 | dB | — |
| `master.parallel.ratio` | 1..20 | — | — |
| `master.parallel.mix` | 0..1 | — | — |
| `master.mb.lowHz` | 20..5000 | Hz | — |
| `master.mb.highHz` | 40..20000 | Hz | — |
| `master.mb.low.thresholdDb` | -60..0 | dB | master.mb.low.threshold |
| `master.mb.low.ratio` | 1..20 | — | — |
| `master.mb.low.attackMs` | 0.1..200 | ms | — |
| `master.mb.low.releaseMs` | 1..5000 | ms | — |
| `master.mb.mid.thresholdDb` | -60..0 | dB | — |
| `master.mb.mid.ratio` | 1..20 | — | — |
| `master.mb.mid.attackMs` | 0.1..200 | ms | — |
| `master.mb.mid.releaseMs` | 1..5000 | ms | — |
| `master.mb.high.thresholdDb` | -60..0 | dB | — |
| `master.mb.high.ratio` | 1..20 | — | — |
| `master.mb.high.attackMs` | 0.1..200 | ms | — |
| `master.mb.high.releaseMs` | 1..5000 | ms | — |
| `master.clip.ceilingDb` | -24..0 | dB | — |
| `master.clip.knee` | 0..1 | — | — |
| `master.targetLufs` | -30..-6 | LUFS | — |
| `master.width` | 0..2 | — | master.width |
| `master.tape` | 0..1 | — | — |
| `master.noiseDb` | -120..0 | dB | — |
| `bus.reverb.type` | room, plate, hall | — | — |
| `bus.reverb.decay` | 0.1..30 | s | — |
| `bus.reverb.predelayMs` | 0..500 | ms | — |
| `bus.reverb.damp` | 0..1 | — | — |
| `bus.reverb.hpfHz` | 20..1000 | Hz | — |
| `bus.reverb.mixGainDb` | -60..12 | dB | — |
| `bus.reverb.size` | 0.25..2 | — | — |
| `bus.delay.division` | string | — | — |
| `bus.delay.feedback` | 0..0.95 | — | — |
| `bus.delay.toneHz` | 20..20000 | Hz | — |
| `bus.delay.pingpong` | boolean | — | — |
