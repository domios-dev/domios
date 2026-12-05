# Timeline Format (TF) — Version 1 Specification (`@tf 1`)

**Status:** Approved Specification (GO with mandatory `owner.note` read-only amendment & Approved Compositing Extension)  
**Scope:** Two-way Visual Format Language (VFL) for reading, inspecting, diffing, and editing Video Studio timelines deterministically via `vs timeline`, `vs timeline show`, and `vs timeline apply`.  
**Generalization Rule:** TF v1 contains zero hardcoded studio, machine, GPU, model, or personal agent names. Gate names, lane labels, destination names, engine IDs, and ref roles come strictly from project and adapter configuration.

---

## 1. Core Principles

1. **Two-way VFL parity:** The same compact text printed by `vs timeline` can be edited and applied via `vs timeline apply <file|->`.
2. **Guaranteed no-op round trip:** Applying an unchanged `vs timeline` output produces **0 ops** and leaves `revision` untouched.
3. **Never silently truncates:** Output respects `--max-lines` (default `60`) and `--max-chars` (default `8000`) by degrading detail automatically (`full` → `cut` → `overview` → dense-run merging → windowed pagination) and stating the exact degradation in the header.
4. **Atomic, zero-partial-write apply:** Any syntax error, unknown ID, speed-lock violation, overlap, anchor conflict, or window-boundary escape aborts the entire apply with exact `(line, column, elementId, rule)` diagnostics and mutates nothing.
5. **Extensible without grammar changes:** Per-element metadata uses indented namespaced `key: value` lines (e.g. `music.chord: Am`, `music.bar: 9`, `ref.start: refs/f000.png`), allowing future audio/music/color/compositing layers to attach fields without bumping `@tf 1`.
6. **UI parity (`data-agent-id`):** Every element's stable ID in TF matches both `vs` CLI arguments and the DOM `data-agent-id` attribute exposed to `domios app inspect`.

---

## 2. Complete EBNF Grammar (`@tf 1`)

```ebnf
document        = version_header , NL , project_header , NL ,
                  { comment_line , NL } ,
                  { lane_block | fx_line | dest_line | comment_line | blank_line } ;

version_header  = "@tf" , WS , "1" ;

project_header  = "@project" , WS , slug , WS , "rev" , WS , int ,
                  WS , "fps" , WS , number ,
                  WS , "aspect" , WS , aspect ,
                  [ WS , "music" , WS , music_state , [ WS , "drop=" , anchor_ref ] ] ,
                  [ WS , "duration" , WS , duration ] ;

music_state     = "locked" | "changed" | "unlocked" ;

comment_line    = "#" , { NON_NL } ;
blank_line      = { WS } , NL ;

lane_block      = lane_header , NL , { meta_block } ;

lane_header     = lane_id , WS , lane_kind , { WS } , ":" , { WS } ,
                  "|" , lane_body , "|" , [ WS , lane_flags ] ;

lane_id         = IDENT ;                       (* e.g. V1, V2, V1.clay, V1.depth, OV1, A1, C1 *)
lane_kind       = "video" | "scenes" | "audio" | "overlay" | "captions"
                | "guide" | "depth" ;
lane_flags      = "[" , lane_flag , { "," , lane_flag } , "]" ;
lane_flag       = "muted" | "hidden" | "locked" | "curves" ;

lane_body       = [ leading_gap ] ,
                  [ lane_item , { separator , lane_item } ] ,
                  [ trailing_gap ] ;

leading_gap     = gap ;
trailing_gap    = gap ;

separator       = gap | transition | adjacency ;
gap             = { WS } , "-" , duration , "-" , { WS } ;
transition      = { WS } , "~" , trans_type , WS , duration , [ WS , trans_dir ] , "~" , { WS } ;
adjacency       = { WS } ;                      (* "][" with optional whitespace = 0.0s gap *)

trans_type      = "fade" | "xfade" | "wipe" | "slide" ;
trans_dir       = "left" | "right" | "up" | "down" ;

lane_item       = element_box | merged_run ;

element_box     = "[" , elem_id ,
                  [ WS , elem_tag ] ,
                  WS , duration ,
                  { WS , item_modifier } ,
                  "]" ;

elem_id         = IDENT ;                       (* stable clip/slot/box/overlay/caption id *)
elem_tag        = IDENT ;                       (* e.g. clay, take2, planned, hold, gen42%, overlay *)

item_modifier   = anchor | constraint | duck_spec | speed_badge | status_token ;

anchor          = "@" , anchor_ref ;
anchor_ref      = "bar" , int | "drop" | time_val ;

constraint      = "(" , constraint_expr , { "," , constraint_expr } , ")" ;
constraint_expr = ( ">=" | "<=" | "=" ) , ( duration | elem_id ) ;

duck_spec       = "duck" , WS , signed_db , "<" , lane_id ;
signed_db       = [ "-" ] , number , "dB" ;

speed_badge     = "1.0x!" | ( number , "x" ) ;  (* "1.0x!" denotes speed-locked shot slot *)
status_token    = "!" , IDENT ;                 (* read-only indicator e.g. !hold, !failed *)

merged_run      = "[" , int , WS , "clips" , WS , time_val , ".." , time_val ,
                  WS , "avg" , WS , duration , [ WS , "id=" , IDENT ] , "]" ;

fx_line         = "FX" , { WS } , ":" , { WS } ,
                  fx_kind , "(" , lane_or_clip , ">" , lane_or_clip ,
                  WS , time_val , ".." , time_val ,
                  [ WS , fx_params_inline ] , ")" ,
                  [ WS , "#" , IDENT ] , NL ,
                  { meta_line } ;

fx_kind         = "blend" | "reveal" | "pip" ;
lane_or_clip    = IDENT ;
fx_params_inline= param_pair , { WS , param_pair } ;
param_pair      = IDENT , "=" , ( STRING | number | duration | IDENT ) ;

dest_line       = "@dest" , WS , IDENT , WS , aspect , WS , int , "x" , int ,
                  WS , number , "fps" , WS , signed_lufs ,
                  [ WS , "framing=" , IDENT ] , NL ;

meta_block      = "  " , elem_id , ":" , NL , { meta_line } ;
meta_line       = "    " , namespaced_key , ":" , WS , meta_value , NL ;
namespaced_key  = IDENT , { "." , IDENT } ;     (* e.g. slot.src, gate.guide, ref.start, music.chord *)
meta_value      = { NON_NL } ;

duration        = number , [ "s" | "f" ] ;      (* e.g. 4.0s, .5, 96f *)
time_val        = ( int , ":" , int , [ "." , int ] ) | ( number , "s" ) ;
aspect          = int , ":" , int ;
slug            = [a-z0-9][a-z0-9_-]* ;
IDENT           = [A-Za-z0-9_./-]+ ;
```

