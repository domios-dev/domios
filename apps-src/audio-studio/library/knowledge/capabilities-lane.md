---
id: capabilities-lane
title: "Lane chain controls"
tags: ["capabilities","lane","filter","cutoff"]
---

# Lane chain controls

## Lane and mix controls

Lane inserts process the instrument/audio signal before the channel strip. The strip runs HPF → EQ → drive → chorus → filter → compressor, followed by ducking, pre-fader sends, and gain/pan.

- `aus lane set <id> [--name <name>] [--inst <insId|none>] [--gain <dB>] [--pan <n>] [--mute true|false] [--solo true|false] [--stem <stem>] [--index <n>] [--eq <l/m/h|off>] [--hpf <Hz|off>] [--drive <mode:amt[:tone]|off>] [--filter <lp|hp|bp:Hz:res|off>] [--comp <thr:ratio[:att:rel]|off>] [--chorus <rateHz:depthMs:mix|off>] [--send reverb:<0..1>|delay:<0..1>] [--duck <srcLaneId>:<depth>:<releaseMs>|off] [--insert <slot>:wam:<id>|<slot>:off] [--insert-param <slot>.<param>=<value>] [--dry-run] [--json]`
- Drive modes: `tanh`, `hard`, `fold`, `crush`.
- `aus mix master [--gain <dB|off>] [--eq <l/m/h|off>] [--glue <thr:ratio|off>] [--mb <low/high|off>] [--mb-low <thr:ratio:att:rel>] [--mb-mid <thr:ratio:att:rel>] [--mb-high <thr:ratio:att:rel>] [--clip <ceiling:knee|off>] [--pump <source:depth:attack:release|off>] [--punch <attack:sustain|off>] [--parallel <thr:ratio:mix|off>] [--limit <dB|off>] [--target <LUFS|off>] [--width <0..2>] [--tape <0..1>] [--noise <dB>] [--dry-run] [--json]`
- `aus mix bus <reverb|delay> [--type room|plate|hall] [--decay <s>] [--predelay <ms>] [--damp <0..1>] [--hpf <Hz>] [--mix-gain <dB>] [--size <0.25..2>] [--time <division>] [--feedback <0..0.95>] [--tone <Hz>] [--pingpong true|false] [--dry-run] [--json]`

Fields below are generated from the persisted lane and master schemas, bus operation schema, and lane gain validator. Use `knob: <reference>` in notes; automation column gives the actual `auto set` parameter.

| Reference | Range / values | Unit | Automation target |
| --- | --- | --- | --- |
| `lane.name` | string | — | — |
| `lane.instrumentId` | string | — | — |
| `lane.gainDb` | -60..12 | dB | gain |
| `lane.pan` | -1..1 | — | pan |
| `lane.mute` | boolean | — | — |
| `lane.solo` | boolean | — | — |
| `lane.stem` | string | — | — |
| `lane.eq.lowDb` | -18..12 | dB | — |
| `lane.eq.midDb` | -18..12 | dB | — |
| `lane.eq.highDb` | -18..12 | dB | — |
| `lane.hpfHz` | 20..1000 | Hz | — |
| `lane.drive.mode` | tanh, hard, fold, crush | — | — |
| `lane.drive.amount` | 0..1 | — | drive.amount |
| `lane.drive.toneHz` | 200..20000 | Hz | — |
| `lane.drive.downsample` | 1..64 | — | — |
| `lane.filter.mode` | lp, hp, bp | — | — |
| `lane.filter.cutoffHz` | 20..20000 | Hz | filter.cutoff |
| `lane.filter.res` | 0..1 | — | filter.res |
| `lane.chorus.rateHz` | 0.01..8 | Hz | — |
| `lane.chorus.depthMs` | 0..20 | ms | — |
| `lane.chorus.mix` | 0..1 | — | — |
| `lane.comp.thresholdDb` | -60..0 | dB | — |
| `lane.comp.ratio` | 1..20 | — | — |
| `lane.comp.attackMs` | 0.1..200 | ms | — |
| `lane.comp.releaseMs` | 10..2000 | ms | — |
| `lane.sends.reverb` | 0..1 | — | — |
| `lane.sends.delay` | 0..1 | — | — |
| `lane.duck.sourceLaneId` | string | — | — |
| `lane.duck.depth` | 0..1 | — | — |
| `lane.duck.releaseMs` | 1..5000 | ms | — |
