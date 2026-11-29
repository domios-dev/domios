# Workspace Apps Protocol (`domios.app/1`)

Authoritative internal contract for Domios Apps — Just-in-Time interactive web applications scoped to a Tab, a Team, or General (never bare workspaces), isolated by browser origin, and stored in a shared global saved catalog. All external surfaces (REST API, CLI `domios app`, frontend `WorkspaceAppView` / `Apps` sidebar, and embedded `prod-docs/WORKSPACE-APPS.md`) implement this protocol without inventing side channels.

## 1. Protocol Identity, Scopes & Manifest (`domios-app.json`)

Every saved App stores a manifest in the shared global catalog at `<data_dir>/apps/<slug>/domios-app.json` (legacy manifests under `<data_dir>/workspaces/<workspace_id>/apps/<slug>/domios-app.json` remain readable on boot and listing):

- `protocol_version`: integer `1` (wire tag `"domios.app/1"`).
- `id`: opaque `"app_<8 hex>"`.
- `slug`: lowercase `[a-z0-9][a-z0-9-]{0,63}`, excluding Windows reserved device names.
- `scope`: tagged enum `AppScope` (bare workspace-scoped apps are refused with `400 Bad Request`):
  - `{"kind": "tab", "tab_id": "<tab_id>"}` — tethered to a single tab (default for agents calling `open` without `scope`).
  - `{"kind": "team", "team_id": "<team_id>"}` — shared across all member tabs of a Team.
  - `{"kind": "general"}` — shared across General tabs and the Owner.