> **Comments & Read-Only Lines:** Any line starting with `#` (window header, degradation notice, comment pins `▲`, marker ruler, legend, lint issue list) is strictly informational and ignored cleanly by `parseTimelineFormat`.

---

## 3. Complete Studio Element Catalogue (All 18 Elements)

Every domain object in Video Studio maps 1:1 to a TF representation, a stable ID (`data-agent-id` in DOM), explicit writability rules, and exact refusal codes.

| # | Studio Element | Stable ID (`data-agent-id`) | `overview` Print | `cut` Print (Default) | `full` Print (Indented Meta) | Writable via `apply`? | Applicable Refusal Codes |
|---|---|---|---|---|---|---|---|
| 1 | **Project header & revision** | `project.slug` | `@tf 1` + `@project <slug> rev <N> fps <F> aspect <A> music <state>` | Same + `drop=barN duration <T>` | Same + `# project.title`, `# project.rev` | `fps`, `aspect` only (`rev`, `slug` read-only) | `revision_conflict`, `invalid_fps`, `invalid_aspect`, `readonly_field` |
| 2 | **Lanes** (`video`, `scenes`, `audio`, `overlay`, `captions`, linked `guide`/`depth` sub-lanes) | `track.id` (short alias `V1`, `V2`, `V1.clay`, `V1.depth`, `OV1`, `A1`, `C1`) | `V1 video : \|[id dur]...\|` (dense runs merged) | `V1 video : \|[id tag dur] ~xfade .5~ ...\|` | Same + `# lane.<id>.name`, lane flags `[muted,locked,curves]` | Lane clip order & `[muted,hidden,locked]` flags | `unknown_lane`, `lane_locked`, `lane_kind_mismatch` |
| 3 | **Clips** (video, image, audio, 3D/HTML scene, **linked audio `app-link`**) | `clip.id` (e.g. `clip_s01`, `theme`) | `[clip_s01 6.0s]`, `[theme 13.4s]` | `[clip_s01 scene 6.0s @0.0s]` or linked `[theme ⇄audio:theme@r7 13.4s]` | `src: 0.0s..6.0s`, `media: <relPath>`, `status: done`, `source: http/NodeA`, `xf.*` (`xf.pos`, `xf.scale`, `xf.rot`, `xf.anchor`, `xf.crop`, `xf.opacity`, `xf.blend`), `mask.<n>.*`, `key.<prop>`; for linked audio: `link.app`, `link.project`, `link.target` (`mix`\|`stem:<name>`), `link.rev`, `link.follow` (`latest`\|`pinned`), `link.latest_rev` | Position (order/gap/anchor), duration/trim (`src`), lane (same kind), `xf.*`, `mask.<n>.*`, `key.<prop>`, `link.follow` (`latest`\|`pinned`), `link.target` | `unknown_id`, `overlap`, `anchor_conflict`, `constraint_violation`, `owner_cut_conflict`, `window_boundary_conflict`, `music_lock_mismatch`, `invalid_transform`, `invalid_mask_shape`, `invalid_easing` |
| 4 | **Shot slots & takes** | `slot.shotId` (alias `clip.id`); takes `take.id` (`t1`, `t2`) | `[S01 4.0s]` | `[S01 clay 4.0s 1.0x!]` or `[S01 t2 4.0s]` or `[S01 !hold 4.0s]` | `slot.src: 0..96`, `slot.grid: 97f`, `slot.status: take_qa`, `take.selected: t2`, `take.count: 3`, `take.list: t1,t2,t3`, `slot.prompt: ...`, `slot.dialogue: ...`, `slot.hold_frames: 0`, `beat.bar: 9`, `owner.note: ...` *(read-only for agents)* | Order/position, `slot.src` (adjusts length at locked `1.0x`), `take.selected`, `slot.status`, `slot.prompt`, `slot.dialogue`, `slot.hold_frames`, `beat.bar`; **`owner.note` is strictly read-only for agents** (owner-only via `actor.kind === 'owner'`, UI, or Comment flow) | `slot_speed_locked`, `slot_on_hold`, `unknown_take`, `original_reference_hash_mismatch`, `owner_cut_conflict`, `window_boundary_conflict`, `readonly_field` (`403 owner_field`) |
| 5 | **Generation boxes & queue** | `clip.id` (box); `gen.id` | `[gen_01 4.0s]` | `[gen_01 gen42% 4.0s]` / `[gen_01 queued#1 4.0s]` / `[gen_01 !wait 4.0s]` / `[gen_01 !fail 4.0s]` | `gen.status`, `gen.engine`, `gen.recipe`, `gen.node`, `gen.gpu`, `gen.progress`, `gen.eta`, `gen.queue_pos`, `gen.source`, `gen.param.<k>` | **Read-only in TF** (boxes are non-movable; agents drive via `vs gen` / `vs queue`) | `generation_box_locked`, `stale_version`, `readonly_field` |
| 6 | **Gaps** | Positional between elements | `-2.0-` or omitted inside merged run | `-0.4-` (explicit gap) or `][` (0.0s adjacency) | Same | **Yes** — changing/removing `-0.4-` moves subsequent elements on the lane | `overlap`, `anchor_conflict`, `owner_cut_conflict`, `window_boundary_conflict` |
| 7 | **Transitions at cuts** | `cut:<leftId>:<rightId>` | Omitted | `~xfade .5~`, `~fade .4~`, `~wipe .6 left~`, `~slide .5 up~` | `transition.type`, `transition.duration`, `transition.direction` | **Yes** — adding, editing, or removing `~...~` emits `set_transition` | `invalid_transition`, `transition_exceeds_clip`, `owner_cut_conflict` |
| 8 | **FX regions / compositing presets** (`blend`, `reveal`, `pip`, `reveal-diagonal`, `split-2up`, `split-3up`) | `region.id` (e.g. `fx_rev_01`) | `FX : reveal(V2>V1 2.0s..3.2s)` | `FX : reveal(V2>V1 2.0s..3.2s dir=se) #fx_rev_01` | `fx.kind`, `fx.upper`, `fx.lower`, `fx.range`, `fx.param.<k>`. **Mandatory preset rule:** presets expand into plain `xf.*`, `mask.<n>.*`, and `key.<prop>` values on apply; TF **never** prints a preset name as an opaque key/value and emits `# preset: <name>` strictly as a read-only provenance comment | **Yes** — adding/editing `FX:` or direct `xf.*`/`mask.<n>.*`/`key.<prop>` lines emits typed ops (presets expand to plain `xf`/`mask`/`key` ops) | `unknown_id`, `invalid_fx_kind`, `fx_range_invalid`, `invalid_param_value`, `owner_cut_conflict` |
| 9 | **HTML overlays & declared params** | `clip.id` (overlay clip) | `[ov_cap1 12.0s]` | `[ov_cap1 karaoke 12.0s]` | `overlay.id`, `overlay.kind`, `overlay.dir`, `overlay.param.<key>: <val>` (one line per declared param) | Position/duration, `overlay.param.<key>` (strictly validated against `overlay.json` schema!) | `unknown_param`, `invalid_param_value`, `font_not_allowed`, `safe_area_violation`, `readonly_field` |
| 10 | **Captions** (SRT/VTT cue data) | `cue.id` (e.g. `cue_01`) | Omitted unless `--lane C1` | `C1 captions : \|[cue_01 2.4s] -0.2- [cue_02 3.1s]\|` | `caption.text: "..."`, `caption.words: 0.0:Hello,0.4:world` | Timing (`start`/`end`), `caption.text` | `overlap`, `caption_empty`, `window_boundary_conflict` |
| 11 | **Keyframes / curves** (transform, mask, opacity, volume/ducking) | `kf:<clipId>:<prop>:<t>` | Omitted | Inline `duck -12dB<V1` on audio clips; lane flag `[curves]` | `key.<prop>: 0.0s=0 1.2s=1 ease=inout` (supports `linear`, `ease`, `in`, `out`, `inout`, `bezier(x1,y1,x2,y2)` and beat/bar times `@bar5`); `audio.duck: -12dB<V1 (200ms/500ms)` | **Yes** — any animatable `xf.*`, `mask.<n>.*`, `opacity`, or `volume` property (`key.<prop>`) and `duck -12dB<Lane>` | `invalid_keyframe`, `unknown_key_prop`, `invalid_easing`, `unknown_lane` |
| 12 | **Markers** (bars, beats, drop, playhead) | `marker:barN`, `marker:drop`, `marker:playhead` | Header `drop=bar9` | `@bar9`, `@drop` anchors + `# markers: playhead=0:08.00 drop=bar9(f89)` | `music.bar: 9`, `music.beat: 36`, `music.bpm: 120`, `music.chord: Am` | Clip `@barN` / `@drop` anchors & extensible `music.*` meta (`playhead` read-only) | `anchor_conflict`, `music_lock_mismatch`, `unknown_bar` |
| 13 | **Comments** (pins & ranges) | `comment.id` (`cmt_...`) | `# comments: 2 open` | `# ▲ cmt_01 0:08.00 [clip_s02] Working "Soften rim glow"` | `# ▲ cmt_01 0:08.00..0:10.00 rect=(0.3,0.2,0.4,0.5) status=Working ...` | **Strictly read-only in TF** (printed as `#` comments only; agents use `vs comments reply\|resolve`) | `readonly_field` (ignored if left in `#`) |
| 14 | **Music lock** | `music.lock` | Header `music locked` / `changed` / `unlocked` | Header `music locked drop=bar9` | `# music.lock.track`, `# music.lock.start_s`, `# music.lock.drop_frame`, `# music.lock.state` | **Read-only in TF** (agents use `vs lock-music` / `set_drop`) | `music_lock_mismatch`, `readonly_field` |
| 15 | **Gates & verdicts** | `gate:<slotId>:<gateId>` | Omitted | Compact status tag on slot (`guide_ok`, `keys_ok`, `take_qa`) | `gate.<gateId>: pass \| fail \| pending` (e.g. `gate.guide: pass`, `gate.keys: pass`, `gate.camera_lock: pass`) | **Yes** — writable per project-configured `slotGates[]` | `unknown_gate`, `invalid_gate_verdict` |
| 16 | **Refs** (pinned `original_reference`, keys, world, camera) | `ref.id` | Omitted | Omitted (ref count in `#` summary if warning) | `ref.original_reference: refs/hero.png [pinned]`, `ref.kf-f000: refs/k0.png (src=seq/0001.png)`, `ref.camera: cam/path.json (120f)` | Non-pinned `ref.<role>` paths & order; **pinned `original_reference` is immutable** | `original_reference_pinned` (403), `sobel_frame_off_by_one`, `path_outside_workspace`, `ref_limit_exceeded` |
| 17 | **Destinations / formats** | `dest.id` (from Settings → Destinations) | Omitted (active `aspect`/`fps` in header) | Omitted unless `--fields destinations` | `@dest reply_4x5 4:5 1080x1350 30fps -16.0LUFS framing=crop` | **Read-only in TF** (configured in Settings → Destinations / `vs config`) | `destination_template_immutable`, `readonly_field` |
| 18 | **Layer transforms & masks** *(compositing extension — Approved)* | `xf:<clipId>`, `mask:<clipId>:<n>` | Omitted | Optional `[curves]` flag on lane when any clip has keyframes/curves; inline `blend` suffix when non-normal | `xf.pos: 0.5,0.5`, `xf.scale: 1.0,1.0`, `xf.rot: 0deg`, `xf.anchor: 0.5,0.5`, `xf.crop: 0,0,0,0`, `xf.opacity: 1.0`, `xf.blend: normal`; `mask.0.shape: linear_wipe` (`rect`\|`ellipse`\|`polygon`\|`bezier`\|`linear_wipe`\|`radial_wipe`), `mask.0.angle: 45deg`, `mask.0.progress: 0.5`, `mask.0.feather: 12px`, `mask.0.invert: false`, `mask.0.expansion: 0px`, `mask.0.mode: add` (`add`\|`subtract`\|`intersect`), `mask.0.points: ...`; optional `# preset: <name>` **strictly as a read-only provenance comment** (presets expand into plain `xf`/`mask`/`key` values on apply; TF never prints a preset name as an opaque value) | **Yes** — all `xf.*`, `mask.<n>.*`, and `key.xf.*` / `key.mask.<n>.*` lines are writable via `vs timeline apply` (owner surface stays read-only + Comment unless explicitly declared!) | `invalid_transform`, `invalid_mask_shape`, `invalid_mask_mode`, `invalid_keyframe`, `invalid_easing`, `unknown_key_prop`, `owner_cut_conflict` |

