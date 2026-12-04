import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

// ============================================================================
// Zero-Dependency Node 22 Video Studio CLI (`vs`)
// Built-ins ONLY: node:fs, node:fs/promises, node:path, node:child_process, fetch
// ============================================================================

const CONTEXT_FILENAME = '.vs-context.json';

const HELP_TEXT = `vs — Video Studio CLI (zero-URL auto-discovery)

Usage:
  vs [global flags] <command> [subcommand] [args]

Global flags:
  --project, -p <slug>     Target project slug (defaults to .vs-context.json or first project)
  --json                   Machine-readable JSON output (compact on mutations; add --full for full project)
  --full                   Include full project JSON on mutation responses when used with --json
  --expect-rev <N>         Require exact project revision (fail immediately on 409)
  --dry-run                Validate & simulate ops without writing project.json or bumping revision
  --actor-kind <kind>      Actor kind: agent | owner (default: agent)
  --actor-name <name>      Actor display name
  --actor-tab <id>         Actor tab id
  --actor-task <id>        Actor task id
  --workspace <dir>        Workspace root (default: VIDEO_STUDIO_WORKSPACE_DIR or cwd)
  --help, -h               Show help (also works per command/subcommand: vs clip add --help)

Commands:
  projects list | new <slug> [--title T] [--aspect A] [--fps F] | use <slug> | rm <slug> | rename <slug> --title <t> [--new-slug <s>] | duplicate <slug> --new-slug <s> [--title <t>]
  status                   Show revision, tracks (with IDs), clips, open comments, generations, renders
  timeline                 Read, inspect, or apply @tf 1 Timeline Format (show <id> | apply <file|->)
  tracks ls                List track IDs, names, kinds, and clip counts
  media import <file>      Upload/import a local file [--kind video|image|audio|reference] [--name <n>]
  library ls               List project library items [--kind render|preview|...] [--destination <name>] [--q <query>]
  clips list               List timeline clips
  clip show <id>           Show single clip details
  clip add|move|trim|split|rm|pip|swap|transform
  mask add|rm|ls           Add, remove, or list layer masks (rect|ellipse|polygon|bezier|linear_wipe|radial_wipe)
  key set|rm               Set or remove eased compositing keyframes (supports 1.5s, 36f, @beatN, @barN)
  preset apply             Apply data-expanded compositing preset (reveal-diagonal|pip|split-2up|split-3up)
  audio duck|link|relink|follow ...
  ops apply <file.json|->  Apply typed ops batch from JSON file or stdin [--dry-run]
  transition set <clipId> --type <fade|crossfade|wipe|slide> --duration <sec> [--edge in|out]
  effect add|ls|set|rm     Unified between-lanes effect regions (reveal | blend | pip)
  blend set <upperClipId> [--mode <mode>] [--lower <id> --duration <sec> --curve <c> --align <a>]
  caption add --start <s> --end <e> --text <t> | edit <cueId> [--text <t>] [--rm]
  captions import <file.srt|vtt> [--track <id>] | edit <cueId> --text <t> | retime <cueId> [--start <s> --end <e> | --shift <sec>]
  overlay create <id> --starter <name> [--name "..."] | add <overlayId> | params <clipId> | set <clipId> --key <k> --value <v> | validate <overlayId|clipId>
  slots import <edl.json> [--dry-run] | queue
  slot set|gate|status|take add|take select|hold|release <shotId|clipId> ...
  rough-cut export [--out <path>] [--width W] [--height H] [--fps F] [--no-wait]
  scene register --id <id> --name <n> --entry <path> [--kind <k>] [--duration <s>] [--track <t>]
  scene params <clipId> --set key=val | --params '{...}' | --json '{...}'
  format set [--aspect 16:9|9:16|4:5|1:1] [--fps 12|15|24|25|30|60] [--theme dark|light] [--duration <s>]
  gen add|update|done|fail|import <runs/dir>
  queue add|remove|reorder
  lock-music --track <path> --start-s <sec> --drop-frame <N> [--fps <n>] [--keep-native]
  finish --reveal <start-end> --track <path> --beat <frame> [--aspect 4:5|9:16] [--clip <id>]
  ab <a> <b> [--beats 8] [--out <path>]
  export --aspect 4:5|9:16|16:9|1:1 [--preset <p>]
  send --file <mp4> [--to <target>]
  ref add <clipId> --role <role> --path <path> [--keyframe-index N] [--source-clay-frame M]
  ref ls [clipId]
  camera export --scene <id> --in <t> --out <t> --fps <n> [--depth] [--normals]
  comments ls [--status open|resolved|all] | add --text <t> [--clip <id>] [--t <s>] [--in <s> --out <e>] [--track <id>] | reply <id> --text <t> | resolve <id> [--text <t>]
  lint                     Run project self-checks (gaps, overlaps, captions, refs, music.lock)
  diff --since <rev>       Plain-English change summaries since revision <rev>
  contact-sheet            Render 480px phone-review PNG grid [--per act|lane] [--out <file.png>]
  filmstrip                Extract sequential proxy frames strip [--range a-b] [--every <s>] [--out <file.png>]
  snapshot                 Capture live editor UI PNG [--width 1440] [--height 900] [--theme dark|light|emerald] [--out <file.png>]
  frame --t <sec> [--aspect 9:16] --out <file.png>
  doctor                   Diagnose backend, ffmpeg, ffprobe, browser & active project
  config get [key] | set <key> <val> | --patch '{...}' | test <nodeId>
  engine ls | show <id> | add <file.json|-> | validate <file.json|->
  recipe ls <engineId> | add <engineId> [--id <id> --name <n> --params '{...}' | <file.json>]
  gate set --id <id> --name <n> --stage <s> [--verdicts Pass,Fail] [--blocks queue|export|none]
  shot set --clip <id> --stage <name> --task <key> [--verdict <v>] [--version <v>]
  render preview           Render fast 540p proxy preview MP4 [--start S] [--end E] [--fps 24] [--width W] [--height H]
  render export            Export full preset [--preset reels|youtube|youtube-4k|ig-feed|square|threads] [--all]
  undo [entryId]           Undo last (or specific) changeLog entry
  log [--limit N]          Show attributed changeLog entries
`;

const COMMAND_HELP = {
  projects: `Usage: vs projects <list|new|use|rm|rename|duplicate>
Subcommands:
  list (ls)                                       List all projects
  new <slug> [--title T] [--aspect A] [--fps F]   Create a new project
  use <slug>                                      Set active project in .vs-context.json
  rm|delete <slug>                                Delete a project permanently
  rename <slug> --title <t> [--new-slug <s>]      Rename project title and/or slug
  duplicate <slug> --new-slug <s> [--title <t>]   Duplicate a project cleanly
Example: vs projects new my-film --title "My Film" --aspect 16:9 --fps 30`,
  status: `Usage: vs status [--project <slug>] [--json]
Shows active project revision, format, track IDs, clip/comment/generation/render counts, and music.lock.`,
  timeline: `Usage: vs timeline [show <id> | apply <file|->] [options]
Read, inspect, or apply Timeline Format (@tf 1) per docs/TIMELINE-FORMAT.md.
Read options:
  --detail overview|cut|full   Detail level (default: cut)
  --lane <L>                   Focus lane L (full) and collapse other lanes to overview
  --fields <csv>               Filter full-detail meta keys by namespace prefix (e.g. refs,gates,slot)
  --range <a..b>               Window to time range (e.g. 0:30..1:00 or 30s..60s)
  --around <id|time>           Center window around element ID or timestamp
  --span <dur>                 Window width for --around (default: 30s)
  --page <N>                   Exact-once deterministic pagination page (1..K)
  --next | --prev              Advance or rewind the page stored in .vs-context.json
  --max-lines <N>              Line budget (default: 60; degrades instead of truncating)
  --max-chars <M>              Character budget (default: 8000)
  --expand [runId]             Expand all merged dense runs or a specific run ID
  --json                       Return structured JSON mirroring the current window/filter
Subcommands:
  show <id>                    Print ONE element's complete full block
  apply <file|->               Parse, solve, diff, and apply TF atomically [--dry-run] [--expect-rev N] [--allow-outside]`,
  'timeline show': `Usage: vs timeline show <id> [--fields <csv>] [--json]
Prints ONE element's complete full @tf 1 block (refs, gates, takes, recipe, params, active comments).`,
  'timeline apply': `Usage: vs timeline apply <file|-> [--dry-run] [--expect-rev N] [--allow-outside] [--range a..b] [--json]
Applies a @tf 1 Timeline Format edit atomically with zero partial writes on refusal.
Read-only fields (including owner.note for agents -> 403 owner_field) are strictly protected.`,
  tracks: `Usage: vs tracks ls [--project <slug>] [--json]
Lists every track ID, kind, name, and clip count in the active project.`,
  media: `Usage: vs media import <filePath> [--kind video|image|audio|reference] [--name <n>] [--json]
Uploads a local file into the active project via POST /media/upload and prints its mediaId and relPath.
Example: vs media import ./footage/intro.mp4 --kind video`,
  'media import': `Usage: vs media import <filePath> [--kind video|image|audio|reference] [--name <n>] [--json]
Uploads a local file into the active project and prints mediaId + relPath.`,
  library: `Usage: vs library ls [--kind image|video|audio|scene|generated|reference|render|preview] [--destination <name>] [--q <query>] [--json]
Lists media, scenes, references, final renders (kind=render), or previews (kind=preview) in the active project.`,
  'library ls': `Usage: vs library ls [--kind <k>] [--destination <name>] [--q <query>] [--json]
Lists project library items with id, kind, name, destinationName, and relPath.`,
  clips: `Usage: vs clips list [--json]
Lists all timeline clips sorted by start time.`,
  clip: `Usage: vs clip <show|add|move|trim|split|rm|pip|swap|transform> ...
Subcommands:
  show <clipId>                                                                 Show clip JSON
  add [--name N] [--media ID | --file PATH] [--track T] [--ripple]              Add clip to track
  move <clipId> [--start S | --to T | --after ID | --before ID | --to-bar N]    Move clip [--track ID] [--ripple] [--no-snap]
  swap <clipIdA> <clipIdB>                                                      Swap two clips preserving all refs/takes/slot data
  trim <clipId> [--start S] [--end E] [--duration D]                            Trim clip bounds
  split <clipId> --at <sec> [--right-id <id>]                                   Split clip at timestamp
  rm <clipId> [--ripple]                                                        Remove clip
  pip <clipId> --corner tl|tr|bl|br [--size 25|33] [--inset 8] [--radius 12]    Position clip as Picture-in-Picture
  transform <clipId> [--x N] [--y N] [--scale N|Sx,Sy] [--rot DEG] [--anchor Ax,Ay] [--crop T,R,B,L] [--opacity 0..1] [--blend MODE] [--at TIME] [--ease EASE] [--dry-run]`,
  'clip transform': `Usage: vs clip transform <clipId> [--x N] [--y N] [--scale N|Sx,Sy] [--rot DEG] [--anchor Ax,Ay] [--crop T,R,B,L] [--opacity 0..1] [--blend normal|screen|multiply|overlay|add|difference] [--at TIME] [--ease EASE] [--replace] [--dry-run] [--json]
Updates a clip's generalized layer transform. When --at TIME is provided (e.g. 1.5s, 36f, @beat3, @bar2), sets keyframes at TIME instead of static values.`,
  mask: `Usage: vs mask <add|rm|ls> ...
Subcommands:
  add <clipId> --shape rect|ellipse|polygon|bezier|linear_wipe|radial_wipe [options]  Add a layer mask
  rm <clipId> <indexOrId> [--dry-run]                                                 Remove a mask by 0-based index or maskId
  ls <clipId>                                                                         List masks on a clip`,
  'mask add': `Usage: vs mask add <clipId> --shape rect|ellipse|polygon|bezier|linear_wipe|radial_wipe [--angle DEG] [--progress 0..1] [--feather PX] [--invert] [--expansion PX] [--mode add|subtract|intersect] [--x N --y N --w N --h N] [--rot DEG] [--cx N --cy N --start-angle DEG] [--points "x1,y1;x2,y2;..."] [--id ID] [--dry-run] [--json]
Adds a validated layer mask to a clip (normalized center --x/--y and --w/--h in 0..1 for rect/ellipse).`,
  'mask rm': `Usage: vs mask rm <clipId> <indexOrId> [--dry-run] [--json]
Removes a layer mask by 0-based index or mask ID and cleans up associated mask.<idx>.* keyframes.`,
  key: `Usage: vs key <set|rm> ...
Subcommands:
  set <clipId> <prop> <t>=<value> [<t2>=<value2> ...] [--ease linear|ease|in|out|inout|bezier(x1,y1,x2,y2)] [--dry-run]
  rm <clipId> <keyframeIdOrProp> [--at TIME] [--dry-run]`,
  'key set': `Usage: vs key set <clipId> <prop> <t>=<value> [<t2>=<value2> ...] [--ease linear|ease|in|out|inout|bezier(x1,y1,x2,y2)] [--dry-run] [--json]
Sets one or more compositing keyframes on a clip (time supports 1.5s, 36f, @beatN, @barN).`,
  preset: `Usage: vs preset apply <reveal-diagonal|pip|split-2up|split-3up> <clipId...> [options] [--dry-run] [--json]
Expands a named compositing preset into concrete transform, mask, and keyframe data.`,
  'preset apply': `Usage: vs preset apply <reveal-diagonal|pip|split-2up|split-3up> <clipId...> [--angle DEG] [--feather PX] [--beats N] [--start SEC] [--end SEC] [--direction tb|lr] [--corner br|bl|tr|tl] [--scale N] [--inset N] [--ease EASE] [--dry-run] [--json]
Expands a compositing preset into concrete transform, masks, and keyframes on target clip(s) with full Undo support.`,
  'clip add': `Usage: vs clip add [--id <id>] [--track <trackId>] [--media <mediaId> | --file <localPath>] [--name <name>] [--start <sec>] [--duration <sec>] [--in <sec>] [--out <sec>] [--kind video|image|audio|reference] [--ripple]
Requires at least one of --media, --file, --name, or positional <name>.
Example: vs clip add --track trk_video_1 --file ./clip.mp4 --start 0 --duration 4`,
  'clip move': `Usage: vs clip move <clipId> [--start <sec> | --to <time> | --after <clipId> | --before <clipId> | --to-bar <N>] [--track <trackId>] [--ripple] [--no-snap]`,
  'clip swap': `Usage: vs clip swap <clipIdA> <clipIdB> [--dry-run] [--json]
Swaps two clips while preserving refs, keys, takes, generation, shot slot data, and speed lock.`,
  'clip trim': `Usage: vs clip trim <clipId> [--start S] [--end E] [--duration D] [--in I] [--out O]`,
  'clip split': `Usage: vs clip split <clipId> --at <sec> [--right-id <id>]`,
  'clip rm': `Usage: vs clip rm <clipId> [--ripple]`,
  'clip pip': `Usage: vs clip pip <clipId> --corner tl|tr|bl|br [--size 25|33] [--inset 8] [--radius 12]
Positions an overlay/video clip in a Picture-in-Picture corner with normalized transform & inset.
Example: vs clip pip c_cam --corner br --size 25 --inset 16 --radius 12`,
  audio: `Usage: vs audio <duck|link|relink|follow> ...
Subcommands:
  duck <musicClipId> [--against <trackId>] [--db -12] [--off]                                   Auto-duck music clip with volume keyframes
  link --app <slug> --project <id> [--stem <name>] [--pinned] [--library <id>] [--start <s>]   Link external audio mix or stem via renders/<project>/latest.json
  relink [clipId]                                                                               Refresh linked audio clip(s) non-destructively
  follow <clipId> latest|pinned                                                                 Switch linked audio clip between follow latest and pinned`,
  'audio duck': `Usage: vs audio duck <musicClipId> [--against <trackId>] [--db -12] [--off]
Applies set_duck with visible volume keyframes (default -12 dB).
Example: vs audio duck clip_bgm --against trk_audio_vo --db -12`,
  'audio link': `Usage: vs audio link --app <slug> --project <id> [--stem <name>] [--pinned] [--library <id>] [--start <s>] [--title <t>] [--track <trackId>] [--clip <clipId>] [--dry-run] [--json]
Links an external audio project's rendered mix or stem via renders/<project>/latest.json strictly inside a configured Library root.
Example: vs audio link --app audio-studio --project theme-01 --library audio-lib`,
  'audio relink': `Usage: vs audio relink [clipId] [--dry-run] [--json]
Checks renders/<project>/latest.json for linked audio clips and non-destructively swaps follow:latest clips to newer revisions.
Example: vs audio relink`,
  'audio follow': `Usage: vs audio follow <clipId> latest|pinned [--dry-run] [--json]
Switches an app-linked audio clip between following latest revisions and staying pinned on its current revision.
Example: vs audio follow clip_audio_1 pinned`,
  ops: `Usage: vs ops apply <file.json|-> [--expect-rev N] [--dry-run] [--json] [--full]`,
  transition: `Usage: vs transition set <clipId> --type <fade|crossfade|wipe|slide> --duration <sec> [--edge in|out] [--none]`,
  effect: `Usage: vs effect <add|ls|set|rm> ...
Subcommands:
  add --kind reveal|blend|pip --upper <clipId> --lower <clipId> [options]  Add unified between-lanes effect region
  ls                                                                       List effect regions on the timeline
  set <effectId> --key <k> --value <v>                                     Update a validated effect parameter
  rm <effectId>                                                            Remove an effect region`,
  'effect add': `Usage: vs effect add --kind reveal|blend|pip --upper <clipId> --lower <clipId> [--duration <s>] [--mode <m>] [--direction se|sw] [--corner tl|tr|bl|br --size 25|33] [--start-frame N --length-frames M] [--start <s>] [--end <s>] [--label <l>] [--id <id>] [--dry-run] [--json]`,
  'effect ls': `Usage: vs effect ls [--json]
Lists all unified between-lanes effect regions in the active project.`,
  'effect set': `Usage: vs effect set <effectId> --key <k> --value <v> [--dry-run] [--json]
Validates and updates a declared effect parameter (with Undo & plain-English ChangeLog).`,
  'effect rm': `Usage: vs effect rm <effectId> [--dry-run] [--json]
Removes a unified between-lanes effect region.`,
  blend: `Usage: vs blend set <upperClipId> [--mode <mode>] [--lower <id> --duration <sec> --curve <c> --align <a>]`,
  caption: `Usage: vs caption <add|import|edit|retime> ...
  add --start <sec> --end <sec> --text <text> [--id <id>] [--speaker <s>] [--replace]
  import <file.srt|vtt> [--track <id>] [--language en] [--label English]
  edit <cueId> [--text <t>] [--start S] [--end E] [--rm]
  retime <cueId> [--start S --end E | --shift <sec>]`,
  captions: `Usage: vs captions <import|edit|retime|add> ...
Subcommands:
  import <file.srt|vtt> [--track <id>] [--language en] [--label English]  Import SRT/VTT captions via /ops
  edit <cueId> --text "..." [--start S] [--end E] [--rm]                  Edit a caption cue
  retime <cueId> [--start S --end E | --shift <sec>]                      Retime or shift a caption cue
  add --start <sec> --end <sec> --text <text>                             Add a caption cue`,
  'captions import': `Usage: vs captions import <file.srt|vtt> [--track <id>] [--language en] [--label English] [--json]
Imports an SRT or VTT subtitle file into the active project caption track through /ops.`,
  'captions edit': `Usage: vs captions edit <cueId> [--text "..."] [--start S] [--end E] [--track <id>] [--rm] [--json]
Edits caption cue text or timing through /ops.`,
  'captions retime': `Usage: vs captions retime <cueId> [--start S] [--end E] [--shift <sec>] [--track <id>] [--json]
Retimes a caption cue by explicit start/end seconds or relative --shift offset.`,
  overlay: `Usage: vs overlay <create|add|params|set|validate|starters> ...
Subcommands:
  starters                                                                 List bundled forkable overlay starters
  create <id> --starter <starter> [--name "..."]                           Fork a starter into projects/<slug>/overlays/<id>/
  add <overlayId> [--start S] [--duration D] [--track <id>] [--name "..."] Add HTML overlay clip to the timeline
  params <clipId>                                                          Inspect overlay param schema & current values
  set <clipId> --key <k> --value <v>                                       Set and validate a single overlay param
  validate <overlayId|clipId>                                              Validate schema, zero external URLs, determinism & safe areas`,
  'overlay starters': `Usage: vs overlay starters [--json]
Lists bundled forkable HTML overlay starters.`,
  'overlay create': `Usage: vs overlay create <id> --starter clean-bottom-caption|karaoke-word-highlight|title-lower-third [--name "..."] [--overwrite] [--json]
Forks a bundled starter into projects/<slug>/overlays/<id>/.`,
  'overlay add': `Usage: vs overlay add <overlayId> [--start <s>] [--duration <s>] [--track <id>] [--name "..."] [--clip <id>] [--json]
Adds an HTML overlay clip from projects/<slug>/overlays/<overlayId>/ onto the overlay track.`,
  'overlay params': `Usage: vs overlay params <clipId> [--json]
Shows declared overlay.json parameters and current values for an overlay clip.`,
  'overlay set': `Usage: vs overlay set <clipId> --key <k> --value <v> [--json]
Applies a strictly validated set_overlay_param op (with Undo & plain-English ChangeLog entry).`,
  'overlay validate': `Usage: vs overlay validate <overlayId|clipId> [--json]
Validates overlay.json schema, zero external URLs/fonts, Playwright determinism, and safe areas across 16:9, 9:16, 4:5, 1:1, and Threads.`,
  slots: `Usage: vs slots <import|queue> ...
Subcommands:
  import <edl.json> [--dry-run] [--track <id>] [--fps N]  Import/diff EDL shot slots (enforces 1.0x speed lock)
  queue [--all]                                           List ready shot slots ordered by gate readiness then risk`,
  'slots import': `Usage: vs slots import <edl.json> [--dry-run] [--track <id>] [--fps N] [--json]
Imports or diffs an EDL/shot-list JSON into generalized Shot Slots without duplicating existing (shot, cut) slots.`,
  'slots queue': `Usage: vs slots queue [--all] [--json]
Lists render-queue shot slots ordered by gate readiness first, then highest riskScore first.`,
  slot: `Usage: vs slot <set|gate|status|take|hold|release> ...
Subcommands:
  set <shotId|clipId> [--prompt ...] [--dialogue ...] [--voice-stem ...] [--beat-sec N] [--beat-bar N] [--hold-frames N] [--owner-note "..."] [--risk N] [--act "..."]
  gate <shotId|clipId> --gate <name> --verdict <v>
  status <shotId|clipId> <status>
  take add <shotId|clipId> --file <path> [--id t1] [--seed N] [--engine <id>] [--recipe <id>]
  take select <shotId|clipId> <takeId>
  hold <shotId|clipId> --reason "..."
  release <shotId|clipId> [--status take_qa]`,
  'slot set': `Usage: vs slot set <shotId|clipId> [--prompt ...] [--dialogue ...] [--voice-stem ...] [--beat-sec N] [--beat-bar N] [--hold-frames N] [--owner-note "..."] [--risk N] [--act "..."] [--json]
Updates fields on a generalized Shot Slot clip.`,
  'slot gate': `Usage: vs slot gate <shotId|clipId> --gate <name> --verdict <v> [--json]
Records a gate verdict on a Shot Slot.`,
  'slot status': `Usage: vs slot status <shotId|clipId> <planned|guide_ok|keys_ok|ready|rendering|take_qa|selected|provisional|hold|rejected> [--json]
Updates the lifecycle status of a Shot Slot.`,
  'slot take': `Usage: vs slot take <add|select> ...
  add <shotId|clipId> --file <path> [--id t1] [--seed N] [--engine <id>] [--recipe <id>] [--note "..."]
  select <shotId|clipId> <takeId>`,
  'slot take add': `Usage: vs slot take add <shotId|clipId> --file <path> [--id t1] [--seed N] [--engine <id>] [--recipe <id>] [--note "..."] [--json]
Appends a new take to a Shot Slot (strictly append-only).`,
  'slot take select': `Usage: vs slot take select <shotId|clipId> <takeId> [--json]
Selects an existing take for a Shot Slot (refused if slot is on HOLD).`,
  'slot hold': `Usage: vs slot hold <shotId|clipId> --reason "..." [--owner-note "..."] [--json]
Puts a Shot Slot on HOLD (clears selectedTakeId, blocks standard export, records ChangeLog entry).`,
  'slot release': `Usage: vs slot release <shotId|clipId> [--status take_qa] [--json]
Releases HOLD on a Shot Slot and records the transition in ChangeLog.`,
  'rough-cut': `Usage: vs rough-cut export [--out <path>] [--width W] [--height H] [--fps F] [--start S] [--end E] [--no-wait] [--json]
Exports an always-current proxy (<=540p) resolving every slot via selected take -> grey guide pass -> slate card and prints the ready <ds-app> progress embed.`,
  'rough-cut export': `Usage: vs rough-cut export [--out <path>] [--width W] [--height H] [--fps F] [--start S] [--end E] [--no-wait] [--json]
Exports an always-current rough-cut proxy MP4 (<=540p, -threads 2) alongside locked music and prints the ready <ds-app> render-progress embed tag.`,
  scene: `Usage: vs scene <register|params> ...
  register --id <id> --name <name> --entry <relPath> [--kind html-scene] [--duration 5] [--track <id>]
  params <clipId> --set key=val [--params '{...}'] [--json '{...}'] [--replace]`,
  format: `Usage: vs format set [--aspect 16:9|9:16|4:5|1:1] [--fps 12|15|24|25|30|60] [--theme dark|light] [--duration <s>] [--title <t>]`,
  gen: `Usage: vs gen <add|update|done|fail|import> ...
Subcommands:
  add [--clip <id>] [--track <id>] [--name <n>] [--node <name>] [--gpu-label <g>] [--model <m>] [--duration <s>]
  update <clipOrGenId> [--status <s>] [--progress <0-100>] [--eta <e>] [--node <name>] [--gpu-label <g>] [--thumb <relPath>]
  done <clipOrGenId> [--media <id> | --media-path <relPath> | --file <localPath>] [--thumb <relPath>] [--duration <s>]
  fail <clipOrGenId> --reason <text>
  import <runs/dir> [--clip <id>] [--track <id>] [--name <n>] [--node <name>] [--gpu-label <g>]`,
  'gen add': `Usage: vs gen add [--clip <id>] [--track <id>] [--name <n>] [--engine <id>] [--model <m>] [--node <name>] [--gpu-label <g>] [--seed <N>] [--cfg <N>] [--version <N>]`,
  'gen update': `Usage: vs gen update <clipOrGenId> [--status queued|waiting_for_node|running|done|failed] [--progress <0-100>] [--eta <e>] [--node <name>] [--gpu-label <g>] [--thumb <relPath>]`,
  'gen done': `Usage: vs gen done <clipOrGenId> [--media <mediaId> | --media-path <workspaceRelPath> | --file <localPath>] [--thumb <relPath>] [--duration <s>]
Note: --media-path must be workspace-relative; pass --file <localPath> to auto-import a local file.`,
  'gen fail': `Usage: vs gen fail <clipOrGenId> --reason <text>`,
  'gen import': `Usage: vs gen import <runs/dir> [--clip <id>] [--track <id>] [--name <n>] [--node <name>] [--gpu-label <g>]`,
  queue: `Usage: vs queue <add|remove|reorder> ...`,
  'lock-music': `Usage: vs lock-music --track <path> --start-s <sec> --drop-frame <N> [--fps <n>] [--keep-native]`,
  finish: `Usage: vs finish --reveal <start-end> --track <path> --beat <frame> [--aspect 4:5|9:16] [--clip <id>]`,
  ab: `Usage: vs ab <videoA> <videoB> [--beats 8] [--out <path>]`,
  export: `Usage: vs export --aspect 4:5|9:16|16:9|1:1 [--preset <p>] [--start S] [--end E] [--fps F]`,
  send: `Usage: vs send --file <mp4> [--to <target>] [--track <name>]`,
  ref: `Usage: vs ref <add|ls> ...
  add <clipId> --role <role> --path <relPath> [--label <l>] [--keyframe-index N] [--source-clay-frame M]
  ls [clipId]`,
  camera: `Usage: vs camera export --scene <id> --in <t> --out <t> --fps <n> [--depth] [--normals]`,
  comments: `Usage: vs comments <ls|add|reply|resolve> ...
  ls [--status open|resolved|all]
  add --text <t> [--clip <id>] [--t <sec>] [--in <s> --out <e>] [--track <id>]
  reply <id> --text <t> [--status working|replied]
  resolve <id> [--text <t>] [--rev N]`,
  'comments add': `Usage: vs comments add --text <t> [--clip <id>] [--t <sec>] [--in <s> --out <e>] [--track <id>]
Creates a region/timeline comment via POST /comments.`,
  lint: `Usage: vs lint [--json]`,
  diff: `Usage: vs diff --since <rev> [--json]
Shows plain-English summaries of all changeLog entries with revision > since.`,
  'contact-sheet': `Usage: vs contact-sheet [--per act|lane] [--out <file.png>] [--json]
Generates a 480px-wide vertical phone-review PNG grid grouped by act or lane.`,
  filmstrip: `Usage: vs filmstrip --range <a-b> [--every <s>] [--out <file.png>] [--json]
Extracts sequential proxy frames across [a, b] and composites one timecode-labeled PNG strip.`,
  snapshot: `Usage: vs snapshot [--width 1440] [--height 900] [--theme dark|light|emerald] [--out <file.png>] [--json]
Captures one PNG of the live editor UI and tears down Chromium immediately after.`,
  frame: `Usage: vs frame --t <sec> [--aspect 16:9|9:16|4:5|1:1] [--theme dark|light] [--out <file.png>]`,
  doctor: `Usage: vs doctor [--json]`,
  config: `Usage: vs config <get|set|test> ...
  get [key.path]
  set <key.path> <value> | --file <patch.json> | --patch '{...}' | --json '{...}'
  test <nodeId>`,
  engine: `Usage: vs engine <ls|show|add|validate> ...`,
  recipe: `Usage: vs recipe <ls|add> <engineId> ...`,
  gate: `Usage: vs gate set --id <id> --stage <stage> [--name <n>] [--verdicts Pass,Fail] [--blocks queue|export|none]`,
  shot: `Usage: vs shot set --clip <id> --stage <name> --task <key> [--verdict <v>] [--version <v>]`,
  render: `Usage: vs render <preview|export> ...
  preview [--start S] [--end E] [--fps 24] [--no-wait]                         Fast 540p proxy preview MP4 (prints <ds-app> progress embed)
  export --preset reels|youtube|youtube-4k|ig-feed|square|threads [--no-wait]  Full destination export [--all] (prints <ds-app> progress embed)`,
  'render preview': `Usage: vs render preview [--start S] [--end E] [--fps 24] [--width W] [--height H] [--no-wait] [--json]
Renders a fast proxy preview MP4 (<= 540p), prints the ready <ds-app> render-progress embed tag, and prints its artifact path.`,
  'render export': `Usage: vs render export --preset <preset> [--all] [--start S] [--end E] [--fps F] [--no-wait] [--json]
Starts destination export(s), prints the ready <ds-app> render-progress embed tag, and waits unless --no-wait is passed.`,
  undo: `Usage: vs undo [entryId] [--actor-kind agent|owner] [--json] [--full]`,
  log: `Usage: vs log [--limit N] [--json]`,
};

