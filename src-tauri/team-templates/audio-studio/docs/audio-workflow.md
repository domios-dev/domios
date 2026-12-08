# Audio Studio Workflow

Audio Studio is an agent-first Domios Workspace App. Agents edit projects exclusively through the `aus` CLI while the owner listens, compares revisions (A/B), inspects, and exports in the UI. No git repository is needed.

## 1. Launch and CLI Discovery

Launch Audio Studio in Team scope so the Orchestrator is its controller:

```bash
domios app launch audio-studio --scope team
```

If `aus` is not on `PATH` in a shell, read `source.path` for `audio-studio` from `domios app list --json` and invoke `node "<source.path>/bin/aus.mjs"`:

```bash
# Bash shim
aus() { node "<app-dir>/bin/aus.mjs" "$@"; }
# PowerShell shim
function aus { node "<app-dir>/bin/aus.mjs" @args }
```

Always start with:

```bash
aus doctor
aus project new <slug> --title "<Title>"
aus project use <slug>
aus project set --bpm <bpm> --sig 4/4 --bars <total-bars>
```

PowerShell note: `@` is the splatting operator, so pass bare `1:1` / `5:1` (`--at 1:1`, `--start 1:1 --end 5:1`) or quote `'@1:1'`.

## 2. Built-in Knowledge Base & Essences

Always consult the bundled knowledge before composing or designing sounds:

```bash
aus essence show knowledge:great-track-playbook
aus essence show knowledge:capabilities
aus essence show genre-house-techno        # also: genre-orchestral-film, genre-jazz, genre-rock-metal, genre-hip-hop, genre-ambient, genre-pop-song
```

Find, audition, apply, and vary synth essences:

```bash
aus essence search "dark bass" --tag bass
aus essence show reese-bass
aus essence audition reese-bass --note D2 --dur 1 --out reese-probe.wav
aus essence apply reese-bass --new-lane "Bass"
aus essence vary reese-bass --seed 7
```

Default kit, essences, built-in presets & custom math WAM plugins:

```bash
aus library defaults --kit --oneshots      # "Basic kit": C1 kick, C#1 rim, D1 snare, D#1 clap, F#1 closed hat, G1 tom, A#1 open hat
aus essence apply cinematic-lead --new-lane "Lead"   # weighty 3-voice ladder lead (NEVER use analog-unison-saw or square-lead for a serious lead)
aus essence apply weighty-bass --new-lane "Bass"     # mono sub-anchored ladder bass
aus essence apply bowed-solo-lead --new-lane "Solo"  # essence-lab mode 16 ADAA bowed string
aus preset ls                              # built-in synth presets (analog-unison-saw is a PAD, not a lead)
# Custom DSP / math plugins: bundled `dune-calc` (5-layer functions y(t)), `essence-lab` (17 physical/DSP modes), or `aus plugin new`
```

## 3. Atomic Fast Editing (`aus batch`)

Prefer `aus batch edits.txt --as "<Role>" --note "<One-sentence summary>"` for more than three edits so all changes land in one atomic revision. Always pass `--dry-run` first if unsure. `$last` references the ID created by the previous `pattern new`, `instrument new`, `lane add`, `clip add`, or `section add` line.

```text
pattern new --name "Bass riff" --len 2bar --inst ins1
note add $last "D2@1:1/1b v0.9" "D2@1:2.5/0.5b v0.8" "F2@1:3/1b v0.85" "A2@2:1/2b v0.9"
lane add "Bass" --kind instrument --inst ins1
clip add --lane $last --pat pat1 --at 1:1 --len 8bar --loop
```

Key rules:
- Positions are 1-based `<bar>:<beat>` (e.g. `1:1`, `5:2.5`). Ranges like `--bars 5..9` are end-exclusive (bars 5–8).
- Omission asymmetry: `aus instrument apply` leaves omitted fields unchanged; `aus arrange apply` deletes elements printed in the window if omitted.
- Concurrency: pass `--expect-rev <N>` when coordinating edits; `409 revision_conflict` means re-read with `aus status` and retry. Undo with `aus undo`.

## 4. Sampling, Slicing, Expressions & Vocals

- Samples & kits: `aus sample add <file>`, `aus slice auto <smpId>`, `aus kit new --from <smpId>`, `aus sample process <smpId> --reverse --pitch +5 --stretch 1.5`, `aus sample from-render --bars 5..9 --stem bass`.
- Synth evolution: `aus instrument patch <insId>`, `aus instrument mutate <insId> --variants 4 --amount 0.2 --seed 7`, `aus instrument breed`, `aus instrument evolve`, `aus instrument play <insId> --notes "A3:1 C4:1 E4:2" --out audition.wav`.
- Expression curves & automation: `aus auto set lane2 filter.cutoff 1:1=180Hz 9:1=6000Hz:exp`, `aus note add pat1 'D1@1:1/0.5b' --pitch-expression '18*exp(-14*t)'`.
- Vocals: `aus instrument new --preset robot-talkbox --name "Vocal"` + `aus pattern lyrics pat1 "one two three four"`.

## 5. Agent Ears, Eyes, Rendering & Owner Handoff

Verify before and after every major edit (NEVER run `aus save; Start-Sleep` to wait for background renders — `aus render` is synchronous; NEVER export WAV stems + `ffmpeg astats` to inspect levels — use `aus listen --bars <a>..<b> --detail standard` which reports per-lane levels directly; bundle mix edits into 2–3 `aus batch` passes max):

```bash
aus render
aus describe --detail standard --bars 1..33
aus listen --bars 1..33 --detail standard
aus look arrangement
aus look mix --bars 1..33
aus info --json
```

Owner handoff (never move the owner's playhead):
- Answer owner questions with `aus ask ls --status open`, `aus ask reply <id> --text "..."`, `aus ask resolve <id>`.
- Post non-intrusive listening suggestions: `aus cue --bars 9..17 --loop --note "Listen to the chorus drop"`.
- Open the finished project in Audio Studio: `aus open --project <slug>`.
- Export WAV + stems when requested: `aus export wav --out ./exports/mix.wav --bars 1..33 --stems`.
- Pin a render for Video Studio when collaborating on video: `aus render pin <rev> --by video-studio`.
