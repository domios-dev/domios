# Workspace Apps Protocol (`domios.app/1`)

Authoritative internal contract for Domios Workspace Apps — Just-in-Time interactive web applications owned by a Workspace, isolated by browser origin, and governed by exclusive controller ownership. All external surfaces (REST API, CLI `domios app`, frontend `WorkspaceAppView` / `Apps` sidebar, and embedded `prod-docs/WORKSPACE-APPS.md`) implement this protocol without inventing side channels.

## 1. Protocol Identity & Manifest (`domios-app.json`)

Every saved Workspace App stores a manifest at `<data_dir>/workspaces/<workspace_id>/apps/<slug>/domios-app.json`:

- `protocol_version`: integer `1` (wire tag `"domios.app/1"`).
- `id`: opaque `"app_<8 hex>"`.
- `slug`: lowercase `[a-z0-9][a-z0-9-]{0,63}`, excluding Windows reserved device names.
- `workspace_id`: owning Workspace ID; apps never cross workspaces.
- `title`: non-empty display title.
- `description`, `icon`: optional display metadata (`gamepad`, `box`, `film`, `sparkles`, `layout`, default app icon).
- `open_handles`: optional array of up to 32 deduplicated handle names (`"*"` or `^[a-z0-9][a-z0-9_.-]{0,63}$`) that non-controlling agent tabs in the same workspace may target via `POST /api/apps/{id}/post` with `handle`.
- `source`:
  - `{"kind": "dir", "path": "<abs>", "entry": "index.html"}` — static directory served by Domios's isolated loopback app server.
  - `{"kind": "url", "url": "http://127.0.0.1:<port>..."}` — local loopback dev server (`127.0.0.1` or `localhost` only; Domios's own API ports `7685`/`7686`/active port are strictly refused).

## 2. Lifecycle & Storage Invariants

- **Ephemeral (`saved: false`):** Created on demand for immediate work. Managed ephemeral directories live under `<data_dir>/runtime/apps/<app_id>/`. Closing an unsaved app deletes ONLY its managed ephemeral directory under `runtime/apps/` (never arbitrary workspace folders).
- **Saved (`saved: true`):** Explicitly saved into `<data_dir>/workspaces/<workspace_id>/apps/<slug>/` (bounded copy <= 50 MiB, <= 500 files). Persists across daemon restarts and appears in the Workspace `Apps` shelf beside `Map` and `Jobs`.
- **Multi-Instance & 1:N Ownership:** Any tab (including an orchestrator or the Owner) may own and control multiple running apps simultaneously, and multiple independent instances of the same saved `(workspace_id, slug)` may run concurrently — each with its own `app_id`, `controller_tab_id`, and runtime `state`. Exclusive control still applies per `app_id` so one agent cannot mutate another agent's running instance.

## 3. Security & Origin Isolation Boundary

- **Strict Origin Separation:** Static `--dir` apps are served from a dedicated loopback HTTP listener bound to `127.0.0.1:0` (OS-assigned ephemeral port, distinct origin from Domios's host origin). Browser Same-Origin Policy physically prevents any app script from reading Domios's host DOM, `localStorage`, `CODETERM_API_TOKEN`, or calling `/api/*`.
- **Path Containment:** Static serving rejects `..`, NUL bytes, absolute path segments, and symlinks escaping the app root via canonical path verification. Supports proper MIME types, `Cache-Control: no-store`, and HTTP `Range` (`206 Partial Content`) for media/3D assets.
- **Local-Only Control Plane:** Every `/api/apps*` endpoint requires direct local authentication (`DirectLocal`); Mesh peers, Neighbors, and remote/unauthenticated callers are refused with `403 Forbidden`.

## 4. Exclusive Controller Ownership

Every active App instance carries `controller_tab_id: Option<String>`:

| State | Created By | Who Can `post` / `reload` / `save` / `close` | Who Can `bind` / `unbind` / `delete saved` |
| --- | --- | --- | --- |
| `Bound(tab_id)` | Local agent tab (`open` or `launch`), or Owner `bind` | Owning agent tab `tab_id` AND Owner UI | Owner UI only |
| `OwnerOnly (None)` | Owner UI (`open` or `launch`), or Owner `unbind` | Owner UI only (all agents refused `403`) | Owner UI only |

- Any non-owning agent attempting `post` (without a declared open handle), `handles`, `reload`, `save`, or `close` receives `403 Forbidden` (`app_controlled_by_another_tab`) naming the current controller.
- Any agent attempting `/bind` or deleting a saved workspace app receives `403 Forbidden`.
- **Open Handles (Same-Workspace Collaboration):** An app may declare `open_handles` (at `open`, persisted via `save` / `launch`, or updated live via `POST /api/apps/{id}/handles` by the Owner or controller). Another local authenticated agent tab in the **same workspace** may call `POST /api/apps/{id}/post` with `{ "handle": "<name>", "payload": ... }` when `<name>` matches a declared open handle or `"*"` — while foreign-workspace agents remain refused `403 Forbidden` and all lifecycle mutations stay exclusive to the controller/Owner. The daemon stamps verified `handle`, `sender_tab_id`, and `sender_tab_title` onto every `"workspace-app-message"` event from authenticated caller identity (never from payload).

## 5. Typed Wire Protocol (`postMessage`, `"domios.app/1"`)

The isolated app server injects `/__domios/bridge.js` into HTML entrypoints, exposing `window.domios`. Every message carries `protocol: "domios.app/1"` (host also accepts untagged v1 `domios:*` messages strictly from the exact mounted `iframe.contentWindow`):

- **Host -> App:**
  - `{ protocol: "domios.app/1", type: "domios:init", appId, title, controllerTabId, openHandles, theme: { mode, vars } }`
  - `{ protocol: "domios.app/1", type: "domios:theme", theme: { mode, vars } }`
  - `{ protocol: "domios.app/1", type: "domios:message", handle, sender_tab_id, sender_tab_title, payload }` (from `POST /api/apps/{id}/post`; delivered to `onMessage(payload, meta)` and `onHandle(name, fn)` / wildcard `onHandle("*", fn)` with `meta = { handle, senderTabId, senderTabTitle }`)
- **App -> Host (host strictly verifies `event.source === iframe.contentWindow`):**
  - `{ protocol: "domios.app/1", type: "domios:ready" }` — requests fresh `domios:init` + theme vars.
  - `{ protocol: "domios.app/1", type: "domios:state", state }` — publishes bounded JSON snapshot to `POST /api/apps/{id}/state` for `GET /api/apps/{id}/state` (`domios app state`).
  - `{ protocol: "domios.app/1", type: "domios:action", action, payload }` / `{ protocol: "domios.app/1", type: "domios:send", text }` — forwards structured user action ONLY to the currently bound `controller_tab_id` (no-op with UI notice when `OwnerOnly`).

## 6. Mesh Viewing & Proxy Invariant (Owner Cross-Machine Access)

Workspace Apps are built on the same Mesh rails as tabs and passive media:

- **No cross-machine agent creation/hijack:** Remote agents and Neighbors remain strictly refused (`403`) from creating, launching, mutating, or binding apps on another peer.
- **Owner Mesh viewing & control:** When the Owner switches to a paired remote peer `P` in Domios UI, owner-authenticated Mesh relay serves `GET /api/apps`, `launch`, `bind`, `save`, `reload`, `DELETE`, and forwards `"workspace-apps-changed"` / `"workspace-app-message"` events from peer `P`.
- **Isolated-origin Mesh content proxy:** Rather than pointing the viewing machine's iframe at `127.0.0.1:<remote_port>` (which would hit the wrong machine), the viewing machine's own isolated loopback app server exposes `/mesh-apps/{peer_id}/{app_id}/{*rel_path}`, streaming static `--dir` files (including HTTP `Range` `206`) and loopback `--url` responses over the authenticated Mesh tunnel from peer `P`. This preserves both relative asset URLs and full Same-Origin isolation on the viewing machine.