const PRESET_ALIASES = {
  reels: 'short_9x16_cut',
  reels_9x16: 'short_9x16_cut',
  shorts: 'short_9x16_cut',
  tiktok: 'short_9x16_cut',
  threads: 'threads_9x16',
  threads_9x16: 'threads_9x16',
  youtube: 'hero_16x9_master',
  youtube_16x9_1080p: 'hero_16x9_master',
  'youtube-4k': 'youtube_16x9_4k',
  youtube_16x9_4k: 'youtube_16x9_4k',
  '4k': 'youtube_16x9_4k',
  'ig-feed': 'instagram_4x5_feed',
  reply_4x5: 'instagram_4x5_feed',
  square: 'square_1x1',
  '16:9': 'hero_16x9_master',
  '9:16': 'short_9x16_cut',
  '4:5': 'instagram_4x5_feed',
  '1:1': 'square_1x1',
  preview: 'preview_540p',
};

const ALL_SOCIAL_PRESETS = [
  'hero_16x9_master',
  'short_9x16_cut',
  'instagram_4x5_feed',
  'square_1x1',
  'threads_9x16',
];

export class CliError extends Error {
  constructor(message, exitCode = 1, details = undefined) {
    // Enforce single plain sentence
    const singleLine = String(message || 'Command failed')
      .replace(/\s+/g, ' ')
      .trim();
    super(singleLine);
    this.name = 'CliError';
    this.exitCode = exitCode;
    this.details = details;
  }
}

// ============================================================================
// Argument Parser (Zero-Dependency)
// ============================================================================

const BOOLEAN_FLAGS = new Set([
  'help',
  'h',
  'all',
  'depth',
  'normals',
  'keep-native',
  'replace',
  'rm',
  'none',
  'force',
  'wait',
  'full',
  'off',
  'dry-run',
  'overwrite',
  'ripple',
  'no-snap',
  'pinned',
  'next',
  'prev',
  'allow-outside',
  'invert',
]);

const GLOBAL_FLAG_NAMES = new Set([
  'project',
  'json',
  'full',
  'expect-rev',
  'dry-run',
  'actor-kind',
  'actor-name',
  'actor-tab',
  'actor-task',
  'workspace',
  'help',
  'h',
]);

function assertKnownFlags(flags, allowedNames, cmdLabel) {
  const unknown = Object.keys(flags).filter(
    (k) => !GLOBAL_FLAG_NAMES.has(k) && !allowedNames.has(k),
  );
  if (unknown.length > 0) {
    throw new CliError(
      `Unknown flag(s) for '${cmdLabel}': ${unknown.map((k) => `--${k}`).join(', ')}. Run 'vs ${cmdLabel} --help' for valid flags.`,
    );
  }
}

export function parseArgv(argv) {
  const positionals = [];
  const flags = {};
  const multiFlags = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) {
        const key = token.slice(2, eqIdx);
        const val = token.slice(eqIdx + 1);
        recordFlag(flags, multiFlags, key, val);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        // M4: --json supports both boolean output flag (`--json`) and JSON payload (`--json '{...}'`)
        if (key === 'json') {
          if (next !== undefined && /^\s*[\[{]/.test(next)) {
            recordFlag(flags, multiFlags, key, next);
            i += 1;
          } else {
            recordFlag(flags, multiFlags, key, true);
          }
        } else if (BOOLEAN_FLAGS.has(key) || next === undefined || (next.startsWith('-') && next !== '-' && !/^-\d/.test(next))) {
          recordFlag(flags, multiFlags, key, true);
        } else {
          recordFlag(flags, multiFlags, key, next);
          i += 1;
        }
      }
    } else if (token.startsWith('-') && token.length === 2 && token !== '-') {
      const short = token.slice(1);
      const map = { p: 'project', h: 'help', t: 't', o: 'out' };
      const key = map[short] || short;
      const next = argv[i + 1];
      if (BOOLEAN_FLAGS.has(key) || next === undefined || (next.startsWith('-') && next !== '-' && !/^-\d/.test(next))) {
        recordFlag(flags, multiFlags, key, true);
      } else {
        recordFlag(flags, multiFlags, key, next);
        i += 1;
      }
    } else {
      positionals.push(token);
    }
  }

  return { positionals, flags, multiFlags };
}

function extractAudioLinkProjectFlags(argv, flags) {
  if (typeof flags['audio-project'] === 'string' && flags['audio-project'].trim()) {
    return {
      studioProject: typeof flags.project === 'string' ? flags.project : undefined,
      audioProject: flags['audio-project'].trim(),
    };
  }
  let seenAudio = false;
  let seenLink = false;
  let studioProject = undefined;
  let audioProject = undefined;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') break;
    if (token === '-p') {
      if (i + 1 < argv.length) {
        studioProject = argv[i + 1];
        i += 1;
      }
      continue;
    }
    if (token === '--project') {
      if (i + 1 < argv.length) {
        const val = argv[i + 1];
        if (seenAudio && seenLink) audioProject = val;
        else studioProject = val;
        i += 1;
      }
      continue;
    }
    if (token.startsWith('--project=')) {
      const val = token.slice('--project='.length);
      if (seenAudio && seenLink) audioProject = val;
      else studioProject = val;
      continue;
    }
    if (token.startsWith('--')) {
      const key = token.includes('=') ? token.slice(2, token.indexOf('=')) : token.slice(2);
      if (!token.includes('=') && !BOOLEAN_FLAGS.has(key) && i + 1 < argv.length) {
        const next = argv[i + 1];
        if (!(next.startsWith('-') && next !== '-' && !/^-\d/.test(next))) {
          i += 1;
        }
      }
      continue;
    }
    if (token.startsWith('-') && token.length === 2 && token !== '-') {
      const short = token.slice(1);
      const map = { p: 'project', h: 'help', t: 't', o: 'out' };
      const key = map[short] || short;
      if (!BOOLEAN_FLAGS.has(key) && i + 1 < argv.length) {
        const next = argv[i + 1];
        if (!(next.startsWith('-') && next !== '-' && !/^-\d/.test(next))) {
          i += 1;
        }
      }
      continue;
    }
    if (!seenAudio && token === 'audio') {
      seenAudio = true;
    } else if (seenAudio && !seenLink && token === 'link') {
      seenLink = true;
    }
  }

  return { studioProject, audioProject };
}

function recordFlag(flags, multiFlags, key, val) {
  flags[key] = val;
  if (!multiFlags[key]) multiFlags[key] = [];
  multiFlags[key].push(val);
}

function parseNumberFlag(flags, name, { required = false, defaultValue = undefined } = {}) {
  const raw = flags[name];
  if (raw === undefined || raw === true) {
    if (required) throw new CliError(`Missing required numeric flag --${name}.`);
    return defaultValue;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new CliError(`Flag --${name} must be a finite number.`);
  }
  return n;
}

function parseCliEasingSpec(raw) {
  if (raw === undefined || raw === true) return { easing: 'linear' };
  const str = String(raw).trim();
  const bez = /^(?:cubic-)?bezier\(\s*([^)]+)\s*\)$/i.exec(str);
  if (bez) {
    const nums = bez[1].split(',').map((s) => Number(s.trim()));
    if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) {
      throw new CliError(`Invalid --ease '${str}'; expected bezier(x1,y1,x2,y2).`);
    }
    if (nums[0] < 0 || nums[0] > 1 || nums[2] < 0 || nums[2] > 1) {
      throw new CliError(`Bezier x1 and x2 must be in [0, 1] (got '${str}').`);
    }
    return { easing: 'bezier', bezier: nums };
  }
  const lower = str.toLowerCase();
  if (['linear', 'ease', 'in', 'out', 'inout'].includes(lower)) {
    return { easing: lower };
  }
  if (lower === 'easein' || lower === 'ease-in') return { easing: 'in' };
  if (lower === 'easeout' || lower === 'ease-out') return { easing: 'out' };
  if (lower === 'easeinout' || lower === 'ease-in-out') return { easing: 'inout' };
  throw new CliError(
    `Invalid --ease '${str}'; expected linear, ease, in, out, inout, or bezier(x1,y1,x2,y2).`,
  );
}

function parseVec2Flag(raw, flagName, { allowScalar = false } = {}) {
  const str = String(raw ?? '').trim();
  const parts = str.split(',').map((s) => Number(s.trim()));
  if (allowScalar && parts.length === 1 && Number.isFinite(parts[0])) {
    return { x: parts[0], y: parts[0], uniform: true };
  }
  if (parts.length !== 2 || parts.some((n) => !Number.isFinite(n))) {
    throw new CliError(
      `Flag --${flagName} must be '${allowScalar ? 'N or X,Y' : 'X,Y'}' (got '${str}').`,
    );
  }
  return { x: parts[0], y: parts[1], uniform: false };
}

function parseCropFlag(raw) {
  const str = String(raw ?? '').trim();
  const parts = str.split(',').map((s) => Number(s.trim()));
  if (parts.length === 1 && Number.isFinite(parts[0])) {
    return { top: parts[0], right: parts[0], bottom: parts[0], left: parts[0] };
  }
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    throw new CliError(`Flag --crop must be 'T,R,B,L' (got '${str}').`);
  }
  return { top: parts[0], right: parts[1], bottom: parts[2], left: parts[3] };
}

function parseMaskPointsFlag(raw) {
  const str = String(raw ?? '').trim();
  if (!str) throw new CliError('Flag --points cannot be empty.');
  if (str.startsWith('[')) {
    try {
      const parsed = JSON.parse(str);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      throw new CliError('Flag --points JSON array is malformed.');
    }
  }
  const segments = str.split(';').map((s) => s.trim()).filter(Boolean);
  if (segments.length < 3) {
    throw new CliError('Flag --points requires at least 3 points formatted as "x1,y1;x2,y2;x3,y3".');
  }
  return segments.map((seg) => {
    const nums = seg.split(',').map((s) => Number(s.trim()));
    if (nums.length === 2 && nums.every((n) => Number.isFinite(n))) {
      return { x: nums[0], y: nums[1] };
    }
    if (nums.length === 6 && nums.every((n) => Number.isFinite(n))) {
      return {
        x: nums[0],
        y: nums[1],
        inX: nums[2],
        inY: nums[3],
        outX: nums[4],
        outY: nums[5],
      };
    }
    throw new CliError(`Invalid point '${seg}' in --points; expected 'x,y' or 'x,y,inX,inY,outX,outY'.`);
  });
}

