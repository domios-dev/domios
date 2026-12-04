---
name: video-studio
description: Multi-track video editor, HTML overlay & shot-slot studio for Domios workspaces (`vs` CLI).
---

# Video Studio

## 1. What the app is for

Video Studio is a local-first Domios Workspace App for multi-track video editing, HTML/WebGL overlays, shot-slot production tracking, and FFmpeg destination exports. Agents drive all timeline edits deterministically through the zero-dependency `vs` CLI while owners review, comment, adjust declared overlay parameters, and manage shot holds in the live UI.

## 2. When to use it

Use Video Studio whenever a task asks to:

- edit, cut, or assemble video timelines
- composite multi-layer video with transforms, masks, eased keyframes, and data-expanded presets
- add HTML captions, word-highlight subtitles, titles, or lower thirds
- lay out shot slots, generation placeholders, blends, or rough cuts
- export video for Reels, Shorts, YouTube 16:9, Instagram 4:5, Square 1:1, or Threads

## 3. Quick start

### How to run `vs` (never fall back to `curl`)

`vs` is bundled inside the app directory at `<app dir>/bin/vs.mjs` and is **not** always on global `PATH`. Always invoke it with Node instead of curling the backend directly:

```bash
# Find <app dir> (`source.path` on video-studio) if you are outside the app folder:
domios app list --all --json

# Run vs directly via Node (works on Windows, macOS, and Linux):
node "<app dir>/bin/vs.mjs" doctor
node "<app dir>/bin/vs.mjs" projects list
node "<app dir>/bin/vs.mjs" status
```

All `vs ...` examples below mean `node "<app dir>/bin/vs.mjs" ...` (or `vs ...` if your shell has a `vs` shim on `PATH`).

Launch or confirm the app is running inside Domios — `vs` auto-discovers the active backend across tab, team, and general scopes (preferring your own tab-scoped instance via `CODETERM_TAB_ID`, then your team, then general; no manual `DOMIOS_APP_PORT` needed):

```bash
domios app launch video-studio
vs doctor
vs projects list
vs status
```

To create and select a new project in an empty workspace:

```bash
vs projects new promo-cut --title "Promo Cut" --aspect 9:16 --fps 30
vs projects use promo-cut
```

## 4. CLI reference (`vs`)

Run `vs --help` or `vs <command> --help` for full flag details. Global flags (`--project <slug>`, `--json`, `--full`, `--expect-rev <N>`, `--dry-run`, `--actor-kind agent|owner`, `--workspace <dir>`) work across commands.

### Workspace, projects & diagnostics

| Group | Verbs | Example |
|---|---|---|
| Diagnostics | `doctor` | `vs doctor --json` |
| Projects | `projects list\|new\|use\|rm\|rename\|duplicate` | `vs projects new episode-01 --title "Episode 01" --aspect 16:9 --fps 24` |
| Status & tracks | `status`, `tracks ls` | `vs tracks ls --json` |
| Media & library | `media import`, `library ls` | `vs library ls --kind render` |
| Studio format | `format set` | `vs format set --aspect 9:16 --fps 30 --theme dark` |

### Timeline editing, transitions, audio & between-lanes FX

| Group | Verbs | Example |
|---|---|---|
| Timeline (`@tf 1`) | `timeline`, `timeline show\|apply` | `vs timeline --detail overview` |
| Clips | `clips list`, `clip show\|add\|move\|swap\|trim\|split\|rm\|pip\|transform` | `vs clip swap clip_a clip_b --dry-run` |
| Batch ops | `ops apply` | `vs ops apply ops.json --dry-run` |
| Audio & app-link | `audio duck\|link\|relink\|follow` | `vs audio link --app audio-studio --project theme-01 --library audio-lib` |
| Cut transitions | `transition set` | `vs transition set clip_b --type crossfade --duration 0.5 --edge in` |
| Between-lanes FX | `effect add\|ls\|set\|rm` | `vs effect add --kind reveal --upper clip_v2 --lower clip_v1 --direction se --duration 1.2` |
| Blends | `blend set` | `vs blend set clip_v2 --mode screen --lower clip_v1 --duration 0.5` |
| Music lock & finish | `lock-music`, `finish`, `ab` | `vs lock-music --track audio/theme.wav --start-s 0 --drop-frame 89` |