---

## 4. Levels of Detail, Focusing & Single-Element Inspection

| Flag / Command | Behavior |
|---|---|
| `vs timeline --detail overview` | Header + lanes with `[id duration]` only; dense short-clip runs auto-merged (`[12 clips 0:41..0:58 avg 1.4s]`); no transitions or meta blocks. |
| `vs timeline --detail cut` *(default)* | Full VFL cut view: `[id tag dur]`, gaps `-d-`, transitions `~t d~`, anchors `@...`, constraints `(...)`, audio `duck`, `FX:` lines, and concise `#` comments/lint footer. |
| `vs timeline --detail full` | Same as `cut` plus indented namespaced `key: value` meta blocks under every lane element. |
| `vs timeline --lane V1` | Renders **`full`** detail on lane `V1` (plus any linked `V1.*` guide/depth sub-lanes) and **`overview`** on all other lanes (ideal for mastering one track without losing context). |
| `vs timeline --fields refs,gates,slot` | In `full` detail (or `--lane`), prints ONLY meta keys matching the requested namespace prefixes (comma-separated). |
| `vs timeline show <id>` | Prints ONE element's complete `full` block (every field, ref, gate, take, recipe, param, and active comment on that clip/slot/box/overlay/FX region). |
| `vs timeline --json` | Returns exact machine-readable JSON mirroring the current window/filter (exact numeric seconds/frames, all IDs, gaps, overlaps, lint issues, and pagination cursors). |

