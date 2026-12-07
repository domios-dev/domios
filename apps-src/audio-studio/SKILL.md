# Audio Studio

## What it is for

Audio Studio is an agent-first Domios Workspace App for importing and slicing audio samples, analysing sounds, building data-driven synthesizer instruments, composing patterns and arrangements, and rendering deterministic WAV mixes and stems. Agents perform all editing through the `aus` CLI and line-oriented text forms, while the owner listens, selects regions, exports, and asks questions about selected arranger regions.

## When to use it

- compose or arrange music tracks and patterns
- import, trim, loop, or auto-slice audio samples
- design synthesizer instruments and patches
- analyze sound pitch, partials, or spectrograms
- fit a synthesizer instrument from an audio sample
- render deterministic WAV mixes and stems
- review audio projects and respond to owner questions
- export audio mixes linked to video projects
- open an audio studio project in the workspace UI

## Quick start

Launch Audio Studio in Team scope so your Orchestrator tab is the controller receiving owner questions:

```bash
domios app launch audio-studio --scope team
```

If `aus` is not yet on `PATH` in a fresh tab, find the app directory (`source.path`) from `domios app list --json` and invoke `node <app-dir>/bin/aus.mjs` directly (or define a shell function/link):

```bash
# Direct fallback from any tab (replace <app-dir> with source.path from `domios app list --json`)
node "<app-dir>/bin/aus.mjs" doctor

# Optional bash/zsh session shim
aus() { node "<app-dir>/bin/aus.mjs" "$@"; }

# Optional PowerShell session shim
function aus { node "<app-dir>/bin/aus.mjs" @args }
```

> **PowerShell note:** `@` is the PowerShell splatting operator. Bar positions accept bare `1:1` / `5:1` everywhere (`--at 1:1`, `--start 1:1 --end 5:1`, and `@aus-arr 1` text), so either omit `@` or quote `'@1:1'` in PowerShell.

First three commands (auto-discovers the running app via `AUS_URL`, `DOMIOS_APP_URL`/`DOMIOS_APP_PORT`, or `domios app list --json` — never pass URLs or ports):

```bash
aus doctor
aus project new demo --title "Demo track"
aus project use demo
```

## CLI reference

