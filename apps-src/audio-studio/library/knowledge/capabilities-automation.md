---
id: capabilities-automation
title: "Automation and curves"
tags: ["capabilities","automation","filter","cutoff","curve"]
---

# Automation and curves

Curve kinds: `lin`, `exp`, `step`, `expression`.
Targets: `filter.cutoff`, `filter.res`, `drive.amount`, `gain`, `pan`, `pitch`, `master.gain`, `master.pump.depth`, `master.punch.attack`, `master.glue.threshold`, `master.mb.low.threshold`, `master.width`.
Insert parameters use the `lane.ins<slot>.<parameter>` form.

The incoming breakpoint selects interpolation: `lin` is linear, `step` holds the prior value, and `exp` is geometric for positive endpoints; otherwise it is a monotonic exponential easing.

## Expressions

Variables: `t`, `beat`, `bar`, `phase`, `x`.
Constants: `pi`.
Functions (name/argument count): `frac/1`, `clamp/3`, `exp/1`, `sin/1`, `cos/1`, `floor/1`, `mod/2`, `min/2`, `max/2`, `lerp/3`, `smoothstep/3`.

Arithmetic supports `+`, `-`, `*`, `/`, `^` and parentheses. Non-finite results evaluate to zero. Lane/master `beat` and its alias `x` are zero-based project beats; `t` is project seconds, `bar = beat / beatsPerBar` is zero-based and fractional, and `phase` advances from 0 to 1 across the segment. An expression produces the parameter value directly, rather than interpolating its endpoint values. `--expression` applies to the final segment and requires at least two breakpoints. Before the first point, the first value holds; at an expression endpoint, its value at phase 1 becomes the start of the next segment; after the final expression endpoint, that value holds.

```sh
aus auto set lane1 pitch 1:1=0 2:1=0 --expression '12*phase'
aus look curves --bars 1..5 --lanes lane1 --out curves.png
```

Lane `pitch` is a semitone offset. `look curves` renders a PNG with the per-voice sampler used by offline rendering.

## Per-note pitch

```sh
aus note add pat1 "C4@1:1/1b" --pitch-expression '7*smoothstep(0.5,0.8,phase)'
```

The expression is a semitone offset for that note; it adds to lane pitch automation and the combined offset is clamped to −96..96 semitones. For a note expression, `beat`/`x`, `bar` and `t` are note-local and `phase` runs over the note duration. Use independent expressions on chord notes. `aus note set` accepts `--pitch-expression` or `--clear-pitch-expression`; note operations and arrangement text preserve expressions. WAM note pitch expressions issue a warning and render at fixed pitch.