### Layer compositing (transforms, masks, keyframes & presets)

| Group | Verbs | Example |
|---|---|---|
| Layer transform | `clip transform` | `vs clip transform clip_v2 --x 0.5 --y 0.25 --scale 1,0.5 --rot 0 --opacity 1 --blend normal` |
| Layer masks | `mask add\|rm\|ls` | `vs mask add clip_v2 --shape linear_wipe --angle 45 --feather 14 --mode add` |
| Keyframes | `key set\|rm` | `vs key set clip_v2 mask.0.progress 0s=0 @beat4=1 --ease inout` |
| Presets (expanded) | `preset apply` | `vs preset apply reveal-diagonal clip_v2 --angle 45 --feather 14 --beats 3` |

### HTML overlays, captions & 3D/HTML scenes

| Group | Verbs | Example |
|---|---|---|
| Overlays | `overlay starters\|create\|add\|params\|set\|validate` | `vs overlay create cap-main --starter karaoke-word-highlight` |
| Captions | `captions import\|edit\|retime\|add` (alias `caption`) | `vs captions import subtitles.srt --language en` |
| Scenes & camera | `scene register\|params`, `camera export` | `vs scene register --id sc-intro --name "Intro" --entry scenes/intro/index.html --duration 5` |

### Shot slots, generations, gates & references

| Group | Verbs | Example |
|---|---|---|
| Shot slots | `slots import\|queue`, `slot set\|gate\|status\|take add\|take select\|hold\|release` | `vs slot take add S01 --file takes/s01_t1.mp4 --id t1` |
| Generations & queue | `gen add\|update\|done\|fail\|import`, `queue add\|remove\|reorder` | `vs gen add --track trk_video_1 --name "Hero shot" --duration 4` |
| Refs & shot cards | `ref add\|ls`, `shot set` | `vs ref add clip_s01 --role original_reference --path refs/hero.png` |
| Engines & gates | `config get\|set\|test`, `engine ls\|show\|add\|validate`, `recipe ls\|add`, `gate set` | `vs engine ls` |

### Inspection, review, history & exports

| Group | Verbs | Example |
|---|---|---|
| Comments | `comments ls\|add\|reply\|resolve` | `vs comments reply cmt_01 --text "Softened transition" --status replied` |
| Lint & diff | `lint`, `diff` | `vs diff --since 12` |
| Visual proof | `contact-sheet`, `filmstrip`, `snapshot`, `frame` | `vs contact-sheet --per act --out review/sheet.png` |
| Renders & handoff | `rough-cut export`, `render preview\|export`, `export`, `send` | `vs render export --preset reels` |
| History | `undo`, `log` | `vs log --limit 15` |

## 5. Core workflow end to end

A complete edit-to-export loop using `vs`:

```bash
# 1. Verify environment & select project
vs doctor
vs projects new campaign-01 --title "Campaign 01" --aspect 9:16 --fps 24
vs projects use campaign-01

# 2. Import media & lay out shot slots (or regular clips)
vs media import footage/hero.mp4 --kind video
vs slots import edl.json --dry-run
vs slots import edl.json
vs slot take add S01 --file takes/s01_t1.mp4 --id t1
vs slot take select S01 t1

# 3. Add captions & fork an HTML overlay starter
vs captions import dialogue.srt --language en
vs overlay starters
vs overlay create cap-sub --starter clean-bottom-caption
vs overlay add cap-sub --start 0 --duration 12
vs overlay set clip_ov_1 --key fontSize --value 36
vs overlay validate cap-sub

# 4. Add between-lanes FX & lock music
vs effect add --kind blend --upper clip_v2 --lower clip_v1 --mode screen --duration 0.6
vs lock-music --track audio/theme.wav --start-s 0 --drop-frame 48

# 5. Self-check, export rough-cut proxy & destination master
vs lint
vs rough-cut export --out review/rough-cut.mp4
vs render export --preset reels
vs send --file projects/campaign-01/renders/short_9x16_cut.mp4

# 6. Reply to & resolve owner review comments
vs comments ls --status open
vs comments reply cmt_01 --text "Adjusted caption size and re-exported" --status replied
vs comments resolve cmt_01 --text "Verified in reels master"
```