---

## 5. Windowing, Budgets & Dense-Run Merge Rules

### 5.1 Budget Defaults & Degradation Ladder (Never Silently Truncates!)
- **Defaults:** `--max-lines 60`, `--max-chars 8000`.
- When rendered output exceeds either budget, the printer **NEVER slices mid-line or silently drops elements**. Instead it walks a deterministic degradation ladder and declares the step in the header:
  1. `full` → `cut` (`# degraded=full->cut (budget 60 lines)`)
  2. `cut` → `overview` (`# degraded=cut->overview (budget 60 lines)`)
  3. `overview` → `overview` with dense-run merging tightened (`# degraded=overview+merge (budget 60 lines)`)
  4. If still over budget → auto-windows to **Page 1** covering as many complete time-ordered elements as fit within budget, printing `# window 0:00..0:45 of 4:12, 34 of 214 elements  page=1/7  next="vs timeline --page 2"`.

### 5.2 Windowing Flags & Exact-Once Pagination
- `--range 0:30..1:00` (or `30s..60s`): prints elements overlapping `[start, end]`.
- `--around S14 --span 30s` (or `--around 1:15 --span 20s`): centers a `span`-wide window around `<id>` or `<time>`.
- `--page N`: deterministic, non-overlapping pagination ordered by element `(startSec, laneOrder, id)`. Every element in a 200+ element project appears on **exactly one page** across `--page 1..K` (zero skips, zero duplicates).
- **Window Header Format:**
  ```text
  # window 0:30..1:00 of 4:12, 38 of 214 elements  page=2/6  detail=cut  next="vs timeline --page 3"  prev="vs timeline --page 1"
  ```
