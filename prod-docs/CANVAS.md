# Domios Canvas (`domios.canvas/2`)

Domios Canvas is a preinstalled Core App for collaborative visual boards — design reviews, side-by-side comparisons, moodboards, and sharing images, HTML cards, pages, documents, notes, audio, video, and 3D models across a Team, in General, or privately in one Tab.

## CLI workflow (`domios canvas`)

Prefer `domios canvas` over raw HTTP requests. Every board verb prints readable human defaults (`board_id`, `revision`, `region`, `item_id`, `author`), accepts `--json`, provides concrete `--help` examples, and returns clear one-sentence errors on `400`, `403`, `404`, and `409`.

```bash
domios canvas create --title "Design review" --scope team --open
domios canvas boards
domios canvas delete <BOARD_ID>
domios canvas boards --scope team --json
domios canvas open <BOARD_ID>
domios canvas region <BOARD_ID> --name Backend --w 960 --h 640
domios canvas add <BOARD_ID> --kind note --title "Summary" --markdown "**Ready for review**"
domios canvas add <BOARD_ID> --kind image --src /abs/hero.png --region backend
domios canvas add <BOARD_ID> --kind compare --before /abs/v1.png --after /abs/v2.png --label "V1 vs V2"
domios canvas add <BOARD_ID> --kind model3d --src /abs/hero.glb --poster /abs/hero.png --clip Idle
domios canvas move <BOARD_ID> <ITEM_ID> --x 120 --y 80 --w 640 --h 400
domios canvas update <BOARD_ID> <ITEM_ID> --title "Summary v2" --markdown "Approved"
domios canvas update <BOARD_ID> <ITEM_ID> --src /abs/hero-v2.png --revision 4
domios canvas remove <BOARD_ID> <ITEM_ID> --revision 5
domios canvas list <BOARD_ID>
domios canvas list <BOARD_ID> --region backend --json
domios canvas view <BOARD_ID>
domios canvas view <BOARD_ID> --detail overview
domios canvas view <BOARD_ID> --detail layout --region backend
domios canvas view <BOARD_ID> --detail full --around note-1 --radius 600
domios canvas view <BOARD_ID> --rect 0,0,1200,800 --max-lines 40
domios canvas view <BOARD_ID> --page 2 --detail layout
domios canvas view <BOARD_ID> --expand c1
domios canvas export <BOARD_ID> --out /abs/design-review.canvas.json
```

Plan-canvas viewport commands remain available under the same command group:

```bash
domios canvas focus --task <TASK_ID>
domios canvas filter --facet area:layout
```

## Scopes & core app behavior