### Chat embeds (`<ds-app>`) — show render progress & visual slices in chat

**Always use the `render-progress` chat embed as THE way to show live render or export progress in chat** instead of text progress tables or polling logs. `vs render preview`, `vs render export`, `vs export`, and `vs rough-cut export` automatically print the ready `<ds-app ... />` tag (and return it in `--json` as `embed`; pass `--no-wait` to start a render and post the live progress card immediately):

```html
<ds-app app="video-studio" view="render-progress" params='{"project":"campaign-01","jobId":"exp_123"}' />
```

All 5 declared Video Studio chat embed views (emit each `<ds-app ... />` on its own top-level line outside code fences, quotes, or bullet lists; inspect schemas anytime with `domios app embeds video-studio`):

| View | Purpose | Standalone tag example |
|---|---|---|
| `render-progress` (live) | Live stage, %, ETA & latest frame (host-throttled) | `<ds-app app="video-studio" view="render-progress" params='{"project":"campaign-01","jobId":"exp_123"}' />` |
| `shots` | Shot strip with posters, status & Approve / Redo / Open | `<ds-app app="video-studio" view="shots" params='{"project":"campaign-01","ids":["S01","S02","S03"]}' />` |
| `timeline-range` | Interactive slice of tracks and clips across `[startSec, endSec]` | `<ds-app app="video-studio" view="timeline-range" params='{"project":"campaign-01","startSec":0,"endSec":18}' />` |
| `take-compare` | Side-by-side candidate takes with direct `Use` action | `<ds-app app="video-studio" view="take-compare" params='{"project":"campaign-01","shotId":"S01","takes":["t1","t2"]}' />` |
| `references` | Keyframes, pinned original refs & guide pass thumbnails | `<ds-app app="video-studio" view="references" params='{"project":"campaign-01","shotId":"S01"}' />` |

### Open handles (`domios app post`)

When pushing live events directly to a running Video Studio instance via `domios app post <APP_ID> --handle <name> '<json>'`:

- **`render_progress`** — updates live export progress in the UI. Required: `projectSlug`, `jobId`, `preset` (`hero_16x9_master`, `short_9x16_cut`, `instagram_4x5_feed`, `square_1x1`, `threads_9x16`, `youtube_16x9_4k`, `preview_540p`), `status` (`queued` | `running` | `done` | `failed` | `canceled`). Optional: `phase`, `frame`, `totalFrames`, `progress` (`0..1`), `progressPct` (`0..100`), `fps`, `etaSec`, `outputPath`, `error`.
  ```bash
  domios app post <APP_ID> --handle render_progress '{"projectSlug":"campaign-01","jobId":"exp_123","preset":"short_9x16_cut","status":"running","phase":"encode","progress":0.42,"progressPct":42,"etaSec":18}'
  ```
- **`open_project`** — focuses Video Studio on a specific project, shot, clip, or playhead time. Fields: `project` (or `projectSlug` / `slug`), optional `shotId`, `clipId`, `timeSec`.
  ```bash
  domios app post <APP_ID> --handle open_project '{"project":"campaign-01","shotId":"S01","timeSec":0}'
  ```

### Seeing the project

Choose the lightest view that answers your question before running heavier captures:

