---
id: capabilities-cookbook
title: "Maths to knob cookbook"
tags: ["capabilities","maths","groove","glide","filter","curve"]
---

# Maths to knob cookbook

- Energy arc: place breakpoints on `knob: master.gain` and `knob: master.pump.depth`, then listen for a natural transition.
- Filter build: use an `exp` breakpoint curve on `knob: lane.filter.cutoff`; positive endpoints interpolate geometrically.
- Groove: shift individual note start positions by fractions of a beat and use velocity accents (0..1). Compare against the grid at the actual tempo and preserve deliberate kick and bass alignment.
- Glide: use a per-note `--pitch-expression` on one held native-instrument note, for example `7*smoothstep(0.5,0.8,phase)` for a seven-semitone rise. Give chord notes independent expressions for separate glide destinations. Project rendering bypasses the live voice allocator, so overlapping legato notes do not produce this glide. WAM notes with pitch expressions render at fixed pitch with a warning.