- Shifting shortcuts: `--next` / `--prev` advance or rewind the window stored in `.vs-context.json` (or relative to `--page`).

### 5.3 Dense-Run Merge Rules
- **Trigger:** In `overview` (or when budget-degraded), any contiguous sequence on one lane of **`>= 4` clips/slots** with **zero gaps > 0.1s**, **no active comments or HOLDs**, and **average duration `<= 2.0s`** collapses into:
  ```text
  [12 clips 0:41..0:58 avg 1.4s id=run_V1_04]
  ```
- **Expansion:** Passing `--expand` (all runs in window) or `--expand run_V1_04` unpacks merged blocks back into individual elements.
- **Writability:** Merged run tokens are **opaque placeholders** on `apply`: leaving a merged token unchanged leaves all its underlying elements untouched; editing inside a merged run is refused (`merged_run_readonly`) until expanded or windowed!

---

## 6. Apply, Diff & Windowed-Apply Semantics

1. **Parse:** Validate `@tf 1`, `@project`, lanes, elements, anchors, constraints, `FX:`, and meta lines. Any syntax error reports exact `(line, column, rule: 'syntax_error')`.
2. **Window Scope:** If the submitted TF includes a `# window a..b` header (or `--range a..b` is passed to `vs timeline apply`), **only elements belonging to that window are diffed**. Every element outside the window stays 100% untouched.
   - Moving an element so its new `[start, end]` crosses outside `[a, b]` is refused with **`window_boundary_conflict`** unless `--allow-outside` is passed.
3. **Solve Constraints:**
   - Sequential gaps (`-0.4-`) and adjacency (`][`) compute relative starts.
   - Anchors (`@bar9`, `@12.5s`, `@drop`) pin absolute start times; conflicting pins or backwards overlap with a previous anchored element refuse with `anchor_conflict` or `overlap`.
   - Length constraints (`(>=2s,<=4s)`, `(=S02)`) verify or solve durations; unsatisfiable constraints refuse with `constraint_violation`.
   - Shot slots have locked `1.0x` speed: changing a slot's bracket duration maps to updating `srcOutFrame = srcInFrame + round(newDur * fps)` (and refuses with `slot_speed_locked` if a non-`1.0x` speed is requested or source bounds are exceeded).
4. **Diff to Typed Ops:** Convert differences into the existing atomic `POST /api/projects/:slug/ops` batch (`move_clip`, `trim_clip`, `set_transition`, `add/update/remove_effect_region`, `set_overlay_param`, `set_duck`, `slot_*`, `set_clip_transform`, `add_clip_mask`, `update_clip_mask`, `remove_clip_mask`, `set_clip_keyframe`, `remove_clip_keyframe`).
   - Reordering two bracketed slots (`[S01 ...] [S02 ...]` → `[S02 ...] [S01 ...]`) emits pure position/order moves — **all refs, keys, takes, prompt, and gate verdicts travel intact with each slot**.
   - **Mandatory Preset Expansion & Provenance Rule:** Presets (`vs preset apply` or compositing preset `FX:` lines) always expand into plain `xf.*`, `mask.<n>.*`, and `key.<prop>` values on apply. TF **never** prints a preset name as an opaque key/value; any preset provenance is emitted strictly as a read-only `# preset: <name>` comment line ignored cleanly by `parseTimelineFormat` alongside the explicit `xf.*`/`mask.<n>.*`/`key.<prop>` lines.
