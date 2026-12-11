---
id: composition-functions
title: "Composition principles with functions"
tags: ["composition", "arrangement", "formula", "genre-general"]
---

# Composition principles with functions

These are listening experiments, not genre rules. Each linked essence contains an original short native score and an expression used by the offline renderer. Audition it with `aus essence audition <id>`; transpose with `--note`. To add the score to a project, use `aus essence apply <id> --new-lane "Example" --with-score --at 1:1`. It uses the project tempo; audition uses the recipe tempo. Compare alternatives at matched level. The [feedback history](owner-taste.md) concerns individual tracks, not universal preferences.

In lane expressions, `t` is project seconds, `beat` and its alias `x` are zero-based project beats, and `bar = beat / beatsPerBar` is a zero-based fractional bar position. For example, `sin(2*pi*bar)` completes one cycle per bar in any meter. In note expressions, these positions start at note onset; `phase` runs from 0 to 1 across the note or lane segment. Pitch expressions return semitone offsets.

## Call, response and phrase

A pause and related answering phrase can make musical roles legible; change the response to create an expectation to compare, not an obligatory cadence.

- Formula: `0.3*sin(2*pi*phase)`.
- Playable example: [composition-call-response](../essences/composition-call-response.json); `aus essence audition composition-call-response --out composition-call-response.wav`.
- Genre examples: Jazz: trade a horn phrase and piano answer.; Rock: answer a guitar figure with a vocal.; Film: pass a motif between woodwinds and strings.
- Controls: `knob: native:subtractive.amp.gain`, `knob: native:subtractive.amp.env`, `knob: native:subtractive.osc1.wave`, `knob: lane.pitch`.
- Evidence and limits: [expectation-itpra](research/expectation-itpra.md), [repetition-margulis](research/repetition-margulis.md).

## Macro-dynamics and energy

A shaped level contour can clarify an arc, but perceived energy also depends on rhythm, register, density and timbre; a flat or quiet contour may be the right choice.

- Formula: `-12+9*sin(pi*phase)`.
- Playable example: [composition-energy-arc](../essences/composition-energy-arc.json); `aus essence audition composition-energy-arc --out composition-energy-arc.wav`.
- Genre examples: Orchestral: compare a swell and a restrained phrase.; Electronic: grow and release a pad before a transition.; Song: shape a vocal-support layer beneath a chorus.
- Controls: `knob: native:subtractive.amp.gain`, `knob: native:subtractive.amp.env`, `knob: native:subtractive.osc1.wave`, `knob: lane.gain`.
- Evidence and limits: [broadcast-loudness](research/broadcast-loudness.md), [house-arrangement](research/house-arrangement.md).

## Groove and deliberate timing

A clear pulse leaves room to compare offbeat accents; moderate syncopation was preferred on average in one study, while microtiming depends on musical context.

- Formula: `-5+2*cos(2*pi*beat/2)`.
- Playable example: [composition-groove-timing](../essences/composition-groove-timing.json); `aus essence audition composition-groove-timing --out composition-groove-timing.wav`.
- Genre examples: Hip-hop: compare a late backbeat with a tight one.; Jazz: contrast swing subdivision with deliberate offsets.; Rock: place a syncopated bass accent against a steady pulse.
- Controls: `knob: native:subtractive.amp.gain`, `knob: native:subtractive.amp.env`, `knob: native:subtractive.osc1.wave`, `knob: lane.gain`.
- Evidence and limits: [groove-syncopation-witek](research/groove-syncopation-witek.md), [swing-microtiming](research/swing-microtiming.md).

## Motif repetition and variation

A recognisable return can support anticipation; changing a later note or articulation offers contrast without requiring a fixed repetition count.