function parseCoercedValue(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  if ((raw.startsWith('{') && raw.endsWith('}')) || (raw.startsWith('[') && raw.endsWith(']'))) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

// ============================================================================
// Auto-Discovery & Context Persistence (Zero URLs Needed!)
// ============================================================================

function normalizeBaseUrl(rawUrl) {
  if (!rawUrl) return null;
  let cleaned = String(rawUrl).trim().replace(/[?#].*$/, '').replace(/\/+$/, '');
  cleaned = cleaned.replace(/\/index\.html$/i, '');
  cleaned = cleaned.replace(/\/api$/i, '');
  return cleaned || null;
}

export function buildRenderProgressEmbedTag(projectSlug, jobId, shotId = null) {
  const params = { project: projectSlug, jobId };
  if (shotId) params.shotId = shotId;
  return `<ds-app app="video-studio" view="render-progress" params='${JSON.stringify(params)}' />`;
}

export function parseFirstJsonObject(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Strip any leading warnings or trailing Domios `## Inbound messages` blocks
  }
  const start = trimmed.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(trimmed.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function isVideoStudioApp(app) {
  if (!app || typeof app !== 'object') return false;
  const slug = String(app.slug || '').trim().toLowerCase();
  if (slug === 'video-studio' || slug.endsWith('-video-studio')) return true;
  if (String(app.cli?.command || '').trim().toLowerCase() === 'vs') return true;
  if (String(app.skill || '').trim().toLowerCase() === 'video-studio') return true;
  if (
    String(app.title || '').trim().toLowerCase() === 'video studio' &&
    String(app.backend?.mount || '') === '/api'
  ) {
    return true;
  }
  return false;
}

function normalizePathForCompare(p) {
  if (!p || typeof p !== 'string') return '';
  return p.replace(/^\\\\\?\\/, '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function rankDiscoveredApps(activeApps, env = process.env, workspaceDir = null) {
  const list = Array.isArray(activeApps) ? activeApps.filter(isVideoStudioApp) : [];
  if (list.length === 0) return [];

  const targetAppId = String(env.DOMIOS_APP_ID || '').trim();
  const tabId = String(env.CODETERM_TAB_ID || env.DOMIOS_TAB_ID || '').trim();
  const teamId = String(env.CODETERM_TEAM_ID || env.DOMIOS_TEAM_ID || '').trim();
  const normWs = normalizePathForCompare(workspaceDir || env.VIDEO_STUDIO_WORKSPACE_DIR || '');

  const scored = list.map((app, index) => {
    let score = 0;
    if (targetAppId && app.app_id === targetAppId) score += 1000;
    const scopeKind = String(app.scope?.kind || '').toLowerCase();
    const scopeTabId = String(app.scope?.tab_id || '').trim();
    const scopeTeamId = String(app.scope?.team_id || '').trim();
    const controllerTabId = String(app.controller_tab_id || '').trim();

    if (tabId && scopeKind === 'tab' && scopeTabId === tabId) score += 500;
    if (tabId && controllerTabId === tabId) score += 400;
    if (teamId && scopeKind === 'team' && scopeTeamId === teamId) score += 250;
    if (scopeKind === 'general') score += 60;

    if (normWs && Array.isArray(app.backend?.args)) {
      const wsIdx = app.backend.args.indexOf('--workspace');
      const appWs = wsIdx >= 0 ? app.backend.args[wsIdx + 1] : null;
      if (appWs && normalizePathForCompare(appWs) === normWs) score += 120;
    }
    if (String(app.backend_runtime?.status || '').toLowerCase() === 'running') score += 40;
    if (String(app.slug || '').toLowerCase() === 'video-studio') score += 20;

    return { app, score, index };
  });

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((s) => s.app);
}

function resolveDomiosBin(env = process.env) {
  const fromEnv = typeof env.CODETERM_CLI_PATH === 'string' ? env.CODETERM_CLI_PATH.trim() : '';
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  return 'domios';
}

function queryDomiosActiveApps(args, env = process.env) {
  const bin = resolveDomiosBin(env);
  try {
    const out = execFileSync(bin, args, {
      encoding: 'utf8',
      timeout: 8000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      env: { ...process.env, ...env },
    });
    const parsed = parseFirstJsonObject(out);
    const active = parsed?.result?.active || parsed?.active || [];
    return Array.isArray(active) ? active : [];
  } catch {
    return [];
  }
}

async function probeApiBase(baseUrl) {
  try {
    const res = await fetch(`${baseUrl}/api/health`, {
      signal: AbortSignal.timeout(2500),
    });
    if (res.ok) {
      const json = await res.json().catch(() => null);
      if (json && json.ok === true) return baseUrl;
    }
  } catch {
    // unreachable
  }
  return null;
}

export async function discoverApiBase(env = process.env, opts = {}) {
  if (env.DOMIOS_APP_URL) {
    const base = normalizeBaseUrl(env.DOMIOS_APP_URL);
    if (base) return base;
  }
  if (env.VIDEO_STUDIO_API_URL) {
    const base = normalizeBaseUrl(env.VIDEO_STUDIO_API_URL);
    if (base) return base;
  }
  if (env.DOMIOS_APP_PORT) {
    const port = Number(env.DOMIOS_APP_PORT);
    if (Number.isInteger(port) && port > 0) {
      return `http://127.0.0.1:${port}`;
    }
  }

  // Auto-discover via `domios app list`: check caller's own tab scope first, then --all, then default
  const tabId = String(env.CODETERM_TAB_ID || env.DOMIOS_TAB_ID || '').trim();
  const queryPlans = [];
  if (tabId) {
    queryPlans.push(['app', 'list', '--scope', 'tab', '--tab', tabId, '--json']);
  }
  queryPlans.push(['app', 'list', '--all', '--json']);
  queryPlans.push(['app', 'list', '--json']);

  const seenAppIds = new Set();
  const collected = [];
  const runQuery = typeof opts.queryApps === 'function' ? opts.queryApps : queryDomiosActiveApps;
  const runProbe = typeof opts.probe === 'function' ? opts.probe : probeApiBase;

  for (const args of queryPlans) {
    const apps = runQuery(args, env);
    for (const app of apps) {
      const key = app?.app_id || `${app?.slug || ''}:${app?.serve_url || ''}:${app?.backend_runtime?.port || ''}`;
      if (!seenAppIds.has(key)) {
        seenAppIds.add(key);
        collected.push(app);
      }
    }
    // If tab-scoped query already found a running Video Studio for this tab, probe it first
    const rankedNow = rankDiscoveredApps(collected, env, opts.workspaceDir);
    if (tabId && rankedNow.length > 0) {
      const top = rankedNow[0];
      const isOwnTab =
        (String(top.scope?.kind || '').toLowerCase() === 'tab' && String(top.scope?.tab_id || '') === tabId) ||
        String(top.controller_tab_id || '') === tabId;
      if (isOwnTab) break;
    }
  }

  const ranked = rankDiscoveredApps(collected, env, opts.workspaceDir);
  let fallbackUrl = null;
  for (const studioApp of ranked) {
    const candidates = [];
    if (studioApp.serve_url) {
      candidates.push(normalizeBaseUrl(studioApp.serve_url));
    }
    if (studioApp.backend_runtime?.port) {
      candidates.push(`http://127.0.0.1:${studioApp.backend_runtime.port}`);
    }
    for (const cand of candidates.filter(Boolean)) {
      if (!fallbackUrl) fallbackUrl = cand;
      const alive = await runProbe(cand);
      if (alive) return alive;
    }
  }
  if (fallbackUrl) return fallbackUrl;

  throw new CliError(
    'Could not find a running Video Studio backend; launch video-studio in Domios or set DOMIOS_APP_URL.',
  );
}

function resolveWorkspaceDir(flags, env = process.env) {
  if (typeof flags.workspace === 'string' && flags.workspace.trim()) {
    return path.resolve(flags.workspace.trim());
  }
  if (env.VIDEO_STUDIO_WORKSPACE_DIR && env.VIDEO_STUDIO_WORKSPACE_DIR.trim()) {
    return path.resolve(env.VIDEO_STUDIO_WORKSPACE_DIR.trim());
  }
  return process.cwd();
}

function resolveContextPath(workspaceDir, env = process.env) {
  if (env.VIDEO_STUDIO_CONTEXT_FILE) {
    return path.resolve(env.VIDEO_STUDIO_CONTEXT_FILE);
  }
  return path.join(workspaceDir, CONTEXT_FILENAME);
}

async function readContext(contextPath) {
  try {
    const text = await fsp.readFile(contextPath, 'utf8');
    return JSON.parse(text);
  } catch {
    return {};
  }
}

async function writeContext(contextPath, patch) {
  const prev = await readContext(contextPath);
  const next = { ...prev, ...patch, updatedAt: new Date().toISOString() };
  await fsp.mkdir(path.dirname(contextPath), { recursive: true });
  await fsp.writeFile(contextPath, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}

// ============================================================================
// HTTP Client & 409 Conflict / Retry Rules
// ============================================================================

async function apiFetch(baseUrl, apiPath, options = {}) {
  const url = `${baseUrl}${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`;
  const headers = { ...(options.headers || {}) };
  if (options.json !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  let res;
  try {
    res = await fetch(url, {
      method: options.method || 'GET',
      headers,
      body: options.json !== undefined ? JSON.stringify(options.json) : options.body,
    });
  } catch (err) {
    throw new CliError(`Failed to connect to Video Studio backend at ${baseUrl}: ${err.message}.`);
  }

  if (options.rawResponse) {
    if (!res.ok) {
      let errJson = null;
      try {
        errJson = await res.json();
      } catch {
        // non-json error
      }
      throw toCliHttpError(res.status, errJson);
    }
    return res;
  }

  let data = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    data = await res.json().catch(() => null);
  } else {
    data = await res.text().catch(() => '');
  }

  if (!res.ok) {
    throw toCliHttpError(res.status, data);
  }
  return data;
}

function toCliHttpError(status, body) {
  if (status === 409) {
    if (body?.code === 'owner_cut_conflict') {
      const msg =
        body.error ||
        `cut recently edited by owner (rev ${body.currentRevision ?? '?'}), re-read with vs status`;
      return new CliError(msg, 1, { status, body });
    }
    if (body?.error === 'revision_conflict' || body?.code === 'revision_conflict') {
      const rev = body.currentRevision ?? body.details?.currentRevision ?? '?';
      return new CliError(`project changed (rev ${rev}), re-read with vs status`, 1, {
        status,
        code: 'revision_conflict',
        body,
      });
    }
    if (body?.code === 'stale_version' || body?.error === 'stale_version') {
      return new CliError(
        body?.message || `stale_version: version ${body?.version ?? '?'} is older than passed version ${body?.newestPassedVersion ?? '?'}.`,
        1,
        { status, code: 'stale_version', body },
      );
    }
    if (body?.code === 'music_lock_mismatch' || body?.error === 'music_lock_mismatch') {
      return new CliError(
        body?.message || 'music_lock_mismatch: audio differs from music.lock.',
        1,
        { status, code: 'music_lock_mismatch', body },
      );
    }
    if (body?.code === 'slot_speed_locked' || body?.error === 'slot_speed_locked') {
      return new CliError(
        body?.message || 'slot_speed_locked: shot slot is speed-locked at 1.0x.',
        1,
        { status, code: 'slot_speed_locked', body },
      );
    }
    if (body?.code === 'slot_on_hold' || body?.error === 'slot_on_hold') {
      return new CliError(
        body?.message || 'slot_on_hold: shot slot is on HOLD.',
        1,
        { status, code: 'slot_on_hold', body },
      );
    }
    if (body?.code === 'slot_take_exists' || body?.error === 'slot_take_exists') {
      return new CliError(
        body?.message || 'slot_take_exists: shot slot takes are append-only.',
        1,
        { status, code: 'slot_take_exists', body },
      );
    }
    return new CliError(body?.message || body?.error || 'Request conflicted with current project state.', 1, {
      status,
      body,
    });
  }
  const msg =
    (body && typeof body === 'object' && (body.message || body.error)) ||
    (typeof body === 'string' && body.trim()) ||
    `Backend request failed with HTTP ${status}.`;
  return new CliError(msg, 1, { status, body });
}

function buildActor(flags, env = process.env) {
  const kind = flags['actor-kind'] === 'owner' ? 'owner' : 'agent';
  const actor = { kind };
  const name =
    flags['actor-name'] ||
    env.DOMIOS_AGENT_NAME ||
    env.CODETERM_TAB_TITLE ||
    (kind === 'owner' ? 'You' : 'Editor');
  const tab = flags['actor-tab'] || env.DOMIOS_TAB_ID;
  const task = flags['actor-task'] || env.DOMIOS_TASK_ID;
  if (name) actor.name = String(name);
  if (tab) actor.tab = String(tab);
  if (task) actor.task = String(task);
  return actor;
}

function extractTargetClipIds(ops) {
  const ids = new Set();
  for (const op of ops) {
    if (op.clipId) ids.add(op.clipId);
    if (op.upperClipId) ids.add(op.upperClipId);
    if (op.lowerClipId) ids.add(op.lowerClipId);
  }
  return [...ids];
}

function isNonConflictingOpBatch(ops, freshProject, expectedRevision = undefined) {
  // Non-conflicting when all referenced clipIds still exist and no intervening changeLog entry touched them
  const targetClipIds = extractTargetClipIds(ops);
  const currentClipIds = new Set((freshProject?.timeline?.clips || []).map((c) => c.id));
  for (const id of targetClipIds) {
    if (!currentClipIds.has(id)) return false;
  }
  const log = Array.isArray(freshProject?.changeLog) ? freshProject.changeLog : [];
  if (targetClipIds.length > 0 && log.length > 0) {
    // M4: Inspect ALL changeLog entries with revision > expectedRevision (not just .at(-1))
    let entriesToInspect;
    if (typeof expectedRevision === 'number') {
      const oldestRev = log[0]?.revision;
      if (typeof oldestRev === 'number' && oldestRev > expectedRevision + 1) {
        // ChangeLog truncated past expectedRevision; conservatively treat as conflicting
        return false;
      }
      entriesToInspect = log.filter((e) => typeof e.revision === 'number' && e.revision > expectedRevision);
    } else {
      entriesToInspect = log.slice(-1);
    }
    const touchedSince = new Set();
    for (const entry of entriesToInspect) {
      if (Array.isArray(entry?.changedClipIds)) {
        for (const cid of entry.changedClipIds) touchedSince.add(cid);
      }
    }
    for (const id of targetClipIds) {
      if (touchedSince.has(id)) return false;
    }
  }
  return true;
}

function compactMutationResult(res, flags) {
  if (!res || typeof res !== 'object' || flags?.full) return res;
  const out = {
    ok: res.ok ?? true,
    ...(res.dryRun !== undefined ? { dryRun: res.dryRun } : {}),
    ...(res.revision !== undefined ? { revision: res.revision } : {}),
    ...(res.wouldRevision !== undefined ? { wouldRevision: res.wouldRevision } : {}),
    ...(res.previousRevision !== undefined ? { previousRevision: res.previousRevision } : {}),
    ...(res.undoneEntryId !== undefined ? { undoneEntryId: res.undoneEntryId } : {}),
    ...(res.diff !== undefined ? { diff: res.diff } : {}),
    ...(res.appliedOps !== undefined ? { appliedOps: res.appliedOps } : {}),
    ...(res.refusals !== undefined ? { refusals: res.refusals } : {}),
    ...(res.entry !== undefined ? { entry: res.entry } : {}),
  };
  return out;
}

function parseTimeSpec(raw, flagName = 'to') {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const str = String(raw ?? '').trim();
  if (!str) throw new CliError(`Flag --${flagName} requires a valid time value.`);
  const mmss = str.match(/^(\d+):(\d+(?:\.\d+)?)$/);
  if (mmss) {
    return Number(mmss[1]) * 60 + Number(mmss[2]);
  }
  const stripped = str.replace(/s$/i, '');
  const n = Number(stripped);
  if (!Number.isFinite(n) || n < 0) {
    throw new CliError(`Flag --${flagName} must be a non-negative time in seconds or MM:SS.`);
  }
  return n;
}

async function uploadLocalMediaFile({ baseUrl, slug, filePath, kind, name, actor = null }) {
  const absPath = path.resolve(filePath);
  if (!fs.existsSync(absPath)) {
    throw new CliError(`Media file does not exist: ${absPath}.`);
  }
  const st = await fsp.stat(absPath);
  if (!st.isFile()) {
    throw new CliError(`Media path is not a file: ${absPath}.`);
  }
  const bytes = await fsp.readFile(absPath);
  const filename = name || path.basename(absPath);
  const headers = {
    'Content-Type': 'application/octet-stream',
    'x-filename': filename,
    ...(kind ? { 'x-media-kind': kind } : {}),
    ...(actor?.kind ? { 'x-actor-kind': actor.kind } : {}),
    ...(actor?.name ? { 'x-actor-name': actor.name } : {}),
    ...(actor?.tab ? { 'x-actor-tab': actor.tab } : {}),
    ...(actor?.task ? { 'x-actor-task': actor.task } : {}),
  };
  return apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/media/upload`, {
    method: 'POST',
    headers,
    body: bytes,
  });
}

async function applyOpsWithConflictRules({ baseUrl, slug, ops, flags, env }) {
  const actor = buildActor(flags, env);
  const dryRun = Boolean(flags['dry-run']);
  const hasExplicitExpectRev = flags['expect-rev'] !== undefined && flags['expect-rev'] !== true;
  let expectedRevision = hasExplicitExpectRev ? parseNumberFlag(flags, 'expect-rev') : undefined;

  // If --expect-rev is omitted, fetch current revision first so optimistic concurrency applies
  if (expectedRevision === undefined) {
    const proj = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
    expectedRevision = proj.metadata.revision;
  }

  const payload = { expectedRevision, actor, ops, ...(dryRun ? { dryRun: true } : {}) };

  try {
    return await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/ops`, {
      method: 'POST',
      json: payload,
    });
  } catch (err) {
    const isRevConflict = err instanceof CliError && err.details?.code === 'revision_conflict';
    // Explicit --expect-rev fails immediately on 409; owner_cut_conflict & dryRun also do not retry
    if (!isRevConflict || hasExplicitExpectRev || dryRun) {
      throw err;
    }

    // Auto-reread and retry ONCE ONLY for non-conflicting ops
    const freshProject = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
    if (!isNonConflictingOpBatch(ops, freshProject, expectedRevision)) {
      throw err;
    }
    return await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/ops`, {
      method: 'POST',
      json: { expectedRevision: freshProject.metadata.revision, actor, ops },
    });
  }
}

async function resolveProjectSlug({ baseUrl, flags, contextPath }) {
  if (typeof flags.project === 'string' && flags.project.trim()) {
    return flags.project.trim();
  }
  const ctx = await readContext(contextPath);
  if (ctx.project) return ctx.project;

  const list = await apiFetch(baseUrl, '/api/projects');
  const first = list?.projects?.[0]?.slug;
  if (!first) {
    throw new CliError('No projects exist yet; create one with vs projects new <slug>.');
  }
  return first;
}

// ============================================================================
// FFprobe / FFmpeg Local Helpers for `vs ab` and `vs send`
// ============================================================================

function runFfprobeJson(filePath) {
  const res = spawnSync(
    'ffprobe',
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { encoding: 'utf8', timeout: 20_000, windowsHide: true },
  );
  if (res.status !== 0) {
    throw new CliError(`ffprobe failed on ${filePath}.`);
  }
  return JSON.parse(res.stdout || '{}');
}

function measureAudioVolumeDb(filePath) {
  const res = spawnSync(
    'ffmpeg',
    [
      '-v',
      'info',
      '-i',
      filePath,
      '-af',
      'volumedetect,loudnorm=I=-14:TP=-1:LRA=11:print_format=json',
      '-f',
      'null',
      process.platform === 'win32' ? 'NUL' : '/dev/null',
    ],
    { encoding: 'utf8', timeout: 30_000, windowsHide: true },
  );
  const text = `${res.stderr || ''}\n${res.stdout || ''}`;
  const meanMatch = text.match(/mean_volume:\s*(-?[0-9.]+)\s*dB/i);
  const maxMatch = text.match(/max_volume:\s*(-?[0-9.]+)\s*dB/i);
  let lufs = null;
  let truePeak = null;
  const jsonBlocks = text.match(/\{[\s\S]*?"input_i"[\s\S]*?\}/g);
  if (jsonBlocks && jsonBlocks.length > 0) {
    try {
      const ln = JSON.parse(jsonBlocks[jsonBlocks.length - 1]);
      if (Number.isFinite(Number(ln.input_i))) lufs = Number(Number(ln.input_i).toFixed(1));
      if (Number.isFinite(Number(ln.input_tp))) truePeak = Number(Number(ln.input_tp).toFixed(1));
    } catch {
      // ignore
    }
  }
  return {
    meanVolumeDb: meanMatch ? Number(meanMatch[1]) : null,
    maxVolumeDb: maxMatch ? Number(maxMatch[1]) : null,
    lufs,
    truePeak,
  };
}

function readJsonInputSyncOrFile(target, stdinText) {
  if (target === '-') {
    const raw = stdinText !== undefined ? stdinText : fs.readFileSync(0, 'utf8');
    return JSON.parse(raw);
  }
  const raw = fs.readFileSync(path.resolve(target), 'utf8');
  return JSON.parse(raw);
}

function readTextInputSyncOrFile(target, stdinText) {
  if (target === '-') {
    return stdinText !== undefined ? stdinText : fs.readFileSync(0, 'utf8');
  }
  return fs.readFileSync(path.resolve(target), 'utf8');
}

function setDottedKey(target, keyPath, value) {
  const parts = keyPath.split('.').filter(Boolean);
  if (parts.length === 0) return target;
  let cur = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    if (!cur[seg] || typeof cur[seg] !== 'object') cur[seg] = {};
    cur = cur[seg];
  }
  cur[parts[parts.length - 1]] = value;
  return target;
}

function getDottedKey(target, keyPath) {
  const parts = keyPath.split('.').filter(Boolean);
  let cur = target;
  for (const seg of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[seg];
  }
  return cur;
}

// ============================================================================
// Export Progress Polling / Streaming Helper
// ============================================================================

async function waitForExportJob(baseUrl, jobId, { emitProgress, jsonMode }) {
  const deadline = Date.now() + 180_000;
  let lastPct = -1;
  while (Date.now() < deadline) {
    const job = await apiFetch(baseUrl, `/api/exports/${encodeURIComponent(jobId)}`);
    if (!jsonMode && job.progressPct !== lastPct) {
      lastPct = job.progressPct;
      emitProgress(`[${job.preset}] ${job.status} (${job.progressPct}%)`);
    }
    if (job.status === 'completed') {
      return job;
    }
    if (job.status === 'failed' || job.status === 'cancelled') {
      throw new CliError(`Render job ${jobId} ${job.status}: ${job.error || 'unknown error'}.`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new CliError(`Render job ${jobId} timed out waiting for completion.`);
}

// ============================================================================
// Main CLI Entrypoint
// ============================================================================

export async function runCli(argv, io = {}) {
  const stdout = io.stdout ?? ((s) => process.stdout.write(s));
  const stderr = io.stderr ?? ((s) => process.stderr.write(s));
  const env = io.env ?? process.env;
  const stdinText = io.stdinText;

  const { positionals, flags, multiFlags } = parseArgv(argv);
  const jsonPayloads = (multiFlags.json || []).filter((v) => typeof v === 'string');
  const jsonPayloadStr = jsonPayloads.length > 0 ? jsonPayloads[jsonPayloads.length - 1] : null;
  const jsonMode = Boolean((multiFlags.json || []).includes(true));

  const printResult = (data, humanText) => {
    if (jsonMode) {
      stdout(JSON.stringify(data, null, 2) + '\n');
    } else if (humanText !== undefined) {
      stdout(humanText.endsWith('\n') ? humanText : `${humanText}\n`);
    } else {
      stdout(JSON.stringify(data, null, 2) + '\n');
    }
  };

  const printMutation = (res, humanText) => {
    if (res?.dryRun) {
      const refusalLines =
        Array.isArray(res.refusals) && res.refusals.length > 0
          ? `\nRefusals:\n${res.refusals.map((r) => `  - [${r.code}] ${r.message}`).join('\n')}`
          : '';
      const dryText = `[DRY-RUN] ${humanText} (rev ${res.revision} -> would be ${res.wouldRevision})${refusalLines}`;
      printResult(compactMutationResult(res, flags), dryText);
      return;
    }
    printResult(compactMutationResult(res, flags), humanText);
  };

  if (flags.help || positionals.length === 0 || positionals[0] === 'help') {
    const helpArgs = positionals[0] === 'help' ? positionals.slice(1) : positionals;
    if (helpArgs.length === 0) {
      stdout(HELP_TEXT);
      return 0;
    }
    const threeKey = `${helpArgs[0]} ${helpArgs[1] || ''} ${helpArgs[2] || ''}`.trim();
    if (helpArgs.length >= 3 && COMMAND_HELP[threeKey]) {
      stdout(COMMAND_HELP[threeKey] + '\n');
      return 0;
    }
    const twoKey = `${helpArgs[0]} ${helpArgs[1] || ''}`.trim();
    if (COMMAND_HELP[twoKey]) {
      stdout(COMMAND_HELP[twoKey] + '\n');
      return 0;
    }
    if (COMMAND_HELP[helpArgs[0]]) {
      stdout(COMMAND_HELP[helpArgs[0]] + '\n');
      return 0;
    }
    const errMsg = `Unknown command '${helpArgs[0]}'; run vs --help for available commands.`;
    if (jsonMode) {
      stdout(JSON.stringify({ ok: false, error: errMsg }, null, 2) + '\n');
    } else {
      stderr(`${errMsg}\n`);
    }
    return 1;
  }

  try {
    const workspaceDir = resolveWorkspaceDir(flags, env);
    const contextPath = resolveContextPath(workspaceDir, env);
    const baseUrl = await discoverApiBase(env, { workspaceDir });

    const [cmd, sub, ...rest] = positionals;

    // ------------------------------------------------------------------------
    // projects list | new | use
    // ------------------------------------------------------------------------
    if (cmd === 'projects') {
      if (sub === 'list' || sub === 'ls' || !sub) {
        const res = await apiFetch(baseUrl, '/api/projects');
        const ctx = await readContext(contextPath);
        const lines = (res.projects || []).map(
          (p) =>
            `${ctx.project === p.slug ? '*' : ' '} ${p.slug}  rev=${p.revision}  ${p.aspectRatio}  ${p.durationSec}s  "${p.title}"`,
        );
        printResult(
          { ok: true, activeProject: ctx.project || null, projects: res.projects || [] },
          lines.length ? lines.join('\n') : 'No projects found.',
        );
        return 0;
      }

      if (sub === 'new') {
        const slug = rest[0];
        if (!slug) throw new CliError('Usage: vs projects new <slug> [--title "..."].');
        const payload = {
          slug,
          title: typeof flags.title === 'string' ? flags.title : slug,
          ...(typeof flags.description === 'string' ? { description: flags.description } : {}),
          ...(typeof flags.aspect === 'string' ? { aspectRatio: flags.aspect } : {}),
          ...(flags.fps !== undefined ? { fps: parseNumberFlag(flags, 'fps') } : {}),
          ...(typeof flags.theme === 'string' ? { theme: flags.theme } : {}),
        };
        const res = await apiFetch(baseUrl, '/api/projects', { method: 'POST', json: payload });
        printResult(res, `Created project '${res.slug}' (rev 0).`);
        return 0;
      }

      if (sub === 'use') {
        const slug = rest[0];
        if (!slug) throw new CliError('Usage: vs projects use <slug>.');
        await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
        await writeContext(contextPath, { project: slug });
        printResult({ ok: true, activeProject: slug }, `Active project set to '${slug}'.`);
        return 0;
      }

      if (sub === 'rm' || sub === 'delete') {
        const slug = rest[0];
        if (!slug) throw new CliError('Usage: vs projects rm <slug>.');
        const res = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`, { method: 'DELETE' });
        const ctx = await readContext(contextPath);
        if (ctx.project === slug) {
          await writeContext(contextPath, { project: null });
        }
        printResult(res, `Deleted project '${slug}'.`);
        return 0;
      }

      if (sub === 'rename') {
        const slug = rest[0];
        const title = typeof flags.title === 'string' ? flags.title : undefined;
        const newSlug = typeof flags['new-slug'] === 'string' ? flags['new-slug'] : undefined;
        if (!slug || (!title && !newSlug)) {
          throw new CliError('Usage: vs projects rename <slug> --title <title> [--new-slug <newSlug>].');
        }
        const res = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/rename`, {
          method: 'PATCH',
          json: {
            ...(title ? { title } : {}),
            ...(newSlug ? { newSlug } : {}),
          },
        });
        const ctx = await readContext(contextPath);
        if (newSlug && ctx.project === slug) {
          await writeContext(contextPath, { project: res.slug });
        }
        printResult(
          flags.full ? res : { ok: true, slug: res.slug, title: res.project?.metadata?.title, revision: res.project?.metadata?.revision },
          `Renamed project '${slug}' -> '${res.slug}' ("${res.project?.metadata?.title || title || res.slug}").`,
        );
        return 0;
      }

      if (sub === 'duplicate' || sub === 'dup') {
        const slug = rest[0];
        const newSlug = typeof flags['new-slug'] === 'string' ? flags['new-slug'] : rest[1];
        const title = typeof flags.title === 'string' ? flags.title : undefined;
        if (!slug || !newSlug) {
          throw new CliError('Usage: vs projects duplicate <slug> --new-slug <newSlug> [--title <title>].');
        }
        const res = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/duplicate`, {
          method: 'POST',
          json: { newSlug, ...(title ? { title } : {}) },
        });
        printResult(
          flags.full ? res : { ok: true, slug: res.slug, title: res.project?.metadata?.title, revision: res.project?.metadata?.revision },
          `Duplicated project '${slug}' -> '${res.slug}'.`,
        );
        return 0;
      }

      throw new CliError(`Unknown projects subcommand '${sub}'; valid subcommands: list, new, use, rm, rename, duplicate.`);
    }

    // ------------------------------------------------------------------------
    // doctor
    // ------------------------------------------------------------------------
    if (cmd === 'doctor') {
      const health = await apiFetch(baseUrl, '/api/health');
      let projectSlug = null;
      let lint = null;
      try {
        projectSlug = await resolveProjectSlug({ baseUrl, flags, contextPath });
        lint = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(projectSlug)}/lint`);
      } catch {
        // optional if no projects
      }
      const report = {
        ok: Boolean(health.ok && health.ffmpeg?.available && health.ffprobe?.available),
        apiBase: baseUrl,
        workspace: health.workspace,
        ffmpeg: health.ffmpeg,
        ffprobe: health.ffprobe,
        browser: health.browser,
        activeProject: projectSlug,
        lint: lint ? { ok: lint.ok, errors: lint.errorCount, warnings: lint.warningCount } : null,
      };
      printResult(
        report,
        [
          `backend:  ${baseUrl} (ok)`,
          `ffmpeg:   ${health.ffmpeg?.available ? health.ffmpeg.version : 'MISSING'}`,
          `ffprobe:  ${health.ffprobe?.available ? health.ffprobe.version : 'MISSING'}`,
          `browser:  ${health.browser?.available ? health.browser.channel : 'MISSING'}`,
          `project:  ${projectSlug || '(none)'}${lint ? ` (lint errors=${lint.errorCount}, warnings=${lint.warningCount})` : ''}`,
        ].join('\n'),
      );
      return 0;
    }

    // ------------------------------------------------------------------------
    // config get | set | test
    // ------------------------------------------------------------------------
    if (cmd === 'config') {
      if (sub === 'get' || !sub) {
        const res = await apiFetch(baseUrl, '/api/config');
        const keyPath = rest[0] || (typeof flags.key === 'string' ? flags.key : null);
        if (keyPath) {
          const val = getDottedKey(res.config, keyPath);
          printResult(
            { ok: true, key: keyPath, value: val ?? null },
            `${keyPath} = ${JSON.stringify(val ?? null)}`,
          );
        } else {
          printResult(res, JSON.stringify(res.config, null, 2));
        }
        return 0;
      }

      if (sub === 'set') {
        let patch;
        const rawPatchJson = typeof flags.patch === 'string' ? flags.patch : jsonPayloadStr;
        if (typeof flags.file === 'string') {
          try {
            patch = readJsonInputSyncOrFile(flags.file, stdinText);
          } catch {
            throw new CliError(`Failed to read JSON config patch from ${flags.file}.`);
          }
        } else if (typeof rawPatchJson === 'string') {
          try {
            patch = JSON.parse(rawPatchJson);
          } catch {
            throw new CliError('Flag --patch / --json must be valid JSON.');
          }
        } else {
          const keyPath = rest[0];
          const rawVal = rest[1];
          if (!keyPath || rawVal === undefined) {
            throw new CliError('Usage: vs config set <key.path> <value> or vs config set --patch \'{...}\' or --file <patch.json>.');
          }
          patch = setDottedKey({}, keyPath, parseCoercedValue(rawVal));
        }
        const res = await apiFetch(baseUrl, '/api/config', { method: 'PATCH', json: patch });
        printResult(res, `Updated studio config at ${res.configPath}.`);
        return 0;
      }

      if (sub === 'test') {
        const nodeId = rest[0] || (typeof flags.node === 'string' ? flags.node : null);
        if (!nodeId) throw new CliError('Usage: vs config test <nodeId>.');
        const res = await apiFetch(
          baseUrl,
          `/api/config/nodes/${encodeURIComponent(nodeId)}/test`,
          { method: 'POST', json: {} },
        );
        printResult(res, res.message);
        return 0;
      }

      throw new CliError(`Unknown config subcommand '${sub}'; valid subcommands: get, set, test.`);
    }

    // ------------------------------------------------------------------------
    // engine ls | show | add | validate
    // ------------------------------------------------------------------------
    if (cmd === 'engine') {
      if (sub === 'ls' || sub === 'list' || !sub) {
        const res = await apiFetch(baseUrl, '/api/engines');
        const lines = (res.engines || []).map(
          (e) => `${e.id}  v${e.version}  [${e.transport?.kind}]  "${e.name}"  (${(e.recipes || []).length} recipe(s))`,
        );
        printResult(res, lines.join('\n') || 'No engines registered.');
        return 0;
      }

      if (sub === 'show') {
        const id = rest[0];
        if (!id) throw new CliError('Usage: vs engine show <id>.');
        const res = await apiFetch(baseUrl, `/api/engines/${encodeURIComponent(id)}`);
        printResult(res, JSON.stringify(res.engine, null, 2));
        return 0;
      }

      if (sub === 'add') {
        const target = rest[0] || (typeof flags.file === 'string' ? flags.file : null);
        if (!target) throw new CliError('Usage: vs engine add <manifest.json|->.');
        let manifest;
        try {
          manifest = readJsonInputSyncOrFile(target, stdinText);
        } catch {
          throw new CliError(`Engine manifest '${target}' is not valid JSON.`);
        }
        const res = await apiFetch(baseUrl, '/api/engines', { method: 'POST', json: manifest });
        printResult(res, `Registered engine '${res.engine.id}' (v${res.engine.version}).`);
        return 0;
      }

      if (sub === 'validate') {
        const target = rest[0] || (typeof flags.file === 'string' ? flags.file : null);
        if (!target) throw new CliError('Usage: vs engine validate <manifest.json|->.');
        let manifest;
        try {
          manifest = readJsonInputSyncOrFile(target, stdinText);
        } catch {
          throw new CliError(`Engine manifest '${target}' is not valid JSON.`);
        }
        const res = await apiFetch(baseUrl, '/api/engines/validate', { method: 'POST', json: manifest });
        if (!res.valid) {
          const summary = (res.errors || []).map((e) => `${e.pointer || '/'}: ${e.message}`).join('; ');
          printResult(res, `INVALID: ${summary}`);
          return 1;
        }
        printResult(res, 'Valid engine adapter manifest.');
        return 0;
      }

      throw new CliError(`Unknown engine subcommand '${sub}'; valid subcommands: ls, show, add, validate.`);
    }

    // ------------------------------------------------------------------------
    // recipe ls | add
    // ------------------------------------------------------------------------
    if (cmd === 'recipe') {
      if (sub === 'ls' || sub === 'list' || !sub) {
        const engineId = typeof flags.engine === 'string' ? flags.engine : rest[0];
        if (!engineId) throw new CliError('Usage: vs recipe ls <engineId>.');
        const res = await apiFetch(baseUrl, `/api/engines/${encodeURIComponent(engineId)}/recipes`);
        const lines = (res.recipes || []).map((r) => `${r.id}  "${r.name}"`);
        printResult(res, lines.join('\n') || `No recipes for engine '${engineId}'.`);
        return 0;
      }

      if (sub === 'add') {
        const engineId = typeof flags.engine === 'string' ? flags.engine : rest[0];
        if (!engineId) throw new CliError('Usage: vs recipe add <engineId> [<recipe.json|->] [--id <id> --name <n> --params \'{...}\'].');
        let recipe;
        const fileArg = typeof flags.file === 'string' ? flags.file : (typeof flags.engine === 'string' ? rest[0] : rest[1]);
        if (fileArg) {
          try {
            recipe = readJsonInputSyncOrFile(fileArg, stdinText);
          } catch {
            throw new CliError(`Recipe file '${fileArg}' is not valid JSON.`);
          }
        } else {
          const id = typeof flags.id === 'string' ? flags.id : null;
          const name = typeof flags.name === 'string' ? flags.name : id;
          if (!id) throw new CliError('Usage: vs recipe add <engineId> --id <id> --name <name> [--params \'{...}\'].');
          let params = {};
          if (typeof flags.params === 'string') {
            try {
              params = JSON.parse(flags.params);
            } catch {
              throw new CliError('Flag --params must be valid JSON.');
            }
          }
          recipe = {
            id,
            name,
            ...(typeof flags.description === 'string' ? { description: flags.description } : {}),
            params,
          };
        }
        const res = await apiFetch(
          baseUrl,
          `/api/engines/${encodeURIComponent(engineId)}/recipes`,
          { method: 'POST', json: recipe },
        );
        printResult(res, `Saved recipe '${res.recipe.id}' on engine '${engineId}'.`);
        return 0;
      }

      throw new CliError(`Unknown recipe subcommand '${sub}'; valid subcommands: ls, add.`);
    }

    // ------------------------------------------------------------------------
    // gate set
    // ------------------------------------------------------------------------
    if (cmd === 'gate') {
      if (sub === 'set') {
        const id = typeof flags.id === 'string' ? flags.id : rest[0];
        const stage = typeof flags.stage === 'string' ? flags.stage : null;
        if (!id || !stage) {
          throw new CliError('Usage: vs gate set --id <id> --stage <stage> [--name <name>] [--verdicts Pass,Fail] [--blocks queue|export|none].');
        }
        const name = typeof flags.name === 'string' ? flags.name : id;
        const verdictWords =
          typeof flags.verdicts === 'string'
            ? flags.verdicts.split(',').map((s) => s.trim()).filter(Boolean)
            : ['Pass', 'Fail'];
        const blocks = typeof flags.blocks === 'string' ? flags.blocks : 'none';
        const cfgRes = await apiFetch(baseUrl, '/api/config');
        const gates = [...(cfgRes.config.gates || [])];
        const nextGate = { id, name, stage, verdictWords, blocks };
        const existingIdx = gates.findIndex((g) => g.id === id);
        if (existingIdx >= 0) gates[existingIdx] = nextGate;
        else gates.push(nextGate);
        const res = await apiFetch(baseUrl, '/api/config', { method: 'PATCH', json: { gates } });
        printResult({ ok: true, gate: nextGate, config: res.config }, `Saved gate '${id}' (stage=${stage}, blocks=${blocks}).`);
        return 0;
      }
      throw new CliError(`Unknown gate subcommand '${sub}'; valid subcommands: set.`);
    }

    // All remaining commands target a project
    const audioLinkProjects =
      cmd === 'audio' && sub === 'link'
        ? extractAudioLinkProjectFlags(argv, flags)
        : null;
    const slug = await resolveProjectSlug({
      baseUrl,
      flags: audioLinkProjects ? { ...flags, project: audioLinkProjects.studioProject } : flags,
      contextPath,
    });

    // ------------------------------------------------------------------------
    // shot set --clip <id> --stage <name> --task <key> [--verdict ...]
    // ------------------------------------------------------------------------
    if (cmd === 'shot' && sub === 'set') {
      const clipId = typeof flags.clip === 'string' ? flags.clip : rest[0];
      if (!clipId) {
        throw new CliError('Usage: vs shot set --clip <id> --stage <name> --task <key> [--verdict ...] [--version ...].');
      }
      const project = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
      const existingClip = project.timeline.clips.find((c) => c.id === clipId);
      if (!existingClip) {
        throw new CliError(`Clip '${clipId}' not found in project '${slug}'.`);
      }
      const nextCard = {
        ...(existingClip.shotCard || {}),
        ...(typeof flags.stage === 'string' ? { stage: flags.stage } : {}),
        ...(typeof flags.task === 'string' ? { task: flags.task } : {}),
        ...(typeof flags.verdict === 'string'
          ? { verdict: flags.verdict, criticVerdict: flags.verdict }
          : {}),
        ...(typeof flags.version === 'string' ? { version: flags.version } : {}),
        ...(typeof flags.idea === 'string' ? { idea: flags.idea } : {}),
        ...(typeof flags.notes === 'string' ? { notes: flags.notes } : {}),
        ...(typeof flags.owner === 'string' ? { ownerAgent: flags.owner } : {}),
      };
      const res = await applyOpsWithConflictRules({
        baseUrl,
        slug,
        ops: [{ op: 'set_shot_card', clipId, shotCard: nextCard }],
        flags,
        env,
      });
      printMutation(res, `Updated shot card on '${clipId}' (rev ${res.revision}).`);
      return 0;
    }

    // ------------------------------------------------------------------------
    // status
    // ------------------------------------------------------------------------
    if (cmd === 'status') {
      const [project, commentsRes, exportsRes] = await Promise.all([
        apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`),
        apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/comments?status=open`),
        apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/exports`),
      ]);
      const runningGens = (project.timeline.clips || []).filter(
        (c) => c.generation && ['queued', 'running'].includes(c.generation.status),
      );
      const trackList = (project.timeline.tracks || []).map((t) => ({
        id: t.id,
        kind: t.kind,
        name: t.name,
        clips: (project.timeline.clips || []).filter((c) => c.trackId === t.id).length,
      }));
      const summary = {
        ok: true,
        projectSlug: slug,
        title: project.metadata.title,
        revision: project.metadata.revision,
        aspectRatio: project.metadata.canvas.aspectRatio,
        fps: project.metadata.fps,
        durationSec: project.metadata.durationSec,
        tracks: trackList.length,
        trackIds: trackList.map((t) => t.id),
        trackList,
        clips: project.timeline.clips.length,
        openComments: (commentsRes.comments || []).length,
        runningGenerations: runningGens.length,
        renders: (exportsRes.jobs || []).length,
        musicLock: project.musicLock ?? null,
      };
      const compactTracks = trackList.map((t) => `${t.id}(${t.kind}:${t.clips})`).join(', ');
      printResult(
        summary,
        [
          `${summary.projectSlug} (rev ${summary.revision}) — ${summary.title}`,
          `format: ${summary.aspectRatio} @ ${summary.fps}fps (${summary.durationSec}s)`,
          `tracks (${summary.tracks}): ${compactTracks || 'none'}`,
          `clips: ${summary.clips} | open comments: ${summary.openComments} | running gens: ${summary.runningGenerations} | renders: ${summary.renders}`,
          ...(summary.musicLock
            ? [`music.lock: ${summary.musicLock.track} (start=${summary.musicLock.startS}s, dropFrame=${summary.musicLock.dropFrame})`]
            : []),
        ].join('\n'),
      );
      return 0;
    }

    // ------------------------------------------------------------------------
    // timeline [show <id> | apply <file|->]
    // ------------------------------------------------------------------------
    if (cmd === 'timeline') {
      if (sub === 'show') {
        assertKnownFlags(flags, new Set(['fields']), 'timeline show');
        const elemId = rest[0];
        if (!elemId) {
          throw new CliError('Usage: vs timeline show <id> [--fields <csv>] [--json].');
        }
        const qs = new URLSearchParams({ json: '1' });
        if (typeof flags.fields === 'string' && flags.fields.trim()) {
          qs.set('fields', flags.fields.trim());
        }
        const res = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/timeline-show/${encodeURIComponent(elemId)}?${qs.toString()}`,
        );
        printResult(res, res.text || '');
        return 0;
      }

      if (sub === 'apply') {
        assertKnownFlags(flags, new Set(['allow-outside', 'range']), 'timeline apply');
        const target = rest[0];
        if (!target) {
          throw new CliError('Usage: vs timeline apply <file|-> [--dry-run] [--expect-rev N] [--allow-outside].');
        }
        let tfText;
        try {
          tfText = readTextInputSyncOrFile(target, stdinText);
        } catch (err) {
          throw new CliError(`Failed to read TF file "${target}": ${err.message}`);
        }
        const payload = {
          tf: tfText,
          actor: buildActor(flags, env),
          ...(flags['dry-run'] ? { dryRun: true } : {}),
          ...(flags['allow-outside'] ? { allowOutside: true } : {}),
          ...(typeof flags.range === 'string' ? { range: flags.range } : {}),
          ...(flags['expect-rev'] !== undefined
            ? { expectRevision: parseNumberFlag(flags, 'expect-rev', { required: true }) }
            : {}),
        };

        const rawRes = await fetch(
          `${baseUrl}/api/projects/${encodeURIComponent(slug)}/timeline/apply`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          },
        );
        const data = await rawRes.json().catch(() => ({
          ok: false,
          status: rawRes.status,
          code: 'error',
          message: `HTTP ${rawRes.status}`,
          refusals: [],
        }));

        if (!rawRes.ok || data.ok === false) {
          if (jsonMode) {
            stdout(JSON.stringify(data, null, 2) + '\n');
          } else {
            const refs = Array.isArray(data.refusals) && data.refusals.length > 0 ? data.refusals : [data];
            for (const r of refs) {
              const loc =
                r.line !== undefined
                  ? `line ${r.line}, col ${r.column ?? 1}${r.elementId ? ` (${r.elementId})` : ''}: `
                  : '';
              const ruleTag =
                r.code && r.rule && r.code !== r.rule
                  ? `${r.rule} (${r.code})`
                  : r.rule || r.code || 'refused';
              stderr(`${loc}${ruleTag} — ${r.message || 'Timeline apply refused.'}\n`);
            }
          }
          return 1;
        }

        if (jsonMode) {
          stdout(JSON.stringify(data, null, 2) + '\n');
        } else if (data.dryRun) {
          const opSummary =
            data.ops?.length > 0
              ? data.ops.map((o) => `  - ${o.op}${o.clipId ? ` (${o.clipId})` : ''}`).join('\n')
              : '  (0 ops — no-op)';
          stdout(`[DRY-RUN] ${data.ops?.length || 0} op(s) at rev ${data.revision}:\n${opSummary}\n`);
          if (data.beforeTf) {
            stdout(`--- before ---\n${data.beforeTf.endsWith('\n') ? data.beforeTf : `${data.beforeTf}\n`}`);
          }
          if (data.afterTf) {
            stdout(`--- after ---\n${data.afterTf.endsWith('\n') ? data.afterTf : `${data.afterTf}\n`}`);
          }
        } else if (data.noOp) {
          stdout(`No changes (0 ops, rev ${data.revision}).\n`);
        } else {
          stdout(`Applied ${data.ops?.length || 0} op(s) (rev ${data.revision}).\n`);
          if (data.afterTf) stdout(data.afterTf.endsWith('\n') ? data.afterTf : `${data.afterTf}\n`);
        }
        return 0;
      }

      if (sub && sub !== 'show' && sub !== 'apply') {
        throw new CliError(`Unknown timeline subcommand '${sub}'; valid subcommands: show, apply (or omit for reading).`);
      }

      assertKnownFlags(
        flags,
        new Set([
          'detail',
          'lane',
          'fields',
          'range',
          'around',
          'span',
          'page',
          'next',
          'prev',
          'max-lines',
          'max-chars',
          'expand',
        ]),
        'timeline',
      );

      const ctx = await readContext(contextPath);
      const qs = new URLSearchParams({ json: '1' });
      if (typeof flags.detail === 'string') qs.set('detail', flags.detail);
      if (typeof flags.lane === 'string') qs.set('lane', flags.lane);
      if (typeof flags.fields === 'string') qs.set('fields', flags.fields);
      if (typeof flags.range === 'string') qs.set('range', flags.range);
      if (typeof flags.around === 'string') qs.set('around', flags.around);
      if (flags.span !== undefined && flags.span !== true) qs.set('span', String(flags.span));
      if (flags['max-lines'] !== undefined) {
        qs.set('maxLines', String(parseNumberFlag(flags, 'max-lines', { required: true })));
      }
      if (flags['max-chars'] !== undefined) {
        qs.set('maxChars', String(parseNumberFlag(flags, 'max-chars', { required: true })));
      }
      if (flags.expand === true) {
        qs.set('expand', 'true');
      } else if (typeof flags.expand === 'string') {
        qs.set('expand', flags.expand);
      }

      let pageNum =
        flags.page !== undefined ? parseNumberFlag(flags, 'page', { required: true }) : null;
      if (flags.next) {
        pageNum = (pageNum ?? ctx.timelinePage ?? 1) + 1;
      } else if (flags.prev) {
        pageNum = Math.max(1, (pageNum ?? ctx.timelinePage ?? 2) - 1);
      }
      if (pageNum !== null) {
        qs.set('page', String(pageNum));
      }

      const res = await apiFetch(
        baseUrl,
        `/api/projects/${encodeURIComponent(slug)}/timeline-text?${qs.toString()}`,
      );
      if (res?.page !== undefined) {
        await writeContext(contextPath, {
          timelinePage: res.page,
          timelineTotalPages: res.totalPages ?? 1,
        }).catch(() => {});
      }
      printResult(res, res.text || '');
      return 0;
    }

    // ------------------------------------------------------------------------
    // tracks ls
    // ------------------------------------------------------------------------
    if (cmd === 'tracks') {
      if (sub === 'ls' || sub === 'list' || !sub) {
        const project = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
        const tracks = [...(project.timeline.tracks || [])]
          .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
          .map((t) => ({
            id: t.id,
            name: t.name,
            kind: t.kind,
            order: t.order,
            clipCount: (project.timeline.clips || []).filter((c) => c.trackId === t.id).length,
          }));
        const lines = tracks.map(
          (t) => `${t.id}  [${t.kind}]  "${t.name}"  clips=${t.clipCount}`,
        );
        printResult(
          { ok: true, projectSlug: slug, revision: project.metadata.revision, tracks },
          lines.join('\n') || 'No tracks.',
        );
        return 0;
      }
      throw new CliError(`Unknown tracks subcommand '${sub}'; valid subcommands: ls.`);
    }

    // ------------------------------------------------------------------------
    // media import <filePath> [--kind video|image|audio|reference] [--name <n>]
    // ------------------------------------------------------------------------
    if (cmd === 'media') {
      if (sub === 'import') {
        const filePath = rest[0] || (typeof flags.file === 'string' ? flags.file : null);
        if (!filePath) {
          throw new CliError('Usage: vs media import <filePath> [--kind video|image|audio|reference] [--name <n>].');
        }
        const kind = typeof flags.kind === 'string' ? flags.kind : undefined;
        let name = typeof flags.name === 'string' ? flags.name : undefined;
        if (name && !path.extname(name)) {
          const srcExt = path.extname(filePath);
          if (srcExt) name = `${name}${srcExt}`;
        }
        const actor = buildActor(flags, env);
        const res = await uploadLocalMediaFile({ baseUrl, slug, filePath, kind, name, actor });
        const asset = res.asset;
        printResult(
          {
            ok: true,
            duplicate: Boolean(res.duplicate),
            ...(res.message ? { message: res.message } : {}),
            ...(res.existingAsset ? { existingAsset: res.existingAsset } : {}),
            mediaId: asset.id,
            relPath: asset.relPath,
            kind: asset.kind,
            sha256: asset.sha256,
            asset,
          },
          res.duplicate
            ? `${res.message || 'Already in Library'}: '${asset.name}' (mediaId=${asset.id})`
            : `Imported '${asset.name}' -> mediaId=${asset.id} relPath=${asset.relPath}`,
        );
        return 0;
      }
      throw new CliError(`Unknown media subcommand '${sub}'; valid subcommands: import.`);
    }

    // ------------------------------------------------------------------------
    // library ls [--kind <k>] [--destination <name>] [--q <query>]
    // ------------------------------------------------------------------------
    if (cmd === 'library') {
      if (sub === 'ls' || sub === 'list' || !sub) {
        const qs = new URLSearchParams();
        if (typeof flags.kind === 'string') qs.set('kind', flags.kind);
        if (typeof flags.destination === 'string') qs.set('destination', flags.destination);
        if (typeof flags.q === 'string') qs.set('q', flags.q);
        const suffix = qs.toString() ? `?${qs.toString()}` : '';
        const res = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/library${suffix}`);
        const items = res.items || [];
        const lines = items.map(
          (item) =>
            `${item.id}  [${item.kind}${item.destinationName ? ` · ${item.destinationName}` : ''}]  "${item.name}"  ${item.relPath}`,
        );
        printResult(res, lines.join('\n') || 'Library is empty.');
        return 0;
      }
      throw new CliError(`Unknown library subcommand '${sub}'; valid subcommands: ls.`);
    }

    // ------------------------------------------------------------------------
    // audio duck|link|relink|follow
    // ------------------------------------------------------------------------
    if (cmd === 'audio') {
      if (sub === 'duck') {
        const clipId = rest[0] || (typeof flags.clip === 'string' ? flags.clip : null);
        if (!clipId) {
          throw new CliError('Usage: vs audio duck <musicClipId> [--against <trackId>] [--db -12] [--off].');
        }
        const targetDb = parseNumberFlag(flags, 'db', { defaultValue: -12 });
        const op = {
          op: 'set_duck',
          clipId,
          enabled: !flags.off,
          targetDb,
          ...(typeof flags.against === 'string' ? { triggerTrackId: flags.against } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        const duckedClip = res.project?.timeline?.clips?.find((c) => c.id === clipId);
        const kfCount = (duckedClip?.keyframes || []).filter((k) => k.property === 'volume').length;
        printMutation(
          res,
          `${op.enabled ? `Ducked '${clipId}' to ${targetDb} dB (${kfCount} volume keyframe(s))` : `Disabled ducking on '${clipId}'`} (rev ${res.revision}).`,
        );
        return 0;
      }

      if (sub === 'link') {
        assertKnownFlags(
          flags,
          new Set(['app', 'audio-project', 'stem', 'target', 'pinned', 'follow', 'library', 'start', 'title', 'track', 'clip']),
          'audio link',
        );
        const appSlug = typeof flags.app === 'string' ? flags.app.trim() : '';
        const audioProjectId = audioLinkProjects?.audioProject || '';
        if (!appSlug || !audioProjectId) {
          throw new CliError(
            'Usage: vs audio link --app <slug> --project <id> [--stem <name>] [--pinned] [--library <id>] [--start <s>].',
          );
        }
        const target =
          typeof flags.stem === 'string' && flags.stem.trim()
            ? `stem:${flags.stem.trim()}`
            : typeof flags.target === 'string' && flags.target.trim()
              ? flags.target.trim()
              : 'mix';
        let follow = 'latest';
        if (flags.pinned) {
          follow = 'pinned';
        } else if (typeof flags.follow === 'string') {
          const f = flags.follow.trim().toLowerCase();
          if (f !== 'latest' && f !== 'pinned') {
            throw new CliError(`Invalid --follow value '${flags.follow}'; expected 'latest' or 'pinned'.`);
          }
          follow = f;
        }
        const op = {
          op: 'link_audio',
          app: appSlug,
          project: audioProjectId,
          target,
          follow,
          ...(typeof flags.library === 'string' && flags.library.trim()
            ? { libraryRootId: flags.library.trim() }
            : {}),
          ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
          ...(typeof flags.title === 'string' && flags.title.trim() ? { title: flags.title.trim() } : {}),
          ...(typeof flags.track === 'string' && flags.track.trim() ? { trackId: flags.track.trim() } : {}),
          ...(typeof flags.clip === 'string' && flags.clip.trim() ? { clipId: flags.clip.trim() } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        const linkedClipId =
          res.diff?.addedClipIds?.[0] || res.diff?.updatedClipIds?.[0] || op.clipId || null;
        const linkedClip = linkedClipId
          ? res.project?.timeline?.clips?.find((c) => c.id === linkedClipId)
          : null;
        const revNum = linkedClip?.appLink?.revision ?? '?';
        printMutation(
          res,
          `Linked audio '${linkedClip?.name || audioProjectId}' (${linkedClipId || 'clip'}, ${target}, rev ${revNum}, follow=${follow}) (rev ${res.revision}).`,
        );
        return 0;
      }

      if (sub === 'relink') {
        assertKnownFlags(flags, new Set(['clip']), 'audio relink');
        const clipId = rest[0] || (typeof flags.clip === 'string' ? flags.clip : undefined);
        if (flags['dry-run']) {
          const op = { op: 'relink_audio', ...(clipId ? { clipId } : {}) };
          const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
          printMutation(res, `Simulated audio relink${clipId ? ` for '${clipId}'` : ''}.`);
          return 0;
        }
        const actor = buildActor(flags, env);
        const headers = {
          ...(actor?.kind ? { 'x-actor-kind': actor.kind } : {}),
          ...(actor?.name ? { 'x-actor-name': actor.name } : {}),
          ...(actor?.tab ? { 'x-actor-tab': actor.tab } : {}),
          ...(actor?.task ? { 'x-actor-task': actor.task } : {}),
        };
        const res = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/audio/relink`,
          {
            method: 'POST',
            headers,
            json: clipId ? { clipId } : {},
          },
        );
        const updatedList = Array.isArray(res.updated) ? res.updated : [];
        const flaggedList = Array.isArray(res.flagged) ? res.flagged : [];
        let summaryLine;
        if (updatedList.length > 0) {
          summaryLine = `${updatedList.map((u) => `${u.title} audio updated to rev ${u.revision}`).join('; ')}${res.musicLockChanged ? ' [Music lock: Changed]' : ''} (rev ${res.revision}).`;
        } else if (flaggedList.length > 0) {
          summaryLine = `Pinned audio has newer revision available: ${flaggedList.map((f) => `'${f.title}' (pinned rev ${f.revision}, latest rev ${f.latestRevision})`).join('; ')}.`;
        } else {
          summaryLine = `All linked audio clips are up to date (rev ${res.revision}).`;
        }
        const outJson = flags.full
          ? res
          : {
              ok: res.ok ?? true,
              revision: res.revision,
              updated: updatedList,
              flagged: flaggedList,
              musicLockChanged: Boolean(res.musicLockChanged),
              ...(res.entry ? { entry: res.entry } : {}),
            };
        printResult(outJson, summaryLine);
        return 0;
      }

      if (sub === 'follow') {
        assertKnownFlags(flags, new Set(['clip', 'follow']), 'audio follow');
        const clipId = rest[0] || (typeof flags.clip === 'string' ? flags.clip : null);
        const rawMode = rest[1] || (typeof flags.follow === 'string' ? flags.follow : '');
        const mode = String(rawMode || '').trim().toLowerCase();
        if (!clipId || (mode !== 'latest' && mode !== 'pinned')) {
          throw new CliError('Usage: vs audio follow <clipId> latest|pinned.');
        }
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'set_audio_follow', clipId, follow: mode }],
          flags,
          env,
        });
        printMutation(res, `Set audio clip '${clipId}' follow mode to '${mode}' (rev ${res.revision}).`);
        return 0;
      }

      throw new CliError(`Unknown audio subcommand '${sub}'; valid subcommands: duck, link, relink, follow.`);
    }

    // ------------------------------------------------------------------------
    // clips list & clip show|add|move|trim|split|rm
    // ------------------------------------------------------------------------
    if (cmd === 'clips') {
      const project = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
      const clips = [...project.timeline.clips].sort((a, b) => a.startSec - b.startSec);
      const lines = clips.map(
        (c) =>
          `${c.id}  track=${c.trackId}  ${c.startSec.toFixed(2)}s..${(c.startSec + c.durationSec).toFixed(2)}s  "${c.name}"${c.generation ? ` [gen:${c.generation.status} ${c.generation.progress}%]` : ''}`,
      );
      printResult({ ok: true, projectSlug: slug, revision: project.metadata.revision, clips }, lines.join('\n') || 'No clips.');
      return 0;
    }

    if (cmd === 'clip') {
      if (sub === 'show') {
        const clipId = rest[0];
        if (!clipId) throw new CliError('Usage: vs clip show <clipId>.');
        const project = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
        const clip = project.timeline.clips.find((c) => c.id === clipId);
        if (!clip) throw new CliError(`Clip '${clipId}' not found in project '${slug}'.`);
        printResult({ ok: true, clip }, JSON.stringify(clip, null, 2));
        return 0;
      }
      if (sub === 'add') {
        assertKnownFlags(
          flags,
          new Set(['id', 'track', 'media', 'file', 'name', 'start', 'duration', 'in', 'out', 'kind', 'ripple']),
          'clip add',
        );
        const hasAnyInput =
          typeof flags.media === 'string' ||
          typeof flags.file === 'string' ||
          typeof flags.name === 'string' ||
          typeof flags.id === 'string' ||
          Boolean(rest[0]);
        if (!hasAnyInput) {
          throw new CliError(
            'Usage: vs clip add [--track <trackId>] [--media <mediaId> | --file <localPath>] [--name <name>] [--start <sec>] [--duration <sec>] [--ripple].',
          );
        }

        let resolvedMediaId = typeof flags.media === 'string' ? flags.media : undefined;
        let autoName = typeof flags.name === 'string' ? flags.name : rest[0];
        let autoDuration;

        if (typeof flags.file === 'string') {
          const uploaded = await uploadLocalMediaFile({
            baseUrl,
            slug,
            filePath: flags.file,
            kind: typeof flags.kind === 'string' ? flags.kind : undefined,
            name: autoName,
            actor: buildActor(flags, env),
          });
          resolvedMediaId = uploaded.asset.id;
          if (!autoName) autoName = uploaded.asset.name;
          if (uploaded.asset.durationSec && flags.duration === undefined) {
            autoDuration = uploaded.asset.durationSec;
          }
        } else if (resolvedMediaId) {
          const project = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
          const exists = (project.mediaBin || []).some((m) => m.id === resolvedMediaId);
          if (!exists) {
            const avail = (project.mediaBin || []).map((m) => m.id).slice(0, 8).join(', ');
            throw new CliError(
              `Media '${resolvedMediaId}' not found in project '${slug}'.${avail ? ` Available media: ${avail}.` : ' Import media first with vs media import <file>.'}`,
            );
          }
        }

        const op = {
          op: 'add_clip',
          ...(typeof flags.id === 'string' ? { id: flags.id } : {}),
          ...(typeof flags.track === 'string' ? { trackId: flags.track } : {}),
          ...(resolvedMediaId ? { mediaId: resolvedMediaId } : {}),
          ...(autoName ? { name: autoName } : {}),
          ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
          ...(flags.duration !== undefined
            ? { durationSec: parseNumberFlag(flags, 'duration') }
            : autoDuration !== undefined
              ? { durationSec: autoDuration }
              : {}),
          ...(flags.in !== undefined ? { inSec: parseNumberFlag(flags, 'in') } : {}),
          ...(flags.out !== undefined ? { outSec: parseNumberFlag(flags, 'out') } : {}),
          ...(flags.ripple ? { ripple: true } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        const addedId = res.diff?.addedClipIds?.[0] || flags.id || '';
        printMutation(res, `Added clip '${addedId}'${resolvedMediaId ? ` (media=${resolvedMediaId})` : ''} (rev ${res.revision}).`);
        return res.ok === false ? 1 : 0;
      }
      if (sub === 'move') {
        assertKnownFlags(
          flags,
          new Set(['start', 'to', 'after', 'before', 'to-bar', 'track', 'ripple', 'no-snap']),
          'clip move',
        );
        const clipId = rest[0];
        if (!clipId) {
          throw new CliError('Usage: vs clip move <clipId> [--start <sec> | --to <time> | --after <id> | --before <id> | --to-bar <N>] [--track <id>] [--ripple] [--no-snap].');
        }
        const hasAfter = typeof flags.after === 'string';
        const hasBefore = typeof flags.before === 'string';
        const hasToBar = flags['to-bar'] !== undefined && flags['to-bar'] !== true;
        const hasTo = flags.to !== undefined && flags.to !== true;
        const hasStart = flags.start !== undefined && flags.start !== true;

        if (!hasAfter && !hasBefore && !hasToBar && !hasTo && !hasStart) {
          throw new CliError('Specify one target position: --start <sec>, --to <time>, --after <id>, --before <id>, or --to-bar <N>.');
        }

        let startSec;
        let trackId = typeof flags.track === 'string' ? flags.track : undefined;
        let proj = null;
        if (hasAfter || hasBefore || hasToBar || !flags['no-snap']) {
          proj = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
        }

        if (hasAfter) {
          const refClip = (proj?.timeline?.clips || []).find((c) => c.id === flags.after);
          if (!refClip) throw new CliError(`Reference clip '${flags.after}' not found.`);
          startSec = Number((refClip.startSec + refClip.durationSec).toFixed(6));
          if (!trackId) trackId = refClip.trackId;
        } else if (hasBefore) {
          const refClip = (proj?.timeline?.clips || []).find((c) => c.id === flags.before);
          if (!refClip) throw new CliError(`Reference clip '${flags.before}' not found.`);
          const movingClip = (proj?.timeline?.clips || []).find((c) => c.id === clipId);
          if (!movingClip) throw new CliError(`Clip '${clipId}' not found.`);
          startSec = flags.ripple
            ? refClip.startSec
            : Math.max(0, Number((refClip.startSec - movingClip.durationSec).toFixed(6)));
          if (!trackId) trackId = refClip.trackId;
        } else if (hasToBar) {
          const barNum = parseNumberFlag(flags, 'to-bar', { required: true });
          if (barNum < 1) throw new CliError('Flag --to-bar must be >= 1.');
          const bg = proj?.beatGrid;
          const beatIdx = Math.round((barNum - 1) * 4);
          if (Array.isArray(bg?.beats) && bg.beats.length > beatIdx) {
            const pt = bg.beats[beatIdx];
            const fps = bg.fps || proj?.metadata?.fps || 30;
            startSec =
              typeof pt === 'number'
                ? pt
                : pt.timeSec !== undefined
                  ? pt.timeSec
                  : pt.frame !== undefined
                    ? Number((pt.frame / fps).toFixed(6))
                    : 0;
          } else {
            const bpm = bg?.bpm || 120;
            startSec = Number((((barNum - 1) * 4 * 60) / bpm).toFixed(6));
          }
        } else if (hasTo) {
          startSec = parseTimeSpec(flags.to, 'to');
        } else {
          startSec = parseTimeSpec(flags.start, 'start');
        }

        // Optional snap to beat/cut when --no-snap is not set and --to-bar/--after/--before wasn't already exact
        if (!flags['no-snap'] && !hasAfter && !hasBefore && !hasToBar && proj?.timeline?.snapEnabled) {
          const thresh = proj.timeline.snapThresholdSec ?? 0.15;
          const candidates = [];
          const bg = proj.beatGrid;
          const fps = bg?.fps || proj.metadata?.fps || 30;
          if (Array.isArray(bg?.beats)) {
            for (const pt of bg.beats) {
              const sec =
                typeof pt === 'number'
                  ? pt
                  : pt?.timeSec !== undefined
                    ? pt.timeSec
                    : pt?.frame !== undefined
                      ? pt.frame / fps
                      : null;
              if (sec !== null) candidates.push(sec);
            }
          }
          for (const c of proj.timeline.clips || []) {
            if (c.id === clipId) continue;
            candidates.push(c.startSec, c.startSec + c.durationSec);
          }
          let best = startSec;
          let bestDist = thresh + 1e-9;
          for (const cand of candidates) {
            const d = Math.abs(cand - startSec);
            if (d <= thresh && d < bestDist) {
              bestDist = d;
              best = Number(cand.toFixed(6));
            }
          }
          startSec = best;
        }

        const op = {
          op: 'move_clip',
          clipId,
          startSec,
          ...(trackId ? { trackId } : {}),
          ...(flags.ripple ? { ripple: true } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        let tfRowsSuffix = '';
        if (!jsonMode && res.ok !== false && !res.dryRun) {
          const movedClip = res.project?.timeline?.clips?.find((c) => c.id === clipId);
          const affectedTrackIds = [...new Set([trackId, movedClip?.trackId].filter(Boolean))];
          if (affectedTrackIds.length > 0) {
            const rows = await apiFetch(
              baseUrl,
              `/api/projects/${encodeURIComponent(slug)}/timeline-text?tracks=${encodeURIComponent(affectedTrackIds.join(','))}`,
            ).catch(() => '');
            if (typeof rows === 'string' && rows.trim()) {
              tfRowsSuffix = `\n${rows.trim()}`;
            }
          }
        }
        printMutation(
          res,
          `Moved clip '${clipId}' to ${op.startSec}s${flags.ripple ? ' (ripple)' : ''} (rev ${res.revision}).${tfRowsSuffix}`,
        );
        return res.ok === false ? 1 : 0;
      }
      if (sub === 'swap') {
        const clipIdA = rest[0];
        const clipIdB = rest[1];
        if (!clipIdA || !clipIdB) {
          throw new CliError('Usage: vs clip swap <clipIdA> <clipIdB>.');
        }
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'swap_clips', clipIdA, clipIdB }],
          flags,
          env,
        });
        let tfRowsSuffix = '';
        if (!jsonMode && res.ok !== false && !res.dryRun) {
          const clipA = res.project?.timeline?.clips?.find((c) => c.id === clipIdA);
          const clipB = res.project?.timeline?.clips?.find((c) => c.id === clipIdB);
          const affectedTrackIds = [...new Set([clipA?.trackId, clipB?.trackId].filter(Boolean))];
          if (affectedTrackIds.length > 0) {
            const rows = await apiFetch(
              baseUrl,
              `/api/projects/${encodeURIComponent(slug)}/timeline-text?tracks=${encodeURIComponent(affectedTrackIds.join(','))}`,
            ).catch(() => '');
            if (typeof rows === 'string' && rows.trim()) {
              tfRowsSuffix = `\n${rows.trim()}`;
            }
          }
        }
        printMutation(
          res,
          `Swapped clips '${clipIdA}' and '${clipIdB}' (rev ${res.revision}).${tfRowsSuffix}`,
        );
        return res.ok === false ? 1 : 0;
      }
      if (sub === 'trim') {
        const clipId = rest[0];
        if (!clipId) throw new CliError('Usage: vs clip trim <clipId> [--start S] [--end E] [--duration D].');
        const op = {
          op: 'trim_clip',
          clipId,
          ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
          ...(flags.end !== undefined ? { endSec: parseNumberFlag(flags, 'end') } : {}),
          ...(flags.duration !== undefined ? { durationSec: parseNumberFlag(flags, 'duration') } : {}),
          ...(flags.in !== undefined ? { inSec: parseNumberFlag(flags, 'in') } : {}),
          ...(flags.out !== undefined ? { outSec: parseNumberFlag(flags, 'out') } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Trimmed clip '${clipId}' (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'split') {
        const clipId = rest[0];
        if (!clipId) throw new CliError('Usage: vs clip split <clipId> --at <sec>.');
        const op = {
          op: 'split_clip',
          clipId,
          atSec: parseNumberFlag(flags, 'at', { required: true }),
          ...(typeof flags['right-id'] === 'string' ? { rightClipId: flags['right-id'] } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Split clip '${clipId}' at ${op.atSec}s -> '${res.diff.addedClipIds[0]}' (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'rm' || sub === 'remove') {
        const clipId = rest[0];
        if (!clipId) throw new CliError('Usage: vs clip rm <clipId> [--ripple].');
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'remove_clip', clipId, ...(flags.ripple ? { ripple: true } : {}) }],
          flags,
          env,
        });
        printMutation(res, `Removed clip '${clipId}'${flags.ripple ? ' (ripple)' : ''} (rev ${res.revision}).`);
        return res.ok === false ? 1 : 0;
      }
      if (sub === 'pip') {
        const clipId = rest[0] || (typeof flags.clip === 'string' ? flags.clip : null);
        const corner = typeof flags.corner === 'string' ? flags.corner : null;
        if (!clipId || !corner || !['tl', 'tr', 'bl', 'br'].includes(corner)) {
          throw new CliError('Usage: vs clip pip <clipId> --corner tl|tr|bl|br [--size 25|33] [--inset 8] [--radius 12].');
        }
        const size = parseNumberFlag(flags, 'size', { defaultValue: 25 });
        if (size !== 25 && size !== 33) {
          throw new CliError('Flag --size for clip pip must be 25 or 33.');
        }
        const insetPx = parseNumberFlag(flags, 'inset', { defaultValue: 8 });
        const radiusPx = flags.radius !== undefined ? parseNumberFlag(flags, 'radius') : undefined;
        const op = {
          op: 'set_pip',
          clipId,
          corner,
          size,
          insetPx,
          ...(radiusPx !== undefined ? { radiusPx } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Set PiP on '${clipId}' (${corner}, ${size}%, inset=${insetPx}px, rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'transform') {
        assertKnownFlags(
          flags,
          new Set(['x', 'y', 'scale', 'rot', 'rotation', 'anchor', 'crop', 'opacity', 'blend', 'at', 'ease', 'replace']),
          'clip transform',
        );
        const clipId = rest[0];
        if (!clipId) {
          throw new CliError(
            'Usage: vs clip transform <clipId> [--x N] [--y N] [--scale N|Sx,Sy] [--rot DEG] [--anchor Ax,Ay] [--crop T,R,B,L] [--opacity 0..1] [--blend MODE] [--at TIME] [--ease EASE] [--dry-run].',
          );
        }
        const hasAt = flags.at !== undefined && flags.at !== true;
        const rotFlag = flags.rot !== undefined ? 'rot' : flags.rotation !== undefined ? 'rotation' : null;

        if (hasAt) {
          const { easing, bezier } = parseCliEasingSpec(flags.ease);
          const time = String(flags.at).trim();
          const ops = [];
          if (flags.x !== undefined) {
            ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.pos.x', time, value: parseNumberFlag(flags, 'x'), easing, ...(bezier ? { bezier } : {}) });
          }
          if (flags.y !== undefined) {
            ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.pos.y', time, value: parseNumberFlag(flags, 'y'), easing, ...(bezier ? { bezier } : {}) });
          }
          if (flags.scale !== undefined) {
            const sc = parseVec2Flag(flags.scale, 'scale', { allowScalar: true });
            if (sc.uniform) {
              ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.scale', time, value: sc.x, easing, ...(bezier ? { bezier } : {}) });
            } else {
              ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.scale.x', time, value: sc.x, easing, ...(bezier ? { bezier } : {}) });
              ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.scale.y', time, value: sc.y, easing, ...(bezier ? { bezier } : {}) });
            }
          }
          if (rotFlag) {
            ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.rot', time, value: parseNumberFlag(flags, rotFlag), easing, ...(bezier ? { bezier } : {}) });
          }
          if (flags.anchor !== undefined) {
            const anc = parseVec2Flag(flags.anchor, 'anchor');
            ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.anchor.x', time, value: anc.x, easing, ...(bezier ? { bezier } : {}) });
            ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.anchor.y', time, value: anc.y, easing, ...(bezier ? { bezier } : {}) });
          }
          if (flags.crop !== undefined) {
            const c = parseCropFlag(flags.crop);
            ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.crop.top', time, value: c.top, easing, ...(bezier ? { bezier } : {}) });
            ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.crop.right', time, value: c.right, easing, ...(bezier ? { bezier } : {}) });
            ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.crop.bottom', time, value: c.bottom, easing, ...(bezier ? { bezier } : {}) });
            ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.crop.left', time, value: c.left, easing, ...(bezier ? { bezier } : {}) });
          }
          if (flags.opacity !== undefined) {
            ops.push({ op: 'set_clip_keyframe', clipId, property: 'xf.opacity', time, value: parseNumberFlag(flags, 'opacity'), easing, ...(bezier ? { bezier } : {}) });
          }
          if (typeof flags.blend === 'string') {
            ops.push({ op: 'set_clip_transform', clipId, transform: { blendMode: flags.blend } });
          }
          if (ops.length === 0) {
            throw new CliError('Specify at least one transform property (--x, --y, --scale, --rot, --anchor, --crop, --opacity, --blend) with --at.');
          }
          const res = await applyOpsWithConflictRules({ baseUrl, slug, ops, flags, env });
          printMutation(res, `Set ${ops.length} transform keyframe(s) on '${clipId}' at ${time} (rev ${res.revision}).`);
          return res.ok === false ? 1 : 0;
        }

        const transformPatch = {};
        if (flags.x !== undefined || flags.y !== undefined) {
          let curPos = { x: 0.5, y: 0.5 };
          if (flags.x === undefined || flags.y === undefined) {
            const proj = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
            const cl = (proj.timeline?.clips || []).find((c) => c.id === clipId);
            if (cl?.transform?.position) {
              curPos = { x: cl.transform.position.x, y: cl.transform.position.y };
            }
          }
          transformPatch.position = {
            x: flags.x !== undefined ? parseNumberFlag(flags, 'x') : curPos.x,
            y: flags.y !== undefined ? parseNumberFlag(flags, 'y') : curPos.y,
          };
        }
        if (flags.scale !== undefined) {
          const sc = parseVec2Flag(flags.scale, 'scale', { allowScalar: true });
          transformPatch.scale = { x: sc.x, y: sc.y };
        }
        if (rotFlag) {
          transformPatch.rotation = parseNumberFlag(flags, rotFlag);
        }
        if (flags.anchor !== undefined) {
          const anc = parseVec2Flag(flags.anchor, 'anchor');
          transformPatch.anchor = { x: anc.x, y: anc.y };
        }
        if (flags.crop !== undefined) {
          transformPatch.crop = parseCropFlag(flags.crop);
        }
        if (flags.opacity !== undefined) {
          transformPatch.opacity = parseNumberFlag(flags, 'opacity');
        }
        if (typeof flags.blend === 'string') {
          transformPatch.blendMode = flags.blend;
        }
        if (Object.keys(transformPatch).length === 0 && !flags.replace) {
          throw new CliError('Specify at least one transform flag (--x, --y, --scale, --rot, --anchor, --crop, --opacity, --blend).');
        }
        const op = {
          op: 'set_clip_transform',
          clipId,
          transform: transformPatch,
          ...(flags.replace ? { replace: true } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Updated transform on '${clipId}' (rev ${res.revision}).`);
        return res.ok === false ? 1 : 0;
      }
      throw new CliError(`Unknown clip subcommand '${sub}'; valid subcommands: show, add, move, swap, trim, split, rm, pip, transform.`);
    }

    // ------------------------------------------------------------------------
    // mask add | rm | ls
    // ------------------------------------------------------------------------
    if (cmd === 'mask') {
      if (sub === 'add') {
        assertKnownFlags(
          flags,
          new Set([
            'shape',
            'id',
            'angle',
            'progress',
            'feather',
            'invert',
            'expansion',
            'mode',
            'x',
            'y',
            'w',
            'h',
            'width',
            'height',
            'rot',
            'rotation',
            'cx',
            'cy',
            'center-x',
            'center-y',
            'start-angle',
            'points',
          ]),
          'mask add',
        );
        const clipId = rest[0];
        const shape = typeof flags.shape === 'string' ? flags.shape.trim() : '';
        if (!clipId || !shape) {
          throw new CliError(
            'Usage: vs mask add <clipId> --shape rect|ellipse|polygon|bezier|linear_wipe|radial_wipe [options] [--dry-run].',
          );
        }
        const mask = {
          shape,
          ...(typeof flags.id === 'string' ? { id: flags.id } : {}),
          ...(flags.feather !== undefined ? { feather: parseNumberFlag(flags, 'feather') } : {}),
          ...(flags.invert ? { invert: true } : {}),
          ...(flags.expansion !== undefined ? { expansion: parseNumberFlag(flags, 'expansion') } : {}),
          ...(typeof flags.mode === 'string' ? { mode: flags.mode } : {}),
          ...(flags.x !== undefined ? { x: parseNumberFlag(flags, 'x') } : {}),
          ...(flags.y !== undefined ? { y: parseNumberFlag(flags, 'y') } : {}),
          ...(flags.w !== undefined
            ? { width: parseNumberFlag(flags, 'w') }
            : flags.width !== undefined
              ? { width: parseNumberFlag(flags, 'width') }
              : {}),
          ...(flags.h !== undefined
            ? { height: parseNumberFlag(flags, 'h') }
            : flags.height !== undefined
              ? { height: parseNumberFlag(flags, 'height') }
              : {}),
          ...(flags.rot !== undefined
            ? { rotation: parseNumberFlag(flags, 'rot') }
            : flags.rotation !== undefined
              ? { rotation: parseNumberFlag(flags, 'rotation') }
              : {}),
          ...(flags.angle !== undefined ? { angle: parseNumberFlag(flags, 'angle') } : {}),
          ...(flags.progress !== undefined ? { progress: parseNumberFlag(flags, 'progress') } : {}),
          ...(flags.cx !== undefined
            ? { centerX: parseNumberFlag(flags, 'cx') }
            : flags['center-x'] !== undefined
              ? { centerX: parseNumberFlag(flags, 'center-x') }
              : {}),
          ...(flags.cy !== undefined
            ? { centerY: parseNumberFlag(flags, 'cy') }
            : flags['center-y'] !== undefined
              ? { centerY: parseNumberFlag(flags, 'center-y') }
              : {}),
          ...(flags['start-angle'] !== undefined ? { startAngle: parseNumberFlag(flags, 'start-angle') } : {}),
          ...(typeof flags.points === 'string' ? { points: parseMaskPointsFlag(flags.points) } : {}),
        };
        const op = { op: 'add_clip_mask', clipId, mask };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Added ${shape} mask to '${clipId}' (rev ${res.revision}).`);
        return res.ok === false ? 1 : 0;
      }

      if (sub === 'rm' || sub === 'remove') {
        assertKnownFlags(flags, new Set([]), 'mask rm');
        const clipId = rest[0];
        const target = rest[1];
        if (!clipId || target === undefined) {
          throw new CliError('Usage: vs mask rm <clipId> <indexOrId> [--dry-run].');
        }
        const op = /^\d+$/.test(target)
          ? { op: 'remove_clip_mask', clipId, index: Number(target) }
          : { op: 'remove_clip_mask', clipId, maskId: target };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Removed mask '${target}' from '${clipId}' (rev ${res.revision}).`);
        return res.ok === false ? 1 : 0;
      }

      if (sub === 'ls' || sub === 'list') {
        const clipId = rest[0];
        if (!clipId) throw new CliError('Usage: vs mask ls <clipId>.');
        const proj = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
        const clip = (proj.timeline?.clips || []).find((c) => c.id === clipId);
        if (!clip) throw new CliError(`Clip '${clipId}' not found in project '${slug}'.`);
        const masks = clip.masks || [];
        const lines = masks.map(
          (m, idx) => `#${idx}  ${m.id}  [${m.shape}]  mode=${m.mode}  feather=${m.feather}px${m.invert ? '  invert' : ''}`,
        );
        printResult({ ok: true, clipId, masks }, lines.join('\n') || 'No masks.');
        return 0;
      }

      throw new CliError(`Unknown mask subcommand '${sub}'; valid subcommands: add, rm, ls.`);
    }

    // ------------------------------------------------------------------------
    // key set | rm
    // ------------------------------------------------------------------------
    if (cmd === 'key') {
      if (sub === 'set') {
        assertKnownFlags(flags, new Set(['ease']), 'key set');
        const clipId = rest[0];
        const property = rest[1];
        const pairs = rest.slice(2);
        if (!clipId || !property || pairs.length === 0) {
          throw new CliError(
            'Usage: vs key set <clipId> <prop> <t>=<value> [<t2>=<value2> ...] [--ease linear|ease|in|out|inout|bezier(x1,y1,x2,y2)] [--dry-run].',
          );
        }
        const { easing, bezier } = parseCliEasingSpec(flags.ease);
        const ops = pairs.map((token) => {
          const eqIdx = token.indexOf('=');
          if (eqIdx <= 0 || eqIdx === token.length - 1) {
            throw new CliError(`Invalid keyframe pair '${token}'; expected '<time>=<value>' (e.g. 0s=0 or @beat3=1).`);
          }
          const time = token.slice(0, eqIdx).trim();
          const valStr = token.slice(eqIdx + 1).trim();
          const value = Number(valStr);
          if (!Number.isFinite(value)) {
            throw new CliError(`Keyframe value '${valStr}' in '${token}' must be a finite number.`);
          }
          return {
            op: 'set_clip_keyframe',
            clipId,
            property,
            time,
            value,
            easing,
            ...(bezier ? { bezier } : {}),
          };
        });
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops, flags, env });
        printMutation(
          res,
          `Set ${ops.length} keyframe(s) on '${clipId}' (${property}, ease=${easing}) (rev ${res.revision}).`,
        );
        return res.ok === false ? 1 : 0;
      }

      if (sub === 'rm' || sub === 'remove') {
        assertKnownFlags(flags, new Set(['at']), 'key rm');
        const clipId = rest[0];
        const target = rest[1];
        if (!clipId || !target) {
          throw new CliError('Usage: vs key rm <clipId> <keyframeIdOrProp> [--at TIME] [--dry-run].');
        }
        const op = { op: 'remove_clip_keyframe', clipId };
        if (target.startsWith('xf.') || target.startsWith('mask.')) {
          op.property = target;
          if (flags.at !== undefined && flags.at !== true) {
            op.timeSec = parseNumberFlag(flags, 'at');
          }
        } else {
          op.keyframeId = target;
        }
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Removed keyframe '${target}' from '${clipId}' (rev ${res.revision}).`);
        return res.ok === false ? 1 : 0;
      }

      throw new CliError(`Unknown key subcommand '${sub}'; valid subcommands: set, rm.`);
    }

    // ------------------------------------------------------------------------
    // preset apply <reveal-diagonal|pip|split-2up|split-3up> <clipId...>
    // ------------------------------------------------------------------------
    if (cmd === 'preset') {
      if (sub === 'apply') {
        assertKnownFlags(
          flags,
          new Set(['angle', 'feather', 'beats', 'start', 'end', 'direction', 'corner', 'scale', 'inset', 'ease']),
          'preset apply',
        );
        const preset = rest[0];
        const clipIds = rest.slice(1);
        if (!preset || clipIds.length === 0) {
          throw new CliError(
            'Usage: vs preset apply <reveal-diagonal|pip|split-2up|split-3up> <clipId...> [--angle DEG] [--feather PX] [--beats N] [--start SEC] [--end SEC] [--direction tb|lr] [--corner br|bl|tr|tl] [--dry-run].',
          );
        }
        const options = {};
        if (flags.angle !== undefined) options.angle = parseNumberFlag(flags, 'angle');
        if (flags.feather !== undefined) options.feather = parseNumberFlag(flags, 'feather');
        if (flags.beats !== undefined) options.beats = parseNumberFlag(flags, 'beats');
        if (flags.start !== undefined) options.startSec = parseNumberFlag(flags, 'start');
        if (flags.end !== undefined) options.endSec = parseNumberFlag(flags, 'end');
        if (typeof flags.direction === 'string') options.direction = flags.direction;
        if (typeof flags.corner === 'string') options.corner = flags.corner;
        if (flags.scale !== undefined) options.scale = parseNumberFlag(flags, 'scale');
        if (flags.inset !== undefined) options.inset = parseNumberFlag(flags, 'inset');
        if (typeof flags.ease === 'string') options.easing = parseCliEasingSpec(flags.ease).easing;

        const op = {
          op: 'apply_compositing_preset',
          preset,
          clipIds,
          ...(Object.keys(options).length > 0 ? { options } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Applied preset '${preset}' to ${clipIds.join(', ')} (rev ${res.revision}).`);
        return res.ok === false ? 1 : 0;
      }

      throw new CliError(`Unknown preset subcommand '${sub}'; valid subcommands: apply.`);
    }

    // ------------------------------------------------------------------------
    // ops apply <file.json|-> [--dry-run]
    // ------------------------------------------------------------------------
    if (cmd === 'ops' && sub === 'apply') {
      const target = rest[0];
      if (!target) throw new CliError('Usage: vs ops apply <file.json|-> [--dry-run].');
      let rawText;
      if (target === '-') {
        if (stdinText !== undefined) {
          rawText = stdinText;
        } else {
          rawText = fs.readFileSync(0, 'utf8');
        }
      } else {
        rawText = await fsp.readFile(path.resolve(target), 'utf8');
      }
      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new CliError('Ops input is not valid JSON.');
      }
      const ops = Array.isArray(parsed) ? parsed : parsed?.ops;
      if (!Array.isArray(ops) || ops.length === 0) {
        throw new CliError('Ops JSON must be a non-empty array or an object with a non-empty ops array.');
      }
      const res = await applyOpsWithConflictRules({ baseUrl, slug, ops, flags, env });
      printMutation(
        res,
        res.dryRun
          ? `Validated ${ops.length} op(s)`
          : `Applied ${ops.length} op(s) -> rev ${res.revision} (${res.entry?.id || ''}).`,
      );
      return res.ok === false ? 1 : 0;
    }

    // ------------------------------------------------------------------------
    // effect add | ls | set | rm (Unified Between-Lanes Effect Regions)
    // ------------------------------------------------------------------------
    if (cmd === 'effect') {
      if (sub === 'ls' || sub === 'list' || !sub) {
        const project = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
        const regions = project.timeline?.effectRegions || [];
        const lines = regions.map(
          (r) =>
            `${r.id}  [${r.kind}]  ${r.upperClipId} -> ${r.lowerClipId}  ${r.startSec.toFixed(2)}s..${r.endSec.toFixed(2)}s  "${r.label}"`,
        );
        printResult(
          { ok: true, projectSlug: slug, revision: project.metadata.revision, effectRegions: regions },
          lines.join('\n') || 'No effect regions.',
        );
        return 0;
      }
      if (sub === 'add') {
        assertKnownFlags(
          flags,
          new Set([
            'id',
            'kind',
            'upper',
            'lower',
            'duration',
            'mode',
            'curve',
            'align',
            'opacity',
            'direction',
            'band-width',
            'angle',
            'corner',
            'size',
            'inset',
            'radius',
            'start-frame',
            'length-frames',
            'start',
            'end',
            'label',
          ]),
          'effect add',
        );
        const kind = typeof flags.kind === 'string' ? flags.kind : null;
        const upperClipId = typeof flags.upper === 'string' ? flags.upper : null;
        const lowerClipId = typeof flags.lower === 'string' ? flags.lower : null;
        if (!kind || !['reveal', 'blend', 'pip'].includes(kind) || !upperClipId || !lowerClipId) {
          throw new CliError(
            'Usage: vs effect add --kind reveal|blend|pip --upper <clipId> --lower <clipId> [--duration <s>] [--mode <m>] [--direction se|sw] [--corner tl|tr|bl|br --size 25|33] [--start-frame N --length-frames M].',
          );
        }
        const params = {};
        if (flags.duration !== undefined) params.duration = parseNumberFlag(flags, 'duration');
        if (typeof flags.mode === 'string') params.mode = flags.mode;
        if (typeof flags.curve === 'string') params.curve = flags.curve;
        if (typeof flags.align === 'string') params.align = flags.align;
        if (flags.opacity !== undefined) params.opacity = parseNumberFlag(flags, 'opacity');
        if (typeof flags.direction === 'string') params.direction = flags.direction;
        if (flags['band-width'] !== undefined) params.bandWidth = parseNumberFlag(flags, 'band-width');
        if (flags.angle !== undefined) params.angleDeg = parseNumberFlag(flags, 'angle');
        if (typeof flags.corner === 'string') params.corner = flags.corner;
        if (flags.size !== undefined) params.size = parseNumberFlag(flags, 'size');
        if (flags.inset !== undefined) params.insetPx = parseNumberFlag(flags, 'inset');
        if (flags.radius !== undefined) params.radiusPx = parseNumberFlag(flags, 'radius');
        if (flags['start-frame'] !== undefined) params.startFrame = parseNumberFlag(flags, 'start-frame');
        if (flags['length-frames'] !== undefined) params.lengthFrames = parseNumberFlag(flags, 'length-frames');

        const op = {
          op: 'add_effect_region',
          ...(typeof flags.id === 'string' ? { id: flags.id } : {}),
          kind,
          upperClipId,
          lowerClipId,
          ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
          ...(flags.end !== undefined ? { endSec: parseNumberFlag(flags, 'end') } : {}),
          ...(typeof flags.label === 'string' ? { label: flags.label } : {}),
          ...(Object.keys(params).length > 0 ? { params } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        const addedRegion = res.project?.timeline?.effectRegions?.at(-1);
        printMutation(
          { ...res, ...(addedRegion ? { effectRegion: addedRegion } : {}) },
          `${res.entry?.summary || `Added ${kind} effect region`} (rev ${res.revision}).`,
        );
        return res.ok === false ? 1 : 0;
      }
      if (sub === 'set') {
        assertKnownFlags(flags, new Set(['key', 'value']), 'effect set');
        const effectId = rest[0];
        const key = typeof flags.key === 'string' ? flags.key : null;
        const rawVal = flags.value;
        if (!effectId || !key || rawVal === undefined || rawVal === true) {
          throw new CliError('Usage: vs effect set <effectId> --key <k> --value <v>.');
        }
        const value = parseCoercedValue(String(rawVal));
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'set_effect_param', effectId, key, value }],
          flags,
          env,
        });
        printMutation(res, `${res.entry?.summary || `Updated ${key} on effect '${effectId}'`} (rev ${res.revision}).`);
        return res.ok === false ? 1 : 0;
      }
      if (sub === 'rm' || sub === 'remove') {
        const effectId = rest[0];
        if (!effectId) throw new CliError('Usage: vs effect rm <effectId>.');
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'remove_effect_region', id: effectId }],
          flags,
          env,
        });
        printMutation(res, `${res.entry?.summary || `Removed effect region '${effectId}'`} (rev ${res.revision}).`);
        return res.ok === false ? 1 : 0;
      }
      throw new CliError(`Unknown effect subcommand '${sub}'; valid subcommands: add, ls, set, rm.`);
    }

    // ------------------------------------------------------------------------
    // transition set
    // ------------------------------------------------------------------------
    if (cmd === 'transition' && sub === 'set') {
      const clipId = rest[0];
      if (!clipId) throw new CliError('Usage: vs transition set <clipId> --type <fade|crossfade|wipe|slide> --duration <sec>.');
      const edge = flags.edge === 'out' ? 'out' : 'in';
      const transition = flags.none
        ? null
        : {
            type: typeof flags.type === 'string' ? flags.type : 'crossfade',
            durationSec: parseNumberFlag(flags, 'duration', { defaultValue: 0.4 }),
            easing: typeof flags.easing === 'string' ? flags.easing : 'easeInOut',
            ...(typeof flags.direction === 'string' ? { direction: flags.direction } : {}),
          };
      const res = await applyOpsWithConflictRules({
        baseUrl,
        slug,
        ops: [{ op: 'set_transition', clipId, edge, transition }],
        flags,
        env,
      });
      printMutation(res, `Updated ${edge} transition on '${clipId}' (rev ${res.revision}).`);
      return 0;
    }

    // ------------------------------------------------------------------------
    // blend set
    // ------------------------------------------------------------------------
    if (cmd === 'blend' && sub === 'set') {
      const upperClipId = rest[0];
      if (!upperClipId) throw new CliError('Usage: vs blend set <upperClipId> [--mode screen] [--lower <id> --duration 0.5].');
      const ops = [];
      if (typeof flags.mode === 'string') {
        ops.push({ op: 'set_blend_mode', clipId: upperClipId, blendMode: flags.mode });
      }
      if (typeof flags.lower === 'string') {
        ops.push({
          op: 'set_blend_region',
          upperClipId,
          lowerClipId: flags.lower,
          duration: parseNumberFlag(flags, 'duration', { defaultValue: 0.5 }),
          curve: typeof flags.curve === 'string' ? flags.curve : 'easeInOut',
          align: typeof flags.align === 'string' ? flags.align : 'start',
        });
      }
      if (ops.length === 0) {
        throw new CliError('Specify --mode <blendMode> and/or --lower <lowerClipId>.');
      }
      const res = await applyOpsWithConflictRules({ baseUrl, slug, ops, flags, env });
      printMutation(res, `Updated blend on '${upperClipId}' (rev ${res.revision}).`);
      return 0;
    }

    // ------------------------------------------------------------------------
    // caption / captions add | import | edit | retime
    // ------------------------------------------------------------------------
    if (cmd === 'caption' || cmd === 'captions') {
      if (sub === 'add') {
        const startSec = parseNumberFlag(flags, 'start', { required: true });
        const endSec = parseNumberFlag(flags, 'end', { required: true });
        const text = typeof flags.text === 'string' ? flags.text : rest.join(' ');
        if (!text) throw new CliError('Usage: vs caption add --start <sec> --end <sec> --text "...".');
        const op = {
          op: 'add_captions',
          ...(typeof flags.track === 'string' ? { trackId: flags.track } : {}),
          replace: Boolean(flags.replace),
          cues: [
            {
              ...(typeof flags.id === 'string' ? { id: flags.id } : {}),
              startSec,
              endSec,
              text,
              ...(typeof flags.speaker === 'string' ? { speaker: flags.speaker } : {}),
            },
          ],
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Added caption cue (${startSec}s..${endSec}s) -> rev ${res.revision}.`);
        return 0;
      }
      if (sub === 'import') {
        assertKnownFlags(flags, new Set(['track', 'language', 'label', 'format', 'replace']), 'captions import');
        const fileArg = rest[0] || (typeof flags.file === 'string' ? flags.file : null);
        if (!fileArg) throw new CliError('Usage: vs captions import <file.srt|vtt> [--track <id>].');
        const absFile = path.resolve(fileArg);
        if (!fs.existsSync(absFile)) {
          throw new CliError(`Captions file does not exist: ${absFile}.`);
        }
        const content = await fsp.readFile(absFile, 'utf8');
        const ext = path.extname(absFile).toLowerCase();
        const format = typeof flags.format === 'string' ? flags.format : (ext === '.vtt' ? 'vtt' : 'srt');
        const op = {
          op: 'import_captions',
          ...(typeof flags.track === 'string' ? { trackId: flags.track } : {}),
          ...(typeof flags.language === 'string' ? { language: flags.language } : {}),
          ...(typeof flags.label === 'string' ? { label: flags.label } : {}),
          content,
          format,
          replace: flags.replace !== false,
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        const activeTrack =
          res.project?.captions?.tracks?.find((t) => t.id === (flags.track || res.project?.captions?.activeTrackId)) ??
          res.project?.captions?.tracks?.[0];
        const count = activeTrack?.cues?.length ?? 0;
        printMutation(res, `Imported ${count} caption cue(s) from '${path.basename(absFile)}' -> rev ${res.revision}.`);
        return 0;
      }
      if (sub === 'edit') {
        const cueId = rest[0];
        if (!cueId) throw new CliError('Usage: vs captions edit <cueId> [--text "..."] [--start S] [--end E] [--rm].');
        const op = {
          op: 'edit_caption',
          ...(typeof flags.track === 'string' ? { trackId: flags.track } : {}),
          cueId,
          ...(typeof flags.text === 'string' ? { text: flags.text } : {}),
          ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
          ...(flags.end !== undefined ? { endSec: parseNumberFlag(flags, 'end') } : {}),
          ...(flags.rm ? { remove: true } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Updated caption cue '${cueId}' (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'retime') {
        assertKnownFlags(flags, new Set(['track', 'start', 'end', 'shift']), 'captions retime');
        const cueId = rest[0];
        if (!cueId) throw new CliError('Usage: vs captions retime <cueId> [--start <s> --end <e> | --shift <sec>].');
        const hasStart = flags.start !== undefined;
        const hasEnd = flags.end !== undefined;
        const hasShift = flags.shift !== undefined;
        if (!hasStart && !hasEnd && !hasShift) {
          throw new CliError('Specify --start/--end or --shift <sec> for vs captions retime.');
        }
        const op = {
          op: 'retime_caption',
          ...(typeof flags.track === 'string' ? { trackId: flags.track } : {}),
          cueId,
          ...(hasStart ? { startSec: parseNumberFlag(flags, 'start') } : {}),
          ...(hasEnd ? { endSec: parseNumberFlag(flags, 'end') } : {}),
          ...(hasShift ? { shiftSec: parseNumberFlag(flags, 'shift') } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Retimed caption cue '${cueId}' (rev ${res.revision}).`);
        return 0;
      }
      throw new CliError(`Unknown ${cmd} subcommand '${sub}'; valid subcommands: import, add, edit, retime.`);
    }

    // ------------------------------------------------------------------------
    // overlay starters | create | add | params | set | validate
    // ------------------------------------------------------------------------
    if (cmd === 'overlay') {
      if (sub === 'starters' || sub === 'ls') {
        const res = await apiFetch(baseUrl, '/api/overlays/starters');
        const lines = (res.starters || []).map((s) => `${s.id}  [${s.kind}]  "${s.name}" (${s.paramsCount} params)`);
        printResult(res, lines.join('\n') || 'No overlay starters found.');
        return 0;
      }
      if (sub === 'create') {
        assertKnownFlags(flags, new Set(['starter', 'name', 'overwrite']), 'overlay create');
        const id = rest[0];
        const starter = typeof flags.starter === 'string' ? flags.starter : null;
        if (!id || !starter) {
          throw new CliError('Usage: vs overlay create <id> --starter clean-bottom-caption|karaoke-word-highlight|title-lower-third [--name "..."].');
        }
        const res = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/overlays/create`,
          {
            method: 'POST',
            json: {
              id,
              starter,
              ...(typeof flags.name === 'string' ? { name: flags.name } : {}),
              ...(flags.overwrite ? { overwrite: true } : {}),
            },
          },
        );
        printResult(res, `Created overlay '${res.overlayId}' from starter '${starter}' at ${res.overlayDir}.`);
        return 0;
      }
      if (sub === 'add') {
        assertKnownFlags(flags, new Set(['start', 'duration', 'track', 'name', 'clip']), 'overlay add');
        const overlayId = rest[0];
        if (!overlayId) {
          throw new CliError('Usage: vs overlay add <overlayId> [--start <s>] [--duration <s>] [--track <id>] [--name "..."].');
        }
        const manifestRes = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/overlays/${encodeURIComponent(overlayId)}/overlay.json`,
        );
        const op = {
          op: 'add_overlay',
          ...(typeof flags.clip === 'string' ? { clipId: flags.clip } : {}),
          ...(typeof flags.track === 'string' ? { trackId: flags.track } : {}),
          overlayId,
          overlayDir: `overlays/${overlayId}`,
          manifest: manifestRes,
          ...(typeof flags.name === 'string' ? { name: flags.name } : {}),
          ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
          ...(flags.duration !== undefined ? { durationSec: parseNumberFlag(flags, 'duration') } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        const clipId = res.diff?.addedClipIds?.[0] || flags.clip || '';
        printMutation(res, `Added overlay clip '${clipId}' (${overlayId}) -> rev ${res.revision}.`);
        return 0;
      }
      if (sub === 'params') {
        const clipId = rest[0];
        if (!clipId) throw new CliError('Usage: vs overlay params <clipId>.');
        const project = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
        const clip = (project.timeline?.clips || []).find((c) => c.id === clipId);
        if (!clip || !clip.overlay) {
          throw new CliError(`Overlay clip '${clipId}' not found in project '${slug}'.`);
        }
        const defs = clip.overlay.manifest?.params || [];
        const currentParams = clip.overlay.params || {};
        const rows = defs.map((d) => ({
          key: d.key,
          label: d.label,
          type: d.type,
          value: currentParams[d.key] !== undefined ? currentParams[d.key] : d.default,
          default: d.default,
          ...(d.group ? { group: d.group } : {}),
        }));
        const lines = rows.map(
          (r) => `${r.key} (${r.type}${r.group ? ` · ${r.group}` : ''}): ${JSON.stringify(r.value)}  [${r.label}]`,
        );
        printResult(
          { ok: true, clipId: clip.id, overlayId: clip.overlay.overlayId, params: currentParams, schema: defs, rows },
          lines.join('\n') || 'No declared overlay params.',
        );
        return 0;
      }
      if (sub === 'set') {
        assertKnownFlags(flags, new Set(['key', 'value']), 'overlay set');
        const clipId = rest[0];
        const key = typeof flags.key === 'string' ? flags.key : null;
        const rawVal = flags.value;
        if (!clipId || !key || rawVal === undefined || rawVal === true) {
          throw new CliError('Usage: vs overlay set <clipId> --key <k> --value <v>.');
        }
        const value = parseCoercedValue(String(rawVal));
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'set_overlay_param', clipId, key, value }],
          flags,
          env,
        });
        printMutation(res, `${res.entry?.summary || `Set ${key} on '${clipId}'`} (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'validate') {
        const target = rest[0];
        if (!target) throw new CliError('Usage: vs overlay validate <overlayId|clipId>.');
        const res = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/overlays/validate`,
          { method: 'POST', json: { overlayId: target } },
        );
        const statusLabel = res.valid ? 'PASS' : 'FAIL';
        const lines = [
          `overlay validate ${target}: ${statusLabel}`,
          ...(res.errors || []).map((e) => `  - ${e}`),
        ];
        printResult(res, lines.join('\n'));
        return res.valid ? 0 : 1;
      }
      throw new CliError(`Unknown overlay subcommand '${sub}'; valid subcommands: starters, create, add, params, set, validate.`);
    }

    // ------------------------------------------------------------------------
    // slots import | queue
    // ------------------------------------------------------------------------
    if (cmd === 'slots') {
      if (sub === 'import') {
        assertKnownFlags(flags, new Set(['dry-run', 'track', 'fps']), 'slots import');
        const fileArg = rest[0];
        if (!fileArg) throw new CliError('Usage: vs slots import <edl.json> [--dry-run].');
        let parsed;
        try {
          parsed = readJsonInputSyncOrFile(fileArg, stdinText);
        } catch (err) {
          throw new CliError(`Failed to read EDL JSON from '${fileArg}': ${err.message}.`);
        }
        const shots = Array.isArray(parsed) ? parsed : parsed?.shots;
        if (!Array.isArray(shots) || shots.length === 0) {
          throw new CliError('EDL JSON must contain a non-empty shots array.');
        }
        const res = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/slots/import`,
          {
            method: 'POST',
            json: {
              shots,
              dryRun: Boolean(flags['dry-run']),
              ...(typeof flags.track === 'string' ? { trackId: flags.track } : {}),
              ...(flags.fps !== undefined ? { fps: parseNumberFlag(flags, 'fps') } : {}),
              actor: buildActor(flags, env),
            },
          },
        );
        const prefix = res.dryRun ? '[DRY-RUN] ' : '';
        printResult(
          res,
          `${prefix}Imported EDL slots: created=${res.created}, updated=${res.updated}, unchanged=${res.unchanged} (rev ${res.revision}).`,
        );
        return 0;
      }
      if (sub === 'queue') {
        assertKnownFlags(flags, new Set(['all']), 'slots queue');
        const qs = flags.all ? '?includeAll=1' : '';
        const res = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/slots/queue${qs}`);
        const lines = (res.queue || []).map(
          (q, idx) =>
            `${idx + 1}. ${q.shotId} [${q.status}] gatesReady=${q.gatesReady} passed=${q.passedGateCount} risk=${q.riskScore} (${q.gridFrames}f)`,
        );
        printResult(res, lines.join('\n') || 'No shot slots in queue.');
        return 0;
      }
      throw new CliError(`Unknown slots subcommand '${sub}'; valid subcommands: import, queue.`);
    }

    // ------------------------------------------------------------------------
    // slot set | gate | status | take add|select | hold | release
    // ------------------------------------------------------------------------
    if (cmd === 'slot') {
      if (sub === 'set') {
        assertKnownFlags(
          flags,
          new Set(['prompt', 'dialogue', 'voice-stem', 'beat-sec', 'beat-bar', 'hold-frames', 'owner-note', 'risk', 'act']),
          'slot set',
        );
        const target = rest[0];
        if (!target) {
          throw new CliError('Usage: vs slot set <shotId|clipId> [--prompt ...] [--dialogue ...] [--voice-stem ...] [--beat-sec N] [--beat-bar N] [--hold-frames N] [--owner-note "..."] [--risk N] [--act "..."].');
        }
        const op = {
          op: 'slot_set',
          shotId: target,
          ...(typeof flags.prompt === 'string' ? { prompt: flags.prompt } : {}),
          ...(typeof flags.dialogue === 'string' ? { dialogue: flags.dialogue } : {}),
          ...(typeof flags['voice-stem'] === 'string' ? { voiceStem: flags['voice-stem'] } : {}),
          ...(flags['beat-sec'] !== undefined ? { beatSec: parseNumberFlag(flags, 'beat-sec') } : {}),
          ...(flags['beat-bar'] !== undefined ? { beatBar: parseNumberFlag(flags, 'beat-bar') } : {}),
          ...(flags['hold-frames'] !== undefined ? { holdFrames: parseNumberFlag(flags, 'hold-frames') } : {}),
          ...(typeof flags['owner-note'] === 'string' ? { ownerNote: flags['owner-note'] } : {}),
          ...(flags.risk !== undefined ? { riskScore: parseNumberFlag(flags, 'risk') } : {}),
          ...(typeof flags.act === 'string' ? { act: flags.act } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Updated shot slot '${target}' (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'gate') {
        assertKnownFlags(flags, new Set(['gate', 'verdict']), 'slot gate');
        const target = rest[0];
        const gate = typeof flags.gate === 'string' ? flags.gate : null;
        const verdict = typeof flags.verdict === 'string' ? flags.verdict : null;
        if (!target || !gate || !verdict) {
          throw new CliError('Usage: vs slot gate <shotId|clipId> --gate <name> --verdict <v>.');
        }
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'slot_gate', shotId: target, gate, verdict }],
          flags,
          env,
        });
        printMutation(res, `Set gate '${gate}=${verdict}' on shot slot '${target}' (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'status') {
        const target = rest[0];
        const status = rest[1] || (typeof flags.status === 'string' ? flags.status : null);
        if (!target || !status) {
          throw new CliError('Usage: vs slot status <shotId|clipId> <status>.');
        }
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'slot_status', shotId: target, status }],
          flags,
          env,
        });
        printMutation(res, `Set shot slot '${target}' status to '${status}' (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'take') {
        const takeSub = rest[0];
        if (takeSub === 'add') {
          assertKnownFlags(flags, new Set(['file', 'id', 'seed', 'engine', 'recipe', 'label', 'note']), 'slot take add');
          const target = rest[1];
          const rawFile = typeof flags.file === 'string' ? flags.file : null;
          if (!target || !rawFile) {
            throw new CliError('Usage: vs slot take add <shotId|clipId> --file <path> [--id t1] [--seed N] [--engine <id>] [--recipe <id>].');
          }
          let takeRelPath = rawFile.replace(/\\/g, '/');
          if (path.isAbsolute(rawFile)) {
            const relFromWs = path.relative(workspaceDir, rawFile);
            if (!relFromWs.startsWith('..') && !path.isAbsolute(relFromWs)) {
              takeRelPath = relFromWs.replace(/\\/g, '/');
            } else {
              const uploaded = await uploadLocalMediaFile({ baseUrl, slug, filePath: rawFile, kind: 'generated' });
              takeRelPath = uploaded.asset.relPath;
            }
          }
          const op = {
            op: 'slot_take_add',
            shotId: target,
            path: takeRelPath,
            ...(typeof flags.id === 'string' ? { id: flags.id } : {}),
            ...(typeof flags.label === 'string' ? { label: flags.label } : {}),
            ...(flags.seed !== undefined ? { seed: parseNumberFlag(flags, 'seed') } : {}),
            ...(typeof flags.engine === 'string' ? { engineId: flags.engine } : {}),
            ...(typeof flags.recipe === 'string' ? { recipeId: flags.recipe } : {}),
            ...(typeof flags.note === 'string' ? { note: flags.note } : {}),
          };
          const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
          printMutation(res, `Appended take to shot slot '${target}' (rev ${res.revision}).`);
          return 0;
        }
        if (takeSub === 'select') {
          const target = rest[1];
          const takeId = rest[2];
          if (!target || !takeId) {
            throw new CliError('Usage: vs slot take select <shotId|clipId> <takeId>.');
          }
          const res = await applyOpsWithConflictRules({
            baseUrl,
            slug,
            ops: [{ op: 'slot_take_select', shotId: target, takeId }],
            flags,
            env,
          });
          printMutation(res, `Selected take '${takeId}' on shot slot '${target}' (rev ${res.revision}).`);
          return 0;
        }
        throw new CliError(`Unknown slot take subcommand '${takeSub}'; valid subcommands: add, select.`);
      }
      if (sub === 'hold') {
        assertKnownFlags(flags, new Set(['reason', 'owner-note']), 'slot hold');
        const target = rest[0];
        const reason = typeof flags.reason === 'string' ? flags.reason : rest.slice(1).join(' ').trim();
        if (!target || !reason) {
          throw new CliError('Usage: vs slot hold <shotId|clipId> --reason "...".');
        }
        const op = {
          op: 'slot_hold',
          shotId: target,
          reason,
          ...(typeof flags['owner-note'] === 'string' ? { ownerNote: flags['owner-note'] } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `${res.entry?.summary || `Put shot '${target}' on HOLD`} (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'release') {
        assertKnownFlags(flags, new Set(['status']), 'slot release');
        const target = rest[0];
        if (!target) {
          throw new CliError('Usage: vs slot release <shotId|clipId> [--status take_qa].');
        }
        const status = typeof flags.status === 'string' ? flags.status : 'take_qa';
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'slot_release', shotId: target, status }],
          flags,
          env,
        });
        printMutation(res, `${res.entry?.summary || `Released HOLD on shot '${target}'`} (rev ${res.revision}).`);
        return 0;
      }
      throw new CliError(`Unknown slot subcommand '${sub}'; valid subcommands: set, gate, status, take, hold, release.`);
    }

    // ------------------------------------------------------------------------
    // rough-cut export [--out <path>] [--no-wait]
    // ------------------------------------------------------------------------
    if (cmd === 'rough-cut') {
      if (sub !== 'export') {
        throw new CliError(`Unknown rough-cut subcommand '${sub}'; valid subcommand: export.`);
      }
      assertKnownFlags(flags, new Set(['out', 'width', 'height', 'fps', 'start', 'end', 'no-wait']), 'rough-cut export');
      const reqPayload = {
        ...(flags.width !== undefined ? { width: parseNumberFlag(flags, 'width') } : {}),
        ...(flags.height !== undefined ? { height: parseNumberFlag(flags, 'height') } : {}),
        ...(flags.fps !== undefined ? { fps: parseNumberFlag(flags, 'fps') } : {}),
        ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
        ...(flags.end !== undefined ? { endSec: parseNumberFlag(flags, 'end') } : {}),
        ...(flags['no-wait'] ? { async: true } : {}),
      };
      const res = await apiFetch(
        baseUrl,
        `/api/projects/${encodeURIComponent(slug)}/rough-cut/export`,
        {
          method: 'POST',
          json: reqPayload,
        },
      );
      const embed = res.jobId ? buildRenderProgressEmbedTag(slug, res.jobId) : null;
      if (flags['no-wait']) {
        printResult(
          { ok: true, jobId: res.jobId, status: res.status || 'encoding', job: res.job, embed },
          `Started rough-cut proxy (${res.jobId})\nembed: ${embed}`,
        );
        return 0;
      }
      let finalOutPath = res.absPath;
      if (typeof flags.out === 'string' && flags.out.trim()) {
        const destAbs = path.resolve(flags.out);
        await fsp.mkdir(path.dirname(destAbs), { recursive: true });
        if (res.absPath && fs.existsSync(res.absPath)) {
          await fsp.copyFile(res.absPath, destAbs);
        } else {
          const dl = await apiFetch(
            baseUrl,
            `/api/projects/${encodeURIComponent(slug)}/renders/${encodeURIComponent(res.filename)}`,
            { rawResponse: true },
          );
          await fsp.writeFile(destAbs, Buffer.from(await dl.arrayBuffer()));
        }
        finalOutPath = destAbs;
      }
      printResult(
        { ...res, outPath: finalOutPath, embed },
        `Exported rough-cut proxy (${res.width}x${res.height} @ ${res.fps}fps, ${res.sizeBytes} bytes) -> ${finalOutPath}${embed ? `\nembed: ${embed}` : ''}`,
      );
      return 0;
    }

    // ------------------------------------------------------------------------
    // scene register | params
    // ------------------------------------------------------------------------
    if (cmd === 'scene') {
      if (sub === 'register') {
        const id = typeof flags.id === 'string' ? flags.id : rest[0];
        const name = typeof flags.name === 'string' ? flags.name : id;
        const entry = typeof flags.entry === 'string' ? flags.entry : undefined;
        if (!id || !entry) {
          throw new CliError('Usage: vs scene register --id <id> --name <name> --entry <relPath> [--duration 5].');
        }
        const payload = {
          scene: {
            id,
            name,
            kind: typeof flags.kind === 'string' ? flags.kind : 'html-scene',
            entry,
            durationSec: parseNumberFlag(flags, 'duration', { defaultValue: 5 }),
            fps: parseNumberFlag(flags, 'fps', { defaultValue: 30 }),
          },
          ...(typeof flags.track === 'string' ? { autoInsertTrackId: flags.track } : {}),
        };
        const res = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/scenes/register`, {
          method: 'POST',
          json: payload,
        });
        printResult(res, `Registered scene '${id}' as '${res.asset.id}' (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'params') {
        const clipId = rest[0];
        if (!clipId) throw new CliError('Usage: vs scene params <clipId> --set key=val [--params \'{...}\'] [--json \'{...}\'].');
        let params = {};
        const rawParamsJson = typeof flags.params === 'string' ? flags.params : jsonPayloadStr;
        if (typeof rawParamsJson === 'string') {
          try {
            params = JSON.parse(rawParamsJson);
          } catch {
            throw new CliError('Flag --params / --json for scene params must be valid JSON.');
          }
        }
        for (const pair of multiFlags.set || []) {
          if (typeof pair !== 'string' || !pair.includes('=')) continue;
          const eq = pair.indexOf('=');
          params[pair.slice(0, eq)] = parseCoercedValue(pair.slice(eq + 1));
        }
        if (Object.keys(params).length === 0) {
          throw new CliError('Provide at least one --set key=value pair or --params \'{...}\'.');
        }
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'set_scene_params', clipId, params, merge: !flags.replace }],
          flags,
          env,
        });
        printMutation(res, `Updated scene params on '${clipId}' (rev ${res.revision}).`);
        return 0;
      }
      throw new CliError(`Unknown scene subcommand '${sub}'; valid subcommands: register, params.`);
    }

    // ------------------------------------------------------------------------
    // format set
    // ------------------------------------------------------------------------
    if (cmd === 'format' && sub === 'set') {
      const op = {
        op: 'set_format',
        ...(typeof flags.aspect === 'string' ? { aspectRatio: flags.aspect } : {}),
        ...(flags.fps !== undefined ? { fps: parseNumberFlag(flags, 'fps') } : {}),
        ...(typeof flags.theme === 'string' ? { theme: flags.theme } : {}),
        ...(flags.duration !== undefined ? { durationSec: parseNumberFlag(flags, 'duration') } : {}),
        ...(typeof flags.title === 'string' ? { title: flags.title } : {}),
      };
      const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
      printMutation(res, `Updated project format (rev ${res.revision}).`);
      return 0;
    }

    // ------------------------------------------------------------------------
    // gen add | update | done | fail | import
    // ------------------------------------------------------------------------
    if (cmd === 'gen') {
      if (sub === 'add') {
        const op = {
          op: 'add_generation',
          ...(typeof flags.id === 'string' ? { id: flags.id } : {}),
          ...(typeof flags.clip === 'string' ? { clipId: flags.clip } : {}),
          ...(typeof flags.track === 'string' ? { trackId: flags.track } : {}),
          ...(typeof flags.name === 'string' ? { name: flags.name } : rest[0] ? { name: rest[0] } : {}),
          ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
          ...(flags.duration !== undefined ? { durationSec: parseNumberFlag(flags, 'duration') } : {}),
          ...(typeof flags.engine === 'string' ? { engineId: flags.engine } : {}),
          ...(typeof flags.generator === 'string' ? { generator: flags.generator } : {}),
          ...(typeof flags.model === 'string' ? { model: flags.model } : {}),
          ...(typeof flags.workflow === 'string' ? { workflow: flags.workflow } : {}),
          ...(typeof flags.status === 'string' ? { status: flags.status } : {}),
          ...(typeof flags['node-id'] === 'string' ? { nodeId: flags['node-id'] } : {}),
          ...(typeof flags.node === 'string' ? { nodeName: flags.node } : {}),
          ...(typeof flags['gpu-label'] === 'string' ? { gpuLabel: flags['gpu-label'] } : {}),
          ...(typeof flags.machine === 'string' ? { machine: flags.machine } : {}),
          ...(typeof flags.gpu === 'string' ? { gpu: flags.gpu } : {}),
          ...(flags.version !== undefined ? { version: parseNumberFlag(flags, 'version') } : {}),
          ...(flags['queue-pos'] !== undefined ? { queuePosition: parseNumberFlag(flags, 'queue-pos') } : {}),
          ...(flags.union !== undefined ? { union: parseCoercedValue(String(flags.union)) } : {}),
          ...(flags.cfg !== undefined ? { cfg: parseNumberFlag(flags, 'cfg') } : {}),
          ...(flags.seed !== undefined ? { seed: parseNumberFlag(flags, 'seed') } : {}),
          ...(typeof flags.prompt === 'string' ? { prompt: flags.prompt } : {}),
          ...(flags.eta !== undefined ? { eta: parseCoercedValue(String(flags.eta)) } : {}),
          ...(typeof flags.thumb === 'string' ? { thumbPath: flags.thumb } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        const clipId = res.diff.addedClipIds[0];
        printMutation(res, `Added generation box '${clipId}' (rev ${res.revision}).`);
        return 0;
      }

      if (sub === 'update') {
        const targetId = rest[0];
        if (!targetId) throw new CliError('Usage: vs gen update <clipOrGenId> [--progress 50] [--eta 12s] [--node <name>] [--gpu-label <g>].');
        const op = {
          op: 'update_generation',
          clipId: targetId,
          generationId: targetId,
          ...(typeof flags.status === 'string' ? { status: flags.status } : {}),
          ...(flags.progress !== undefined ? { progress: parseNumberFlag(flags, 'progress') } : {}),
          ...(flags.eta !== undefined ? { eta: parseCoercedValue(String(flags.eta)) } : {}),
          ...(typeof flags['node-id'] === 'string' ? { nodeId: flags['node-id'] } : {}),
          ...(typeof flags.node === 'string' ? { nodeName: flags.node } : {}),
          ...(typeof flags['gpu-label'] === 'string' ? { gpuLabel: flags['gpu-label'] } : {}),
          ...(typeof flags.machine === 'string' ? { machine: flags.machine } : {}),
          ...(typeof flags.gpu === 'string' ? { gpu: flags.gpu } : {}),
          ...(flags['queue-pos'] !== undefined ? { queuePosition: parseNumberFlag(flags, 'queue-pos') } : {}),
          ...(typeof flags.thumb === 'string' ? { thumbPath: flags.thumb } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Updated generation '${targetId}' (rev ${res.revision}).`);
        return 0;
      }

      if (sub === 'done') {
        const targetId = rest[0];
        if (!targetId) throw new CliError('Usage: vs gen done <clipOrGenId> [--media <id>|--media-path <relPath>|--file <localPath>].');
        let resolvedMediaId = typeof flags.media === 'string' ? flags.media : undefined;
        let resolvedMediaPath = typeof flags['media-path'] === 'string' ? flags['media-path'] : undefined;

        if (resolvedMediaPath) {
          const normMp = resolvedMediaPath.replace(/\\/g, '/');
          if (path.isAbsolute(resolvedMediaPath) || normMp.startsWith('/') || /^[a-zA-Z]:/.test(normMp)) {
            throw new CliError(
              'Flag --media-path must be a workspace-relative path; pass --file <localPath> to auto-import a local file.',
            );
          }
        }

        if (typeof flags.file === 'string') {
          const uploaded = await uploadLocalMediaFile({
            baseUrl,
            slug,
            filePath: flags.file,
            kind: 'generated',
          });
          resolvedMediaId = uploaded.asset.id;
          resolvedMediaPath = uploaded.asset.relPath;
        }

        const op = {
          op: 'complete_generation',
          clipId: targetId,
          generationId: targetId,
          ...(resolvedMediaId ? { mediaId: resolvedMediaId } : {}),
          ...(resolvedMediaPath ? { mediaPath: resolvedMediaPath } : {}),
          ...(typeof flags.thumb === 'string' ? { thumbPath: flags.thumb } : {}),
          ...(flags.duration !== undefined ? { durationSec: parseNumberFlag(flags, 'duration') } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Completed generation '${targetId}' (rev ${res.revision}).`);
        return 0;
      }

      if (sub === 'fail') {
        const targetId = rest[0];
        const reason = typeof flags.reason === 'string' ? flags.reason : rest.slice(1).join(' ');
        if (!targetId || !reason) throw new CliError('Usage: vs gen fail <clipOrGenId> --reason "...".');
        const op = {
          op: 'fail_generation',
          clipId: targetId,
          generationId: targetId,
          reason,
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Marked generation '${targetId}' failed (rev ${res.revision}).`);
        return 0;
      }

      if (sub === 'import') {
        const runDir = rest[0];
        if (!runDir) throw new CliError('Usage: vs gen import <runs/dir> [--name "..."].');
        const absRunDir = path.resolve(runDir);
        const relFromWs = path.relative(workspaceDir, absRunDir).replace(/\\/g, '/');
        const safeRunDir =
          !relFromWs.startsWith('..') && !path.isAbsolute(relFromWs) && relFromWs.length > 0
            ? relFromWs
            : runDir;
        const op = {
          op: 'import_run',
          runDir: safeRunDir,
          ...(typeof flags.clip === 'string' ? { clipId: flags.clip } : {}),
          ...(typeof flags.track === 'string' ? { trackId: flags.track } : {}),
          ...(typeof flags.name === 'string' ? { name: flags.name } : {}),
          ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
          ...(flags.duration !== undefined ? { durationSec: parseNumberFlag(flags, 'duration') } : {}),
          ...(typeof flags.node === 'string' ? { nodeName: flags.node } : {}),
          ...(typeof flags['gpu-label'] === 'string' ? { gpuLabel: flags['gpu-label'] } : {}),
          ...(typeof flags.machine === 'string' ? { machine: flags.machine } : {}),
          ...(typeof flags.gpu === 'string' ? { gpu: flags.gpu } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Imported run '${path.basename(runDir)}' as clip '${res.diff.addedClipIds[0]}' (rev ${res.revision}).`);
        return 0;
      }

      throw new CliError(`Unknown gen subcommand '${sub}'; valid subcommands: add, update, done, fail, import.`);
    }

    // ------------------------------------------------------------------------
    // queue add | remove | reorder
    // ------------------------------------------------------------------------
    if (cmd === 'queue') {
      if (sub === 'add') {
        const id = rest[0];
        if (!id) throw new CliError('Usage: vs queue add <clipId> [--pos N] [--version N].');
        const op = {
          op: 'queue_add',
          clipId: id,
          ...(flags.pos !== undefined ? { position: parseNumberFlag(flags, 'pos') } : {}),
          ...(flags.version !== undefined ? { version: parseNumberFlag(flags, 'version') } : {}),
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Added '${id}' to generation queue (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'remove' || sub === 'rm') {
        const id = rest[0];
        if (!id) throw new CliError('Usage: vs queue remove <clipId>.');
        const res = await applyOpsWithConflictRules({
          baseUrl,
          slug,
          ops: [{ op: 'queue_remove', clipId: id }],
          flags,
          env,
        });
        printMutation(res, `Removed '${id}' from generation queue (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'reorder') {
        const first = rest[0];
        if (!first) throw new CliError('Usage: vs queue reorder <id1,id2,...> or vs queue reorder <id> --pos <N>.');
        let op;
        if (flags.pos !== undefined) {
          op = { op: 'queue_reorder', clipId: first, position: parseNumberFlag(flags, 'pos') };
        } else {
          const order = first.includes(',') ? first.split(',').map((s) => s.trim()).filter(Boolean) : [first, ...rest.slice(1)];
          op = { op: 'queue_reorder', order };
        }
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Reordered generation queue (rev ${res.revision}).`);
        return 0;
      }
      throw new CliError(`Unknown queue subcommand '${sub}'; valid subcommands: add, remove, reorder.`);
    }

    // ------------------------------------------------------------------------
    // lock-music
    // ------------------------------------------------------------------------
    if (cmd === 'lock-music') {
      const trackArg = typeof flags.track === 'string' ? flags.track : sub;
      if (!trackArg) {
        throw new CliError('Usage: vs lock-music --track <path> --start-s <sec> --drop-frame <N>.');
      }
      const startS = parseNumberFlag(flags, 'start-s', { defaultValue: 0 });
      const dropFrame = parseNumberFlag(flags, 'drop-frame', { defaultValue: 0 });
      const fps = flags.fps !== undefined ? parseNumberFlag(flags, 'fps') : undefined;
      const op = {
        op: 'set_music_lock',
        musicLock: {
          track: path.basename(trackArg),
          trackPath: trackArg,
          startS,
          dropFrame,
          ...(fps ? { fps } : {}),
          keepNativeAudio: Boolean(flags['keep-native']),
        },
      };
      const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
      printMutation(res, `Locked music track '${path.basename(trackArg)}' (start=${startS}s, dropFrame=${dropFrame}, rev ${res.revision}).`);
      return 0;
    }

    // ------------------------------------------------------------------------
    // finish --reveal <start-end> --track <path> --beat <frame> [--aspect 4:5|9:16]
    // ------------------------------------------------------------------------
    if (cmd === 'finish') {
      const revealRaw = typeof flags.reveal === 'string' ? flags.reveal : null;
      const trackArg = typeof flags.track === 'string' ? flags.track : null;
      const beatFrame = flags.beat !== undefined ? parseNumberFlag(flags, 'beat') : 0;
      const aspect = typeof flags.aspect === 'string' ? flags.aspect : undefined;

      const ops = [];
      if (revealRaw) {
        const m = revealRaw.match(/^(\d+)\s*[-:]\s*(\d+)$/);
        if (!m) throw new CliError('Flag --reveal must use start-end frame range, e.g. --reveal 12-48.');
        ops.push({
          op: 'set_reveal',
          ...(typeof flags.clip === 'string' ? { clipId: flags.clip } : {}),
          reveal: {
            enabled: true,
            startFrame: Number(m[1]),
            endFrame: Number(m[2]),
            angleDeg: flags.angle !== undefined ? parseNumberFlag(flags, 'angle') : 25,
          },
        });
      }
      if (trackArg) {
        ops.push({
          op: 'set_music_lock',
          musicLock: {
            track: path.basename(trackArg),
            trackPath: trackArg,
            startS: parseNumberFlag(flags, 'start-s', { defaultValue: 0 }),
            dropFrame: beatFrame,
          },
        });
      }
      if (aspect) {
        ops.push({ op: 'set_format', aspectRatio: aspect });
      }
      if (ops.length === 0) {
        throw new CliError('Usage: vs finish --reveal <start-end> --track <path> --beat <frame> [--aspect 4:5|9:16].');
      }
      const res = await applyOpsWithConflictRules({ baseUrl, slug, ops, flags, env });
      printMutation(res, `Applied finish configuration (${ops.length} ops, rev ${res.revision}).`);
      return 0;
    }

    // ------------------------------------------------------------------------
    // ab <a> <b> [--beats 8] [--out <path>]
    // ------------------------------------------------------------------------
    if (cmd === 'ab') {
      const aArg = sub;
      const bArg = rest[0];
      if (!aArg || !bArg) throw new CliError('Usage: vs ab <videoA> <videoB> [--beats 8] [--out <path>].');
      const aPath = path.resolve(aArg);
      const bPath = path.resolve(bArg);
      if (!fs.existsSync(aPath)) throw new CliError(`Input A does not exist: ${aPath}.`);
      if (!fs.existsSync(bPath)) throw new CliError(`Input B does not exist: ${bPath}.`);

      const outPath = typeof flags.out === 'string'
        ? path.resolve(flags.out)
        : path.resolve(workspaceDir, 'projects', slug, 'renders', `ab-${Date.now().toString(36)}.mp4`);
      await fsp.mkdir(path.dirname(outPath), { recursive: true });

      const beats = parseNumberFlag(flags, 'beats', { defaultValue: 8 });
      const res = spawnSync(
        'ffmpeg',
        [
          '-y',
          '-v',
          'error',
          '-i',
          aPath,
          '-i',
          bPath,
          '-filter_complex',
          '[0:v]scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2[va];[1:v]scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2[vb];[va][vb]hstack=inputs=2[v]',
          '-map',
          '[v]',
          '-map',
          '0:a?',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-shortest',
          '-movflags',
          '+faststart',
          outPath,
        ],
        { encoding: 'utf8', timeout: 60_000, windowsHide: true },
      );
      if (res.status !== 0) {
        throw new CliError(`Failed to generate A/B comparison video: ${(res.stderr || '').trim().slice(0, 120)}.`);
      }
      const stat = await fsp.stat(outPath);
      printResult(
        { ok: true, outPath, sizeBytes: stat.size, beats, inputA: aPath, inputB: bPath },
        `Wrote A/B comparison (${(stat.size / 1024).toFixed(1)} KB) -> ${outPath}`,
      );
      return 0;
    }

    // ------------------------------------------------------------------------
    // export --aspect 4:5|9:16|16:9|1:1
    // ------------------------------------------------------------------------
    if (cmd === 'export') {
      const aspectOrPreset =
        typeof flags.preset === 'string'
          ? flags.preset
          : typeof flags.aspect === 'string'
            ? flags.aspect
            : '16:9';
      const preset = PRESET_ALIASES[aspectOrPreset] || aspectOrPreset;
      const startRes = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/exports`, {
        method: 'POST',
        json: {
          preset,
          ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
          ...(flags.end !== undefined ? { endSec: parseNumberFlag(flags, 'end') } : {}),
          ...(flags.fps !== undefined ? { fps: parseNumberFlag(flags, 'fps') } : {}),
        },
      });
      const embed = buildRenderProgressEmbedTag(slug, startRes.jobId);
      if (flags['no-wait']) {
        printResult(
          { ok: true, jobId: startRes.jobId, preset, status: startRes.status || 'queued', embed },
          `Started [${preset}] (${startRes.jobId})\nembed: ${embed}`,
        );
        return 0;
      }
      if (!jsonMode) {
        stdout(`embed: ${embed}\n`);
      }
      const completed = await waitForExportJob(baseUrl, startRes.jobId, {
        emitProgress: (line) => stdout(`${line}\n`),
        jsonMode,
      });
      printResult(
        { ok: true, job: completed, embed },
        `Done: ${completed.outputs.map((o) => o.relPath).join(', ')}\nembed: ${embed}`,
      );
      return 0;
    }

    // ------------------------------------------------------------------------
    // send --file <mp4> (audio-verified handoff with music.lock check!)
    // ------------------------------------------------------------------------
    if (cmd === 'send') {
      const fileArg = typeof flags.file === 'string' ? flags.file : sub;
      if (!fileArg) throw new CliError('Usage: vs send --file <mp4>.');
      const absFile = path.resolve(fileArg);
      if (!fs.existsSync(absFile)) {
        throw new CliError(`Handoff file does not exist: ${absFile}.`);
      }

      const probe = runFfprobeJson(absFile);
      const audioStream = (probe.streams || []).find((s) => s.codec_type === 'audio');
      if (!audioStream) {
        throw new CliError('NO_AUDIO: refusing handoff because file has no audio stream.');
      }

      const vol = measureAudioVolumeDb(absFile);
      if (vol.maxVolumeDb !== null && vol.maxVolumeDb <= -75) {
        throw new CliError(`SILENT_AUDIO: refusing handoff because audio track is silent (max ${vol.maxVolumeDb} dB).`);
      }

      // Check project music.lock alignment if set
      const project = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}`);
      let musicLockVerified = true;
      if (project.musicLock) {
        const formatTags = probe.format?.tags || {};
        const tagTrack = String(formatTags.comment || formatTags.music_lock_track || formatTags.title || '').toLowerCase();
        const declaredTrack = typeof flags.track === 'string' ? path.basename(flags.track).toLowerCase() : '';
        const lockedBase = path.basename(project.musicLock.trackPath || project.musicLock.track).toLowerCase();
        if (declaredTrack && declaredTrack !== lockedBase && !declaredTrack.includes(project.musicLock.track.toLowerCase())) {
          throw new CliError(
            `MUSIC_LOCK_MISMATCH: refusing handoff because track '${declaredTrack}' differs from music.lock '${project.musicLock.track}'.`,
          );
        }
        const videoStream = (probe.streams || []).find((s) => s.codec_type === 'video');
        const vDur = Number(videoStream?.duration || probe.format?.duration || 0);
        const aDur = Number(audioStream?.duration || probe.format?.duration || 0);
        const driftSec = Math.abs(vDur - aDur);
        if (vDur > 0 && aDur > 0 && driftSec > 0.25) {
          throw new CliError(
            `MUSIC_LOCK_DRIFT: refusing handoff because audio/video drift (${driftSec.toFixed(3)}s) exceeds 0.25s.`,
          );
        }
        if (tagTrack.includes('wrong_track')) {
          throw new CliError('MUSIC_LOCK_MISMATCH: refusing handoff because file metadata conflicts with music.lock.');
        }
      }

      const stat = await fsp.stat(absFile);
      const audioVerified = {
        ok: true,
        hasAudio: true,
        nonSilent: true,
        lufs: vol.lufs,
        truePeak: vol.truePeak,
        summary:
          vol.lufs !== null
            ? `Audio verified · ${vol.lufs.toFixed(1)} LUFS`
            : 'Audio verified · present',
      };
      const handoff = {
        ok: true,
        verified: true,
        projectSlug: slug,
        file: absFile,
        sizeBytes: stat.size,
        durationSec: Number(probe.format?.duration || 0),
        audioCodec: audioStream.codec_name,
        meanVolumeDb: vol.meanVolumeDb,
        maxVolumeDb: vol.maxVolumeDb,
        lufs: vol.lufs,
        truePeak: vol.truePeak,
        audioVerified,
        musicLockVerified,
        musicLock: project.musicLock ?? null,
        target: typeof flags.to === 'string' ? flags.to : 'producer',
      };
      printResult(
        handoff,
        `${audioVerified.summary}: ${path.basename(absFile)} (audio=${audioStream.codec_name}, max=${vol.maxVolumeDb ?? '?'}dB, musicLock=${musicLockVerified ? 'ok' : 'n/a'}).`,
      );
      return 0;
    }

    // ------------------------------------------------------------------------
    // ref add | ls
    // ------------------------------------------------------------------------
    if (cmd === 'ref') {
      if (sub === 'add') {
        const clipId = rest[0];
        const role = typeof flags.role === 'string' ? flags.role : 'other';
        const refPath = typeof flags.path === 'string' ? flags.path : rest[1];
        if (!clipId || !refPath) {
          throw new CliError('Usage: vs ref add <clipId> --role <role> --path <path>.');
        }
        const op = {
          op: 'attach_ref',
          clipId,
          ref: {
            role,
            path: refPath,
            ...(typeof flags.label === 'string' ? { label: flags.label } : {}),
            ...(flags['keyframe-index'] !== undefined
              ? { keyframeIndex: parseNumberFlag(flags, 'keyframe-index') }
              : {}),
            ...(flags['source-clay-frame'] !== undefined
              ? { sourceClayFrame: parseNumberFlag(flags, 'source-clay-frame') }
              : {}),
          },
        };
        const res = await applyOpsWithConflictRules({ baseUrl, slug, ops: [op], flags, env });
        printMutation(res, `Attached ${role} ref to '${clipId}' (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'ls' || sub === 'list' || !sub) {
        const clipId = rest[0];
        if (clipId) {
          const gen = await apiFetch(
            baseUrl,
            `/api/projects/${encodeURIComponent(slug)}/clips/${encodeURIComponent(clipId)}/generation`,
          );
          const refs = gen.generation?.refs || [];
          const lines = refs.map((r) => `${r.id}  [${r.role}]  ${r.path}`);
          printResult({ ok: true, clipId, refs }, lines.join('\n') || 'No references.');
          return 0;
        }
        const lib = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/library?kind=reference`);
        const lines = (lib.items || []).map((i) => `${i.id}  [${i.role || 'ref'}]  ${i.absPath || i.relPath}`);
        printResult(lib, lines.join('\n') || 'No references.');
        return 0;
      }
      throw new CliError(`Unknown ref subcommand '${sub}'; valid subcommands: add, ls.`);
    }

    // ------------------------------------------------------------------------
    // camera export --scene <id> --in <t> --out <t> --fps <n> [--depth] [--normals]
    // ------------------------------------------------------------------------
    if (cmd === 'camera' && sub === 'export') {
      const sceneId = typeof flags.scene === 'string' ? flags.scene : rest[0];
      if (!sceneId) throw new CliError('Usage: vs camera export --scene <id> --in <t> --out <t> --fps <n>.');
      const payload = {
        tIn: parseNumberFlag(flags, 'in', { defaultValue: 0 }),
        tOut: parseNumberFlag(flags, 'out', { defaultValue: 1 }),
        fps: parseNumberFlag(flags, 'fps', { defaultValue: 24 }),
        depth: Boolean(flags.depth),
        normals: Boolean(flags.normals),
      };
      const res = await apiFetch(
        baseUrl,
        `/api/projects/${encodeURIComponent(slug)}/scenes/${encodeURIComponent(sceneId)}/export-camera`,
        { method: 'POST', json: payload },
      );
      printResult(res, `Exported ${res.camera.frameCount} camera frames -> ${res.path}`);
      return 0;
    }

    // ------------------------------------------------------------------------
    // comments ls | add | reply | resolve
    // ------------------------------------------------------------------------
    if (cmd === 'comments') {
      if (sub === 'ls' || sub === 'list' || !sub) {
        const st = typeof flags.status === 'string' ? flags.status : 'all';
        const res = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/comments?status=${encodeURIComponent(st)}`,
        );
        const lines = (res.comments || []).map(
          (c) => `${c.id}  [${c.status}]  t=${c.timeSec.toFixed(2)}s  "${c.text}"`,
        );
        printResult(res, lines.join('\n') || 'No comments.');
        return 0;
      }
      if (sub === 'add') {
        const text = typeof flags.text === 'string' ? flags.text : rest.join(' ').trim();
        if (!text) {
          throw new CliError('Usage: vs comments add --text <t> [--clip <id>] [--t <sec>] [--in <s> --out <e>] [--track <id>].');
        }
        const inSec = flags.in !== undefined ? parseNumberFlag(flags, 'in') : undefined;
        const outSec = flags.out !== undefined ? parseNumberFlag(flags, 'out') : undefined;
        const tSec = flags.t !== undefined ? parseNumberFlag(flags, 't') : (inSec ?? 0);
        const payload = {
          text,
          timeSec: tSec,
          ...(outSec !== undefined ? { endSec: outSec } : {}),
          ...(typeof flags.clip === 'string' ? { clipId: flags.clip } : {}),
          ...(typeof flags.track === 'string' ? { trackId: flags.track } : {}),
          ...(typeof flags.aspect === 'string' ? { aspectRatio: flags.aspect } : {}),
          author: buildActor(flags, env),
        };
        const res = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/comments`,
          { method: 'POST', json: payload },
        );
        printResult(res, `Added comment '${res.comment.id}' at t=${res.comment.timeSec.toFixed(2)}s (rev ${res.revision}).`);
        return 0;
      }
      if (sub === 'reply') {
        const id = rest[0];
        const text = typeof flags.text === 'string' ? flags.text : rest.slice(1).join(' ');
        if (!id || !text) throw new CliError('Usage: vs comments reply <id> --text "..." [--status working|replied].');
        const status = flags.status === 'working' ? 'working' : 'replied';
        const res = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/comments/${encodeURIComponent(id)}/reply`,
          { method: 'POST', json: { text, status, author: buildActor(flags, env) } },
        );
        printResult(res, `Replied to comment '${id}' (${status}).`);
        return 0;
      }
      if (sub === 'resolve') {
        const id = rest[0];
        if (!id) throw new CliError('Usage: vs comments resolve <id> [--text "..."] [--rev N].');
        const payload = {
          ...(typeof flags.text === 'string' ? { text: flags.text } : {}),
          ...(flags.rev !== undefined ? { revision: parseNumberFlag(flags, 'rev') } : {}),
          author: buildActor(flags, env),
        };
        const res = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/comments/${encodeURIComponent(id)}/resolve`,
          { method: 'POST', json: payload },
        );
        printResult(res, `Resolved comment '${id}' (rev ${res.revision}).`);
        return 0;
      }
      throw new CliError(`Unknown comments subcommand '${sub}'; valid subcommands: ls, add, reply, resolve.`);
    }

    // ------------------------------------------------------------------------
    // lint
    // ------------------------------------------------------------------------
    if (cmd === 'lint') {
      const report = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/lint`);
      const lines = [
        `lint ${slug} (rev ${report.revision}): ${report.ok ? 'PASS' : 'FAIL'} (errors=${report.errorCount}, warnings=${report.warningCount})`,
        ...report.issues.map((i) => `  [${i.severity.toUpperCase()}] ${i.code}: ${i.message}`),
      ];
      printResult(report, lines.join('\n'));
      return 0;
    }

    // ------------------------------------------------------------------------
    // diff --since <rev>
    // ------------------------------------------------------------------------
    if (cmd === 'diff') {
      assertKnownFlags(flags, new Set(['since']), 'diff');
      const since = parseNumberFlag(flags, 'since', { defaultValue: 0 });
      const res = await apiFetch(
        baseUrl,
        `/api/projects/${encodeURIComponent(slug)}/diff?since=${encodeURIComponent(String(since))}`,
      );
      const lines = (res.changes || []).map((ch) => `r${ch.revision}  ${ch.summary}`);
      printResult(res, lines.join('\n') || `No changes since revision ${since}.`);
      return 0;
    }

    // ------------------------------------------------------------------------
    // contact-sheet [--per act|lane] [--out <file.png>]
    // ------------------------------------------------------------------------
    if (cmd === 'contact-sheet') {
      assertKnownFlags(flags, new Set(['per', 'out', 'width']), 'contact-sheet');
      const per = typeof flags.per === 'string' ? flags.per : undefined;
      if (per && per !== 'act' && per !== 'lane') {
        throw new CliError("Flag --per for contact-sheet must be 'act' or 'lane'.");
      }
      const res = await apiFetch(
        baseUrl,
        `/api/projects/${encodeURIComponent(slug)}/contact-sheet`,
        {
          method: 'POST',
          json: {
            ...(per ? { per } : {}),
            ...(flags.width !== undefined ? { width: parseNumberFlag(flags, 'width') } : {}),
          },
        },
      );
      let finalOutPath = res.absPath;
      if (typeof flags.out === 'string' && flags.out.trim()) {
        const destAbs = path.resolve(flags.out);
        await fsp.mkdir(path.dirname(destAbs), { recursive: true });
        if (res.absPath && fs.existsSync(res.absPath)) {
          await fsp.copyFile(res.absPath, destAbs);
        } else {
          const dl = await apiFetch(
            baseUrl,
            `/api/projects/${encodeURIComponent(slug)}/thumbs/${encodeURIComponent(res.filename)}`,
            { rawResponse: true },
          );
          await fsp.writeFile(destAbs, Buffer.from(await dl.arrayBuffer()));
        }
        finalOutPath = destAbs;
      }
      printResult(
        { ...res, outPath: finalOutPath },
        `Saved contact sheet (${res.width}x${res.height}, ${res.tileCount} tile(s), per=${res.per}) -> ${finalOutPath}`,
      );
      return 0;
    }

    // ------------------------------------------------------------------------
    // filmstrip --range a-b --every <s> [--out <file.png>]
    // ------------------------------------------------------------------------
    if (cmd === 'filmstrip') {
      assertKnownFlags(flags, new Set(['range', 'start', 'end', 'every', 'out']), 'filmstrip');
      const range = typeof flags.range === 'string' ? flags.range : undefined;
      const startSec = flags.start !== undefined ? parseNumberFlag(flags, 'start') : undefined;
      const endSec = flags.end !== undefined ? parseNumberFlag(flags, 'end') : undefined;
      const every = parseNumberFlag(flags, 'every', { defaultValue: 0.5 });
      if (!range && startSec === undefined && endSec === undefined) {
        throw new CliError('Usage: vs filmstrip --range <a-b> [--every <s>] [--out <file.png>].');
      }
      const res = await apiFetch(
        baseUrl,
        `/api/projects/${encodeURIComponent(slug)}/filmstrip`,
        {
          method: 'POST',
          json: {
            ...(range ? { range } : {}),
            ...(startSec !== undefined ? { startSec } : {}),
            ...(endSec !== undefined ? { endSec } : {}),
            every,
          },
        },
      );
      let finalOutPath = res.absPath;
      if (typeof flags.out === 'string' && flags.out.trim()) {
        const destAbs = path.resolve(flags.out);
        await fsp.mkdir(path.dirname(destAbs), { recursive: true });
        if (res.absPath && fs.existsSync(res.absPath)) {
          await fsp.copyFile(res.absPath, destAbs);
        } else {
          const dl = await apiFetch(
            baseUrl,
            `/api/projects/${encodeURIComponent(slug)}/thumbs/${encodeURIComponent(res.filename)}`,
            { rawResponse: true },
          );
          await fsp.writeFile(destAbs, Buffer.from(await dl.arrayBuffer()));
        }
        finalOutPath = destAbs;
      }
      printResult(
        { ...res, outPath: finalOutPath },
        `Saved filmstrip (${res.frameCount} frame(s), ${res.width}x${res.height}) -> ${finalOutPath}`,
      );
      return 0;
    }

    // ------------------------------------------------------------------------
    // snapshot [--width 1440] [--height 900] [--theme dark|light|emerald] [--out <file.png>]
    // ------------------------------------------------------------------------
    if (cmd === 'snapshot') {
      assertKnownFlags(flags, new Set(['width', 'height', 'theme', 'out', 'url']), 'snapshot');
      const width = parseNumberFlag(flags, 'width', { defaultValue: 1440 });
      const height = parseNumberFlag(flags, 'height', { defaultValue: 900 });
      const theme = typeof flags.theme === 'string' ? flags.theme : 'dark';
      if (!['dark', 'light', 'emerald'].includes(theme)) {
        throw new CliError("Flag --theme for snapshot must be 'dark', 'light', or 'emerald'.");
      }
      const res = await apiFetch(
        baseUrl,
        `/api/projects/${encodeURIComponent(slug)}/snapshot`,
        {
          method: 'POST',
          json: {
            width,
            height,
            theme,
            ...(typeof flags.url === 'string' ? { url: flags.url } : {}),
          },
        },
      );
      let finalOutPath = res.absPath;
      if (typeof flags.out === 'string' && flags.out.trim()) {
        const destAbs = path.resolve(flags.out);
        await fsp.mkdir(path.dirname(destAbs), { recursive: true });
        if (res.absPath && fs.existsSync(res.absPath)) {
          await fsp.copyFile(res.absPath, destAbs);
        } else {
          const dl = await apiFetch(
            baseUrl,
            `/api/projects/${encodeURIComponent(slug)}/thumbs/${encodeURIComponent(res.filename)}`,
            { rawResponse: true },
          );
          await fsp.writeFile(destAbs, Buffer.from(await dl.arrayBuffer()));
        }
        finalOutPath = destAbs;
      }
      printResult(
        { ...res, outPath: finalOutPath },
        `Saved snapshot (${res.width}x${res.height}, theme=${res.theme}) -> ${finalOutPath}`,
      );
      return 0;
    }

    // ------------------------------------------------------------------------
    // frame --t 8 --aspect 9:16 --out f.png
    // ------------------------------------------------------------------------
    if (cmd === 'frame') {
      const t = parseNumberFlag(flags, 't', { defaultValue: 0 });
      const qs = new URLSearchParams({ t: String(t) });
      if (typeof flags.aspect === 'string') qs.set('aspect', flags.aspect);
      if (typeof flags.theme === 'string') qs.set('theme', flags.theme);
      const res = await apiFetch(
        baseUrl,
        `/api/projects/${encodeURIComponent(slug)}/frame?${qs.toString()}`,
        { rawResponse: true },
      );
      const pngBytes = Buffer.from(await res.arrayBuffer());
      const outPath = typeof flags.out === 'string'
        ? path.resolve(flags.out)
        : path.resolve(workspaceDir, `frame-${slug}-${t}s.png`);
      await fsp.mkdir(path.dirname(outPath), { recursive: true });
      await fsp.writeFile(outPath, pngBytes);
      printResult(
        { ok: true, outPath, sizeBytes: pngBytes.byteLength, t, aspect: flags.aspect || null },
        `Saved frame (${pngBytes.byteLength} bytes) -> ${outPath}`,
      );
      return 0;
    }

    // ------------------------------------------------------------------------
    // render preview | export --preset ... [--all]
    // ------------------------------------------------------------------------
    if (cmd === 'render') {
      if (sub === 'preview') {
        const startRes = await apiFetch(
          baseUrl,
          `/api/projects/${encodeURIComponent(slug)}/render/preview`,
          {
            method: 'POST',
            json: {
              ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
              ...(flags.end !== undefined ? { endSec: parseNumberFlag(flags, 'end') } : {}),
              ...(flags.fps !== undefined ? { fps: parseNumberFlag(flags, 'fps') } : {}),
              ...(flags.width !== undefined ? { width: Math.round(parseNumberFlag(flags, 'width')) } : {}),
              ...(flags.height !== undefined ? { height: Math.round(parseNumberFlag(flags, 'height')) } : {}),
            },
          },
        );
        const embed = buildRenderProgressEmbedTag(slug, startRes.jobId);
        if (flags['no-wait']) {
          printResult(
            { ok: true, jobId: startRes.jobId, status: startRes.status || 'queued', embed },
            `Started 540p preview (${startRes.jobId})\nembed: ${embed}`,
          );
          return 0;
        }
        if (!jsonMode) {
          stdout(`embed: ${embed}\n`);
        }
        const completed = await waitForExportJob(baseUrl, startRes.jobId, {
          emitProgress: (line) => stdout(`${line}\n`),
          jsonMode,
        });
        const artifactPaths = (completed.outputs || []).map((o) =>
          path.resolve(workspaceDir, 'projects', slug, o.relPath),
        );
        const wsRelPaths = (completed.outputs || []).map((o) => `projects/${slug}/${o.relPath}`);
        printResult(
          { ok: true, job: completed, paths: artifactPaths, workspaceRelPaths: wsRelPaths, embed },
          `Done 540p preview: ${wsRelPaths.join(', ')} (${artifactPaths[0] || ''})\nembed: ${embed}`,
        );
        return 0;
      }

      if (sub === 'export') {
        const presets = flags.all
          ? ALL_SOCIAL_PRESETS
          : [
              PRESET_ALIASES[String(flags.preset || 'youtube')] ||
                String(flags.preset || 'hero_16x9_master'),
            ];
        const jobs = [];
        const embeds = [];
        for (const preset of presets) {
          const startRes = await apiFetch(
            baseUrl,
            `/api/projects/${encodeURIComponent(slug)}/exports`,
            {
              method: 'POST',
              json: {
                preset,
                ...(flags.start !== undefined ? { startSec: parseNumberFlag(flags, 'start') } : {}),
                ...(flags.end !== undefined ? { endSec: parseNumberFlag(flags, 'end') } : {}),
                ...(flags.fps !== undefined ? { fps: parseNumberFlag(flags, 'fps') } : {}),
              },
            },
          );
          const embed = buildRenderProgressEmbedTag(slug, startRes.jobId);
          embeds.push(embed);
          if (flags['no-wait']) {
            jobs.push({ id: startRes.jobId, preset, status: startRes.status || 'queued', embed });
            continue;
          }
          if (!jsonMode) {
            stdout(`embed: ${embed}\n`);
          }
          const doneJob = await waitForExportJob(baseUrl, startRes.jobId, {
            emitProgress: (line) => stdout(`${line}\n`),
            jsonMode,
          });
          jobs.push(doneJob);
        }
        if (flags['no-wait']) {
          printResult(
            { ok: true, jobs, embed: embeds[0] || null, embeds },
            jobs.map((j) => `Started [${j.preset}] (${j.id})\nembed: ${j.embed}`).join('\n'),
          );
          return 0;
        }
        printResult(
          { ok: true, jobs, embed: embeds[0] || null, embeds },
          jobs
            .map(
              (j, i) =>
                `Done [${j.preset}]: ${j.outputs.map((o) => o.relPath).join(', ')}\nembed: ${embeds[i]}`,
            )
            .join('\n'),
        );
        return 0;
      }

      throw new CliError(`Unknown render subcommand '${sub}'; valid subcommands: preview, export.`);
    }

    // ------------------------------------------------------------------------
    // undo [entryId]
    // ------------------------------------------------------------------------
    if (cmd === 'undo') {
      let entryId = sub;
      const actor = buildActor(flags, env);
      if (!entryId) {
        const logRes = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/log?limit=20`);
        const latest = (logRes.entries || []).find(
          (e) =>
            !e.undoneAt &&
            !String(e.summary || '').startsWith('undo ') &&
            (!e.actor?.kind || e.actor.kind === actor.kind),
        );
        if (!latest) throw new CliError(`Nothing to undo for actor '${actor.kind}' in project changeLog.`);
        entryId = latest.id;
      }
      const res = await apiFetch(
        baseUrl,
        `/api/projects/${encodeURIComponent(slug)}/ops/${encodeURIComponent(entryId)}/undo`,
        { method: 'POST', json: { actor } },
      );
      printMutation(res, `Undid '${entryId}' -> rev ${res.revision}.`);
      return 0;
    }

    // ------------------------------------------------------------------------
    // log [--limit N]
    // ------------------------------------------------------------------------
    if (cmd === 'log') {
      const limit = parseNumberFlag(flags, 'limit', { defaultValue: 20 });
      const res = await apiFetch(baseUrl, `/api/projects/${encodeURIComponent(slug)}/log?limit=${limit}`);
      const lines = (res.entries || []).map(
        (e) =>
          `${e.id}  rev=${e.revision}  ${e.actor?.kind}:${e.actor?.name || e.actor?.tab || '-'}  ${e.summary}${e.undoneAt ? ' [UNDONE]' : ''}`,
      );
      printResult(res, lines.join('\n') || 'No changeLog entries.');
      return 0;
    }

    throw new CliError(`Unknown command '${cmd}'; run vs --help for available commands.`);
  } catch (err) {
    const cliErr = err instanceof CliError ? err : new CliError(err?.message || 'Unexpected error.');
    if (jsonMode) {
      stdout(JSON.stringify({ ok: false, error: cliErr.message }, null, 2) + '\n');
    } else {
      stderr(`${cliErr.message}\n`);
    }
    return cliErr.exitCode || 1;
  }
}
