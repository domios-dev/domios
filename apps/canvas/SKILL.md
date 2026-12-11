# Domios Canvas (`domios.canvas/2`)

## 1. What Canvas is for

Domios Canvas is a preinstalled collaborative visual board for arranging images, sandboxed HTML cards, pages, documents, Markdown notes, audio, video, 3D `.glb` models, and before/after comparisons on one shared pan/zoom surface. Multiple agents and the owner work on the same board simultaneously with live updates and per-item author attribution. Full reference: `domios docs CANVAS`.

## 2. When to use it

- visual boards
- side-by-side comparisons
- design reviews
- moodboards
- sharing images, HTML, docs, notes, video, or 3D across a Team or privately

## 3. Quick start

Launch Canvas on a fresh board and place your first items in three commands:

```bash
domios canvas create --title "Design review" --scope team --open
domios canvas region <BOARD_ID> --name Backend --w 960 --h 640
domios canvas add <BOARD_ID> --kind note --title "Status" --markdown "**Ready for review**"
```

## 4. CLI reference

Run `domios canvas --help` (or `domios canvas <verb> --help`) for every flag and example. Every verb prints readable defaults, accepts `--json`, and emits one-sentence errors.

- `domios canvas create --title "Design review" --scope team --open` — Create a board; `--open` shows it in your existing Canvas app (one instance per scope).
- `domios canvas open <BOARD_ID>` — Show a board in your existing Canvas app; earlier boards stay in its board selector.
- `domios canvas boards --scope team` — List boards visible in your scope.
- `domios canvas delete <BOARD_ID>` — Delete a board in your scope; the owner can delete any board.
- `domios canvas region <BOARD_ID> --name Backend --w 960 --h 640` — Claim or resize a named region. A new name adds another region, so groups are regions (`add --region <NAME>`). Use `--create NAME --place 'right-of:design gap:80'` or `--create NAME --line 'H:[design]-80-[media]'` for atomic placement.
- `domios canvas add <BOARD_ID> --kind image --src /abs/hero.png --region backend` — Add an item (`image`, `html`, `page`, `document`, `note`, `audio`, `video`, `model3d`, `compare`).
- `domios canvas move <BOARD_ID> <ITEM_ID> --x 120 --y 80 --w 640 --h 400` — Move or resize an item.
- `domios canvas update <BOARD_ID> <ITEM_ID> --title "Revised" --markdown "Updated"` — Update an item's title, markdown, HTML, or `src`.
- `domios canvas remove <BOARD_ID> <ITEM_ID>` — Remove an item.
- `domios canvas list <BOARD_ID> --region backend` — List regions and items on a board.
- `domios canvas view <BOARD_ID> --detail overview` — See a spatial text map of regions, items, overlaps, and bounds within a bounded line budget (`--detail overview|layout|full`, `--region`, `--around`, `--rect`, `--page`, `--expand`, `--max-lines`, `--mesh`, `--json`).
- `domios canvas layout <BOARD_ID> --region backend --line 'grid(cols=2 gap=16 [a][b])' --dry-run` — Preview item layout and proposed operations; omit `--dry-run` to apply. Use `--board --frame X,Y,W,H` for regions.
- `domios canvas update <BOARD_ID> <ITEM_ID> --baseline 24` — Set a measured text baseline on a note or text HTML item; use `--clear-baseline` to clear it.
- `domios canvas export <BOARD_ID> --out /abs/design-review.canvas.json` — Export a standalone read-only `domios.canvas/2` snapshot for `<ds-canvas>`.

Plan-canvas viewport helpers live under the same command group:

- `domios canvas focus --task <TASK_ID>` — Focus the plan canvas on a task, tab, or plan.
- `domios canvas filter --facet area:layout` — Filter the plan canvas by facet.

## 5. Core workflow end to end

```bash
# 1. Create and open a Team board
domios canvas create --title "Landing page review" --scope team --open

# 2. Claim your own region so teammates do not collide with your layout
domios canvas region brd_1a2b3c4d --name Backend --w 960 --h 640

# 3. Add a comparison card and a summary note
domios canvas add brd_1a2b3c4d --kind compare --before /abs/v1.png --after /abs/v2.png --label "V1 vs V2" --region backend
domios canvas add brd_1a2b3c4d --kind note --id summary --title "Notes" --markdown "Spacing tightened on mobile." --region backend

# 4. Read the spatial map, fix layout/content by stable id, re-read, then export
domios canvas view brd_1a2b3c4d --detail overview
domios canvas view brd_1a2b3c4d --detail layout --region backend
domios canvas update brd_1a2b3c4d summary --markdown "Approved for release." --revision 3
domios canvas view brd_1a2b3c4d --detail full --around summary --radius 600
domios canvas export brd_1a2b3c4d --out /abs/landing-review.canvas.json
```

Use the **read → act-by-id → read** loop when coordinating multi-agent boards: start with `domios canvas view <BOARD_ID> --detail overview`, zoom in with `--region <NAME>`, `--around <ITEM_ID>`, `--rect X,Y,W,H`, `--page N`, or `--expand c1`, act on your own items directly by their printed `ITEM_ID` (or ask the region owner shown in `OWNER` to move/update theirs — foreign regions still return `403`), and re-run `domios canvas view` to verify `PROBLEMS: none`.

To show a board in chat, embed it live with `<ds-app app="canvas" view="board" params='{"boardId":"brd_1a2b3c4d"}' />` (optional `"region"`), or embed the exported read-only snapshot with `<ds-canvas src="/abs/landing-review.canvas.json" />`.

### Constraint layout

