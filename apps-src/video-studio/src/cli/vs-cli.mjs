import { CliError, parseArgv, extractAudioLinkProjectFlags, discoverApiBase, resolveWorkspaceDir, resolveContextPath, compactMutationResult, resolveProjectSlug } from './cli-support.mjs';
export { CliError, parseArgv, buildRenderProgressEmbedTag, parseFirstJsonObject, rankDiscoveredApps, discoverApiBase } from './cli-support.mjs';
import { runGlobalCommand } from './cli-global-commands.mjs';
import { runProjectCommand } from './cli-project-commands.mjs';
import { runClipCommand } from './cli-clip-commands.mjs';
import { runTimelineCommand } from './cli-timeline-commands.mjs';
import { runRenderCommand } from './cli-render-commands.mjs';
import { runInspectCommand } from './cli-inspect-commands.mjs';

// ============================================================================
// Zero-Dependency Node 22 Video Studio CLI (`vs`)
// Built-ins ONLY: node:fs, node:fs/promises, node:path, node:child_process, fetch
// ============================================================================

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
  media import <file...>   Upload/import local files, 4 at a time [--kind video|image|audio|reference] [--name <n>]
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
  'media import': `Usage: vs media import <filePath> [<filePath>...] [--kind video|image|audio|reference] [--name <n>] [--json]
Uploads local files into the active project and prints mediaId + relPath; several files upload 4 at a time (--name needs a single file).`,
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
    const commandContext = { argv, stdinText, env, flags, multiFlags, positionals, jsonPayloadStr, jsonMode, workspaceDir, contextPath, baseUrl, cmd, sub, rest, printResult, printMutation, stdout, stderr, PRESET_ALIASES, ALL_SOCIAL_PRESETS };
    const globalResult = await runGlobalCommand(commandContext);
    if (globalResult !== undefined) return globalResult;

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
    const projectContext = { ...commandContext, slug, audioLinkProjects };
    for (const handleCommand of [runProjectCommand, runClipCommand, runTimelineCommand, runRenderCommand, runInspectCommand]) {
      const result = await handleCommand(projectContext);
      if (result !== undefined) return result;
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