5. **Dry-Run (`--dry-run`):** Runs parse + constraint solve + diff + full server-side validation on a cloned draft, printing the exact op list, before/after TF, and any refusals while leaving `project.json` and `revision` 100% untouched.
6. **Commit (`--expect-rev N`):** Applies atomically at revision `N` (failing with `409 revision_conflict` on drift).

---

## 7. Refusal Catalogue

Every refusal leaves project state and revision untouched and returns `{ line, column, elementId, rule, message }`:

| Code (`rule`) | HTTP | Trigger Condition | Example Diagnostic |
|---|---|---|---|
| `syntax_error` | 400 | Malformed TF syntax, unclosed `[`, invalid duration | `line 4, col 18: syntax_error — Unclosed element bracket near "[S02 take2 6.0s".` |
| `unsupported_tf_version` | 400 | Missing or unsupported `@tf` version header | `line 1, col 1: unsupported_tf_version — Expected "@tf 1".` |
| `revision_conflict` | 409 | `@project rev N` or `--expect-rev` differs from live revision | `line 2, col 25 (project): revision_conflict — Expected rev 346, live project is rev 348.` |
| `unknown_id` | 404 | Element ID in lane or `FX:` does not exist in project | `line 4, col 12 (S99): unknown_id — Element "S99" not found in project.` |
| `unknown_lane` | 404 | Lane ID or `duck <Lane` target does not exist | `line 5, col 31 (V9): unknown_lane — Lane "V9" not found (available: V1, V2, OV1, A1).` |
| `lane_kind_mismatch` | 400 | Moving an audio clip onto a video lane (or vice versa) | `line 4, col 12 (theme): lane_kind_mismatch — Audio clip "theme" cannot move onto video lane V1.` |
| `slot_speed_locked` | 409 | Attempt to retime a shot slot away from `1.0x` | `line 4, col 14 (S02): slot_speed_locked — Shot slot "S02" is speed-locked at 1.0x; adjust slot.src frames instead.` |
| `slot_on_hold` | 409 | Attempt to select a take or finalize a slot currently on HOLD | `line 4, col 12 (S03): slot_on_hold — Shot slot "S03" is on HOLD; release HOLD before selecting a take.` |
| `overlap` | 409 | Two elements on the same lane overlap in time | `line 4, col 38 (S02): overlap — "S02" (3.5s..9.5s) overlaps "S01" (0.0s..4.0s) on V1.` |
| `anchor_conflict` | 409 | Explicit `@anchor` conflicts with preceding clip or gap | `line 4, col 55 (S03): anchor_conflict — "@bar9" (16.0s) precedes end of "S02" (17.2s).` |
| `constraint_violation` | 400 | Element violates `(>=min,<=max)` or `(=other)` bound | `line 4, col 20 (S01): constraint_violation — Duration 5.0s violates constraint (<=4s).` |
| `window_boundary_conflict` | 409 | Windowed apply moves an element outside `# window a..b` without `--allow-outside` | `line 4, col 60 (S18): window_boundary_conflict — "S18" crosses window end 1:00; re-run with --allow-outside or widen window.` |
| `merged_run_readonly` | 400 | Attempt to edit a merged `[N clips ...]` placeholder directly | `line 4, col 12 (run_V1_04): merged_run_readonly — Expand run_V1_04 before editing its clips.` |
| `owner_cut_conflict` | 409 | Agent TF apply touches a cut edited by the owner within the last 10s | `line 4, col 28 (S01): owner_cut_conflict — Owner edited cut on "S01" 3s ago; wait or ask owner.` |
| `original_reference_pinned` | 403 | Attempt in `full` detail to remove or replace a pinned `ref.original_reference` | `line 12, col 5 (S01): original_reference_pinned — Pinned original_reference cannot be replaced or removed.` |
| `generation_box_locked` | 409 | Attempt to move/trim an actively running generation box | `line 4, col 12 (gen_01): generation_box_locked — Running generation box "gen_01" cannot be moved.` |
| `invalid_param_value` | 400 | Overlay or FX param violates `overlay.json` schema (type, range, font, safe area) | `line 18, col 5 (ov_cap1): invalid_param_value — "fontSize" 120 exceeds max 72.` |
| `music_lock_mismatch` | 409 | Attempt to move/replace locked music clip inconsistently with Music lock | `line 5, col 12 (theme): music_lock_mismatch — Use "vs lock-music" to update the locked music track.` |
| `readonly_field` *(incl. `owner_field`)* | 400 / 403 | Attempt to mutate a read-only field (e.g. `take.count`, `gen.progress` → HTTP `400` `readonly_field`), or agent attempt (`actor.kind !== 'owner'`) to modify/add/remove `owner.note` → HTTP **`403`**, code **`owner_field`**, rule **`readonly_field`** (only owner UI / Comment flow may set `owner.note`) | `line 9, col 5 (S01): readonly_field (owner_field) — Field "owner.note" is read-only for agents.` |
| `invalid_transform` *(compositing)* | 400 | Invalid `xf.*` syntax, out-of-range `xf.opacity` (`0..1`), negative/zero `xf.scale`, or unknown `xf.blend` mode | `line 14, col 5 (final_v2): invalid_transform — "xf.opacity" 1.4 must be within 0..1.` |
| `invalid_mask_shape` *(compositing)* | 400 | Unknown `mask.<n>.shape` (allowed: `rect`, `ellipse`, `polygon`, `bezier`, `linear_wipe`, `radial_wipe`) or malformed path points | `line 16, col 5 (final_v2): invalid_mask_shape — Unknown mask shape "star".` |
| `invalid_mask_mode` *(compositing)* | 400 | Unknown `mask.<n>.mode` (allowed: `add`, `subtract`, `intersect`) | `line 18, col 5 (final_v2): invalid_mask_mode — Expected add, subtract, or intersect.` |
| `invalid_easing` *(compositing)* | 400 | Unknown keyframe easing (allowed: `linear`, `ease`, `in`, `out`, `inout`, `bezier(x1,y1,x2,y2)`) | `line 20, col 5 (final_v2): invalid_easing — Unknown easing "bounce".` |
| `unknown_key_prop` *(compositing)* | 400 | `key.<prop>` targets a property that does not exist or is not keyframeable | `line 21, col 5 (final_v2): unknown_key_prop — Property "xf.skew" is not animatable.` |

