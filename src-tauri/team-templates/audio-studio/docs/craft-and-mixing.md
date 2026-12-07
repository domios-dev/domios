# Musical Craft, Mixing & Quality Gates

## 1. Musical Craft Principles

- **Brief first**: lock tempo (BPM), meter, key/scale, target duration (bars), mood, and genre profile (`aus essence show genre-<name>`) before writing notes.
- **Clear energy arc**: sketch a section-by-section density and energy contour (e.g., Intro -> Build -> Chorus/Drop -> Breakdown -> Final Drop -> Outro). Avoid static loops; introduce or withhold layers every 4–8 bars.
- **Groove & pulse**: combine tight foundational hits with purposeful offbeat syncopation and velocity accents (`v0.65..v0.95`) rather than flat `v1.0` robotic notes.
- **Motif & expectation**: establish a recognisable 2–4 bar melodic or rhythmic motif, repeat it with a varied ending, and create anticipation before drops using filter sweeps (`filter.cutoff`) or withheld percussion.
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
5. **Sequential writes**: Audio Studio project revisions are atomic. Never run two workers mutating the same project concurrently — dispatch Sound Designer -> Arranger -> Mix Engineer sequentially, or pass `--expect-rev` strictly.
