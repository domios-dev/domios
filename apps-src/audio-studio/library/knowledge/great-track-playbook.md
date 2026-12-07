---
id: great-track-playbook
title: "Great-track playbook"
tags: ["composition", "arrangement", "sound design", "mix", "research", "genres"]
---

# Great-track playbook

Start with the brief, the intended listener and the role of the music. These are experiments and craft choices, not universal recipes. Hear comparisons at matched loudness. Numbers below are starting points rather than research-derived optima. The [feedback history](owner-taste.md) records comments on specific past tracks and supplies no general rules.

Open only the relevant digest for detail, for example `aus essence show groove-syncopation-witek`; each linked filename matches its knowledge ID.

## Pulse, movement and timing

- [ ] Establish a pulse when the piece calls for one; compare two 4-bar ideas by tapping and listening for an urge to move. Groove is a listener response, not a particular drum pattern. [Janata](research/groove-janata.md)
- [ ] Compare sparse, moderate and dense offbeat accents while holding sounds and tempo constant. Moderate syncopation worked best on average in one drum-break study, not in every style or listener. [Witek](research/groove-syncopation-witek.md)
- [ ] Contrast tight timing with purposeful offsets while keeping the subdivision; random jitter is not a swing generator. [Swing](research/swing-microtiming.md)

## Expectation, tension and repetition

- [ ] Establish a phrase, then test an expected and an alternative ending. Style and acoustic context both affect expectation. [Cheung](research/expectation-cheung.md), [Huron](research/expectation-itpra.md), [Meyer](research/expectation-meyer.md)
- [ ] For tonal writing, map a passage's stable and less stable points and try a return or delayed return. Compare connected and leaping voices. [Tonal tension](research/tonal-tension-lerdahl.md), [roughness](research/roughness-plomp-levelt.md), [voice leading](research/voice-leading-huron.md)
- [ ] Make a motif recognisable, compare an exact return with a changed ending, and choose by listening. There is no optimum repetition count. [Margulis](research/repetition-margulis.md), [repeated listening](research/musical-exposure.md)
- [ ] Compare an arrival with and without a withheld voice. Contrasts can support anticipation in a song, score or dance track; no technique guarantees chills. [Blood and Zatorre](research/chills-blood-zatorre.md), [Salimpoor](research/anticipation-salimpoor.md), [EDM transitions](research/edm-drop-solberg.md)

## Timbre, arrangement and energy

- [ ] **Weighty leads & oscillation math**: read `aus essence show knowledge:weighty-leads` before designing a main lead or bass — keep lead sustain cutoff `<= 6*f0` and `<= 4.5 kHz` (always set `filter.env` explicitly when `filter.env_amount != 0`), use 3-voice unison + ladder drive (`cinematic-lead`, `bowed-solo-lead`, `weighty-bass`) instead of wide-open 7-voice pads or square waves, leave **25–45% rests** in 8-bar Q/A phrases, and apply delayed vibrato / glide expressions on sustained notes.
- [ ] Choose an onset, sustain and decay for each part. Compare a bell, string and pad at matched pitch and level; spectral distribution and time evolution both affect identity. [Grey](research/timbre-space-grey.md), [articulation](research/orchestral-articulation.md), [ambient texture](research/ambient-space.md)
- [ ] In each section identify the foreground and which parts answer or support it. Try fewer concurrent parts, different registers or a 1–3 dB level change before adding processing. [Masking](research/masking-mix.md), [jazz recording](research/jazz-recording-context.md)
- [ ] Sketch a section-by-section density and energy contour; compare a static eight bars with one layer entering after four. Preserve contrast if the brief calls for a quiet or restrained arc. [House craft](research/house-arrangement.md), [programme dynamics](research/broadcast-loudness.md)
- [ ] Check the actual low-end relationship in context: note timing, duration, level and register before EQ. Add audible harmonics only if the bass needs small-speaker pitch translation. [Kick and bass](research/kick-bass.md), [missing fundamental](research/missing-fundamental.md), [hip-hop breaks](research/hiphop-breaks.md)

## Mix and delivery

- [ ] Compare renders at matched perceived level, including quiet listening and mono compatibility. Evaluate spatial placement and compression in context. [Compression](research/compression-campbell.md), [spatial perception](research/stereo-spatial-perception.md), [equal loudness](research/equal-loudness-iso226.md)
- [ ] Measure the full render, review loud and quiet passages, and check the destination's current loudness and peak requirements. A platform's playback target is not a universal mastering target. [Streaming](research/streaming-normalisation.md), [broadcast](research/broadcast-loudness.md)

## Genre profiles

Open a small profile only when needed: [orchestral-film](genres/orchestral-film.md) (`aus essence show genre-orchestral-film`); [jazz](genres/jazz.md) (`aus essence show genre-jazz`); [rock-metal](genres/rock-metal.md) (`aus essence show genre-rock-metal`); [hip-hop](genres/hip-hop.md) (`aus essence show genre-hip-hop`); [house-techno](genres/house-techno.md) (`aus essence show genre-house-techno`); [ambient](genres/ambient.md) (`aus essence show genre-ambient`); [pop-song](genres/pop-song.md) (`aus essence show genre-pop-song`). See [palette coverage and gaps](genres/palette-gaps.md).
