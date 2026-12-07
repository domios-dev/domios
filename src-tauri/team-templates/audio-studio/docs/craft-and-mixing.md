# Musical Craft, Mixing & Quality Gates

## 1. Musical Craft Principles

- **Brief first**: lock tempo (BPM), meter, key/scale, target duration (bars), mood, and genre profile (`aus essence show genre-<name>`) before writing notes.
- **Clear energy arc**: sketch a section-by-section density and energy contour (e.g., Intro -> Build -> Chorus/Drop -> Breakdown -> Final Drop -> Outro). Avoid static loops; introduce or withhold layers every 4–8 bars.
- **Groove & pulse**: combine tight foundational hits with purposeful offbeat syncopation and velocity accents (`v0.65..v0.95`) rather than flat `v1.0` robotic notes.
- **Motif & expectation**: establish a recognisable 2–4 bar melodic or rhythmic motif, repeat it with a varied ending, and create anticipation before drops using filter sweeps (`filter.cutoff`) or withheld percussion.
- **Melodic taste & phrasing (anti-cheese)**:
  - **Stepwise motion + restrained leaps**: write singable melodies that move mostly by step (seconds/thirds) with at most 1–2 intentional leaps (fourth/fifth/octave) per phrase resolved by step in the opposite direction — never random zigzags, circus-like chromatic jumps, or nonstop 8th/16th-note noodling on every beat.
  - **Space & breath**: leave **25–45% rests** inside every 4-bar melodic phrase (call in bars 1–2, answer or open space in bars 3–4). A lead that plays nonstop sounds like a cheap ringtone.
  - **Harmonic anchoring & voice-leading**: land on chord tones (1st, 3rd, 5th, or color 7th/9th) on strong beats (1 and 3); keep the lead in a musical, singable register (`C4..E5`) and voice supporting pads/chords smoothly around `C3..G4` by holding common tones instead of parallel root-position block jumps. Hold chords for 1–2 bars so the ear feels harmonic gravity.
- **Sound design quality (anti-toy timbre)**:
  - **Start from curated presets/essences** (`aus preset ls`, `aus essence search`) and refine them rather than wiring raw unfiltered oscillators (`sine`/`saw`/`square` wide open at 18 kHz).
  - **Sculpt every pitched voice**: shape a low-pass filter (`cutoff` + gentle `resonance`), natural ADSR (subtle attack `5–25ms` to avoid clicks, natural release `120–600ms` so notes don't chop off like a 1990s MIDI buzzer), and subtle movement (light unison detune, filter envelope, chorus, or warm drive). Audition isolated voices and replace any thin, piercing, metallic, or comical patch before arranging.
- **Foreground vs support**: in every section, name one foreground voice and keep supporting parts in different registers or 2–4 dB quieter before reaching for heavy EQ.

## 2. Channel Strip & Master Bus Discipline

Every lane has `hpf -> eq -> drive -> filter -> comp -> gain/pan` plus shared reverb/delay sends; the master bus has `eq -> tape -> glue -> width -> true-peak brickwall limiter`.

- **Low-end clarity**: high-pass non-bass lanes (`--hpf 100` to `160` Hz on pads, chords, leads, hats) so kick and bass own the sub/low range without mud.
- **Kick & bass**: keep notes in complementary timing or registers; apply gentle compression (`--comp -24:3`) and/or pumping (`aus mix master --pump lane1:0.5:2:140`) when the genre calls for it.
- **Space & movement**: use lane chorus (`--chorus 0.8:5:0.35`), warm saturation (`--drive tanh:0.2:5500Hz`), and automated filter builds (`aus auto set`).
- **Master target**: `aus mix master --limit -1 --target -14` for streaming loudness (**-14 LUFS**, true peak **<= -1 dBFS**).

## 3. Mandatory Verification Gates Before Delivery

A track is NOT done until all checks pass on the latest rendered revision:

1. **No silence**: `aus describe` and `aus listen` report integrated loudness well above `-70 LUFS` and zero empty clips/patterns.
2. **No clipping**: `aus info` / `aus listen` report `peak <= -0.5 dBFS` (ideally `-1.0 dBFS` with master limiter active).
3. **Masking & balance**: review `aus listen` per-lane LUFS and masking hints (dominant octave bands overlapping within 3 dB) and fix muddy overlaps via register, HPF, EQ, or lane gain.
4. **Visual sanity**: inspect `aus look arrangement` and `aus look mix` (and `aus look curves` if using expressions/automation).
5. **Sequential writes**: Audio Studio project revisions are atomic. Never run two workers mutating the same project concurrently — spawn Sound Designer -> Arranger -> Mix Engineer sequentially, or pass `--expect-rev` strictly.
