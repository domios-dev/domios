---
id: capabilities-wam
title: "WAM plugin controls"
tags: ["capabilities","wam","plugin"]
---

# WAM plugin controls

### dune-calc (instrument)

- `wam:dune-calc.layer`: layer: 1 [0..4]
- `wam:dune-calc.bpm`: bpm: 84 [40..200]
- `wam:dune-calc.gain`: gain: 0.5 [0..1]
- `wam:dune-calc.bright`: bright: 0.5 [0..1]

### essence-lab (instrument)

- `wam:essence-lab.mode`: mode: 0 [0..16]
- `wam:essence-lab.gain`: gain: 0.3 [0..1]
- `wam:essence-lab.color`: color: 0.5 [0..1]
- `wam:essence-lab.rate`: rate: 0.3 [0.05..2]

### studio-sine (instrument)

- `wam:studio-sine.gain`: gain: 0.5 [0..1]

### studio-saturator (effect)

- `wam:studio-saturator.gain`: gain: 0.5 [0..1]

Installed plugin manifests belong to the current workspace; inspect them with `aus plugin ls --params` or `aus plugin info <id>`. `aus instrument new` and `aus instrument update` accept numeric `--param id=value` overrides; `instrument.set` supports parameter and state patches. WAM note pitch expressions issue a warning and render at fixed pitch.
