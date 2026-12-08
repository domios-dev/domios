# Musical Craft, Mixing & Quality Gates

## 1. Musical Craft Principles

- **Brief first**: lock tempo (BPM), meter, key/scale, target duration (bars), mood, and genre profile (`aus essence show genre-<name>`) before writing notes.
- **Clear energy arc**: sketch a section-by-section density and energy contour (e.g., Intro -> Build -> Chorus/Drop -> Breakdown -> Final Drop -> Outro). Avoid static loops; introduce or withhold layers every 4–8 bars.
- **Groove & pulse**: combine tight foundational hits with purposeful offbeat syncopation and velocity accents (`v0.65..v0.95`) rather than flat `v1.0` robotic notes.
- **Motif & expectation**: establish a recognisable 2–4 bar melodic or rhythmic motif, repeat it with a varied ending, and create anticipation before drops using filter sweeps (`filter.cutoff`) or withheld percussion.
- **Melodic taste & phrasing (countable lead playbook — anti-cheese)**:
  - **Chords first**: harmonic rhythm 2 bars at ≤ 100 BPM, 1–2 bars at 100–128 BPM. Open voicings (root C2–C3, fifth, third ≥ C3, color 7th/9th on top) — never close triads with thirds below C3 (causes mud).
  - **Motif & 8-bar Question/Answer**: write a 3–5 note motif within ≤ 2 bars with one clear rhythmic identity. Structure 8-bar hooks as **A (1–2) · A′ (3–4, ending unstable on 2nd/5th/7th = "question") · B (5–6, climax — single highest note falls once at 60–75%) · A″ (7–8, resolving to 1st/3rd held ≥ 2 beats = "answer")**.
  - **Density & rest budget**: at most **4 notes/bar** at ≤ 100 BPM (≤ 6 at 100–128 BPM), median duration ≥ 0.5 beat, at least one sustained note ≥ 1.5 beats every 2 bars, and **25–45% rests** inside every 4-bar phrase. A nonstop 16th-note hook sounds like a cheap ringtone.
  - **Strong beats & restrained leaps**: strong beats (1 and 3) land on chord tones (1/3/5, or 7/9 if voiced in the pad). Passing tones only on weak 8ths, approached and left by step. At most **2 leaps ≥ a 4th per 4 bars**, each resolving by step in the opposite direction; total phrase span ≤ a 10th.
  - **Register separation**: lead lowest note ≥ pad top note + 3 semitones; arp sits ≥ 1 octave away from the lead OR plays only in the lead's rests. In breakdowns, drop the lead out or move it down an octave at half density.
  - **Velocity & articulation**: contour velocity `v = 0.65 + 0.25*(pitch-lo)/(hi-lo)` (+0.05 downbeats, `0.55–0.6` passing tones). Lead duration `0.9–1.0 × IOI` (legato); staccato only on accents.
  - **Mandatory expression pass on leads**: every lead note ≥ 1 beat gets delayed vibrato `--pitch-expression '0.12*smoothstep(0.2,0.5,t)*sin(2*pi*5.3*t)'`; leaps ≥ 3rd get portamento `D*(1-smoothstep(0,0.08,t))` (where `D = prev - cur` semitones) or instrument `pitch.glide: 0.055`; phrase-start notes can use subtle scoop `-0.5*exp(-30*t)`.
- **Sound design & oscillation math (anti-toy timbre)**:
  - **Effective-cutoff law**: `fc(t) = cutoff * 2^((env_amount * env(t) + keytrack * (note - 60) + 24 * lfoCut(t)) / 12)`.
    - **TRAP**: NEVER set `filter.env_amount != 0` while leaving `filter.env` at default `{a:0, d:0, s:1, r:0}` — that adds a constant +24 st and blows the filter wide open to 20 kHz (8-bit buzzer!). Always set `filter.env` explicitly (`a:0.05, d:1.0, s:0.45, r:0.6, curve:"exp"`).
    - **Sustain cutoff gate**: leads sustain at `fc <= 6 * f0(median note)` and `<= 4.5 kHz`; pads sustain `<= 3 kHz`; basses sustain `3–5 * f0` (`200–350 Hz`).
  - **Start from weighty essences, never chiptune defaults**: use `cinematic-lead` (3-voice saw + ladder drive 0.4 + controlled `filter.env`), `bowed-solo-lead` (`essence-lab` mode 16 ADAA), `weighty-bass` (mono saw+sub + ladder drive 0.45), `supersaw-pad`, `reese-bass`, or custom math WAM plugins (`dune-calc`, `essence-lab`, `aus plugin new`). Reserve `analog-unison-saw` (7 wide voices) for pads, never for a focused lead; never use `square-lead` or `pulse-lead` for a serious/cinematic lead.
  - **Lane glue & timbre gate**: put `--drive tanh:0.25:6000 --chorus 0.6:4:0.25` on melodic leads and `--drive tanh:0.3:2500` on bass for analog glue. Verify lead timbre via `aus listen` (`centroid <= ~2.5 kHz`, `rolloff85 <= ~5 kHz` for warm/weighty leads). **Never try to fix a harsh/thin timbre by flip-flopping lane gain** — fix the oscillator, unison count (3 voices, not 7), filter cutoff, `filter.env`, and drive instead.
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