- `installed_scopes`: array of `AppScope` entries where this saved app is installed (`POST /api/apps/install` / `POST /api/apps/uninstall`), allowing any Team, General, or Tab to reuse a saved app without duplicating files.
- `bundled_by_team`: optional team ID or template slug when the app ships bundled with a Team. Bundled apps refuse deletion (`DELETE /api/apps/saved/{slug}`) and removal of their bundled scope (`POST /api/apps/uninstall`) with `403 Forbidden` (`app_bundled_with_team`).
- `workspace_id`: owning Workspace ID when applicable (empty `""` or General workspace ID allowed for `General` apps).
- `title`: non-empty display title (1..=160 chars).
- `icon`: **required** non-empty lowercase identifier matching `^[a-z0-9][a-z0-9_-]{0,31}$` (e.g. `box`, `gamepad`, `film`, `music`, `sparkles`, `layout`, `monitor`, `git`, `globe`, `terminal`, `code`, `chart`, `sliders`, `layers`, `cpu`, `database`, `palette`, `wrench`, `bot`, `users`, `shield`, `rocket`, `compass`, `radio`, `video`, `headphones`, `folder`, `zap`). Legacy manifests lacking `icon` default to `"box"` on disk read only.
- `description`: **required** non-empty summary (1..=240 non-control chars). Legacy manifests lacking `description` default to `"Workspace app"` on disk read only.
- `open_handles`: optional array of up to 32 deduplicated handle names (`"*"` or `^[a-z0-9][a-z0-9_.-]{0,63}$`) that non-controlling agent tabs in the same workspace may target via `POST /api/apps/{id}/post` with `handle`.
- `source`:
  - `{"kind": "dir", "path": "<abs>", "entry": "index.html"}` — static directory served by Domios's isolated loopback app server.
  - `{"kind": "url", "url": "http://127.0.0.1:<port>..."}` — local loopback dev server (`127.0.0.1` or `localhost` only; Domios's own API ports `7685`/`7686`/active port are strictly refused).

## 2. Lifecycle, Global Catalog & Storage Invariants

- **Ephemeral (`saved: false`):** Created on demand for immediate work. Managed ephemeral directories live under `<data_dir>/runtime/apps/<app_id>/`. Closing an unsaved app deletes ONLY its managed ephemeral directory under `runtime/apps/` (never arbitrary workspace folders).
- **Saved (`saved: true`):** Explicitly saved into the shared global catalog `<data_dir>/apps/<slug>/` (bounded copy <= 50 MiB, <= 500 files). Persists across daemon restarts and can be installed into any scope (`POST /api/apps/install`) or launched into any scope (`POST /api/apps/launch`).
- **Global & Filtered Listing (`GET /api/apps`):** Optional query parameters `workspace_id`, `scope` (`tab | team | general`), `team_id`, and `tab_id`. With no filter, returns all active instances and all saved apps globally (including legacy `<data_dir>/workspaces/<ws>/apps/` manifests).
- **Multi-Instance & 1:N Ownership:** Any tab (including an orchestrator or the Owner) may own and control multiple running apps simultaneously, and multiple independent instances of the same saved `slug` may run concurrently — each with its own `app_id`, `scope`, `controller_tab_id`, and runtime `state`.

## 3. Security & Origin Isolation Boundary

- **Strict Origin Separation:** Static `--dir` apps are served from a dedicated loopback HTTP listener bound to `127.0.0.1:0` (OS-assigned ephemeral port, distinct origin from Domios's host origin). Browser Same-Origin Policy physically prevents any app script from reading Domios's host DOM, `localStorage`, `CODETERM_API_TOKEN`, or calling `/api/*`.
- **Path Containment:** Static serving rejects `..`, NUL bytes, absolute path segments, and symlinks escaping the app root via canonical path verification. Supports proper MIME types, `Cache-Control: no-store`, and HTTP `Range` (`206 Partial Content`) for media/3D assets.
- **Local-Only / Owner-Mesh Control Plane:** Every `/api/apps*` endpoint requires direct local authentication or a paired full-access Owner Mesh session; remote agents, Neighbors, and unauthenticated callers are refused with `403 Forbidden`.

## 4. Scope-Based Authorization & Binding

Every active App instance carries `scope: AppScope` and `controller_tab_id: Option<String>`:

| Scope | Who Can `post` / `state` / `handles` / `reload` / `save` / `close` | Who Can `bind` / `delete saved` |
| --- | --- | --- |
| `Tab { tab_id }` | Owner UI, owning `tab_id`, and rebound `controller_tab_id` | Owner UI only |
| `Team { team_id }` | Owner UI and **any tab with `team_id == Some(team_id)`** | Owner UI only |
| `General` | Owner UI and **any General tab** (protected General workspace or `role_profile == "general_agent"`) | Owner UI only |

- Non-authorized agents attempting `post` (without a declared open handle), `handles`, `reload`, `save`, or `close` receive `403 Forbidden` (`app_controlled_by_another_tab`).
- `POST /api/apps/{app_id}/bind` (Owner UI only) accepts `{ scope?, controller_tab_id? }`: passing `scope` updates `instance.scope` and syncs `controller_tab_id` (`Some(tab_id)` for `Tab`, `None` for `Team`/`General`); passing only `controller_tab_id: Some(tid)` binds `Tab { tab_id: tid }`; passing `controller_tab_id: null` detaches to the tab's Team if in a team, else `General`.
- **Bundled-Team Protection:** `DELETE /api/apps/saved/{slug}` (and legacy `DELETE /api/workspaces/{ws}/apps/{slug}`) refuses `403 Forbidden` (`{ "error": "app_bundled_with_team", "bundled_by_team": "<team_ref>", "message": "..." }`) when `bundled_by_team` is set; standalone apps delete cleanly. `POST /api/apps/uninstall` refuses `403 app_bundled_with_team` when removing the app's own bundled team scope while allowing removal of secondary installs.
- **Open Handles (Same-Workspace Collaboration):** An app may declare `open_handles` (at `open`, persisted via `save` / `launch`, or updated live via `POST /api/apps/{id}/handles` by an authorized controller). Another local authenticated agent tab in the **same workspace** may call `POST /api/apps/{id}/post` with `{ "handle": "<name>", "payload": ... }` when `<name>` matches a declared open handle or `"*"` — while foreign-workspace agents remain refused `403 Forbidden` and all lifecycle mutations stay restricted to authorized controllers/Owner. The daemon stamps verified `handle`, `sender_tab_id`, and `sender_tab_title` onto every `"workspace-app-message"` event from authenticated caller identity (never from payload).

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
- **Owner Mesh viewing & control:** When the Owner switches to a paired remote peer `P` in Domios UI, owner-authenticated Mesh relay serves `GET /api/apps`, `open`, `launch`, `install`, `uninstall`, `bind`, `save`, `reload`, `DELETE /api/apps/{app_id}`, and `DELETE /api/apps/saved/{slug}`, and forwards `"workspace-apps-changed"` / `"workspace-app-message"` events from peer `P`.
- **Isolated-origin Mesh content proxy:** Rather than pointing the viewing machine's iframe at `127.0.0.1:<remote_port>` (which would hit the wrong machine), the viewing machine's own isolated loopback app server exposes `/mesh-apps/{peer_id}/{app_id}/{*rel_path}`, streaming static `--dir` files (including HTTP `Range` `206`) and loopback `--url` responses over the authenticated Mesh tunnel from peer `P`. This preserves both relative asset URLs and full Same-Origin isolation on the viewing machine.
