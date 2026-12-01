# Domios Canvas (`domios.canvas/2`)

Collaborative visual canvas app preinstalled in Domios. Supports 9 item kinds (`image`, `html`, `page`, `document`, `note`, `audio`, `video`, `model3d`, `compare`), named multi-agent regions, per-item author attribution, live SSE updates, and standalone `<ds-canvas>` chat snapshots.

## Launching the Canvas App

Launch Canvas in the desired scope (`tab`, `team`, or `general`):

```bash
domios app launch canvas --scope team
```

Focus a specific board in an open Canvas App via the `"board"` handle:

```bash
domios app post <app_id> --handle board --json '{"board_id":"<board_id>"}'
```

## Multi-Agent Board API (`/api/canvas/boards`)

All mutations flow through the daemon-serialized revisioned ops API. Never edit board storage files directly on disk.

1. **Create a board** in `tab`, `team`, or `general` scope:
   - `POST /api/canvas/boards`
   - Body: `{ "title": "Design review", "scope": { "kind": "team", "team_id": "<team_id>" } }`
2. **List boards** visible in your scope:
   - `GET /api/canvas/boards`
3. **Read a board** (returns `id`, `revision`, `scope`, and the `"domios.canvas/2"` `board`):
   - `GET /api/canvas/boards/{id}`
4. **Claim or resize your named region** (omitting `x`/`y` auto-places a non-overlapping frame):
   - `POST /api/canvas/boards/{id}/regions/claim`
   - Body: `{ "name": "Backend", "w": 960, "h": 640 }`
5. **Apply revisioned ops** (sole serialized write path):
   - `POST /api/canvas/boards/{id}/ops`
   - Headers: `If-Match: "<revision>"` (or body `expected_revision: <revision>`)
   - Body: `{ "expected_revision": <revision>, "ops": [ ... ] }`
   - Supported ops:
     - `add_item`: `{ "op": "add_item", "item": { "kind": "note", "markdown": "Hello" }, "region": "<optional>" }`
     - `update_item`: `{ "op": "update_item", "id": "<id>", "markdown": "...", "title": "..." }`
     - `move_item`: `{ "op": "move_item", "id": "<id>", "x": 120, "y": 80, "w": 480, "h": 320 }`
     - `remove_item`: `{ "op": "remove_item", "id": "<id>" }`
     - `upsert_region`: `{ "op": "upsert_region", "region": { "id": "r1", "name": "UI", "x": 0, "y": 0, "w": 960, "h": 640 } }`
     - `remove_region`: `{ "op": "remove_region", "id": "r1" }`
     - `set_title`: `{ "op": "set_title", "title": "Updated title" }`
     - `set_views`: `{ "op": "set_views", "views": [{ "name": "overview", "x": 0, "y": 0, "w": 1200, "h": 800 }] }`
6. **Export standalone `"domios.canvas/2"` JSON**:
   - `GET /api/canvas/boards/{id}/export`

## Concurrency & Ownership Rules

- **Revision conflicts (`409 Conflict`):** If another agent or the owner updated the board, `POST /api/canvas/boards/{id}/ops` returns `409` with `{ "error": "revision_conflict", "current_revision": N, "board": <latest> }` and writes nothing. Re-read `board` and retry against `current_revision`.
- **Authenticated attribution:** Item `author` and region `owner_tab_id`/`owner_label` are stamped by the daemon from your authenticated tab identity; caller-supplied author fields are ignored.
- **Region isolation (`403 region_owned_by_another_tab`):** Default `add_item` targets (or auto-claims) your own region. Mutating another tab's region or items returns `403`. The owner UI has full authority over all regions.
- **Scope isolation (`403`):** Boards in another tab, team, or general scope cannot be read or modified.

## Format (`domios.canvas/2` only)

Canvas uses `"format": "domios.canvas/2"` exclusively as the first JSON field. Legacy `domios.canvas/1` files, unknown versions, and malformed JSON are refused calmly with `"This board uses an old format and cannot be shown."`.
