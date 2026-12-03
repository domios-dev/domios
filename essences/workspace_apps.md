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
- `bundled_by_plugin` / `bundled_by_plugin_name`: optional plugin ID and display name when the app ships bundled inside an installed plugin's directory via `plugin.json` `"apps": [...]`. Plugin-bundled apps are validated at manifest load (`dir` and `entry` strictly confined inside the plugin root with canonical symlink verification), automatically registered in the saved catalog with default `AppScope::General`, refuse deletion/uninstallation/overwrite with `403 Forbidden` (`app_bundled_with_plugin`), and close running instances + emit `"workspace-apps-changed"` when their plugin is uninstalled or reloaded.
- `workspace_id`: owning Workspace ID when applicable (empty `""` or General workspace ID allowed for `General` apps).
- `title`: non-empty display title (1..=160 chars).
- `icon`: **required** non-empty lowercase identifier matching `^[a-z0-9][a-z0-9_-]{0,31}$` (e.g. `box`, `gamepad`, `film`, `music`, `sparkles`, `layout`, `monitor`, `git`, `globe`, `terminal`, `code`, `chart`, `sliders`, `layers`, `cpu`, `database`, `palette`, `wrench`, `bot`, `users`, `shield`, `rocket`, `compass`, `radio`, `video`, `headphones`, `folder`, `zap`). Legacy manifests lacking `icon` default to `"box"` on disk read only.
- `description`: **required** non-empty summary (1..=240 non-control chars). Legacy manifests lacking `description` default to `"Workspace app"` on disk read only.
- `open_handles`: optional array of up to 32 deduplicated handle names (`"*"` or `^[a-z0-9][a-z0-9_.-]{0,63}$`) that non-controlling agent tabs in the same workspace may target via `POST /api/apps/{id}/post` with `handle`.
- `source`:
  - `{"kind": "dir", "path": "<abs>", "entry": "index.html"}` — static directory served by Domios's isolated loopback app server.
  - `{"kind": "url", "url": "http://127.0.0.1:<port>..."}` — local loopback dev server (`127.0.0.1` or `localhost` only; Domios's own API ports `7685`/`7686`/active port are strictly refused).
  - `{"kind": "backend"}` — pure managed-backend app with no static directory; Domios proxies all routes to the managed backend on loopback and injects `/__domios/bridge.js` into `text/html` responses.
  - `{"kind": "surface", "plugin_id": "<plugin>", "surface_id": "<surface>", "tab_id"?: "<tab>"}` — native plugin surface projected from `SurfaceRegistryHandle` into the catalog (`scope: general`, read-only `bundled_by_plugin`) and live-projected from `mux` as `app_id = "surface:<tab_id>"` (no duplicate SQLite rows). Opening via `POST /api/apps/launch` (with optional `url`) reuses the existing surface tab under the surface's single ownership rule or opens a new one via `open_surface`; UI launchers focus the native surface tab instead of mounting an iframe.
- `backend`: optional `AppBackendSpec` (`{ command, args, cwd?, env?, mount, health_path?, startup_timeout_ms? }`) persisted in `domios-app.json` for `dir` or `backend` apps (never combined with external `url`). Active instances also report `backend_runtime` (`{ status: "starting" | "running" | "exited" | "failed", port?, exit_code?, error? }`).

## 2. Lifecycle, Global Catalog & Storage Invariants

- **Ephemeral (`saved: false`):** Created on demand for immediate work. Managed ephemeral directories live under `<data_dir>/runtime/apps/<app_id>/`. Closing an unsaved app deletes ONLY its managed ephemeral directory under `runtime/apps/` (never arbitrary workspace folders).
- **Saved (`saved: true`):** Explicitly saved into the shared global catalog `<data_dir>/apps/<slug>/` (bounded copy <= 50 MiB, <= 500 files). Persists across daemon restarts and can be installed into any scope (`POST /api/apps/install`) or launched into any scope (`POST /api/apps/launch`).
- **Global & Filtered Listing (`GET /api/apps`):** Optional query parameters `workspace_id`, `scope` (`tab | team | general`), `team_id`, and `tab_id`. With no filter, returns all active instances and all saved apps globally (including legacy `<data_dir>/workspaces/<ws>/apps/` manifests).
- **Multi-Instance & 1:N Ownership:** Any tab (including an orchestrator or the Owner) may own and control multiple running apps simultaneously, and multiple independent instances of the same saved `slug` may run concurrently — each with its own `app_id`, `scope`, `controller_tab_id`, and runtime `state`.
- **In-Place Hot-Upgrade & Fan-Out Live Reload:** Calling `POST /api/apps/open` with `save: true` and `slug` (CLI `domios app open --dir ... --save --slug <existing_slug>`) or overwriting an existing slug via `POST /api/apps/{id}/save` stops any managed backends running from `<data_dir>/apps/<slug>/` before replacing the saved bundle (preventing Windows file-handle locks), preserves `id`, `created_at`, `bundled_by_team`, and `installed_scopes` (adding the target scope if missing), upgrades an existing active instance in the target scope in-place without creating duplicates, and fans out the upgrade (updated metadata/source/backend, managed backend restart, `revision += 1`, `"workspace-app-updated"` and `"workspace-apps-changed"` events) to **every** active running instance of `<slug>` across all scopes and window modes (tab, docked, floating, and detached OS windows).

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
  - `{ protocol: "domios.app/1", type: "theme", theme: "light" | "dark", vars }` — posted on iframe load and live on every Domios theme/palette change with all active `--ct-*` CSS custom properties (including `--ct-red`) and `data-ct-theme` mode; `bridge.js` applies every `--ct-*` token, `data-theme`, `data-ct-theme`, and `colorScheme` to `:root` with zero reload, dispatches `domios-theme-change`, and exposes `window.domiosApp.getTheme()`.
  - `{ protocol: "domios.app/1", type: "domios:init", appId, title, controllerTabId, openHandles, isRemoteMesh, theme: { mode, vars } }`
  - `{ protocol: "domios.app/1", type: "domios:theme", theme: { mode, vars } }`
  - `{ protocol: "domios.app/1", type: "domios:message", handle, sender_tab_id, sender_tab_title, payload }` (from `POST /api/apps/{id}/post`; delivered to `onMessage(payload, meta)` and `onHandle(name, fn)` / wildcard `onHandle("*", fn)` with `meta = { handle, senderTabId, senderTabTitle }`)
  - `{ protocol: "domios.app/1", type: "domios:reveal-result", id, ok, error?, message? }` — reply to `domios:reveal` (`reveal_local_only` over remote Mesh, `gesture_required` without fresh host-observed activation, `invalid_path` / `path_outside_roots` / `not_found` on path admission failure).
  - `{ protocol: "domios.app/1", type: "domios:drag", phase: "enter" | "over" | "leave", x?, y?, count, kinds }` — host-routed OS file drag feedback over the app iframe (frame-relative `x`/`y`, file count, and lowercase extensions only — never OS paths).
  - `{ protocol: "domios.app/1", type: "domios:files-progress", dropId, phase, fileIndex, fileCount, fileName, bytesCopied, totalBytes, fileBytesCopied, fileTotalBytes }` — streaming progress emitted off the async runtime while copying dropped OS files into the app's import inbox.
  - `{ protocol: "domios.app/1", type: "domios:files", ok, source: "host-inbox" | "html5", dropId?, files, error?, message?, totalBytes?, maxBytes? }` — delivered after copying dropped files (never moved/linked) into the app's own `.domios-inbox/` with unique names, size-cap enforcement, and explicit directory refusal (`directory_not_allowed`); web clients deliver HTML5 `File` objects (`source: "html5"`) with no host copy.
- **App -> Host (host strictly verifies `event.source === iframe.contentWindow`):**
  - `{ protocol: "domios.app/1", type: "domios:ready" }` — requests fresh `domios:init` + theme vars.
  - `{ protocol: "domios.app/1", type: "domios:state", state }` — publishes bounded JSON snapshot to `POST /api/apps/{id}/state` for `GET /api/apps/{id}/state` (`domios app state`).
  - `{ protocol: "domios.app/1", type: "domios:action", action, payload }` / `{ protocol: "domios.app/1", type: "domios:send", text }` — forwards structured user action ONLY to the currently bound `controller_tab_id` (no-op with UI notice when `OwnerOnly`).
  - `{ protocol: "domios.app/1", type: "domios:reveal", id, path }` — requests OS file-manager reveal for a regular file inside the app instance's own roots (app dir/workspace, app data dir, or granted library roots). Host-verified transient user activation is mandatory; agents and remote Mesh sessions are refused (`reveal_local_only` over Mesh, `403 local_owner_only` on REST); files are revealed only (Explorer `/select`, macOS `open -R`, Linux `org.freedesktop.FileManager1.ShowItems` with `xdg-open` parent fallback) and never executed.

## 6. Mesh Viewing & Proxy Invariant (Owner Cross-Machine Access)

Workspace Apps are built on the same Mesh rails as tabs and passive media:

- **No cross-machine agent creation/hijack:** Remote agents and Neighbors remain strictly refused (`403`) from creating, launching, mutating, or binding apps on another peer.
- **Owner Mesh viewing & control:** When the Owner switches to a paired remote peer `P` in Domios UI, owner-authenticated Mesh relay serves `GET /api/apps`, `GET /api/apps/{app_id}/backend-logs`, `open`, `launch`, `install`, `uninstall`, `bind`, `save`, `reload`, `DELETE /api/apps/{app_id}`, and `DELETE /api/apps/saved/{slug}`, and forwards `"workspace-apps-changed"`, `"workspace-app-updated"`, and `"workspace-app-message"` events from peer `P`.
- **Isolated-origin Mesh content proxy:** Rather than pointing the viewing machine's iframe at `127.0.0.1:<remote_port>` (which would hit the wrong machine), the viewing machine's own isolated loopback app server exposes `/mesh-apps/{peer_id}/{app_id}/{*rel_path}`, streaming static `--dir` files (including HTTP `Range` `206`), managed backend `/api/*` (or configured `mount`) routes, pure `backend` routes, and loopback `--url` responses over the authenticated Mesh tunnel from peer `P`. This preserves relative `./api/...` fetch URLs, relative asset URLs, and full Same-Origin isolation on the viewing machine.

## 7. Managed App Backends

Workspace Apps may bundle a local backend server (Node, Python, Rust, etc.) inside the app directory and declare `backend: AppBackendSpec` so the Domios daemon owns its full process lifecycle with no stray utility shells:

- **Validation & security:** `command` (1..=512 non-control chars), `args` (<= 64, each <= 1024 chars, no NUL), `mount` (starts with `/`, not `/`, no `..`, `?`, `#`, whitespace, <= 64 chars, default `"/api"`), `health_path` (optional `/...`, no `..` or whitespace, <= 128 chars), `startup_timeout_ms` (default 10s, max 30s), `env` (<= 32 keys matching `^[A-Za-z_][A-Za-z0-9_]{0,63}$`, strictly rejecting loader/injection vars `LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`, `DYLD_LIBRARY_PATH`, `NODE_OPTIONS`, `PYTHONSTARTUP`, `PYTHONPATH`, `PATH`), and relative `cwd` strictly contained inside `app_dir`.
- **Ephemeral port & injected env:** Domios allocates an unused `127.0.0.1` ephemeral port, scrubs daemon control variables (`CODETERM_API_TOKEN`, `CODETERM_API_URL`, `CODETERM_TAB_ID`, `CODETERM_DEV_INSTANCE`, `CODETERM_DEV_API_PORT`, `CODETERM_DATA_DIR`, `CODETERM_SOCKET_PATH`), and passes `PORT`, `DOMIOS_APP_PORT`, `DOMIOS_APP_HOST=127.0.0.1`, `DOMIOS_APP_ID`, `DOMIOS_APP_DIR`, and (when saved) `DOMIOS_APP_SLUG`. The child's search path merges the inherited, machine and user search paths in precedence order without duplicates on every platform, so ordinary runtimes resolve.
- **Cross-platform process-tree containment & teardown:** Windows spawns with `CREATE_NO_WINDOW` inside a `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object (with `taskkill /PID <pid> /T /F` fallback if nested job attach is restricted). Unix (macOS/Linux) isolates the child in its own process group (`setpgid(0, 0)`, without a parent-death signal) and stops the whole group via `killpg` `SIGTERM` -> bounded wait -> `SIGKILL` + `wait()` so zero zombie processes remain.
- **Supervision, readiness & logs:** Startup waits off the Tokio runtime until TCP connect (or HTTP 2xx/3xx on `health_path`) succeeds; early exit or timeout fails cleanly (`502 backend_start_failed`) with stderr tail and leaves no half-registered app. A dedicated exit waiter notices unexpected runtime exits, marks the backend `exited`, and emits `"workspace-app-updated"`, and return `502 Bad Gateway` with the stderr summary on backend routes. Captured stdout/stderr is bounded to 200 lines / 64 KiB and exposed at `GET /api/apps/{app_id}/backend-logs?tail=100`. `reload` cleanly restarts the managed backend; a failed in-place swap restarts the previous backend so the app never stays without one; `close`, `delete_saved`, and registry `Drop` terminate it.
- **Reverse proxy:** In `dir` mode with a managed backend, requests whose relative path matches `mount` (e.g. `api` or `api/...`) reverse-proxy (method, query, headers, body, and streaming SSE) to `http://127.0.0.1:<port>/<rel_path>` (stripping `Set-Cookie` and `Service-Worker-Allowed` on proxied responses); all other paths serve static files with `bridge.js` injection. In `backend` mode, all requests proxy to the backend and `text/html` responses receive `bridge.js` injection.

## 8. Team-Bundled Apps in ATP Packages (`x-domios.apps`)

Workspace Apps travel inside standard Agentic Team Protocol (`.team`, folder, and UTF-8 `.team.yaml`) packages without extending the core ATP schema or validator:

- **Files & safety surface:** App bundle files live under `apps/<slug>/<rel_path>` and are listed in standard top-level `files:` (plus archive/folder entries, or inline content in UTF-8 `.team.yaml`; binary assets require `.team` or folder export). Standard ATP `UnreferencedEntry` checks pass with zero errors and executable scripts (`.js`, `.mjs`, `.py`, etc.) surface honestly as `executable: true` in `payload_items`.
- **Base ATP unchanged:** The core package crate, schema and validator carry no app-specific change.
- **Metadata (`x-domios.apps`):** Domios-specific app metadata (`slug`, `title`, `description`, `icon`, `dir`, `entry`, optional `auto_open`, `open_handles`, `backend`, and `setup: { command, args }`) travels in the opaque top-level `x-domios` vendor extension while preserving unrelated sibling keys. Non-Domios ATP hosts validate and ignore `x-domios`.
- **Bake, artifact stripping & opt-out:** Baking a Team collects saved directory-backed apps whose `scope`, `bundled_by_team`, or `installed_scopes` matches the Team (excluding plugin-bundled and `url`-only apps and host-local `domios-app.json`). Packing strips dependency, build-cache, and VCS artifacts (`node_modules`, `.venv`, `venv`, `__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `target`, `.git`, `.next`, `.nuxt`, `.turbo`, `.parcel-cache`, `.cache`, `dist-cache`, `.DS_Store`, `Thumbs.db`, `*.pyc`, `*.pyo`) plus environment, database, log and key files (`.env*`, `*.sqlite`, `*.db`, `*.log`, `*.key`) while retaining manifests and lockfiles (`package.json`, `package-lock.json`, `requirements.txt`, etc.); when `node_modules` is stripped from a managed-backend app whose `package.json` declares non-empty `dependencies`, `setup` auto-populates `npm ci --omit=dev --ignore-scripts` (or `npm install --omit=dev --ignore-scripts` without `package-lock.json`); Python apps stage dependencies into an app-local `.venv` rather than a PEP 668 externally managed interpreter. Files under `apps/**` receive a secret-only scan: detected credentials refuse export while ordinary executable code stays permitted. Opting out of `app:<slug>` or any `file:<app.dir>/...` drops both the `x-domios.apps` entry and all files under `app.dir`.
- **Consent preview:** Each app collapses into one `app:<slug>` consent item listing its files, backend, setup command and the `NewGrants` it introduces, instead of one row per file.
- **Materialize on start:** Team template payload application skips `x-domios.apps[].dir` files when writing `teams/<team_id>/knowledge/`, validates each declared app and its `entry`, installs it into the global saved catalog with `scope: Team { team_id }`, `bundled_by_team: Some(team_id)`, and `installed_scopes: [Team { team_id }]` (refusing `delete_saved` with `app_bundled_with_team`), runs any declared `setup` command inside the installed app directory with a bounded timeout (reporting failures cleanly in `PayloadApplyResult.failed`), and launches it into the Team scope when `auto_open: true`. A slug already owned by another Team or by a plugin is refused rather than overwritten. Closing the Team stops its running instances and removes the saved apps it bundled.

## 9. Core Preinstalled Apps & Capabilities Projection

Domios ships preinstalled Core Apps embedded directly in the daemon (for example `canvas`, using `domios.canvas/2` boards with daemon-serialized revisioned ops, multi-agent regions, and the `domios canvas` CLI):

- **Catalog & read-only authority:** Core apps appear in the General catalog automatically on every installation and can be launched into `general`, `team`, or `tab` scope. They cannot be deleted, uninstalled, or overwritten in place (`403 Forbidden`, `app_is_core`); customization goes through `POST /api/apps/fork` (`domios app fork <slug>`), which creates an editable local copy with `forked_from` provenance while leaving the core original intact.
- **Discovery metadata, bundled `SKILL.md`, & audience filtering:** Core and saved app bundles carry a structured root `SKILL.md` (what it is for, when to use it, quick start, CLI reference, end-to-end workflow, data model essentials, owner surface, limits and troubleshooting) readable without launching the app via `domios app docs <slug>` (`GET /api/apps/saved/{slug}/docs`). Manifests declare optional discovery metadata (`when`, `cli: { command, help? }`, `skill`) and `audience` (`"managers"` by default, or `"all"`). `domios capabilities` projects every visible app — distinguishing `editable`, `core`, and `bundled` alongside `when`, `cli`, `skill`, scopes, running instances, and launch command. Launch prompts inject bounded one-line `Core apps:` pointers into manager roles (General, Orchestrator, Planner, Cartographer, Curator, custom managers, and roleless agents) while keeping Workers free of manager-only core app pointers unless a core app explicitly declares `audience: "all"`.
- **Upgrades without user-data loss:** Releasing a new Domios binary upgrades embedded core app assets automatically without touching user-forked apps or app-scoped runtime data (such as Canvas board documents under `<data_dir>/apps-data/canvas/`).

## 10. Viewing Surfaces & Store

- **Apps screen drag:** Owners drag an app card onto General, a Team header or APPS section, or an agent row. Stopped apps install into the destination scope when needed and launch there; running apps rebind, with a same-scope drop leaving them unchanged. Successful drops open the app. Mouse, touch and keyboard share the same scope decisions; cancellation changes nothing, failures restore optimistic app state, and lift, target glow and settle respect reduced motion without adding visible instructions.
- **Surfaces:** One running instance may be viewed as a Tab, in the Right Dock (up to three apps stacked vertically with draggable splitters), in a Floating window, in a Detached OS window (with the same isolated WebView browser arguments as the main window), or from another machine through the Owner Mesh proxy. Every surface receives the same live reload and theme stream.
- **Plugin-bundled apps:** Receive live `--ct-*` (including `--ct-red`) theme sync like any app and gain no secret access: there is no `./api/secrets/*` proxy; an app needing credentials uses its own backend configuration.
- **Store & navigation:** The Store presents `Apps | Teams | Plugins`, each item opening a flat Detail Sheet. The workspace offers a hover `Map` entry, a `⋮` menu per app, and a Gear dropdown (`Apps`, `Plugins`, `Analytics`). The In-App Guide documents `Teams & Team Packs` and `Apps`.

```map
anchors:
  - capability:workspace-apps
  - core:service-layer
  - core:plugin-host
  - capability:teams-and-roles
  - client:ui
```