Run `aus --help` for all commands, or `aus <noun> --help` / `aus <noun> <verb> --help` for flags and examples. Every command supports `--json` and `--project <slug>`; mutating commands support `--expect-rev <N>`, `--dry-run`, and `--note "<summary>"` (one plain sentence shown in the owner's Changes list, e.g. `aus arrange apply arr.txt --note "Dropped Drums by 3 dB in the chorus"`).

### Before you compose: read the knowledge base

Before composing, read [the great-track playbook](library/knowledge/great-track-playbook.md) and the small index [capabilities](library/knowledge/capabilities.md). Open only the relevant capability documents named in the index. Search the bundled notes for the musical question and read the relevant research before arranging, sound design or mixing:

```bash
aus essence search "deep braam"
aus essence show knowledge:braam
aus essence show knowledge:great-track-playbook
```

Notes cover synthesis, cognition, dynamics, arrangement and pitch formulas. They are references rather than runnable patches; use the existing instrument commands for a render until a working essence recipe is available. Owner feedback history concerns specific tracks and is not a general rulebook.

### Synth essences: find, audition, apply, vary

Search by words and optional repeated exact tags, inspect a recipe, then audition a short WAV before applying it to a scratch project:

```bash
aus essence search "dark bass" --tag bass
aus essence show reese-bass
aus essence audition reese-bass --note D2 --dur 1 --out reese-probe.wav
aus essence apply reese-bass --new-lane "Bass"
aus essence vary reese-bass --seed 7
```

Audition reports listen loudness, peak, clipping and detected pitch. Vary returns deterministic parameter overrides within the recipe ranges; native variations use the instrument mutation engine. Apply creates an instrument and attaches it to the named or existing lane in one project operation. `essence apply` is supported in `aus batch`; a bundled WAM must first be installed (for example by auditioning it) before batch or dry-run application. Calculator layers use their note-mapped default; the rise begins later in its cycle, so its default probe is four seconds.

For genre-general composition experiments, open `aus essence show knowledge:composition-functions`, then audition an entry such as `aus essence audition composition-voice-leading`. Use `aus essence apply composition-voice-leading --new-lane "Voices" --with-score --at 1:1` to add its notes and curves atomically; the project tempo determines playback speed. Without `--with-score`, apply adds only the instrument and lane.

Sampler essences use external, licensed workspace assets. Check `NOTICE.md` for credits and run `python scripts/fetch-genre-assets.py <workspace>` once (the bounded manifest is under 10 MB). `aus doctor --json` reports the workspace path. Apply the essence to import its verified WAV into the project automatically; slice kits create their sampler map in the project. Batch and dry-run application require the sample to have been imported first. Effect essences apply their lane sends and shared bus settings to an existing lane with `aus essence apply <id> --lane <id>`. Inspect the bus before applying because it is shared by all sending lanes. The fetch script requires Python and FFmpeg; use `--ffmpeg <path>` if needed.

### Fast editing

For more than three edits, prefer `aus batch edits.txt`: it runs the script in one process and applies all commands in one revision. Put one command per line, optionally starting with `aus`; blank lines and `#` comments are ignored. Quote arguments containing spaces. `$last` refers to the ID created by the most recent `pattern new`, `instrument new`, `lane add`, `clip add`, or `section add` line. Use `aus batch edits.txt --dry-run` to validate without saving, or `aus batch -` to read standard input. On an error the CLI reports the line and applies nothing.

```text
pattern new --name "Bass riff" --len 1bar
note add $last "C2@1:1/1b" "G2@1:3/1b"
lane add Bass --kind instrument
lane set $last --gain -3
```

Batch supports `pattern new/lyrics`, `instrument new/apply`, `note add/replace/clear`, `lane add/set`, `clip add/set/rm`, `auto set`, `mix master/bus`, and `section add/set/rm`. Use a file path for `instrument apply` inside a batch; stdin is reserved for the batch itself. Patch files are validated against the staged state of earlier commands. Put project, revision, dry-run, and note flags on `aus batch` itself.

### Scripting reliably

Pass `--as "Display name"` on agent edits so Changes shows the person responsible. Mutating commands exit non-zero and write one clear failure line to stderr if an edit fails. Transient backend connection failures retry with exponential backoff for up to 10 seconds by default; set `AUS_RETRY_BUDGET_MS` to override that budget.

Use `aus note replace pat1 --from-file notes.txt` to replace a pattern in one revision; `notes.txt` has one note token per line. `aus note clear pat1` clears it in one revision. Remove a lane's clips with `aus clip rm --lane lane1 --all` or `aus clip rm --lane lane1 --range 1:1..5:1` (the range end is exclusive). The same edits can share one atomic `aus ops apply batch.json` request:

```json
[
  {"op":"note.replace","patternId":"pat1","notes":[{"pitch":60,"startBeat":0,"durBeats":1,"velocity":0.8}]},
  {"op":"clip.rm","laneId":"lane1","all":true},
  {"op":"section.rm","all":true}
]
```

If render or export loudness is below −70 LUFS while the project contains notes or clips, the CLI warns on stderr with the detected silence reason. `aus describe` reports silent renders and clips that reference empty patterns.

| Noun | Verbs | Example |
|---|---|---|
| `status` | *(default)* | `aus status --json` |
| `doctor` | *(default)* | `aus doctor --json` |
| `storage` | *(default)*, `prune` | `aus storage prune --dry-run` |
| `log` | *(default)* | `aus log --limit 10` |
| `undo` | *(default)* | `aus undo` |
| `open` | *(default)* | `aus open --project demo --target smp1` |
| `snapshot` | *(default)* | `aus snapshot --out view.png --width 1440 --height 900` |
| `project` | `ls`, `new`, `use`, `show`, `set`, `rm` | `aus project set --bpm 120 --bars 16` |
| `ops` | `apply` | `aus ops apply batch.json --dry-run` |
| `sample` | `ls`, `add`, `show`, `rm`, `trim`, `loop`, `peaks`, `crop`, `from-render`, `process` | `aus sample process smp1 --reverse --pitch +5` |
| `slice` | `ls`, `auto`, `add`, `set`, `rm`, `export` | `aus slice add smp2 0.5 1.2` / `aus slice rm [smp2] slc1` (`add` takes `<smpId> <startSec> <endSec>`; `rm` takes `<slcId>` or `<smpId> <slcId>`) |
| `library` | `defaults` | `aus library defaults --kit --oneshots` |
| `preset` | `ls`, `show` | `aus preset show sub-bass` |
| `kit` | `new` | `aus kit new --from smp2 --name "Loop kit"` |
| `arrange` | *(default)*, `show`, `apply` | `aus arrange --detail full --bars 1..9` |
| `lane` | `ls`, `add`, `set`, `rm` | `aus lane add "Lead" --kind instrument --inst ins1` |
| `clip` | `ls`, `add`, `set`, `rm` | `aus clip add --lane lane1 --pat pat1 --at 1:1 --len 8bar` |
| `section` | `ls`, `add`, `set`, `rm` | `aus section add "Main" --start 1:1 --end 9:1` |
| `auto` | `ls`, `set`, `clear` | `aus auto set lane2 filter.cutoff 1:1=180Hz 9:1=6000Hz:exp` |
| `ask` | `ls`, `show`, `reply`, `resolve` | `aus ask ls --status open` |
| `engine` | `ls`, `show`, `add` | `aus engine show additive` |
| `instrument` | `ls`, `show`, `new`, `update`, `rm`, `patch`, `apply`, `play`, `mutate`, `breed`, `evolve`, `variants` | `aus instrument patch ins1 --detail summary --doc` |
| `analysis` | `show`, `png`, `fit` | `aus analysis show smp1 --range 0.5..1.5` / `aus analysis fit smp1 --engine auto --name "Matched tone"` |
| `pattern` | `ls`, `new`, `show`, `set`, `lyrics`, `rm` | `aus pattern lyrics pat1 "one two three four"` |
| `note` | `add`, `clear`, `replace`, `set`, `rm` | `aus note add pat1 "A3@1:1/2b v0.9" "C4@1:3/2b v0.85"` |
| `save` | *(default)* | `aus save` |
| `render` | *(default)*, `pin`, `unpin` | `aus render pin 12 --by video-studio` |
| `mix` | `master`, `show` | `aus mix master --limit -1 --target -14` |
| `info` | *(default)* | `aus info --json` |
| `storage` | *(default)*, `prune` | `aus storage` |
| `export` | `wav` | `aus export wav --out ./exports/mix.wav --bars 1..9 --stems` |
| `listen` | *(default)* | `aus listen --bars 1..5 --detail standard` |
| `cue` | *(default)* | `aus cue --bars 5..9 --loop --note "Check chorus transition"` |
| `describe` | *(default)* | `aus describe --detail standard --bars 1..9` |
| `look` | `arrangement`, `pattern`, `curves`, `mix`, `sample` | `aus look curves --bars 1..5 --lanes lane1 --out ./curves.png` |

## Core workflow

End-to-end flow: import a pitched tone and a drum loop, analyse and fit a matching synthesizer instrument, write an 8-bar musical part, slice and loop the drum track, export WAV, and publish a saved contract render.

```bash
# 1. Create and select a project (120 bpm, 4/4, 8 bars = 16.0 s)
aus project new demo --title "Demo track"
aus project use demo
aus project set --bpm 120 --sig 4/4 --bars 8

# 2. Import a pitched sound (smp1) and a 1-bar drum loop (smp2)
aus sample add ./tone.wav --name "Tone"
aus sample add ./drums.wav --name "Drum loop"

# 3. Analyse the tone (deterministic text + spectrogram/waveform PNGs)
aus analysis show smp1
aus analysis png smp1 --kind spectrogram --out spec.png

# 4. Fit a matching synth instrument (verifies fit_error against the live synth)
aus analysis fit smp1 --engine auto --name "Matched lead"
aus instrument patch ins1
aus instrument play ins1 --notes "A3:1 C4:1 E4:2" --out audition.wav

# 5. Write an 8-bar part using the fitted instrument (sharps/flats like Bb3, Eb4 and fractional beats like 1:2.5 are accepted)
aus pattern new --name "Lead 8-bar" --len 8bar --inst ins1
aus note add pat1 \
  "A3@1:1/1.5b v0.90" "Bb3@1:2.5/0.5b v0.80" "C4@1:3/2b v0.85" "E4@2:1/4b v0.85" \
  "D4@3:1/2b v0.85" "C4@3:3/2b v0.80" "A3@4:1/4b v0.85" \
  "A3@5:1/2b v0.90" "E4@5:3/2b v0.88" "G4@6:1/4b v0.85" \
  "E4@7:1/2b v0.85" "C4@7:3/2b v0.80" "A3@8:1/4b v0.90"
aus lane add "Lead" --kind instrument --inst ins1
aus clip add --lane lane1 --pat pat1 --at 1:1 --len 8bar

# 6. Auto-slice the drum loop and loop it across 8 bars on an audio lane
aus slice auto smp2
aus slice ls smp2
aus lane add "Drums" --kind audio
aus clip add --lane lane2 --smp smp2 --at 1:1 --len 8bar --loop
# Place individual slices with either inline --smp smp2:slc1 or separate --smp smp2 --slice slc1:
# aus clip add --lane lane2 --smp smp2:slc1 --at 4:1 --len 0.5b
# aus clip add --lane lane2 --smp smp2 --slice slc1 --at 4:1 --len 0.5b

# 7. Inspect or bulk-edit via two-way text forms
aus arrange --detail full > arr.txt
aus arrange apply arr.txt --dry-run
aus instrument patch ins1 > patch.txt
aus instrument apply patch.txt --dry-run

# 8. Export deterministic WAV (and optional per-lane stems) relative to caller CWD
aus export wav --out ./exports/demo.wav --bars 1..9 --stems

# 9. Save snapshot, render to the shared AV link contract, inspect with agent ears, and cue the owner
aus save
aus render
aus listen --bars 1..9
aus cue --bars 5..9 --loop --note "Listen to the second half"
aus info --json
```

**Raw sampling and the default library.** Every sampling command creates a new sample and records where it came from (`derivedFrom`, shown by `aus sample show`); the source is never changed.
```bash
aus library defaults --kit --oneshots        # generated drum + basic-wave one-shots (tagged default) and a "Basic kit" sampler: C1 kick, C#1 rim, D1 snare, D#1 clap, F#1 closed hat, G1 tom, A#1 open hat
aus preset ls                                # 18 built-in presets (leads, pads, basses, pluck, FM bell/e-piano, organ, drums)
aus instrument new --preset sub-bass --name "Bass"
aus sample crop smp2 --sec 0.5..1.0          # cut a region into a new sample
aus sample from-render --bars 5..9 --stem bass   # bounce a region of the rendered mix or one stem
aus sample process smp3 --reverse --pitch +5 --stretch 1.5 --fade-out 20   # fixed order, deterministic
aus slice export smp2                        # each slice becomes its own sample
aus kit new --from smp2                      # sampler kit with the slices mapped chromatically from C1
```

**Hear the track as text and pictures (do this before and after every edit).** Each output names the revision it describes; `--bars` ranges are end-exclusive (`5..9` = bars 5–8), the same as the sheet prints them. Both `aus describe` and `aus listen` print `# tail=<sec>s (export and render include the release tail)` when rendered audio extends past the last bar.
```bash
aus describe                     # @aus-sheet 1: key, sections, lane roles, bar grid, chords, energy per bar, findings with numbers
aus look arrangement             # labelled PNG of lanes/clips/sections → prints absolute path (add --out <path> to save in CWD)
aus look pattern pat1            # piano-roll PNG with note names
aus look mix --bars 5..9         # spectrogram + waveform of the render with the bar grid
aus listen --bars 5..9           # per-lane loudness, octave bands, clipping, masking
```

### Grow variants

Treat patches like seeds: grow deterministic variants from a starting instrument, let the owner audition variants in the Instrument tab or compare candidates yourself with `aus instrument play` / `aus listen` / `aus analysis show`, breed or evolve further from the best variant, and clean up unused branches:

```bash
# 1. Grow 4 deterministic variants (use --dry-run to preview parameter deltas, --keep to freeze paths)
aus instrument mutate ins1 --variants 4 --amount 0.2 --seed 7

# 2. Check owner likes and lineage tree, or audition/compare variants
aus instrument variants ins1
aus ask ls --status open

# 3. Breed two liked variants (same engine only) or evolve a patch toward a target sample/slice
aus instrument breed ins2 ins4 --variants 4 --mix 0.5 --seed 11
aus instrument evolve ins2 --to smp1:slc1 --budget 200 --population 12 --seed 13 --note A3

# 4. Keep the winners and clean up unused descendants
aus instrument rm --variants-of ins1 --except ins6
```

### Mixing

Every lane has a deterministic float64 channel strip (`hpf → eq → drive → filter → comp → gain/pan`, stems tapped post-lane pre-master with lane automation included) and the project has a master bus (`eq → tape → glue → width → true-peak brickwall limiter`; gain and target gain are applied at their master stages). To reach streaming loudness (**−14 LUFS, true peak ≤ −1 dBFS**) cleanly without hand-riding envelopes:

```bash
# 1. High-pass non-bass lanes so pads/leads leave room in the low end
aus lane set lane2 --hpf 120 --eq 0/-2/+1

# 2. Gentle RMS compression on bass and drums (automatic makeup)
aus lane set lane1 --hpf 35 --comp -24:3
aus lane set lane3 --comp -20:3:10:120

# 3. Set master true-peak brickwall limiter (-1 dBFS) and integrated loudness target (-14 LUFS)
aus mix master --limit -1 --target -14

# 4. Render, inspect channel strips and peak vs prePeak, then check balance with agent ears
aus render
aus mix show
aus info
aus listen --bars 1..9
```

`aus info` and `aus mix show` report `peakDbfs` as the written mix file's peak (after limiting and quantisation) alongside `prePeakDbfs` (pre-limiter float peak), so `aus info`, `aus listen`, and `aus describe` agree on `peak`. Pass `off` to any flag (`--hpf off`, `--drive off`, `--filter off`, `--comp off`, `--limit off`, `--target off`) to bypass it.

### Compose with functions

Use expression automation for a value over a beat range and note pitch expressions for independent voice movement. `aus auto set ... --expression` attaches the expression to the segment ending at the last supplied point; at its end the expression's final value holds. `aus note add ... --pitch-expression` applies a semitone offset to each added note; use separate note commands when chord voices need different targets. `aus note set ... --pitch-expression` changes an existing note, and `--clear-pitch-expression` removes its curve. Both note commands and `auto set` work in `aus batch`.

In lane expressions `t` is project seconds, `beat` and `x` are zero-based project beats, `bar = beat / beatsPerBar` is zero-based fractional bars, and `phase` goes from 0 to 1 over the segment. Thus `sin(2*pi*bar)` makes one cycle per bar in any meter. In note expressions `t`, `beat`, and `bar` start at the note onset and `phase` runs over the note duration. Pitch results are semitone offsets; other parameters use their own units. Arithmetic supports `+ - * / ^`, constant `pi`, and `frac`, `clamp(value, min, max)`, `exp`, `sin`, `cos`, `floor`, `mod`, `min`, `max`, `lerp`, and `smoothstep`. For a repeating phase, write `frac(beat/span)`. Expressions are compiled once into a bounded local arithmetic language with no global access, `eval`, or `Function`; the small parser avoids bundling a general symbolic maths runtime and its broader API in the audio path.

This complete two-bar scratch project renders a gliding braam, a sine-based pitch-drop kick, a rising/falling sweep, and a 3-3-2 motor. IDs below assume a newly created project:

```bash
aus project new functions-demo --title "Functions demo"
aus project use functions-demo
aus project set --bpm 120 --bars 2
aus instrument new --preset analog-unison-saw --name Braam
aus instrument new --preset sub-bass --name Sine

# Each braam voice has its own destination.
aus pattern new --name Braam --len 2bar --inst ins1
aus note add pat1 'D3@1:1/2bar' --pitch-expression '2*smoothstep(0.75,1,phase)'
aus note add pat1 'F3@1:1/2bar' --pitch-expression '-1*smoothstep(0.75,1,phase)'
aus note add pat1 'A3@1:1/2bar' --pitch-expression '2*smoothstep(0.75,1,phase)'
aus lane add Braam --kind instrument --inst ins1
aus clip add --lane lane1 --pat pat1 --at 1:1 --len 2bar

# The note-local exponential starts again on every kick.
aus pattern new --name Kick --len 1bar --inst ins2
aus note add pat2 'D1@1:1/0.5b' 'D1@1:2/0.5b' 'D1@1:3/0.5b' 'D1@1:4/0.5b' --pitch-expression '18*exp(-14*t)'
aus lane add Kick --kind instrument --inst ins2
aus clip add --lane lane2 --pat pat2 --at 1:1 --len 2bar --loop

# Lane pitch rises and falls over two bars.
aus pattern new --name Sweep --len 2bar --inst ins2
aus note add pat3 'D4@1:1/2bar'
aus lane add Sweep --kind instrument --inst ins2
aus clip add --lane lane3 --pat pat3 --at 1:1 --len 2bar
aus auto set lane3 pitch 1:1=0 3:1=0 --expression '12*sin(pi*phase)'

# Three attacks at eighth-note positions 0, 3, 6 form a 3-3-2 motor.
aus pattern new --name Motor --len 1bar --inst ins1
aus note add pat4 'D2@1:1/0.25b' 'D2@1:2.5/0.25b' 'D2@1:4/0.25b'
aus lane add Motor --kind instrument --inst ins1
aus clip add --lane lane4 --pat pat4 --at 1:1 --len 2bar --loop
aus look curves --bars 1..3 --lanes lane1,lane2,lane3,lane4 --out curves.png
aus render
```

For native instruments, the renderer samples the sum of the lane and note offsets at control boundaries. Note expressions on WAM instruments produce a warning and render at fixed pitch. Project rendering currently bypasses the standalone/worklet voice allocator, so its legato and 3 ms voice-steal behavior is not used in project renders.

### Designing instruments: approaches

- **Subtractive patch:** start with a native oscillator, envelope and filter when you want a directly editable voice; use `aus instrument patch ins1`, edit the text, then `aus instrument apply patch.txt`.
- **Layer lanes:** combine independently played voices when transients, body or stereo texture need different envelopes or processing. Keep their parts aligned with clips.
- **Lane chain:** use drive, filter and compression for sound shaping shared by a whole lane, for example `aus lane set lane1 --drive tanh:0.2:5500Hz --filter lp:1800Hz:0.4 --comp -24:3`.
- **Inserts:** use a WAM effect for processing the native or WAM lane signal, e.g. `aus lane set lane1 --insert 1:wam:studio-saturator --insert-param 1.gain=0.5`.
- **Write a WAM:** when an existing engine or effect cannot express the DSP, use `aus plugin new my-synth --kind instrument`, edit its processor, then `aus plugin build my-synth` and `aus plugin probe my-synth`. Working development examples are `%LOCALAPPDATA%/audio-studio/plugins-dev/formant-growl/` and `%LOCALAPPDATA%/audio-studio/plugins-dev/bass-forge/`.
- **Expression curves:** use them for repeatable motion, pitch drops, glides or parameter gestures without building a plugin. Check voice shapes with `aus look curves` and the sound with `aus listen`.

### Grit and movement

Add raw saturation (`tanh`, `hard`, `fold` at 2× oversampling with level compensation, or `crush` bit/rate reduction) and a resonant TPT SVF filter (`lp`, `hp`, `bp`, clamped self-oscillation up to `res=1`) to any lane, then sweep them across bars with `aus auto set` (`filter.cutoff`, `filter.res`, `drive.amount`, `gain`, `pan`, `master.gain`; curves `lin`, `exp`, `step`).

Worked example — an 8-bar filter-house build where a gritty synth opens from 180 Hz to 6 kHz while drive pushes harder into the bar-9 drop:

```bash
# 1. Put warm 2x-oversampled drive (post-drive tone LPF at 5.5 kHz) and a resonant LP filter on lane2
aus lane set lane2 --drive tanh:0.2:5500Hz --filter lp:180Hz:0.65

# 2. Sweep filter cutoff exponentially over bars 1..9 and ramp drive into the drop, then pull back at bar 13
aus auto set lane2 filter.cutoff 1:1=180Hz 9:1=6000Hz:exp 13:1=400Hz:lin
aus auto set lane2 drive.amount 1:1=0.2 9:1=0.85:exp 13:1=0.35:step
aus auto ls

# 3. Render and verify the sweep in text (auto: summaries) and picture (curves drawn over lanes)
aus render
aus describe
aus listen --bars 1..9
aus look arrangement
```

### Songs with words

Use the built-in `voice` formant/talkbox engine (`robot-talkbox`, `vocoder-choir`, or `chant-mono` presets) and attach `lyrics` to a pattern so each note onset sings the next syllable (`-` holds the previous vowel across a note, `_` rests, and simultaneous chord notes share a syllable):

```bash
# 1. Create a talkbox voice instrument and preview a phrase to WAV
aus instrument new --preset robot-talkbox --name "Robot vocal"
aus instrument play ins1 --lyrics "one two three four" --notes "C4:1 D4:1 E4:1 G4:1" --out vox-preview.wav

# 2. Sequence a 2-bar vocal hook with lyrics and place it on a lane
aus pattern new --name "Vocal hook" --len 2bar --inst ins1
aus note add pat1 "C4@1:1/2b v0.90" "D4@1:3/2b v0.90" "E4@2:1/2b v0.90" "G4@2:3/2b v0.90"
aus pattern lyrics pat1 "one two three four"
aus lane add "Robot vocal" --kind instrument --inst ins1
aus clip add --lane lane1 --pat pat1 --at 1:1 --len 2bar

# 3. Render and verify both spectral balance and per-bar lyric placement
aus render
aus describe
aus listen --bars 1..3
```

**Where each command writes files:**
- **Caller CWD (`--out`):** `aus export wav --out <path>` (plus `<dir>/stems/<stem>.wav` with `--stems`), `aus look arrangement --out <path>` (and `look pattern` / `look mix` / `look sample` with `--out`), `aus analysis png <id> --out <path>`, `aus instrument play <id> --out <path>`, and `aus snapshot --out <path>` all resolve `--out` against the caller's current working directory, receive bytes from the backend, write locally, and print absolute paths.
- **App render root (`<renderRoot>/<slug>/`):** `aus look arrangement`, `aus look pattern`, `aus look mix`, and `aus look sample` without `--out` write under `<renderRoot>/<slug>/images/` and print absolute paths; `aus save` / `aus render` write `<renderRoot>/<slug>/<rev>/mix.wav`, `stems/<stem>.wav`, `render.json`, and `latest.json` (run `aus info --json` for `renderRoot`).
- **Project media (`<projectsRoot>/<slug>/media/`):** `aus sample add <file>` reads `<file>` from the caller's CWD and copies it into the project.

**Omission asymmetry (important — read before applying text):**
- **Patch (`aus instrument apply`): lines left out of a submission stay unchanged.** Send only the parameter lines you want to update (or `<path>: default` to reset a field).
- **Arrangement (`aus arrange apply`): elements printed in the window and left out of the submission are deleted.** Elements outside a `# window` are never deleted.

## Data model essentials

- **Document (`aus.project/1`):** Music edits advance the project revision atomically. Questions are stored separately and never advance it. `--dry-run`, no-op applies, `aus save`, and `aus render` do not advance it. `aus analysis show <smpId>` reads or recomputes content-keyed derived analysis in the project cache without changing the music revision.
- **Stable IDs:** Prefixes `smp` (sample), `slc` (slice), `ins` (instrument), `pat` (pattern), `n` (note), `lane`, `clip`, `sec` (section), `ask` (question), legacy `cmt` (migrated question), `ana` (analysis). IDs are never reused and match DOM `data-agent-id` attributes verbatim. New items in text forms use `+`.
- **Units:** Arrangement positions accept 1-based `@<bar>:<beat>` or bare `<bar>:<beat>` (e.g. `1:1`, `5:2.5`; musical time in beats internally) and durations `<n>bar` or `<n>b` (fractional beats like `0.5b` or `1.5b` supported); pitches accept sharps (`C#4`), flats (`Bb3`, `Eb4`), or MIDI (`m61`); velocity is `0.00..1.00`; sample-internal times use seconds (`0.250s`). One tempo and meter apply per project in v1 (`tempo` lines inside arrangement text are refused with `unsupported_in_v1`).
- **Concurrency and permissions:** Writes require `expectedRevision` (or `If-Match`); stale writes return HTTP `409` (`revision_conflict` with `currentRevision`) without modifying state. Owner-surface calls to agent-only ops return HTTP `403` (`owner_read_only`). Every batch is reversible via `aus undo [entryId]` (refuses `409 undo_conflict` if a later revision touched the same IDs).
- **Workspace and render contract:** When `--workspace` and `AUS_WORKSPACE` are unset, the backend uses the existing per-user data directory until migration; new installs under Domios use `DOMIOS_APP_DATA_DIR/migrated-data`. The old directory's `.aus-data-root.json` marker selects migrated data even in an ordinary shell. Discovery cache stays in the old per-OS `audio-studio/discovery` location; its live health response identifies the backend workspace. Render roots remain config data (`aus info --json` prints the Video Studio link). Each saved render writes `<renderRoot>/<project>/<rev>/mix.wav`, stems and metadata; retention keeps latest and pinned revisions.
- **Storage migration:** `aus storage migration-dry-run --destination <DOMIOS_APP_DATA_DIR>` inventories files and prints the plan without writing. Before `aus storage migrate --destination <DOMIOS_APP_DATA_DIR>`, stop every Audio Studio backend and all renders, coordinate the Video Studio library root, and obtain owner GO. The migration checks discovery and the writer fence, verifies every copied file with SHA-256, then publishes a marker. Discovery remains at its old location and the old data is retained. Dead or identity-mismatched writer tokens are removed and logged; an alive but unreachable writer and a held gate fail closed.

## Owner surface

The UI follows the Domios agent-first boundary: agents edit the project document while the owner listens, compares, inspects, and judges. Nothing the owner does to listen ever writes an op, and nothing an agent does ever moves the owner's playhead, scroll, or focus.

- **Direct owner listening & navigation:** Project switcher, zero-lag Web Audio preview transport (`Play`/`Pause`, `Stop`, `Loop`, `bar:beat` + `m:ss.mmm` readout), arranger ruler click-to-seek and drag-to-select, section click-to-seek and double-click-to-loop, piano-roll ruler seek, waveform click-to-audition, slice click-to-audition, `Loop region`, `Ctrl/⌘+wheel` zoom (`Shift+wheel` horizontal scroll), `Add sample`, `Export`, and read-only **Inspector** for the selected clip, notes, lane, instrument, sample, or slice.
- **Monitor solo/mute vs document mute/solo:** The `S` / `M` toggles in arranger lane headers control **monitor** solo and mute only — the transport sums the revision's rendered stems client-side (`GET ./api/projects/:slug/renders/:rev/stems/:stem.wav`) so isolating a track never creates an op, never bumps the revision, and never alters exports or linked renders. **Document** mute and solo (`aus lane set <id> --mute|--solo`) are mix decisions made by agents and rendered read-only in the UI.
- **Panel visibility:** Library, editor, and inspector panels start hidden. Use the header toggles or Alt+1, Alt+2, and Alt+3 respectively; the browser remembers their visibility.
- **A/B comparison & Changes before/after:** The top-bar A/B control (shortcut `B`) switches gaplessly between two rendered revisions at the exact same playhead position. Live SSE edits appear in **Changes** without moving the owner's view: hovering an entry outlines its changed IDs, **Listen before / after** loads the surrounding revisions into A/B.
- **Host Ask:** Press `Ctrl+Shift+A` in Domios to select any area of Audio Studio and ask the bound agent directly in chat (there is no in-app Ask button or Questions list). Stored asks on the server remain inspectable with `aus ask ls`, `aus ask show <id>`, `aus ask reply <id> --text "..."`, and `aus ask resolve <id>`.
- **Agent ears & cues (`aus listen`, `aus cue`):** Run `aus listen [--bars a..b] [--stem <name>] [--rev N] [--detail summary|standard]` to analyse rendered audio and inspect per-lane integrated LUFS/peak, octave-band spectral balance, clipping, and masking hints (dominant bands overlapping within 3 dB) as read-only `@aus-analysis 1` text. Run `aus cue --bars a..b [--loop] [--note "..."]` to post a dismissible suggestion chip via the `cue` open handle — it never auto-plays or moves the owner's playhead until the owner clicks **Play**.
- **Keyboard shortcuts:** Ignored while focus is inside any text field; `Space` play/pause, `Enter` stop/return, `Home`/`End` start/end, `←`/`→` one bar (`Shift`: one beat), `L` loop on/off, `[` / `]` set loop start/end, `S`/`M` monitor solo/mute on focused lane, `B` toggle A/B, `,`/`.` previous/next section, `Esc` clear selection or close sheet.
- **Deep-linking (`open_project`):** Audio Studio declares the `open_project` and `cue` handles (`aus open --project <slug> [--target <id>]`), honours `?project=<slug>&target=<id>` at load, and feature-detects `window.domios.openApp`. When `openApp` is unavailable, linked apps route a request to their controller agent who runs `aus open --project <slug>`.
- **OS file drops & Show in folder:** The owner can drop audio files from the OS onto the app to add samples, and use **Show in folder** (or **Copy path** when remote) on exported WAVs and the latest render; agents still import samples with `aus sample add`.

### Fat analog sounds

For a weighty, focused lead, read `aus essence show knowledge:weighty-leads` and start from `cinematic-lead` (`aus essence apply cinematic-lead --new-lane "Lead"` — 3-voice saw + driven ladder LP + explicit `filter.env` keeping sustain ≤ 4.5 kHz + `pitch.glide: 0.055`) or `bowed-solo-lead` (`essence-lab` mode 16). Reserve `analog-unison-saw` (7 wide voices) for pads/beds and `juno-stab` for chords. Add lane chorus + warm drive for analog glue: `aus lane set lane1 --drive tanh:0.25:6000 --chorus 0.6:4:0.25` (rate Hz, depth ms, mix 0–1).

### Make and use a plugin

`aus plugin search <query>` searches the reviewed registry. `aus plugin add
studio-saturator` installs an effect; `aus plugin info studio-saturator` shows
its parameters. For custom DSP, create a local MIT starter and edit its source:

```text
aus plugin new growl-bass --kind instrument
# Edit <data dir>/plugins-dev/growl-bass/processor.js.
# For a rough growl, change its instrument output expression to:
# this.active ? Math.tanh((Math.sin(this.phase) + 0.4 * Math.sin(this.phase * 2)) * 3) * this.gain : 0
aus plugin build growl-bass
aus plugin probe growl-bass --note C2 --dur 2 --params gain=0.5
aus instrument new --engine wam --plugin growl-bass --name "Growl bass"
# Use the printed instrument ID in your lane and pattern:
aus lane set lane1 --inst ins1
aus plugin add studio-saturator
aus lane set lane1 --insert 1:wam:studio-saturator --insert-param 1.gain=0.5
aus auto set lane1 lane.ins1.gain 1:1=0.3 2:1=0.7
```

Replace `lane1` and `ins1` with IDs from your project. Rebuilding changed
source or metadata creates a new content-derived version; use `id@version` to
select one when several are installed. Plugins and each bundled component must
pass the SPDX allowlist and hash check. Uncurated URLs require `--trust`;
Node's permission model is defense in depth, not a malicious-code sandbox and
does not restrict network on Node 22. Faust compilation is external only.
## Limits and troubleshooting

- WAM lanes use one plugin instrument per lane and require unity clip gain. Move each plugin instrument to a separate lane; use lane gain/automation or a separate lane instead of clip gain.


- `project changed (rev N), re-read with aus status` (exit 1, HTTP `409`) — Re-read the project with `aus status` (or re-print `aus arrange` / `aus instrument patch`) and retry your edit against the new revision.
- `Audio Studio backend is unreachable; start the app or set AUS_URL.` (exit 3) — Run `aus doctor`, launch the app with `domios app launch audio-studio --scope team`, or restart its backend with `domios app reload <APP_ID>`.
- `No project selected; pass --project <slug>, set AUS_PROJECT, or run "aus project use <slug>".` (exit 2) — Set a default context with `aus project use <slug>` or pass `--project <slug>`.
- `audio engine not available in this build` (exit 1, HTTP `503`) — Ensure all domain modules are built (`pnpm build`) and reload the app (`domios app reload <APP_ID>`).
- `Operation "<op>" is not allowed for the owner surface.` (exit 1, HTTP `403`) — Run the edit through an `aus` agent CLI command instead of the owner UI.
- `Export path must resolve inside the workspace directory` (exit 1, HTTP `400`) — Applies only to direct backend `POST /export` calls without `inline: true`; use `aus export wav --out <path>` to write to any path relative to your current directory.
- `budget_exceeded` (exit 2) — Narrow the arrangement query with `--bars`, `--lane`, or `--pattern`, raise `--max-lines`, or omit `--no-degrade`.
- `readonly_form` (exit 1, HTTP `400`) — Analysis text (`@aus-analysis 1`) is read-only; run `aus analysis fit <smpId>` to create an instrument instead.
- `ffmpeg (optional): not found` in `aus doctor` — Native WAV import always works; install `ffmpeg` on `PATH` or set `ffmpegPath` in `aus.config.json` to import MP3, OGG, or FLAC via CLI.
- `Browser for snapshot (optional): not found` in `aus doctor` — Install Chromium, Chrome, or Edge, or set `browserPath` in `aus.config.json`, before running `aus snapshot`.
- **Rebuilding a fork:** after editing a fork, run `pnpm package` then `domios app open --title "Audio Studio" --icon music --description "Agent-first audio studio for sample slicing, modular synthesis, sound analysis, composition, deterministic rendering, and owner review." --dir dist/bundle --entry index.html --backend-cmd node --backend-arg dist/server/index.mjs --backend-mount /api --backend-health /api/health --open-handle open_project --open-handle cue --save --slug <your-slug> --cli aus --cli-help "aus --help" --skill audio-studio --scope team` to hot-upgrade the saved app.

### Gotchas

- **`aus` on `PATH` via the shim:** In a fresh tab where `aus` is not yet on `PATH`, inspect `source.path` via `domios app list --json` and run `node "<app-dir>/bin/aus.mjs"` or define the session shim shown in Quick start.
- **Analysis `--range` vs persistent slices:** `aus analysis show`, `aus analysis png`, and `aus analysis fit` all accept `--range <start>..<end>` (seconds or `ms`, e.g. `--range 0.5..1.5`) to analyse, render PNGs, or fit strictly that window without creating a slice (cached per range). Create slices with `aus slice add <smpId> <startSec> <endSec>` when you also want to sequence or trigger the region in clips or kits; `aus slice rm` accepts either `<slcId>` or `<smpId> <slcId>`.
- **Where files land:** `--out <path>` on `export wav`, `look` (`arrangement`/`pattern`/`mix`/`sample`), `analysis png`, `instrument play`, and `snapshot` writes relative to the caller's CWD and prints absolute paths; `aus look arrangement` (and the other `look` verbs) without `--out` writes under `<renderRoot>/<slug>/images/`; `aus save`/`aus render` write under `<renderRoot>/<slug>/<rev>/`; `aus sample add` copies into `<projectsRoot>/<slug>/media/`.
- **Unknown flags & position flags:** Unknown CLI flags fail fast with exit `2` and a did-you-mean suggestion (never silently ignored). `aus note set` accepts both `--pos <bar:beat>` and `--at <bar:beat>`.
- **Pre-clamp vs quantized peak:** `aus info --json` reports the pre-clamp floating-point render peak (which can exceed `0 dBFS`), whereas `aus listen` and `aus describe` measure the written WAV (`0.0 dBFS` when clipped) and share the same `< 3.0 dB` masking rule.
- **Transient backend busy after `aus save`:** The CLI retries transient connection errors with backoff for up to 10 s before failing with exit `3` and one clear stderr line.

### Space and pump recipe

Set a plate send on the voice, a room send on the drums, and a dotted eighth delay send on the riff. Duck bass from the kick with a 0.7 depth and 120 ms release. Set master width to 1.2, tape to 0.3, and noise to −62 dB.


### Pumping house master

Start with headroom on the mix bus and a kick lane such as `lane1`:

```sh
aus mix master --pump lane1:0.6:2:150 --punch 0.3:0.0 --parallel -20:3:0.25
aus mix master --mb 200/3000 --mb-low -18:3:10:120 --mb-mid -16:2:5:80 --mb-high -20:2:2:60 --clip -1:0.5 --limit -1 --target -14
aus auto set master master.pump.depth 1:1=0.25 9:1=0.65:step 17:1=0.3:step
aus master analyze
```

Use `1/4` instead of `lane1` for tempo-synced pumping. Listen across drops and breakdowns, then adjust the depth, release and band thresholds to the actual mix. Section analysis reports the measured pump and limiter reduction along with loudness, crest and low-end correlation.