---

## 8. Worked Examples

### Example 1 — Reorder Two Shot Slots (Refs & Takes Move Intact)
```text
@tf 1
@project episode-01 rev 18  fps 24  aspect 9:16  music locked drop=bar9
V1 video  : |[S02 t2 6.0s] [S01 clay 4.0s] -0.4- [S03 planned 3.0s @bar9]|
```
```bash
vs timeline apply cut.tf --dry-run --expect-rev 18
vs timeline apply cut.tf --expect-rev 18
```

### Example 2 — Close a Gap
Before: `|[S01 clay 4.0s] -0.4- [S02 t2 6.0s]|`  
After (change `-0.4-` to `][`):
```text
@tf 1
@project episode-01 rev 19  fps 24  aspect 9:16  music locked drop=bar9
V1 video  : |[S01 clay 4.0s][S02 t2 6.0s]|
```

### Example 3 — Add a Crossfade at a Cut
```text
@tf 1
@project episode-01 rev 20  fps 24  aspect 9:16  music locked drop=bar9
V1 video  : |[S01 clay 4.0s] ~xfade .5~ [S02 t2 6.0s]|
```

### Example 4 — Pin a Shot to a Music Bar & Bound Its Length
```text
@tf 1
@project episode-01 rev 21  fps 24  aspect 9:16  music locked drop=bar9
V1 video  : |[S01 clay 4.0s] [S02 t2 6.0s] [S03 planned 3.0s @bar9 (>=2s,<=4s)]|
```

### Example 5 — Add a Between-Lanes Diagonal Reveal FX
```text
@tf 1
@project episode-01 rev 22  fps 24  aspect 9:16  music locked drop=bar9
V2 scenes : |[sc-orbit 4.0s] -2.0- [sc-city 6.0s]|
V1 video  : |[S01 clay 4.0s] ~xfade .5~ [S02 t2 6.0s]|
FX        : reveal(V2>V1 2.0s..3.2s dir=se)
```

### Example 6 — Mastering Loop on One Lane (`--lane V1`)
```bash
vs timeline --lane V1 --fields slot,gates,beat
```
Prints `full` detail on `V1` (and linked `V1.clay`/`V1.depth` sub-lanes) while collapsing `V2`, `OV1`, and `A1` to `overview`:
```text
@tf 1
@project episode-01 rev 22  fps 24  aspect 9:16  music locked drop=bar9
# window 0:00..0:14 of 0:14, 7 of 7 elements  focus=V1(full)  others=overview
V2 scenes : |[sc-orbit 4.0s] -2.0- [sc-city 6.0s]|
V1 video  : |[S01 clay 4.0s 1.0x!] ~xfade .5~ [S02 t2 6.0s 1.0x!]|
  S01:
    slot.src: 0..96
    slot.status: keys_ok
    gate.guide: pass
    gate.keys: pass
    beat.bar: 1
  S02:
    slot.src: 96..240
    slot.status: selected
    gate.guide: pass
    gate.keys: pass
    gate.take: pass
    beat.bar: 3
A1 music  : |[theme 13.4s]|
```