- **One app per scope:** `domios canvas create --open` and `domios canvas open <BOARD_ID>` show the board in the Canvas app already running in that scope, and launch one only when none runs. Earlier boards stay reachable in its board selector.
- **Scopes (`--scope tab|team|general`):**
  - **`tab`:** Private to one tab (`--tab <ID>`, defaulting to the calling tab) and the Owner UI.
  - **`team`:** Shared across every member tab of a Team (`--team <ID>`, defaulting to the calling tab's team) and the Owner UI.
  - **`general`:** Shared across General tabs and the Owner UI.
  - Omitting `--scope` on `domios canvas create` defaults to the calling tab's Team, General (for General tabs), or private Tab scope.
- **Scope isolation (`403`):** Boards in another tab, team, or general scope cannot be read, modified, or exported by unauthorized tabs.
- **Preinstalled read-only Core App:** `canvas` ships embedded in Domios (`audience: "managers"`, `open_handles: ["board"]`, `skill: "canvas"`). Read its bundled skill document anytime with `domios app docs canvas`. Agents cannot overwrite it in place (`403 app_is_core`); the owner may fork it with `domios app fork canvas` to customize the frontend; the fork replaces Canvas everywhere and keeps its boards until unforked.

## Multi-agent regions, attribution & revisioned ops

All board mutations flow through the daemon-serialized revisioned ops API. Never edit board storage files directly on disk.

- **Named regions (`domios canvas region`):** Claim or resize your own frames on a shared board; regions are how a board is grouped. A new `--name` adds another region, the same name resizes it, `--id <ID> --name <NEW>` renames it. Omitting `--x`/`--y` auto-places a non-overlapping frame. `domios canvas add --region <ID_OR_NAME>` targets a group; without `--region` it uses (or auto-claims) your first region.
- **Region isolation (`403 region_owned_by_another_tab`):** Agents may only mutate their own region and items. Editing, moving, or removing another tab's region or item returns `403` naming the owner. The Owner UI retains full authority over all regions.
- **Authenticated attribution:** Item `author` (`{ tab_id?, label }`) and region `owner_tab_id`/`owner_label` are stamped by the daemon from the authenticated caller; caller-supplied author fields are ignored.
- **Optimistic concurrency (`409 Conflict`):** Pass `--revision <N>` to enforce `expected_revision: N`, or omit it so the CLI fetches the current revision first. If another agent or the owner updated the board, the daemon refuses with `409` (`{ error: "revision_conflict", current_revision, board }`) and writes nothing; re-read with `domios canvas list <BOARD_ID>` and retry against `current_revision`.
- **Live updates:** Every committed mutation broadcasts immediately over SSE to every open Canvas App viewing that board without shifting the owner's camera.

## Item kinds (all 9 supported)

Every item accepts optional `--id`, `--title`, `--region`, `--x`/`--y` (provided together), `--w`, and `--h`. File paths must be absolute.

| Kind | Required content | Optional flags |
| --- | --- | --- |
| `image` | `--src <ABS>` | — |
| `html` | `--html <HTML>` (sandboxed like `<ds-html>`) | — |
| `page` | `--src <ABS>` | — |
| `document` | `--src <ABS>` | — |
| `note` | `--markdown <MD>` (Markdown only; ds tags stay text) | — |
| `audio` | `--src <ABS>` | `--poster`, `--clip`, `--label`, `--meta` |
| `video` | `--src <ABS>` | `--poster`, `--clip`, `--label`, `--meta` |
| `model3d` | `--src <ABS>` (`.glb`) | `--poster`, `--clip`, `--label`, `--meta` |
| `compare` | `--before <ABS> --after <ABS>` | `--label`, `--meta` |

Limits per board: up to 64 items, 32 regions, 16 named views, and 200,000 bytes serialized JSON.

## Reading a board

Use `domios canvas view <BOARD_ID>` to inspect a board spatially as bounded, deterministic text (or the identical structured window under `--json`). It is **read-only**, performs no writes or migrations, and works over mesh (`--mesh <PEER>`).

The core inspection loop is **read → act by id → read**:

```bash
domios canvas view <BOARD_ID> --detail overview
domios canvas view <BOARD_ID> --detail layout --region backend
domios canvas move <BOARD_ID> item-2 --x 420 --y 64 --revision 4
domios canvas view <BOARD_ID> --detail layout --region backend
```

### Element catalogue

Every element in `domios.canvas/2` has a deterministic text and JSON representation:

- **Board header** (always lines 1–3):
  - Line 1 — identity & totals: `BOARD <id> "<title>" | rev <N> | scope <scope> | regions <R> | items <I> | views <V>`.
  - Line 2 — active window, detail level & budget: `WINDOW <mode> <x>,<y> <w>x<h> | showing <shown>/<total> items | detail <actual> [(degraded from <requested> to fit <max>-line budget)] | budget <used>/<max> lines` (plus `| clusters <C> merged` when clusters are active).
  - Line 3 — copy-pasteable shift/zoom hints (`--region`, `--page`, `--rect`, `--expand`).
- **Regions (`regions[]`):**
  - Carry `id`, `name`, owner (`owner_label` and `owner_tab_id`, or `Owner`), bounds (`x,y wxh`), and contained item count.
  - `overview`: rendered as ASCII boxes (`+---+`, `|...|`) labeled `<id> (<count>)` on the coarse grid, plus a region table (`REGION`, `NAME`, `OWNER`, `BOUNDS`, `ITEMS`).
  - `layout` / `full`: drawn as light frames tagged `[<id>]` on the grid with a compact `REGIONS:` summary and per-item `region` reference.
- **Item kinds (all 9 `domios.canvas/2` kinds):**

| Kind | Grid/legend tag | `overview` | `layout` (legend row) | `full` (content summary) |
| --- | --- | --- | --- | --- |
| `note` | `note` | Counted in region/cluster | `id`, `note`, title or first line, `x,y wxh`, `z`, `region`, `owner` | First non-empty Markdown line (syntax stripped, ≤80 chars) + line count |
| `image` | `img` | Counted in region/cluster | `id`, `img`, title or basename, `x,y wxh`, `z`, `region`, `owner` | Basename of `src`, frame dimensions `wxh`, `title`/alt, `src` path |
| `html` | `html` | Counted in region/cluster | `id`, `html`, title or HTML title, `x,y wxh`, `z`, `region`, `owner` | Extracted `<title>` or first heading/text snippet (≤80 chars) + byte size |
| `page` | `page` | Counted in region/cluster | `id`, `page`, title or basename, `x,y wxh`, `z`, `region`, `owner` | Basename of `src`, `title`, `src` path |
| `document` | `doc` | Counted in region/cluster | `id`, `doc`, title or basename, `x,y wxh`, `z`, `region`, `owner` | Basename of `src`, file extension, `title`, `src` path |
| `audio` | `audio` | Counted in region/cluster | `id`, `audio`, title/label or basename, `x,y wxh`, `z`, `region`, `owner` | Basename of `src`, declared `meta` (e.g. duration), `label`, `caption`, `pick` |
| `video` | `video` | Counted in region/cluster | `id`, `video`, title/label or basename, `x,y wxh`, `z`, `region`, `owner` | Basename of `src`, declared `meta` (e.g. duration/resolution), `poster` basename, `label`, `caption`, `pick` |
| `model3d` | `3d` | Counted in region/cluster | `id`, `3d`, title/label or basename, `x,y wxh`, `z`, `region`, `owner` | Basename of `src`, `clip`, `poster` basename, `meta`, `label`, `caption` |
| `compare` | `cmp` | Counted in region/cluster | `id`, `cmp`, title/label or before/after, `x,y wxh`, `z`, `region`, `owner` | `before` basename vs `after` basename, `label`, `meta`, `caption`, `pick` |

  `domios.canvas/2` has no separate `link` kind (web/local HTML pages use `page`, and URLs live inside `note` or `html`). Any unknown kind from a future `domios.canvas/2.x` minor revision renders using its raw kind string and `title`/`label`/`src` fallback without failing.
- **Named views, groups & connectors:**
  - Named camera bookmarks (`views[]`) print as a compact `VIEWS:` line with bounds jumpable via `--rect x,y,w,h`.
  - `domios.canvas/2` has no separate `groups` or `connectors`/`arrows` primitives; spatial grouping is represented by `regions[]`. If future `2.x` revisions add groups or connectors, they render in dedicated summary sections without breaking existing output.
- **Z-order:** Item array index (`z=0` backmost .. `z=N-1` frontmost). On the grid, higher `z` paints over lower `z` and colliding cells mark overlap with `*`. Both `layout` and `full` report `z=<N>`, and overlap problems state which item sits on top.
- **Locks & ownership:** Write authority in `domios.canvas/2` is enforced by ownership (no separate lock toggle). Each region records `owner_label` / `owner_tab_id` (or `Owner`). An item's write owner is its region's owner when assigned to an existing region, otherwise its `author`. When invoked from an agent tab, `view` marks each item's ownership (`mine` vs `ro:<owner>`); for Owner callers it shows `owner:<label>`.
- **Calm old-format notice:** Legacy `domios.canvas/1`, unknown major versions, files without `"format"` first, and malformed JSON return the calm notice `This board uses an old format and cannot be shown.` (and a typed error envelope under `--json`), never raw JSON dumps or automatic migration.

### Detail levels (`--detail`)

- **`overview`:** Coarse character grid (default 64 columns) showing regions as labeled boxes with item counts (plus synthetic cluster markers for any unregioned items), region table (`REGION`, `NAME`, `OWNER`, `BOUNDS`, `ITEMS`), named views, problem totals, and shift commands.
- **`layout` (default):** Character grid with region frames and items placed at their laid-out coordinates labeled by short id (or cluster id `[c1:N]`), followed by a compact legend (`ID`, `KIND`, `TITLE`, `X,Y WxH`, `Z`, `REGION`, `OWNER`) and the problems list.
- **`full`:** Same spatial frame plus per-item content summary (per the element catalogue above), write owner, board/item revision (`rev`), and author of the last recorded change (`author`).

### Windowing, budget & clusters

- **Spatial window flags** (mutually exclusive):
  - `--region <ID_OR_NAME>` — frame a named region (matches region `id` or case-insensitive `name`), showing its items and flagging any foreign item intruding into its bounds.
  - `--around <ITEM_ID> [--radius <PX>]` — frame a square window `[cx-r, cy-r, 2r, 2r]` centered on `<ITEM_ID>` (default `--radius 800`).
  - `--rect <X,Y,W,H>` — frame an explicit world rectangle (negative `X`/`Y` supported).
- **Exact disjoint pagination (`--page <N>`):** Partitions items in the active window using deterministic spatial bisection (splitting along the longer axis at the median of item centers, tie-broken by `y, x, id`) sized to the line budget. Walking `--page 1` through `--page <total>` covers **every item in the window exactly once** with zero duplicates and zero omissions.
- **Strict line budget (`--max-lines <N>`, default `60`, min `12`):** Output never exceeds `--max-lines` and never silently truncates. When unpaged output exceeds the budget, the renderer automatically:
  1. Shrinks the grid height within bounds while keeping spatial readability.
  2. Merges dense spatial pockets into deterministic clusters (`c1`, `c2`, …) showing count and kind breakdown (`c1  cluster  12 items (7 note, 5 img)  x,y wxh`). Expand any cluster with `--expand <CLUSTER_ID>` (or its printed `--rect`).
  3. Degrades detail (`full` → `layout` → `overview`), stating the degradation explicitly in line 2 of the header (`detail layout (degraded from full to fit 60-line budget)`) alongside exact zoom/page commands.
  4. If even `overview` exceeds `--max-lines`, paginates the region table explicitly (`shown X/Y regions; next: --page 2`).

### Problems list

Every view ends with `PROBLEMS: none` or `PROBLEMS (<N>): <counts>` followed by concrete findings (bounded to fit `--max-lines`, with an explicit `+M more` summary if capped):

- **`overlap`:** Any two items whose resolved bounding boxes strictly intersect (reporting both ids, z-order, overlap `WxH`, and intersection origin), plus any overlapping regions (`region_overlap`).
- **`outside_region`:** Unregioned items lying outside every region, assigned items extending outside their own region's bounds, or items referencing a non-existent region id.
- **`foreign_region`:** Items whose geometry intrudes into a region owned by a different tab, or whose `author.tab_id` differs from their assigned region's `owner_tab_id`.
- **`off_board`:** Unplaced items missing `x`/`y`, invalid/out-of-range coordinates (`|x|,|y| > 1,000,000` or `w,h <= 0`), or far outliers more than `2000 px` beyond the union bounds of all regions (or negative coordinates on a board with no regions).

### Stable IDs

Every item in the grid, legend, `full` view, problems list, and `--json` uses its exact stable `domios.canvas/2` `item.id` (e.g. `note-1`, `item-2`, `summary`), which `domios canvas move`, `update`, and `remove` accept directly. If an item has a long id that cannot fit inside its grid cell, the grid displays a deterministic abbreviated tag (e.g. `land~`) and the legend maps `[land~]` directly to the exact `item.id`.

## Laying out a region (proposed design; awaiting approval)

This section describes the proposed layout contract, not commands available in a released CLI. The workflow is `canvas view`, `canvas layout --dry-run`, `canvas layout`, then `canvas view`. IDs are the exact stable IDs in `view`, not abbreviated grid labels. Examples below use illustrative IDs.

```bash
domios canvas view BOARD --detail layout --region studio
domios canvas layout BOARD --region studio --line 'H:|-24-[hero]-16-[notes(==hero)]-24-|' --line 'V:|-24-[hero]-16-[caption]' --dry-run
domios canvas layout BOARD --region studio --line 'grid(cols=3 gap=16 [a][b][c][d][e][f])' --expect-rev 7
domios canvas view BOARD --detail layout --region studio
domios canvas layout BOARD --region studio --reapply --force
```

### Language and resolution

A line is `H:` or `V:` followed by a sequence of edge `|` and item tokens `[id]` connected by `-` (the region's default gap, initially 24 px) or `-number-` (a gap in pixels). A leading or trailing `|` is the corresponding outer region edge; missing edges add no constraint. Horizontal lines constrain x and width, vertical lines y and height. Whitespace is allowed between tokens, not inside an ID. IDs use the existing Canvas ID alphabet and match exactly. Numbers are finite, nonnegative decimal pixels; sizes must be positive. Each `[id]` may carry comma-separated dimension predicates: `[a(>=320,<=640)]`, `[b(==a)]`, or `[c(160)]` (equal to 160). `==id` compares dimensions on the line's axis. A gap or dimension predicate may carry `@priority`, an integer 1–1000; for example `-16@750-` or `[a(>=320@900)]`. Omitted priority is 1000 (required). For example:

```text
H:|-24-[hero]-16-[notes(==hero)]-24-|
V:|-24-[hero]-16-[caption]
H:|-[a(>=320,<=640)]-[b(==a)]-|
V:|-[c(160)]
```

A line may end with `align:top`, `align:center`, `align:bottom`, or `align:baseline` on `H:`; `align:leading`, `align:center`, or `align:trailing` on `V:`. Alignment relates all items on the line on the cross axis. Baseline requires each referenced item to have an explicit persisted `baseline`: a validated, renderer-independent distance in pixels from its top, exactly representable at 1/1024 px and between zero and its height inclusive. Notes and text HTML items may set or clear it. A move retains it; a resize that would leave it outside the frame refuses unless the same update supplies a valid replacement or clears it. Missing metrics refuse with a source location; no font measurement or bottom-alignment substitution occurs. For example, `domios canvas update BOARD a --baseline 24` stores a measured 24 px offset; `domios canvas update BOARD a --clear-baseline` removes it. `--baseline` is also available on add and move, and `--clear-baseline` on move. `--distribute equal` makes the inter-item gaps on each supplied line equal; explicit gap constraints still apply and conflicts refuse. It does not silently change outer margins.

`grid(cols=3 gap=16 [a][b][c][d][e])` expands in input order, left to right and top to bottom. In a region, it anchors at 24 px from top and leading edges, uses equal column widths to fill the remaining width with 24 px trailing margin, and retains each item's current height; each row starts after the maximum height in the preceding row plus the gap. A partial final row keeps the same column width. Other lines can constrain grid items and add a caption; incompatible constraints refuse. Grid references are unique. All named items must exist in the selected region and be writable. Unnamed items never move or resize.

Existing width and height are defaults only where that dimension participates in no explicit size predicate, including as the target of an equality; they are snapshot inputs, not hidden position anchors. Every named item's x, y, width and height must resolve uniquely after required constraints and prioritized preferences; otherwise the request is ambiguous. Priority 1000 is mandatory; lower priorities are optimized lexicographically from 999 down, minimizing total absolute violation at each priority. Equal-priority ties that leave distinct geometry are ambiguous, never broken by iteration order. Required bounds keep each item within the region. All conflicts and ambiguities report the relevant source line and 1-based column (including the relevant IDs and missing degrees of freedom); parse and reference failures do likewise. A solver may report a sufficient conflicting set rather than a minimal one. No invalid, ambiguous, or unsatisfiable request changes the board.

### Applying and remembering

`domios canvas layout BOARD --region ID (--line 'LINE')... [--file FILE] [--distribute equal] [--dry-run] [--expect-rev N]` accepts repeated lines and UTF-8 file lines in their stated order. `--reapply` uses the last successful lines and options for that region and cannot be combined with new lines, file, or distribution options. `--force` is valid only with `--reapply`. Dry run shows before and after `canvas view` rows for the region and the exact proposed attributed ops, without a write. A real request solves against one board revision, submits all moves/resizes and saved layout metadata atomically with that expected revision, and increments the board revision once. A stale revision refuses the entire batch; the caller must read and solve again. Reapply uses the current content and geometry snapshot and has the same checks.

The region stores its last successfully applied lines and options; `canvas view` displays them and their override state under that region, subject to its explicit line-budget/pagination rules. An owner drag or resize of a participating item outside the layout operation marks that region's saved layout overridden atomically with the drag. Reapply of an overridden layout refuses unless `--force` is supplied. `--force` does not bypass authority, revision, or constraint validation. Successful apply or forced reapply clears the override. Removing or transferring a referenced item leaves the saved layout visible, but reapply fails until the layout is replaced or the reference is restored.

### Regions at board scope

`domios canvas layout BOARD --board --frame 0,0,3200,800 --line 'H:|-[design]-80-[media]-80-[notes]-|'` uses the same language with region IDs as elements; `V:|-[design]-80-[review]` and `grid(cols=2 gap=80 [design][media][notes])` are also available. A board-level solve with `|` or grid requires `--frame x,y,w,h`: it supplies explicit fixed edges and may extend beyond the current region envelope, allowing stacked regions to form a row. For example, with three 960×640 regions `design`, `media`, and `notes`, an owner can turn a stack into a row using `--frame 0,0,3200,800`, `H:|-[design]-80-[media]-80-[notes]-|`, and one vertical line `V:|-[design]`, `V:|-[media]`, `V:|-[notes]` for each region. The frames then begin at (80,80), (1120,80), and (2160,80); translating each region's contents by the same delta keeps them contained. The frame is a solve input, not a crop or persistent board boundary. Without edge references, `--frame` is optional. The default board gap is 80 px. Grid uses the frame edges, equal-width columns, existing region heights, and no extra inset. Board layout rejects overlapping regions and invalid bounds.

`domios canvas region BOARD --create media --place 'right-of:design gap:80'` creates the caller's region at that gap from the named existing region, aligned at its top; `--line 'H:[design]-80-[media]'` is an alternative placement constraint. A create line may refer to existing regions as fixed anchors and the new region as the only movable element. A single horizontal create line aligns the new region top to the first referenced existing anchor; a vertical line aligns its leading edge. Width and height default to 960 by 640 px unless explicitly supplied with `--w` and `--h`. A line without an existing anchor or with unresolved geometry is refused. Omission uses deterministic collision-free auto-placement. Explicit placement that overlaps any region refuses. The server serializes creation with expected revision: on a concurrent conflict the CLI rereads, recomputes placement, and retries a bounded number of times; exhaustion reports the conflict and changes nothing for that request. Explicit caller-supplied revision never retries silently.

An agent may create and ordinarily change only its own region. The owner may arrange any regions and translate their contained items with the frames, atomically, preserving their relative positions and attribution. The authenticated Team-anchoring Orchestrator of the board’s owning Team may change foreign frames only through the validated board-level layout operation: foreign item coordinates, sizes, content, and attribution must remain unchanged, and each must remain wholly contained in its region after the operation. The server derives role and Team identity from the authenticated tab, never from request data. Planners, Curators, other managers, foreign Teams and ordinary tabs retain the existing own-region checks. Any violation refuses the entire transaction. Ordinary foreign-region writes remain refused. If that constraint makes a three-region arrangement impossible, the owner can apply it instead.

### Solver choice

Use a deterministic custom solver in the server-side Canvas service, limited to this grammar's linear equalities, inequalities and lexicographic priorities. The service is already in the `domios-server` dependency closure, and adding a new Cassowary crate there would expand that closure; the no-new-closure requirement rules it out unless an already-present suitable solver is proven. Coordinates and dimensions are fixed-point multiples of 1/1024 px; accept an input decimal or existing geometry only when exactly representable at that precision. Convert to checked signed integers, solve with reduced checked `i128` rational intermediates, and refuse overflow, inputs above 512 constraints or 256 geometry variables, more than 100,000 solver pivots, or 20 million estimated tableau cell updates with a positioned resource-limit error and no write. Results must be exactly representable in 1/1024 px; do not round a required result. Emit these binary-exact values, then recheck every required constraint and containment against the emitted geometry before committing. Canonically order variables and constraints, preserve source spans, detect alternate optimal geometry and refuse ambiguity instead of picking an arbitrary solution. Verify determinism across supported platforms. If the required priority and uniqueness semantics cannot be delivered reliably within these bounds, stop for a revised design rather than silently weaken them. No dependency is planned; any later new Rust dependency must follow hakari rules and leave both `domios-server` and `codeterm-cli` closures unchanged.

## Format (`domios.canvas/2`) & chat snapshots

- Every board file uses `"format": "domios.canvas/2"` as its **first** JSON field.
- Legacy `domios.canvas/1` files, unknown format versions, files without `"format"` first, and malformed JSON are never migrated or edited — both the Canvas App and `<ds-canvas>` refuse them calmly with `"This board uses an old format and cannot be shown."`.
- Export a standalone read-only snapshot with `domios canvas export <BOARD_ID> --out /abs/board.canvas.json` and embed it in chat with `<ds-canvas src="/abs/board.canvas.json" />`. See `domios docs CHAT-BLOCKS`.

## REST API reference

All routes require direct local authentication or a paired full-access Owner Mesh session and return `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.

| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/api/canvas/boards` | List boards visible to caller (`scope`, `team_id`, `tab_id` query filters). |
| POST | `/api/canvas/boards` | Create an empty `domios.canvas/2` board (`{ id?, title?, scope? }`). |
| DELETE | `/api/canvas/boards/{id}` | Delete a board in the caller’s scope; the owner may delete any board. |
| GET | `/api/canvas/boards/{id}` | Read one board envelope (`{ id, scope, revision, board }`). |
| POST | `/api/canvas/boards/{id}/regions/claim` | Claim or resize the caller's named region (`{ id?, name?, x?, y?, w?, h?, color?, expected_revision? }`). |
| POST | `/api/canvas/boards/{id}/ops` | Atomically apply revisioned ops (`expected_revision` or `If-Match`, `ops: [...]`: `add_item`, `update_item`, `move_item`, `remove_item`, `upsert_region`, `remove_region`, `set_title`, `set_views`). |
| GET | `/api/canvas/boards/{id}/export` | Export standalone `"domios.canvas/2"` JSON with `"format"` first. |

<!-- revision: 7 -->