- Formula: `0.25*sin(2*pi*beat/2)`.
- Playable example: [composition-motif-variation](../essences/composition-motif-variation.json); `aus essence audition composition-motif-variation --out composition-motif-variation.wav`.
- Genre examples: Pop: repeat a hook and change its ending.; Jazz: answer a head motif with a variation.; Film: transform an orchestral motif across scenes.
- Controls: `knob: native:subtractive.amp.gain`, `knob: native:subtractive.amp.env`, `knob: native:subtractive.osc1.wave`, `knob: lane.pitch`.
- Evidence and limits: [repetition-margulis](research/repetition-margulis.md), [musical-exposure](research/musical-exposure.md).

## Section contrast

Changes in register, density or timbre can make a new section perceptible; compare versions before adding layers because contrast depends on context.

- Formula: `-8+4*smoothstep(0.45,0.55,phase)`.
- Playable example: [composition-section-contrast](../essences/composition-section-contrast.json); `aus essence audition composition-section-contrast --out composition-section-contrast.wav`.
- Genre examples: Rock: contrast a sparse verse and a full chorus.; Ambient: shift register and spectral density.; Film: move from a solo line to an ensemble.
- Controls: `knob: native:subtractive.amp.gain`, `knob: native:subtractive.amp.env`, `knob: native:subtractive.osc1.wave`, `knob: lane.gain`.
- Evidence and limits: [masking-mix](research/masking-mix.md), [house-arrangement](research/house-arrangement.md).

## Tension and release

A return to an established pitch context can feel like an arrival; loudness and texture are separate ways to shape the surrounding energy, not universal measures of tension.

- Formula: `-12+8*smoothstep(0,0.65,phase)-6*smoothstep(0.7,0.9,phase)`.
- Playable example: [composition-tension-release](../essences/composition-tension-release.json); `aus essence audition composition-tension-release --out composition-tension-release.wav`.
- Genre examples: Orchestral film: suspend a string tone before a cadence.; Pop: delay a chorus resolution.; Jazz: compare an altered dominant with a simpler return.
- Controls: `knob: native:subtractive.amp.gain`, `knob: native:subtractive.amp.env`, `knob: native:subtractive.osc1.wave`, `knob: lane.gain`.
- Evidence and limits: [tonal-tension-lerdahl](research/tonal-tension-lerdahl.md), [expectation-cheung](research/expectation-cheung.md).

## Timbre motion over time

Spectral balance and its evolution are among several cues to timbre; a changing filter is one audible example, not a complete timbre model.

- Formula: `500+2000*smoothstep(0,1,phase)`.
- Playable example: [composition-timbre-motion](../essences/composition-timbre-motion.json); `aus essence audition composition-timbre-motion --out composition-timbre-motion.wav`.
- Genre examples: Ambient: slowly open a sustained texture.; Pop: brighten a supporting synth into a hook.; Film: contrast a muted and brighter orchestral-like layer.
- Controls: `knob: native:subtractive.amp.gain`, `knob: native:subtractive.amp.env`, `knob: native:subtractive.osc1.wave`, `knob: lane.filter.cutoff`.
- Evidence and limits: [timbre-space-grey](research/timbre-space-grey.md), [orchestral-articulation](research/orchestral-articulation.md).

## Connected voice leading

Pitch proximity can help listeners follow separate strands; a leap or crossing can be more expressive when a passage calls for it.

- Formula: `2*smoothstep(0.6,1,phase)`, `-1*smoothstep(0.6,1,phase)`.
- Playable example: [composition-voice-leading](../essences/composition-voice-leading.json); `aus essence audition composition-voice-leading --out composition-voice-leading.wav`.
- Genre examples: Orchestral: connect held string parts.; Jazz: compare adjacent keyboard voicings.; Pop: move backing-vocal parts by nearby notes.
- Controls: `knob: native:subtractive.amp.gain`, `knob: native:subtractive.amp.env`, `knob: native:subtractive.osc1.wave`, `knob: lane.pitch`.
- Evidence and limits: [voice-leading-huron](research/voice-leading-huron.md).