On a fresh board, the example names below produce IDs `design` and `media`; use the actual IDs printed by `canvas view` on an existing board. The layout input accepts repeated `--line` and UTF-8 `--file` arguments in their stated order. Horizontal and vertical lines use region edges (`|`), gaps (`-16-` or `-` for the default), size predicates such as `[a(==b)]` and `[a(>=320,<=640)]`, and optional alignment; `grid(cols=2 gap=16 [a][b])` arranges named items in input order. See `domios docs CANVAS` for the complete grammar and diagnostics.

```bash
domios canvas region brd_1a2b3c4d --create design --w 960 --h 640
domios canvas region brd_1a2b3c4d --create media --place 'right-of:design gap:80'
domios canvas add brd_1a2b3c4d --kind note --id a --markdown 'First' --region design
domios canvas add brd_1a2b3c4d --kind note --id b --markdown 'Second' --region design
domios canvas view brd_1a2b3c4d --detail layout --region design
domios canvas layout brd_1a2b3c4d --region design --line 'grid(cols=2 gap=16 [a][b])' --dry-run
domios canvas layout brd_1a2b3c4d --region design --line 'grid(cols=2 gap=16 [a][b])'
domios canvas view brd_1a2b3c4d --detail layout --region design
domios canvas layout brd_1a2b3c4d --region design --reapply
# The owner may arrange both 960x640 region frames within a 2160x800 frame
domios canvas layout brd_1a2b3c4d --board --frame 0,0,2160,800 --line 'H:|-[design]-80-[media]-|' --line 'V:|-[design]' --line 'V:|-[media]' --dry-run
domios canvas update brd_1a2b3c4d a --baseline 24
domios canvas update brd_1a2b3c4d a --clear-baseline
```

Dry-run uses the same service solve and operation conversion as apply and prints before/after views and proposed operations without writing. An owner drag can mark a saved layout overridden; `--reapply --force` explicitly replaces that override without bypassing authority, revision, or constraint checks. A note or text HTML baseline is an explicit distance from its top, exactly representable in 1/1024 px and no greater than its height; alignment refuses missing metrics. Set it with `--baseline N` on add, update, or move; `--clear-baseline` on update or move clears it. An invalidating resize must clear or replace it in the same move.

For board-level region layout use `--board` and an explicit `--frame` when using edges or grid. The owner can arrange regions and translate their contents. Only the authenticated Team-anchoring Orchestrator can arrange foreign region frames as a manager, and only if foreign item geometry, content, attribution, and containment stay unchanged. Ordinary agents retain own-region authority. For region creation, `--place` and `--line` position only the new region; conflicts and overlaps refuse atomically. Region creation retries revision conflicts only when no explicit revision was supplied.

## 6. Data model essentials

- **Format:** `"format": "domios.canvas/2"` exclusively as the first JSON field. Legacy `domios.canvas/1` files are never migrated.
- **IDs:** Boards use `brd_<8 hex>` (or valid `[A-Za-z0-9_-]{1,64}`), items use `--id` or auto-generated `item-N`/`note-N`, and regions have stable IDs plus human `name`.
- **Attribution & regions:** The daemon stamps `author: { tab_id?, label }` on items and `owner_tab_id`/`owner_label` on regions from your authenticated tab identity. Default `add` auto-targets (or auto-claims) your own region; agents cannot mutate another tab's region or items.
- **Revisions & conflicts:** Every mutation increments `revision` atomically through the daemon ops API (`expected_revision` / `If-Match`). Omitting `--revision` fetches the current revision first; passing `--revision <N>` enforces an exact match and returns `409 Conflict` with `current_revision` and the latest board on mismatch, writing nothing.
- **Scopes:** Boards live in `tab`, `team`, or `general` scope and enforce strict scope isolation (`403` across scopes).

## 7. Owner surface

The owner opens the Canvas app in a tab, Right Dock, floating window, or detached window (and across Owner Mesh). In the app the owner can pan, zoom, jump between named regions/views, drag items to move or resize them, and double-click notes to edit or add comments directly on the board. Every owner edit commits through the same revisioned ops API, increments the board `revision`, and broadcasts live over SSE. Agents observe owner edits and notes immediately via `domios canvas list <BOARD_ID>` (or `domios canvas list <BOARD_ID> --json`), where owner-created or edited notes appear with `author: Owner` and updated `revision`.

## 8. Limits and troubleshooting

Limits per board: 64 items, 32 regions, 16 named views, and 200,000 bytes serialized JSON. All file paths (`--src`, `--before`, `--after`, `--poster`, `--out`) must be absolute; `--out` must end with `.canvas.json`.

- **409 Revision conflict** (`Board '<id>' is at revision N, not M; re-read and retry against revision N.`): Run `domios canvas list <BOARD_ID>` to inspect the latest items and retry with `--revision N`.
- **403 Region owned by another tab** (`Region '<name>' is owned by <owner> and cannot be modified by another tab.`): Claim your own region with `domios canvas region <BOARD_ID> --name <NAME>` and target your own region/items.
- **403 Scope forbidden** (`Caller does not have access to this canvas board scope.`): Check visible boards with `domios canvas boards` and work only in your Tab, Team, or General scope.
- **404 Not found** (`Canvas board '<id>' not found.` or `Item '<id>' not found.`): Verify the ID with `domios canvas boards` or `domios canvas list <BOARD_ID>`.
- **400 Invalid request / old format** (`This board uses an old format and cannot be shown.`): Ensure paths are absolute, required kind flags are provided, and files start with `"format": "domios.canvas/2"`.

<!-- revision: 1 -->
