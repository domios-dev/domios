---
id: weighty-leads
title: "Weighty leads, oscillation math and melodic craft"
tags: ["lead", "sound design", "melody", "dsp", "filter", "expressions", "synthwave", "cinematic"]
---

# Weighty leads, oscillation math and melodic craft

Most "toy / 8-bit" leads fail for three mathematical reasons: a wide-open filter cutoff (> 10 kHz), too many wide unison voices smearing the pitch centre, and nonstop 16th-note melodies with no rests or expression.

## 1. Effective-Cutoff Law (Subtractive Engine)

The SVF / ladder filter cutoff at time `t` is:

```text
fc(t) = cutoff * 2^((env_amount * env(t) + keytrack * (note - 60) + 24 * lfoCut(t)) / 12)
```

- **Default `filter.env` trap**: never set `filter.env_amount != 0` while leaving `filter.env` at its default `{a:0, d:0, s:1, r:0}` — that adds a constant `+env_amount` semitones and blows the filter wide open to 20 kHz. Always specify `filter.env` explicitly (`a:0.05, d:1.0, s:0.45, r:0.6, curve:"exp"`).
- **Sustain cutoff gates**:
  - **Leads**: sustain `fc <= 6 * f0(median note)` and `<= 4.5 kHz` (`centroid <= ~2.5 kHz`, `rolloff85 <= ~5 kHz` in `aus listen`).
  - **Pads / beds**: sustain `fc <= 3 kHz`.
  - **Basses**: sustain `fc = 3–5 * f0` (`200–350 Hz` for A1/D2).
- **Unison discipline**: use **3 voices at ±9 cents** (`spread 0.3`) for a focused, punchy lead — reserve 7-voice wide supersaws (`analog-unison-saw`) for pads.
- **Analog glue**: use `filter.type: "ladder"` with `filter.drive: 0.4` plus lane `--drive tanh:0.25:6000 --chorus 0.6:4:0.25`. Never try to fix harsh/thin timbre by flip-flopping lane gain.

## 2. Curated Weighty Starting Essences

- `aus essence apply cinematic-lead --new-lane "Lead"` — 3-voice detuned saw + driven ladder LP + controlled `filter.env` + `pitch.glide: 0.055`.
- `aus essence apply bowed-solo-lead --new-lane "Solo"` — `essence-lab` mode 16 ADAA bowed waveguide for an organic, non-8-bit cinematic solo voice.
- `aus essence apply weighty-bass --new-lane "Bass"` — mono saw + sub `0.5`, ladder `240 Hz`, `drive 0.45`, snappy `+18 st` filter envelope.
- `dune-calc` / `essence-lab` / `aus plugin new` — use custom math WAM plugins when a voice is a continuous function `y(t)` across bars (like chord-to-chord braam glides or dives).

## 3. Expression Curves & Glide (Mandatory on Leads)

`pitch.glide` renders directly in tracks (smooth S-curve between consecutive notes on a lane). Combine with per-note `--pitch-expression` (semitones, `t` = seconds since onset):

| Gesture | Expression | Where |
|---|---|---|
| Delayed vibrato | `0.12*smoothstep(0.2,0.5,t)*sin(2*pi*5.3*t)` | Sustained lead notes `>= 1 beat` |
| Explicit portamento | `D*(1-smoothstep(0,0.08,t))` (`D = prev - cur` st) | Leaps `>= 3rd` (or use `pitch.glide: 0.055`) |
| Attack scoop | `-0.5*exp(-30*t)` | Phrase-initial / accented notes |
| Section filter swell | `aus auto set laneX filter.cutoff ... --expression '900+1600*smoothstep(0,1,phase)'` | Builds & drops |

## 4. Countable Lead Melody Playbook

1. **Chords first**: 2-bar harmonic rhythm at `<= 100 BPM` (1–2 bars at `100–128 BPM`). Open pad voicings (root C2–C3, fifth, third `>= C3`, color 7th/9th on top) — avoid thirds below C3.
2. **Motif & 8-bar Question/Answer**: 3–5 note motif within `<= 2 bars`, shaped as **A (1–2) · A′ (3–4, unresolved on 2nd/5th/7th = question) · B (5–6, climax — single highest note once at 60–75%) · A″ (7–8, resolved to 1st/3rd held `>= 2 beats` = answer)**.
3. **Density & rests**: `<= 4 notes/bar` at `<= 100 BPM` (`<= 6` at `100–128`), median duration `>= 0.5 beat`, at least one note `>= 1.5 beats` per 2 bars, and **25–45% rests** per 4-bar phrase.
4. **Voice leading & leaps**: strong beats (1 & 3) land on chord tones; passing tones only on weak 8ths by step; `<= 2` leaps `>= 4th` per 4 bars (each resolving by step in the opposite direction); phrase span `<= 10th`.
5. **Register separation & contour**: lead lowest note `>= pad top + 3 st`; arp `>= 1 octave` away or only in lead rests. Velocity follows pitch contour (`0.65 + 0.25*(pitch-lo)/(hi-lo)`, downbeats `+0.05`, passing tones `0.55–0.6`); legato durations `0.9–1.0 * IOI`.