1. **Structure (text/JSON):** Use `vs timeline`, `vs timeline show <id>`, `vs status`, `vs tracks ls`, `vs clips list`, and `vs diff --since <rev>` to read exact IDs, timings, revisions, and changes. For full `@tf 1` grammar and refusal codes, see [docs/TIMELINE-FORMAT.md](docs/TIMELINE-FORMAT.md).
2. **What is on screen (live UI tree):** Run `domios app inspect video-studio` to inspect the live accessibility tree; every interactive element exposes a `data-agent-id` matching the stable IDs used by `vs`.
3. **Pixels (visual inspection):** Run `vs contact-sheet --per act` (480px vertical phone-matching review grid), `vs filmstrip --range 0-6 --every 0.5` (sequential frame strip), `vs frame --t 4.0` (single frame), or `vs snapshot` (full editor UI screenshot).

### Reading and editing the cut

Video Studio supports two-way Timeline Format (`@tf 1`) via `vs timeline`, `vs timeline show <id>`, and `vs timeline apply <file|->` (full spec in [docs/TIMELINE-FORMAT.md](docs/TIMELINE-FORMAT.md)). Use the 6-step TF loop:

1. **Overview:** `vs timeline --detail overview` — scan lanes and merged dense runs within budget.
2. **Window:** `vs timeline --range 0:30..1:00` (or `--around S05 --span 20s` / `--lane V1`) — isolate the target span.
3. **Cut:** `vs timeline --detail cut` (and `vs timeline show <id>` for one element's full block) — inspect gaps, transitions, anchors, and FX.
4. **Dry-run:** `vs timeline apply cut.tf --dry-run` (or stdin `vs timeline apply - --dry-run`) — validate syntax, anchors, and guards with zero writes.
5. **Apply:** `vs timeline apply cut.tf --expect-rev <N>` — commit atomically with zero partial writes on refusal.
6. **Verify:** `vs diff --since <N>` and `vs lint` (plus `vs filmstrip` or `vs contact-sheet` when checking pixels).

Brief `@tf 1` edit examples:

- **Reorder:** Swap clip order on a lane (`V1 video : |[S02 4.0s] [S01 3.5s]|`).
- **Close a gap:** Replace `-0.8-` with direct adjacency (`[S01 4.0s][S02 3.5s]`).
- **Crossfade:** Add a transition token at the cut (`[S01 4.0s] ~xfade .5~ [S02 3.5s]`).
- **Pin to a bar:** Attach a bar anchor to a clip (`[S03 4.0s @bar9]`).
- **Add a reveal:** Add a between-lanes FX line (`FX : reveal(V2>V1 2.0s..3.2s dir=se)`).
- **Layer compositing (`--detail full` / `--fields xf,mask,key` or `--fields compositing`):** Edit explicit `xf.*` (`xf.pos`, `xf.scale`, `xf.rot`, `xf.anchor`, `xf.crop`, `xf.opacity`, `xf.blend`), `mask.<n>.*` (`shape`, `angle`, `progress`, `x`/`y`/`width`/`height`/`rotation`, `center`/`start_angle`, `points`, `feather`, `invert`, `expansion`, `mode`), and `key.<prop>` lines (`key.mask.0.progress: 0.0s=0 @beat4=1 ease=inout` or `ease=bezier(0.2,0,0,1)`). Presets (`vs preset apply` or compositing `FX:` presets) always expand into plain `xf`/`mask`/`key` values on apply; TF never prints a preset name as an opaque value (`# preset: <name>` is emitted only as a read-only provenance comment).

## 6. Data model essentials

- **Stable IDs (`data-agent-id` parity):** Track IDs (`trk_*`), clip IDs (`clip_*`), shot slot IDs (`S01`), overlay clips, effect regions (`fx_*`), and comments (`cmt_*`) are identical across `project.json`, `vs` CLI flags, and DOM `data-agent-id` attributes.
- **Revisions & optimistic concurrency:** Every mutation bumps `metadata.revision`. Pass `--expect-rev <N>` for strict optimistic locking; stale revisions return `409 revision_conflict`. Without `--expect-rev`, `vs` retries once automatically only for provably non-conflicting ops.
- **Dry-run simulation:** Pass `--dry-run` on `vs ops apply`, `vs clip swap`, `vs effect add`, or `vs slots import` to validate all guards and inspect diffs without mutating `project.json` or bumping the revision.
- **Owner cut protection (`409 owner_cut_conflict`):** If the owner edited a cut within the last 10 seconds, agent edits touching that cut are refused so agents never stomp live owner adjustments.
- **Shot slot invariants:** Shot slots enforce locked `1.0x` playback speed (`409 slot_speed_locked`), append-only takes (`409 slot_take_exists`), and explicit `HOLD` gates (`409 slot_on_hold` blocks take selection and standard exports until released).
- **Pinned references & music lock:** Replacing or removing a pinned `original_reference` returns `403 original_reference_pinned`. Audio mismatches or drift against `music.lock` return `409 music_lock_mismatch`.
- **Attribution & Undo:** Every change records `actor.kind` (`owner` vs `agent`), `actor.name`, and `actor.tab` in `changeLog`. `vs undo` reverts the latest entry for the active actor kind without clobbering the other actor's edits.

## 7. Owner surface

The UI keeps heavy timeline restructuring under agent control while giving the owner a crisp, high-signal review and finishing surface:

- **Read-only timeline & inspector:** Owners scrub, play, solo/mute, inspect shot metadata, and compare takes side by side without accidentally breaking timeline sync.
- **Media ingest:** Owners can add footage directly via Library `Add files` or OS drag-and-drop.
- **Cut transitions:** Owners can adjust cut transition type and duration directly at cuts.
- **HTML overlay declared params:** Owners can tune any parameter declared in an overlay's `overlay.json` schema (validated live with undo support).
- **Shot slot Owner Note & HOLD:** Owners can leave an Owner Note on any shot slot or toggle `HOLD` to freeze take selection and pause standard exports.
- **Comments (`region_feedback`):** Pins and time-range comments placed on the canvas or timeline emit `region_feedback` notifications directly to the coordinating agent, who replies and resolves via `vs comments`.

## 8. Limits and troubleshooting

- **Missing FFmpeg or ffprobe:** Local proxies, waveforms, thumbnails, and exports require `ffmpeg` and `ffprobe` on `PATH` (Video Studio never downloads binaries silently); install FFmpeg for your OS (`winget install Gyan.FFmpeg`, `brew install ffmpeg`, or `apt install ffmpeg`) and re-run `vs doctor`.
- **Missing Chromium / browser:** HTML overlay validation, `vs snapshot`, and HTML scene capture reuse an existing system Chrome/Edge/Chromium or Playwright browser (zero silent downloads); install Chromium or set `VIDEO_STUDIO_CHROMIUM_PATH` and re-run `vs doctor`.
- **Offline render node:** Run `vs config test <nodeId>` to check reachability; if a remote node is offline, check the configured endpoint in `vs config get` or switch to another healthy node.
- **`409 revision_conflict` or `owner_cut_conflict`:** Re-read state with `vs status` or `vs diff --since <rev>`, wait 10 seconds if the owner just adjusted that cut, and re-apply against the latest revision.
- **`409 music_lock_mismatch`:** Audio track or duration drifted from `music.lock`; re-lock intentionally with `vs lock-music` or re-export against the locked track before running `vs send`.
- **`409 slot_on_hold`:** A shot slot is held by the owner; resolve the owner's note first and release with `vs slot release <shotId>` before selecting a take or exporting a master (use `vs rough-cut export` for review proxies while slots are held).
- **`409 slot_speed_locked`:** Shot slots stay locked at `1.0x` speed; change clip duration by trimming source frames instead of retiming playback speed.
- **`403 original_reference_pinned`:** Pinned `original_reference` assets are immutable; attach additional references under another role (for example `world` or `keyframe`) instead of replacing the pinned ref.
- **`reveal_local_only`:** Show in folder (`window.domios.revealPath`) is only available locally; over mesh it returns `reveal_local_only` and the UI falls back to Copy path.
