# Domios Canvas (`domios.canvas/2`)

Domios Canvas is a preinstalled Core App for collaborative visual boards — design reviews, side-by-side comparisons, moodboards, and sharing images, HTML cards, pages, documents, notes, audio, video, and 3D models across a Team, in General, or privately in one Tab.

## CLI workflow (`domios canvas`)

Prefer `domios canvas` over raw HTTP requests. Every board verb prints readable human defaults (`board_id`, `revision`, `region`, `item_id`, `author`), accepts `--json`, provides concrete `--help` examples, and returns clear one-sentence errors on `400`, `403`, `404`, and `409`.

```bash
domios canvas create --title "Design review" --scope team --open
domios canvas boards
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
domios canvas export <BOARD_ID> --out /abs/design-review.canvas.json
```

Plan-canvas viewport commands remain available under the same command group:

```bash
domios canvas focus --task <TASK_ID>
domios canvas filter --facet area:layout
```

## Scopes & core app behavior

- **Scopes (`--scope tab|team|general`):**
  - **`tab`:** Private to one tab (`--tab <ID>`, defaulting to the calling tab) and the Owner UI.
  - **`team`:** Shared across every member tab of a Team (`--team <ID>`, defaulting to the calling tab's team) and the Owner UI.
  - **`general`:** Shared across General tabs and the Owner UI.
  - Omitting `--scope` on `domios canvas create` defaults to the calling tab's Team, General (for General tabs), or private Tab scope.
- **Scope isolation (`403`):** Boards in another tab, team, or general scope cannot be read, modified, or exported by unauthorized tabs.
- **Preinstalled read-only Core App:** `canvas` ships embedded in Domios (`audience: "managers"`, `open_handles: ["board"]`, `skill: "canvas"`). Read its bundled skill document anytime with `domios app docs canvas`. Agents cannot overwrite it in place (`403 app_is_core`); fork it with `domios app fork canvas` to customize the frontend.

## Multi-agent regions, attribution & revisioned ops

All board mutations flow through the daemon-serialized revisioned ops API. Never edit board storage files directly on disk.

- **Named regions (`domios canvas region`):** Claim or resize your own frame on a shared board. Omitting `--x`/`--y` auto-places a non-overlapping frame. Calling `domios canvas add` without `--region` automatically targets (or auto-claims) your own region.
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
| GET | `/api/canvas/boards/{id}` | Read one board envelope (`{ id, scope, revision, board }`). |
| POST | `/api/canvas/boards/{id}/regions/claim` | Claim or resize the caller's named region (`{ id?, name?, x?, y?, w?, h?, color?, expected_revision? }`). |
| POST | `/api/canvas/boards/{id}/ops` | Atomically apply revisioned ops (`expected_revision` or `If-Match`, `ops: [...]`: `add_item`, `update_item`, `move_item`, `remove_item`, `upsert_region`, `remove_region`, `set_title`, `set_views`). |
| GET | `/api/canvas/boards/{id}/export` | Export standalone `"domios.canvas/2"` JSON with `"format"` first. |

<!-- revision: 1 -->