### Example 7 — Editing Refs & Gates in `full` Detail (`owner.note` Read-Only for Agents)
```bash
vs timeline show S01 > s01.tf
```
Edit `ref.world` and `gate.guide` in `s01.tf` while leaving pinned `ref.original_reference` and read-only `owner.note` untouched (any agent attempt to edit `owner.note` is refused with HTTP `403`, code `owner_field`, rule `readonly_field`):
```text
@tf 1
@project episode-01 rev 23  fps 24  aspect 9:16  music locked drop=bar9
# window 0:00..0:04 of 0:14, 1 of 7 elements  detail=full
V1 video  : |[S01 clay 4.0s 1.0x!]|
  S01:
    gate.guide: pass
    ref.original_reference: refs/hero-card.png [pinned]
    ref.kf-f000: refs/kf-f000.png (src=seq/0001.png)
    ref.world: refs/street-dusk-v2.png
    owner.note: Keep silhouette clean against sky
```
```bash
vs timeline apply s01.tf --dry-run --expect-rev 23
vs timeline apply s01.tf --expect-rev 23
```

### Example 8 — Paging Through a 200-Clip Cut Within Budget
```bash
vs timeline --detail overview --max-lines 60
```
```text
@tf 1
@project feature-cut rev 91  fps 24  aspect 16:9  music locked drop=bar33
# window 0:00..0:54 of 6:40, 38 of 200 elements  page=1/6  detail=overview  next="vs timeline --page 2"
V1 video  : |[S01 2.0s][12 clips 0:02..0:18 avg 1.3s id=run_V1_01][S14 4.0s] -0.6- [S15 3.0s]...|
# lint: 1 gap (0.6s between S14 and S15 at 0:22.00)
```
Then inspect the next page without skipping or repeating any element:
```bash
vs timeline --page 2 --detail overview
```

### Example 9 — Windowed Apply (Outside Elements Untouched)
Focus around the gap at `S14` in the 200-clip cut:
```bash
vs timeline --around S14 --span 15s --detail cut > win.tf
```
```text
@tf 1
@project feature-cut rev 91  fps 24  aspect 16:9  music locked drop=bar33
# window 0:16..0:31 of 6:40, 5 of 200 elements  detail=cut
V1 video  : |[S13 t1 2.0s][S14 t2 4.0s] -0.6- [S15 t1 3.0s][S16 t1 2.5s]|
```
Close `-0.6-` → `][` in `win.tf` and apply:
```bash
vs timeline apply win.tf --dry-run --expect-rev 91
vs timeline apply win.tf --expect-rev 91
```
Only elements inside `0:16..0:31` are touched; all 195 outside elements stay untouched. If an edit pushes `S16` past `0:31`, `apply` refuses with `window_boundary_conflict` unless `--allow-outside` is specified.

### Example 10 — Expand a Merged Run on Request
```bash
vs timeline --expand run_V1_01 --detail cut
```
Unpacks `[12 clips 0:02..0:18 avg 1.3s id=run_V1_01]` into its 12 individual bracketed clips `[S02 ...] ... [S13 ...]` while keeping other dense runs merged to stay inside the line budget.

### Example 11 — Layer Compositing: Animated Diagonal Wipe on 3 Beats + 2-Up Split *(Approved)*
Visual lanes stack in z-order (`V2` over `V1`). A clay pass on `V1` sits under the final video on `V2`, which uses a `linear_wipe` mask keyframed across 3 beats (`0.0s..1.5s` at 120 BPM), followed by a 2-up split built from explicit transforms and crops. Presets expand into plain `xf.*`/`mask.<n>.*`/`key.<prop>` values on apply; `# preset: reveal-diagonal` is emitted strictly as a read-only provenance comment:
```text
@tf 1
@project comp-demo rev 5  fps 24  aspect 9:16  music locked drop=bar1
V2 video  : |[final_01 3.0s][split_top 3.0s]| [curves]
  final_01:
    # preset: reveal-diagonal
    xf.pos: 0.5,0.5
    xf.scale: 1.0,1.0
    xf.opacity: 1.0
    mask.0.shape: linear_wipe
    mask.0.angle: 45deg
    mask.0.progress: 0
    mask.0.feather: 14px
    mask.0.mode: add
    key.mask.0.progress: 0.0s=0 1.5s=1 ease=inout
  split_top:
    xf.pos: 0.5,0.25
    xf.scale: 1.0,0.5
    xf.crop: 0,0,0,0
V1 video  : |[clay_01 3.0s][split_bot 3.0s]|
  split_bot:
    xf.pos: 0.5,0.75
    xf.scale: 1.0,0.5
    xf.crop: 0,0,0,0
```
```bash
vs timeline apply comp.tf --dry-run --expect-rev 5
vs timeline apply comp.tf --expect-rev 5
```

---

## 9. Agent Workflow Loop & Cross-Checking the Live UI

1. **Read overview:** `vs timeline --detail overview` (spot structure, gaps, and lint issues within 60 lines).
2. **Focus a window:** `vs timeline --around <id|time> --span 30s --detail cut` (or `--lane V1` / `vs timeline show <id>`).
3. **Edit & dry-run:** Edit the TF snippet and run `vs timeline apply edit.tf --dry-run --expect-rev <N>` to inspect the exact op list, before/after TF, and any refusals.
4. **Apply atomically:** `vs timeline apply edit.tf --expect-rev <N>`.
5. **Verify:** Re-read `vs timeline` (structure), cross-check on-screen state with `domios app inspect video-studio` via matching `data-agent-id`s, and inspect pixels with `vs contact-sheet --per act` or `vs snapshot` when visual confirmation is needed.
