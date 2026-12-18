# Workspace Apps

A Domios App is a full-viewport interactive web application scoped to a **Tab**, a **Team**, or **General**, served on an isolated loopback origin and stored in the shared global Apps catalog (`protocol: "domios.app/1"`). Bare workspace-scoped apps are not supported; every app requires an explicit `--icon` and `--description`.

Building an app: `domios docs APP-AUTHORING` (quick path first). Finding one: `domios app search <words>`.

## When to use an App vs chat blocks

- **`<ds-html>`** — small self-contained chat widgets (200 KiB max, no network, inline inside a single turn). See `domios docs HTML`.
- **`<ds-model3d>` / `<ds-canvas>`** — quick `.glb` previews or side-by-side asset/note boards. See `domios docs CHAT-BLOCKS`.
- **Domios App (`domios app`)** — full interactive tools: Three.js / WebGL 3D games and editors, video/audio players or editors (HTTP `Range` streaming), multi-file ESM bundles, local Vite/React dev servers, and live dashboards with bidirectional agent control.

## CLI workflow

```bash
domios app search drawing board
domios app list
domios app list --all --json
domios app list --scope team --team <TEAM_ID> --json
domios app list --scope general
domios app open browser --url https://example.com
domios app open --title "3D Viewer" --icon box --description "Interactive glTF inspector"
domios app open --title "Standup Board" --icon users --description "Live team standup tracker" --scope team --open-handle checkin --open-handle todo_done
domios app open --title "Editor" --icon code --description "Project file editor" --dir ./app --entry index.html --save --slug editor
domios app open --title "PC Monitor" --icon monitor --description "Live host telemetry" --dir ./pc-monitor --backend-cmd node --backend-arg server.mjs --backend-mount /api --backend-health /api/health
domios app open --title "Py Tool" --icon cpu --description "Backend-rendered Python app" --backend-cmd python3 --backend-arg server.py
domios app open --title "Vite Dev" --icon monitor --description "Local Vite dev preview" --url http://127.0.0.1:5173
domios app open --title "Vite Watched" --icon monitor --description "Local dev server with live watch" --url http://127.0.0.1:5173 --watch-path ./src
domios app handles <APP_ID> --open-handle checkin --open-handle todo_done
domios app handles <APP_ID> --clear
domios app reload <APP_ID>
domios app dock <APP_ID> --zone top
domios app dock <APP_ID> --zone right
domios app dock <APP_ID> --zone bottom
domios app dock <APP_ID> --zone bottom-right
domios app undock <APP_ID> --to floating
domios app undock <APP_ID> --to tab
domios app focus <APP_ID>
domios app run <SLUG> <ARGS...>
domios app run <SLUG> --instance <APP_ID> -- <ARGS...>
domios app logs <APP_ID> --tail 100
domios app post <APP_ID> '{"cmd":"load","asset":"hero.glb"}'
domios app post <APP_ID> --handle checkin '{"status":"ready"}'
domios app state <APP_ID> --json
domios app inspect <APP_ID>
domios app inspect <APP_ID> --within slot-S03 --depth 4 --max-lines 80 --json
domios app save <APP_ID> --slug scene-viewer --title "Scene Viewer" --description "Reusable inspector" --icon box --open-handle checkin --opens scene --when "inspect 3D model" --cli scene-cli --cli-entry cli/scene.mjs --cli-help "scene-cli --help" --skill scene-viewer
domios app install <SLUG>
domios app install <SLUG> --yes
domios app install scene-viewer --scope team --team <TEAM_ID>
domios app launch scene-viewer --scope team --team <TEAM_ID>
domios app open-link scene-viewer --object hero-scene --payload '{"focus":"camera"}'
domios app docs canvas
domios app embeds canvas
domios app fork canvas
domios app source canvas
domios app source canvas --dir <PAYLOAD_DIR>
domios app source canvas --released
domios app export scene-viewer --out ./scene-viewer.domapp
domios app import ./scene-viewer.domapp --scope team
domios app import ./scene-viewer.domapp --slug custom-viewer --scope team --launch --yes
domios app root show
domios app root set <PATH>
domios app root set --default
domios app close <APP_ID>
```

Quick zero-boilerplate flow when building a fresh app:
1. Run `domios app open --title "My Tool" --icon wrench --description "Interactive helper"` without `--dir` (agents default to `--scope tab` on themselves; pass `--scope team` for a shared team app or `--scope general` from a General tab). Domios allocates a managed ephemeral directory under `<data_dir>/runtime/apps/<app_id>/` and returns its path in `dir` alongside `app_id` and `serve_url`.
2. Write `index.html` and any assets (`.js`, `.mjs`, `.css`, `.glb`, `.mp4`, `.wasm`, etc.) into that `dir`.
3. Running `--dir` apps (including `--dir` + `--backend-cmd`) watch their served directory recursively (ignoring `.git`, `node_modules`, and dot-directories) and refresh seamlessly on file save without restarting a managed backend. `--url` apps keep their dev server/HMR untouched by default, or accept `--watch-path <DIR>` (persisted on save) to watch a local directory for live refresh. Call `domios app reload <APP_ID>` to force a reload on any source and restart a managed backend; the returned `revision` confirms the update landed (static responses send `Cache-Control: no-store`).
4. Exchange structured state/messages with `domios app post` and `domios app state`.
5. Keep it permanently in the global Apps catalog with `domios app save <APP_ID> --slug <SLUG>`, install it into another Team/General/Tab scope with `domios app install <SLUG> --scope <tab|team|general>`, or close it with `domios app close <APP_ID>`.

## Scopes, required metadata & global catalog

- **Required metadata:** `domios app open` always requires `--icon <ICON>` (`^[a-z0-9][a-z0-9_-]{0,31}$`, e.g. `box`, `gamepad`, `film`, `music`, `sparkles`, `layout`, `monitor`, `git`, `globe`, `terminal`, `code`, `chart`, `sliders`, `layers`, `cpu`, `database`, `palette`, `wrench`, `bot`, `users`, `shield`, `rocket`, `compass`, `radio`, `video`, `headphones`, `folder`, `zap`) and `--description <TEXT>` (1..=240 chars). Blank or missing values are refused with `400`.
- **Scopes (`--scope tab|team|general`):**
  - **`tab` (default for agents):** Tethered to one tab; controlled by that tab and the Owner UI.
  - **`team`:** Shared with a Team (`--team <TEAM_ID>`, defaulting to the calling tab's team). **Any member tab of that team** and the Owner UI can `post`, `state`, `reload`, `save`, and `launch`.
  - **`general`:** Shared with General. **Any General tab** and the Owner UI can control it.
  - Bare workspace-scoped apps without a tab, team, or general scope are refused (`400`).
- **Ephemeral (`saved: false`):** Created on demand for immediate work. Closing an unsaved app deletes **only** its managed directory under `<apps_root>/runtime/apps/<app_id>/` (default `<data_dir>/runtime/apps/<app_id>/`); user or workspace directories passed via `--dir` are never deleted.
- **Instance lifetime:** A Tab instance ends with its bound tab. A Team instance survives the creating tab and ends with its Team. General instances survive tab and Team closure. The Owner UI and current holder can stop a tab-created instance. Rebinding transfers Stop authority to the new controller or clears the binding. General can stop General instances and orphans. A live manager of the owning Team can stop its orphans. In **Store › Apps**, use **Delete** on a local saved app to stop its instances and remove its saved files and data.
- **Global saved catalog (`saved: true`):** Persisted to `<apps_root>/apps/<slug>/` (default `<data_dir>/apps/<slug>/`) with a `domios-app.json` manifest (`protocol_version: 1`, bounded copy up to 50 MiB and 500 files; slug matches `[a-z0-9][a-z0-9-]{0,63}`, excluding Windows reserved names). Any Team, General, or Tab can install an existing saved app into its own scope with `domios app install <SLUG> --scope <tab|team|general>` and open it with `domios app open <SLUG>` or `domios app launch <SLUG> --scope <tab|team|general>`. Both reuse the running instance in that scope, creating one only when none is running. Owner-origin opens (Store, sidebar, owner shell) focus the app; agent-tab opens mount or reveal it in its dock zone/sidebar without moving the user's active tab, selection, or keyboard focus (`domios app focus <APP_ID>` is only for when the user asks).
- **Discovery metadata, `domios app run`, & capabilities registry:** Saved apps may declare optional agent-discovery fields on `domios app open` or `domios app save`: repeatable `--when <PHRASE>` triggers (up to 16 phrases, 1..=120 chars each), repeatable `--opens <KIND>` object kinds the app can open via deep link (up to 16 identifiers, e.g. `audio-project`, `board`), `--cli <CMD>` with optional `--cli-entry <PATH>` (a relative script path strictly confined inside the app payload directory; no `..`, symlinks or Windows junctions escaping the dir, or absolute paths), optional `--cli-runtime <RUNTIME>` (`node`, `python`, `python3`, `bun`, `bash`, `sh`, `pwsh`; inferred from `.mjs`/`.js`/`.cjs`, `.py`, `.sh`, `.ps1` if omitted), and optional `--cli-help <CMD>` (`{ "command", "entry?", "runtime?", "help?" }`), `--skill <SLUG>`, and manifest `"embeds": [...]` views (up to 16 interactive or live-status chat embed views, inspectable via `domios app embeds <slug>`). Omitting them on hot-upgrade or re-save preserves existing values, and Team distill/export/import carries them in ATP `x-domios.apps[]`.
- **Running an app's own CLI (`domios app run <SLUG> [--instance <APP_ID>] [--] <ARGS...>`):** For any saved/installed app declaring `cli.entry`, `domios app run` resolves the payload dir, selects the caller's authorized running instance (nearest scope: caller's Tab → Team → General, or explicit `--instance` consumed right after `<SLUG>` — pass `--` before app args if the app itself takes `--instance`; refuses and lists candidates on ambiguity, refuses with `backend_not_running` if a declared managed backend is not running, and names `domios app launch <slug>` when none is running). The child inherits the caller's environment and runs with the caller's authority in the caller's cwd, with Domios injecting: `DOMIOS_APP_URL` (the app's process-facing base URL `.../apps/<app_id>/` from `serve_url`, matching the value given to managed backends; unset for external `--url` apps), `DOMIOS_APP_BACKEND_URL` (direct loopback base URL `http://127.0.0.1:<port>` of the running managed backend; unset when the app has no managed backend), `DOMIOS_APP_PORT` (running managed backend port; unset without a managed backend), `DOMIOS_APP_ID`, `DOMIOS_APP_SLUG`, `DOMIOS_APP_DIR`, `DOMIOS_APP_DATA_DIR` (per-slug data dir shared across running instances of that slug), and `DOMIOS_CALLER_TAB_ID` / `DOMIOS_CALLER_AGENT` (attribution labels for the calling tab, not security credentials). Stdin/stdout/stderr and the child exit code pass through unchanged; pre-child failures print with a `domios app run:` prefix and exit `2` for invalid CLI arguments, `127` when the resolved runtime executable is not found, or `125` for other daemon/transport/spawn failures. Bundled core apps that ship installed binaries (`aus`, `vs`) keep invoking their binaries directly; apps without `cli.entry` refuse clearly. `domios capabilities` and `domios app docs <SLUG>` display the runnable form (`domios app run <slug> --help`). `domios capabilities --mesh PEER` discovers General-scope apps on a Full-access peer; it does not grant remote app control. `domios capabilities` (and `--json`) projects one compact line per visible saved app — General catalog, caller's Team, and caller's Tab — showing `editable`, `core (fork to modify: domios app fork <slug>)`, or `bundled (fork to modify: domios app fork <slug>)`, `forked_from`, description, `when`, `opens`, `embeds`, installed scopes, running instance IDs, `cli`, `skill`, and `domios app launch <slug> --scope team|general|tab`.
- **App deep links (`window.domios.openApp` and `domios app open-link`):** One Workspace App can open another installed app in the same scope on a specific object via `await window.domios.openApp(slug, { object, handle?, payload? })` right after an owner gesture (same host-verified activation gate as `revealPath`). Target apps must be installed and visible in the caller app's scope; missing or out-of-scope targets refuse with `{ ok: false, error: "app_not_available", installHint }` (never auto-installed or opened across scopes). Domios reuses an existing running instance of `slug` in the same scope or launches one, restores its last-shown dock/floating placement (or opens it as a tab), and delivers `{ object, payload? }` over the `onHandle` / `domios app post` channel on the reserved `open` handle (or explicit `handle`). In a remote Owner Mesh view, `openApp` opens the target inside the same remote peer view when installed on that peer. Agents invoke the same path without a gesture via `domios app open-link <SLUG> --object <ID> [--payload JSON] [--handle NAME]` under the same scope authority as `domios app launch`, without moving the user's focus.
- **Core preinstalled apps (`audience`, read-only & fork):** Domios ships embedded Core Apps (such as `canvas` — see `domios docs CANVAS`) directly in the General catalog on every installation. Each Core App manifest declares `audience` (`"managers"` by default, or `"all"`): manager launch prompts (General, Orchestrator, Planner, Cartographer, Curator, custom managers, and roleless agents) include bounded one-line `Core apps:` pointers with `launch`, `cli`, and `help`, while Worker prompts stay clutter-free unless a core app declares `audience: "all"`. Core apps are read-only and refuse deletion, uninstallation, or in-place overwrite (`403 app_is_core`); the owner may fork one into a local copy that shadows it (see below).
- **DEV source override:** The local owner or local General agent may select a checkout payload with `domios app source <slug> --dir <directory>` on DEV, inspect it with `domios app source <slug>`, and return with `domios app source <slug> --released`. The override preserves the app's identity, scopes and data and watches the selected directory; `domios app reload <APP_ID>` explicitly restarts a managed backend. The released core or plugin payload remains read-only. Missing or invalid directories are refused before changing the source.
- **Plugin app metadata & official channel discovery:** Plugin `apps[]` entries on host 1.24.0 or later may declare `when`, `cli`, `skill`, `embeds`, `audience` and a positive `revision` alongside the existing app fields. They appear in app capabilities, docs and embeds. Backends receive `DOMIOS_APP_DATA_DIR`; a CLI shipped inside the app is run from its payload directory, not automatically added to PATH. An official channel app with a newer semantic version than the same-slug core app can update it; the owner fork wins and the core copy remains the fallback. Official channel apps (`codeterm-plugins`) that are not yet installed appear in `domios app search <words>`, `domios capabilities` (one compact line honoring `audience` so Workers stay uncluttered), and **Store › Apps**, marked not installed with their install action. Discovery reads only the local channel cache without fetching on hot paths and reports offline, stale, or missing cache calmly. Install an official app in one step with `domios app install <SLUG>` or by clicking **Install** in **Store › Apps** — installing the providing plugin and leaving the app immediately launchable. Local unconfined agent tabs can install plugins and apps from any source (official channels, user-added channels, `--from-dir`, and `.domapp`/`.dompl` packages with `--yes`/`--accept`) — including those declaring a managed backend or sensitive permissions — and record the agent tab as the actor in the consent ledger. Owner installs of official apps that run a managed backend still prompt for explicit owner consent (`domios app install <SLUG> --yes` from an owner shell, or reviewing and approving the backend command in **Store › Apps**). Confined/sandboxed or restricted neighbor tabs, mesh peers below Full access, reserved system plugin IDs from non-official sources, and `codeterm-core` shadowing remain refused.
- **Bundled `SKILL.md` & `domios app docs <SLUG>`:** Every installed app bundle (core, bundled, imported, or forked) should carry `SKILL.md` at its root following the 8-section shape: (1) what the app is for (2–3 lines), (2) when to use it (mirroring manifest `when`), (3) quick start (launch + first 3 commands), (4) CLI reference (verbs with one example each or `<cli> --help`), (5) end-to-end core workflow with copy-paste commands, (6) data model essentials (IDs, revisions, conflicts), (7) owner surface (what the owner does and how edits/comments reach agents), and (8) limits and troubleshooting (one-sentence errors and recovery). Agents read it without opening the app via `domios app docs <SLUG>` (`GET /api/apps/saved/{slug}/docs`).
- **Delete a local app (only when the user asks):** `domios app delete <SLUG> --confirm` stops its running instances and permanently removes the saved app and its data. Only the owner or General may delete. Core, plugin-bundled, Team-bundled and built-in apps are refused with a typed `403`; bundled apps are never deleted.
- **Bundled apps are read-only; the owner may fork them:** Agents cannot overwrite or hot-upgrade a Team-bundled, plugin-bundled, or core slug in place (`403`). Only the owner forks a core or plugin-bundled app: the Store card's **Fork**, or `domios app fork <SLUG> [--launch]` from the owner. From an agent, `domios app fork <SLUG>` is refused (`403 consent_required`) and asks the owner with a Fork/Deny question bound to that slug and agent; tapping Fork creates the fork. Never fork unless the user asked for it. The fork copies stripped source files into `<apps_root>/apps/<SLUG>/`, keeps the same slug and **shadows** the bundled app everywhere (list, launch, open, deep links, embeds, docs, capabilities and scope visibility), records `forked_from: { slug, revision, version }`, and keeps the slug's app data. When the bundled app ships a newer revision or content, the fork shows `upstream_updated` ("Upstream updated" in the Store); merging those changes into the fork is done by the owner's agents when the owner asks. Editing files in the fork live-reloads it. The owner's **Unfork** (`domios app unfork <SLUG>` from the owner) deletes the fork, keeps the data, and falls back to the bundled app. Team-bundled apps cannot be forked.
- **In-place hot-upgrade & live reload:** Rebuilding or editing an existing saved app and running `domios app open --dir <DIR> --save --slug <EXISTING_SLUG> ...` (or overwriting it with `domios app save <APP_ID> --slug <EXISTING_SLUG>`) automatically upgrades the saved bundle on disk in-place, avoids creating duplicate instances in the target scope, cleanly restarts managed backends, bumps `revision`, and live-reloads **all** running instances of `<EXISTING_SLUG>` across every scope and window mode (tab, docked, floating, and detached OS windows).
- **Slug ownership:** Saved slugs are protected by scope and team ownership. Agent `save` and `open --save --slug` refuse overwriting an existing saved app owned by another tab, team, or scope (`403`), and only accept `--bundled-by-team` matching the caller's own team (Owner UI retains full control).
- **Bundled-team & plugin-bundled protection:** Apps shipped bundled with a team (`--bundled-by-team <TEAM>` or installed from an ATP `.team` package's `x-domios.apps` vendor extension) cannot be deleted (`403 app_bundled_with_team`) or uninstalled from their bundled team, though other teams can still install and uninstall them freely. When a Team is distilled/exported to `.team`, folder, or UTF-8 `.team.yaml`, saved directory-backed Team apps pack automatically under `apps/<slug>/...` (standard `files:`) with metadata in `x-domios.apps`:
  - Heavy dependency/build/VCS folders (`node_modules`, `.venv`, `venv`, `__pycache__`, `target`, `.git`, build caches, `.DS_Store`, `Thumbs.db`, `*.pyc`, `*.pyo`) and runtime state or secret files (`.env`, `.env.*`, `*.db`, `*.sqlite`, `*.sqlite3`, `*.sqlite-wal`, `*.sqlite-shm`, `*.log`, `*.pem`, `*.key`, `*.p12`, `*.pfx`) are stripped automatically; raw `backend.env` secret values are omitted (safe keys like `NODE_ENV` stay; sensitive keys become `secrets:` asks).
  - App source files under `apps/**` are scanned for leaked credentials without rewriting JS/JSON bytes (so lockfiles and CDN URLs stay exact) and bake fails naming offending files if a real secret is found.
  - When `node_modules` is stripped from a managed-backend Node app, Domios infers `npm ci --omit=dev --ignore-scripts` (or `npm install --omit=dev --ignore-scripts` without a lockfile) so postinstall hooks never run silently; when `.venv`/`venv` is stripped alongside `requirements.txt`, Domios infers cross-platform `.venv` creation and `pip install -r requirements.txt` inside `.venv`. Binary assets require `--format team` or `--format folder`; plugin-bundled and `--url` apps are excluded.
  - At Team Start, preview collapses all `apps/<dir>/*` files into one `app:<slug>` row showing exact `setup` and/or `backend` commands and requires owner consent (`new_grants`) before running any host command. Each opted-in app stages its files, runs any `setup` inside staging (with `CODETERM_*` env vars stripped, bounded pipe draining, and full process-tree termination on timeout) before swapping into the catalog so a failed `setup` never harms a previous working install, and disambiguates its slug to `<slug>-<team_short>` if `<slug>` is already owned by another user or Team. Closing the Team cleans up unshared Team-bundled apps.
  - Apps bundled by an installed plugin (`plugin.json` `"apps": [...]`) register automatically in the catalog with default `general` scope (`GENERAL > APPS`), can be launched by slug into `general`, `team`, or `tab` scope, cannot be deleted separately (`403 app_bundled_with_plugin`), and fall back to the core copy when a same-slug core app is available; otherwise they close when their plugin is uninstalled.
  - Native surfaces declared by installed plugins (such as `browser` in `plugins/browser/plugin.json` `capabilities.surfaces[]`) also project automatically into the catalog (`source.kind = "surface"`) and appear in `domios app list`, `domios capabilities`, `GENERAL > APPS`, and `Store > Apps`. Open or navigate one in a single step with `domios app open <SLUG> [--url <URL>]` (or `domios app launch <SLUG> [--url <URL>]`), inspect live state with `domios app state surface:<TAB_ID>`, and close it with `domios app close surface:<TAB_ID>`. Calling `domios app open <SLUG>` without custom-app creation flags launches any registered catalog app directly.
- **Loopback URLs (`--url`):** Only `http://127.0.0.1:<port>` or `http://localhost:<port>` are accepted. Domios's own API ports are strictly refused.

## Shareable `.domapp` and `.dompl` packages (`domios.package/1`)

Workspace Apps (`.domapp`) and Plugins (`.dompl`) share one portable ZIP container format (`format: "domios.package/1"`), one strict reader, and one Store consent sheet while keeping app and plugin runtimes separate:

- **Unified archive layout:** `manifest.json` (`format: "domios.package/1"`, `kind: "app" | "plugin"`, SHA-256 `content_hash`, `exported_by` Domios version, and kind-specific `meta`), payload files under `files/`, and an optional root `SKILL.md`. Both formats enforce the same size and file-count bounds and refuse zip-slip (`..`), absolute paths, symlinks, Windows reserved device names, unsupported formats, kind mismatches, and tampered `content_hash` archives.
- **Workspace App (`.domapp`) export/import:** Any saved, core, or bundled directory-backed app exports with the same strip and secret-scan rules as Team export (`node_modules`, `.venv`, `.git`, `.env*`, databases, keys, and logs stripped; sensitive `backend.env` keys become `secrets` asks; leaked credentials are refused on both export and import). Exporting a core, Team-bundled, or plugin-bundled app records `forked_from` provenance and imports as a normal editable saved app (`imported_from: { file_hash, exported_by }`). Without `--yes`, `domios app import` previews files, `SKILL.md` head, exact `setup`/`backend` commands, and secrets; packages with `setup` or `backend` commands require explicit confirmation (`new_grants`, `--yes` from a local unconfined agent tab or owner shell, or via the Store consent sheet) and record the actor in the consent ledger, while confined/restricted tabs and mesh peers below Full access are refused. Install stages files, runs `setup` inside staging with `CODETERM_*` stripped, disambiguates colliding slugs (`<slug>-2`, …), and swaps atomically into the catalog.
- **Plugin (`.dompl`) export/import:** `domios plugin export <ID> [--out FILE]` packs an installed plugin's clean source files (excluding host-local `.codeterm-install.json`, `config.yaml`, `grants.yaml`, and `state.json`). `domios plugin import <FILE> [--accept]` previews by default; full manifest, command-template, and real QuickJS runtime validation run in a staging directory before anything touches `<data_dir>/plugins/`. Reserved/system IDs and official-channel (`codeterm-core`, `codeterm-plugins`) IDs are refused so third-party packages cannot shadow official plugins. Every `.dompl` install requires explicit confirmation (`domios plugin import <FILE> --accept` from a local unconfined agent tab or owner shell, or via the Store consent sheet) and records the actor in the consent ledger; confined/restricted tabs and mesh peers below Full access are refused. Bundled apps declared in `plugin.json` (`apps`) register as read-only plugin-bundled apps removed when the plugin is uninstalled.
- **Unified Store consent sheet & Mesh:** In Store → Apps or Store → Plugins, click **Import app…** / **Import plugin…** (or drop a `.domapp` or `.dompl` file anywhere onto the Store) to inspect files, `SKILL.md`/README preview, sensitive permissions, bundled apps, `minCodeterm` compatibility, commands, and secrets in the shared consent sheet and install locally or onto a paired Full-access Owner Mesh peer over the owner relay (up to 25 MiB over Mesh).

## Managed App Backends

When an app needs local server logic (telemetry, SQLite, local scripts, SSE streams, or API aggregation), **never spawn a separate persistent utility shell for the app backend**. Declare `--backend-cmd` instead so Domios automatically spawns, allocates an ephemeral loopback port, reverse-proxies `/api/*`, captures logs, restarts on `domios app reload`, persists the backend config on `domios app save`, and cleanly terminates the entire process tree on close or daemon exit (Windows Job Object / Unix process group).

- **Static UI + API mode (`--dir` + `--backend-cmd`):** Domios serves static files from `--dir` (injecting `bridge.js` into HTML) and reverse-proxies requests under `--backend-mount` (default `/api`) to `127.0.0.1:<PORT>` — including `POST`/`PUT`/`DELETE` bodies and streaming SSE.
- **Backend-only mode (`--backend-cmd` without `--dir` or `--url`):** The managed backend serves both HTML and API routes; Domios proxies all routes and injects `bridge.js` into `text/html` responses automatically.
- **Mesh-safe relative URLs:** Always call **`fetch("./api/...")`** (or `new EventSource("./api/stream")`) from the app UI — never hardcode `http://127.0.0.1:<port>` or absolute `/api/...`. Relative `./api/...` paths work identically on the local machine (`/apps/<id>/api/...`) and over Mesh (`/mesh-apps/<peer>/<id>/api/...`).
- **Environment provided to the backend:** `PORT`, `DOMIOS_APP_PORT`, `DOMIOS_APP_HOST=127.0.0.1`, `DOMIOS_APP_ID`, `DOMIOS_APP_DIR`, `DOMIOS_APP_DATA_DIR` (created if missing; `<apps_root>/apps-data/<slug>` when saved, otherwise `<apps_root>/apps-data/<app_id>` — an allowed `revealPath` root that follows `apps.root` automatically), `DOMIOS_APP_SLUG` (when saved), and `DOMIOS_APP_URL` (the app's process-facing base URL `.../apps/<app_id>/`, the same tree as `serve_url`). Always bind strictly to `127.0.0.1`.
- **Inspecting logs:** Run `domios app logs <APP_ID> --tail 100` to view bounded captured stdout/stderr (200 lines / 64 KiB).

### Node.js backend example (`server.mjs`)

```js
import http from "node:http";

const port = Number(process.env.DOMIOS_APP_PORT || process.env.PORT);
const host = process.env.DOMIOS_APP_HOST || "127.0.0.1";

const server = http.createServer((req, res) => {
  if (req.url === "/api/health") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (req.url === "/api/ping") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ pong: true, appId: process.env.DOMIOS_APP_ID }));
  }
  res.writeHead(404);
  res.end("not found");
});

server.listen(port, host, () => console.log(`listening on ${host}:${port}`));
```

### Python backend example (`server.py`)

```python
import json, os
from http.server import BaseHTTPRequestHandler, HTTPServer

PORT = int(os.environ.get("DOMIOS_APP_PORT") or os.environ["PORT"])
HOST = os.environ.get("DOMIOS_APP_HOST", "127.0.0.1")

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path in ("/api/health", "/api/ping"):
            body = json.dumps({"ok": True, "path": self.path}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.end_headers()

HTTPServer((HOST, PORT), Handler).serve_forever()
```

In `index.html`, call `fetch("./api/ping").then(r => r.json())`.

## Isolation & control protocol

- **Isolated origin per app:** Every app is its own browser origin, distinct from Domios's host and from every other app, so app scripts cannot touch Domios DOM, `localStorage`, tokens, `/api/*`, or another app. Path traversal and symlink escapes outside the app root are rejected.
- **Two URLs per app:** `serve_url` (in `domios app list|open --json`) is for processes — app CLIs, agents, `curl`, Node `fetch` — and always names a loopback IP (`http://127.0.0.1:<port>/apps/<app_id>/...` on Windows). Use it, plus `./api/...`, to reach the app and its backend. `frame_url` names the same content on the app's own browser site (`http://<app-label>.localhost:<port>/...` on Windows) and is what Domios frames; most OS resolvers cannot resolve it, so never hand it to a CLI. On Linux and macOS both URLs are the app's own loopback address or port and coincide. Opening `serve_url` in a browser (an agent's Browser surface, a pasted link) redirects to the app's own site, so every app page lives on its own origin; tools and remote apps under `/mesh-apps/` are served on the loopback IP directly. Only this instance's Domios UI may frame an app (every app response carries `Content-Security-Policy: frame-ancestors`), and `bridge.js` talks only to that UI's origin, so another page that frames an app can neither drive nor read it; opening an app top-level is unaffected.
- **Cross-site writes refused:** A browser may load and read an app from anywhere (another page still cannot read the response unless the app grants CORS, which Domios strips from managed backends), but a browser write (`POST`, `PUT`, `PATCH`, `DELETE`) must come from the app's own page; a web page elsewhere gets `403`. Requests without browser `Sec-Fetch-Site`/`Origin` headers (CLIs, `curl`, Node `fetch`, agents) are never limited this way.
- **Local-only / Owner-Mesh control plane:** Every `/api/apps*` endpoint requires direct local authentication or a paired full-access Owner Mesh session. Remote agents, Neighbors, and unauthenticated callers are refused with `403`.
- **1:N ownership & focus discipline:** One agent tab can own and control multiple different apps simultaneously. A saved app has one running instance per scope; opening it again reuses that instance. Agent-initiated `open`, `launch`, and `open-link` calls never steal the user's active tab, selection, or keyboard focus — use `domios app focus <APP_ID>` only when the user asks to focus the app.
- **Owner-only actions:** Binding/rebinding scope or controller and deleting standalone saved apps are restricted to the Owner UI (agents receive `403`).
- **Dock zones & agent placement (`domios app dock|undock|focus`):** Running apps can dock into four real layout zones — `top` (above both sidebar and main, max 3 horizontal), `right` (max 3 vertical), `bottom` (under main, max 3 horizontal), and `bottom-right` (corner cell, alias `corner`, max 2 vertical) — where the Owner hides an app from its header, brings it back by clicking it in the sidebar Apps list, and moves it from the header ⋯ menu. An agent may dock, undock (`--to tab|floating`), or explicitly focus (when the user asks) only apps it controls, resolved server-side from its authenticated tab identity; foreign apps are refused with `403 app_controlled_by_another_tab`, Workers receive no extra access, and the Owner UI is unrestricted. Every placement command awaits a protocol acknowledgement from the connected UI placement host and returns the confirmed placement (`applied: true`, `zone`/`target`/`mode`) or a named failure (`not_found` for unknown or non-running apps, `zone_full`/`zone_unavailable`, `placement_owner_unavailable` when no UI host is connected, or `placement_timeout`). Moves keep the app iframe mounted and preserve the active tab/chat selection and scroll; docking onto a zone the owner collapsed opens it and records the reopen in the placement event without overwriting saved zone dimensions.
- **Split panes (Owner):** Dragging an app or tab over the main area previews a left, right, top or bottom half and splits that pane (up to 4 panes, resizable, saved per workspace); a centre drop replaces the pane. Shift-drag floats instead (an already floating window splits only with Shift). The ⋯ menu offers Split right and Split down. There is no agent command for splits.
- **Open handles (same-workspace collaboration):** Declare named open handles (`--open-handle checkin`, or wildcard `--open-handle '*'`; up to 32 handles matching `^[a-z0-9][a-z0-9_.-]{0,63}$`) on `open`, `save`, or live via `domios app handles`. Other local agent tabs in the **same workspace** can post to those handles via `domios app post <APP_ID> --handle <NAME> <JSON>` without owning the app, while lifecycle operations (`close`, `save`, `reload`, `handles`, and non-open-handle `post`) remain restricted to authorized scope controllers/Owner and foreign-workspace tabs always get `403`. Domios stamps verified `senderTabId` and `senderTabTitle` from the authenticated caller onto every delivered message.

## `window.domios` JS bridge (`domios.app/1`)

For static `--dir` apps, Domios injects `<script src="/__domios/bridge.js"></script>` into HTML entrypoints automatically, exposing `window.domios` and applying Domios `--ct-*` CSS theme tokens to `:root`.

All `postMessage` frames carry `protocol: "domios.app/1"`:
- **Host to App:** `theme` (`theme`: `"light" | "dark"`, `vars` containing all active `--ct-*` CSS tokens — synced onto `:root`, `data-ct-theme`, and `colorScheme` with a `domios-theme-change` CustomEvent and `window.domiosApp.getTheme()`), `domios:init` (`appId`, `title`, `controllerTabId`, `openHandles`, `isRemoteMesh`, `theme`), `domios:theme` (`theme`), `domios:message` (`handle`, `sender_tab_id`, `sender_tab_title`, `payload` from `domios app post` and deep links), `domios:inspect` (`requestId`, `within?`, `depth?`, `maxLines?`), `domios:reveal-result` (`id`, `ok`, `error?`, `message?`), `domios:open-app-result` (`id`, `ok`, `appId?`, `slug?`, `reused?`, `handle?`, `error?`, `message?`, `installHint?`), `domios:drag` (`phase`: `"enter" | "over" | "leave"`, frame-relative `x`/`y`, `count`, `kinds` extensions only — no paths), `domios:files` (`ok`, `source`: `"host-inbox" | "html5"`, `dropId?`, frame-relative release `x`/`y` in CSS pixels, `files`, `error?`, `message?`, `totalBytes?`, `maxBytes?`), `domios:files-progress` (`dropId`, `phase`, `fileIndex`, `fileCount`, `fileName`, `bytesCopied`, `totalBytes`, `fileBytesCopied`, `fileTotalBytes`).
- **App to Host** (host verifies `event.source === iframe.contentWindow`): `domios:ready`, `domios:state` (`state`), `domios:action` (`action`, `payload`), `domios:send` (`text`), `domios:reveal` (`id`, `path`), `domios:open-app` (`id`, `slug`, `object`, `handle?`, `payload?`), `domios:inspect-result` (`requestId`, `ok`, `snapshot?`, `error?`), `domios:ask-shortcut`.
- **Reserved host Ask shortcut (`Ctrl+Shift+A` / `Cmd+Shift+A` on macOS):** Domios reserves `Ctrl+Shift+A` (`Cmd+Shift+A` on macOS, matched by `e.code === "KeyA"`) to toggle **Ask about an area** on the focused app frame from either host chrome or inside the app iframe (`bridge.js` calls `preventDefault()` and forwards `domios:ask-shortcut`). Apps must not bind `Ctrl/Cmd+Shift+A`.

| API | Purpose |
| --- | --- |
| `window.domios.theme` | Current `{ mode, vars }` theme snapshot (`--ct-*` CSS tokens are synced on `:root`) |
| `window.domios.openHandles` | Active array of declared open handles for this app |
| `window.domios.isRemoteMesh` | `true` when viewing this app over a remote Owner Mesh relay (`revealPath` returns `reveal_local_only`; show "Copy path" instead) |
| `window.domios.onTheme(fn)` | Subscribe to live theme changes (`fn(theme)`) |
| `window.domios.onMessage(fn)` | Receive all pushed messages: `fn(payload, { handle, senderTabId, senderTabTitle })` |
| `window.domios.onHandle(name, fn)` | Subscribe to a specific handle (or `"*"` for all handle events); returns unsubscribe function |
| `window.domios.setState(obj)` | Publish bounded JSON snapshot readable via `domios app state <APP_ID>` |
| `window.domios.sendToAgent(text)` | Send a message to the bound controller agent tab (no-op when `OwnerOnly`) |
| `window.domios.keepAliveWhenHidden(active)` | A hidden app is not rendered: no animation frames, timers throttled to about once a second (WebAudio, network and SSE keep running). Hold this lease (`true`) only while work must keep full timer rate when hidden, such as an export or a timer-driven audio scheduler, and release it (`false`) when done; the app is then only made invisible. A reload drops the lease |
| `window.domios.action(name, payload)` | Forward a structured `{ action, payload }` event to the bound controller agent tab |
| `window.domios.revealPath(path)` | Reveal one of the app's own files in the OS file manager (Explorer `/select`, Finder `open -R`, Linux `FileManager1.ShowItems` with `xdg-open` parent fallback). Requires a fresh owner gesture verified host-side, resolves strictly inside the app's own roots (app dir/workspace, app data dir, or granted library roots) after canonicalization and symlink resolution, never executes/opens the file, and returns `{ ok: false, error: "reveal_local_only" }` over remote Mesh (show "Copy path" instead). No CLI equivalent exists for agents. |
| `window.domios.openApp(slug, { object, handle?, payload? })` | Open or focus another installed Workspace App in the same scope on `object`, delivering `{ object, payload? }` to its `onHandle("open", ...)` (or explicit `handle`) handler. Requires a fresh owner gesture verified host-side, reuses an existing instance in the same scope when running, restores last-shown placement (or opens as a tab), works inside remote Owner Mesh views for apps installed on that peer, and returns `{ ok: false, error: "app_not_available", installHint }` when the target is not available in the caller's scope. |
| `window.domios.onDrag(fn)` | Subscribe to OS file drag hover events over the app frame with frame-relative CSS coordinates `fn({ phase, x, y, count, kinds })` (`kinds` carries lowercase extensions only, never OS paths). Returns unsubscribe function. |
| `window.domios.onFiles(fn)` | Subscribe to OS files dropped onto the app frame. Both sources include the release point as frame-relative CSS pixels `x` and `y`, using the same coordinates as `onDrag`. On desktop (`source: "host-inbox"`), the host copies files (never moves or links) into the app's `.domios-inbox/` root with unique names, refuses folders (`directory_not_allowed`) and over-cap drops (`drop_size_cap_exceeded`, configurable via `DOMIOS_APP_DROP_MAX_BYTES`, default 2 GiB), and delivers `{ ok, source, dropId, x, y, files: [{ path, name, size, mime }] }`. On the web client (browser over Tailnet), ordinary HTML5 drop delivers `{ ok: true, source: "html5", x, y, files: [{ file, name, size, mime }] }` with browser `File` objects and no host copy. Returns unsubscribe function. |
| `window.domios.onFilesProgress(fn)` | Subscribe to streaming copy progress while desktop host copies dropped files into the app inbox: `fn({ dropId, phase, fileIndex, fileCount, fileName, bytesCopied, totalBytes, fileBytesCopied, fileTotalBytes })`. Returns unsubscribe function. |
| `window.domios.isEmbed` / `window.domios.embed` | `true` and `{ mode: "embed", embedId, view, params, readOnly, sourceTabId, live, throttleMs, height }` when rendered inside a `<ds-app>` chat block (`false`/`null` in full app windows). |
| `window.domios.appBasePath` / `window.domios.apiUrl(rel)` | Mesh-safe app base path (`"/apps/<id>/"` or `"/mesh-apps/<peer>/<id>/"`) and helper building API URLs from any embed sub-route (`/embed/*`). |
| `window.domios.embedState(snapshot)` | Publish a bounded live-status snapshot (`{ status?, progress?, summary?, thumbnailUrl? }`) throttled by the host to max 1–2 Hz while visible and frozen onto the placeholder when scrolled offscreen. |
| `window.domios.resize(heightPx)` | Optional one-time initial height fit for a `<ds-app>` embed, clamped to declared `[min, max]` (`80..=640` px) while scroll-idle and locked across unload/reload. |
| `window.domios.ready()` | Signal readiness and request a fresh `domios:init` + theme payload |

### Starter template

```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Workspace App</title>
  <style>
    body { margin: 0; padding: 16px; background: var(--ct-bg, #0d1117); color: var(--ct-fg, #e6edf3); font-family: var(--ct-font-ui, system-ui, sans-serif); }
    .card { padding: 16px; border: 1px solid var(--ct-border, #334155); border-radius: 10px; background: var(--ct-titlebar-bg, #111827); }
    button { background: var(--ct-accent, #3b82f6); color: #fff; border: 0; border-radius: 6px; padding: 8px 14px; cursor: pointer; }
    .muted { color: var(--ct-muted-fg, #94a3b8); font-size: 13px; }
  </style>
</head>
<body>
  <div class="card">
    <h2 id="status">Ready</h2>
    <p class="muted" id="mode"></p>
    <button id="ping">Send Action</button>
  </div>
  <script>
    const d = window.domios;
    const renderTheme = (t) => { document.getElementById("mode").textContent = `Theme: ${t?.mode ?? "dark"}`; };
    d.onTheme(renderTheme);
    d.onMessage((payload) => { document.getElementById("status").textContent = JSON.stringify(payload); d.setState({ last: payload }); });
    d.onHandle("checkin", (payload, meta) => { document.getElementById("status").textContent = `${meta.senderTabTitle ?? "Owner"}: ${JSON.stringify(payload)}`; });
    document.getElementById("ping").onclick = () => d.action("ping", { at: Date.now() });
    d.ready();
  </script>
</body>
</html>
```

## Inspecting an app

Agents can inspect any running Workspace App's live UI as a bounded accessibility tree — roles, accessible names, values, states, heading levels, `data-agent-id` markers, and rough frame-relative positions — without app-specific glue or crossing the app's origin isolation.

### Mechanism & frame selection

- **Live frame registration:** Mounted local desktop and web Workspace App bridges register their frame with the daemon on mount, report focus and last-active transitions (`POST /api/apps/{app}/inspect-frame`), and unregister on unmount.
- **Single-target in-frame snapshot via bridge:** When an agent or owner calls `GET /api/apps/{app}/inspect`, the daemon selects the single target frame up front and emits a targeted `workspace-app-inspect-request` event for that frame. That host relays `{ protocol: "domios.app/1", type: "domios:inspect", requestId, within, depth, maxLines }` to its iframe over `postMessage`. The injected `/__domios/bridge.js` builds the bounded snapshot inside the app frame from DOM + ARIA and replies with `domios:inspect-result`; the host verifies `event.source === iframe.contentWindow` and submits the snapshot to `POST /api/apps/{app}/inspect-result`. The host never reads cross-origin DOM directly.
- **Hidden and presentational filtering:** Elements hidden via `hidden`, `aria-hidden="true"`, `inert`, `<input type="hidden">`, CSS `display: none`, or `visibility: hidden|collapse`, as well as non-rendered tags (`<script>`, `<style>`, `<template>`, `<noscript>`), are skipped. Elements with `role="presentation"` or `role="none"` are omitted while their visible semantic descendants are still traversed. Unnamed, stateless generic wrappers without `data-agent-id` are flattened.
- **Per-node fields:** Each node carries `role`, `name` (WAI-ARIA accessible name order: `aria-labelledby`, `aria-label`, `<label>`, `alt`, `placeholder`/`title`, visible text), optional `value`, optional active `states` (`checked`, `mixed`, `selected`, `expanded`, `collapsed`, `disabled`, `focused`, `pressed`, `readonly`, `required`, `invalid`, `current`), optional `level` (`h1`–`h6` or `aria-level`), optional `agent_id` (from `data-agent-id`), `bounds` in frame-relative percent (`{ x, y, w, h }`, `0..100`), optional `children`, and optional `folded` (`{ count, expand }`) when truncated by depth or line budget.
- **Hidden apps:** A hidden app is not laid out, so its snapshot reports positions as `0x0`; reveal it to read geometry.
- **Live frames only:** Snapshots are never cached from closed views. When no live frame is registered, the daemon immediately returns `200 OK` with `{ "live": false, "reason": "no_live_frame" }`. If the selected frame does not answer before the bounded failure timeout (2 s), the daemon drops the stale registration and returns `{ "live": false, "reason": "timeout" }`.
- **Multi-client selection:** When several local clients display the same app simultaneously, the daemon selects the **focused desktop frame** first, otherwise the **most recently active live frame** (`last_active_at`, desktop preferred on tie). Remote Mesh clients are out of scope for live frame inspection.

### CLI & REST

```bash
domios app inspect <app> [--within <data-agent-id|role:name>] [--depth N] [--max-lines N] [--json]
```

- **`<app>`:** Running `app_id` (e.g. `app_1a2b3c4d`) or an unambiguous running app `slug` (e.g. `canvas`).
- **`--within <SELECTOR>`:** Scope output to a subtree by exact `data-agent-id` (optional leading `#`, e.g. `slot-S03` or `#slot-S03`) or `role:name` (case-insensitive name match, e.g. `region:Timeline`).
- **`--depth <N>`:** Maximum expanded tree depth (default `6`, clamped `1..=20`). Deeper subtrees fold with an omitted count and the exact expand command.
- **`--max-lines <N>`:** Maximum outline lines / node budget (default `120`, clamped `1..=500`).
- **`--json`:** Emit the structured JSON snapshot (`live`, `app_id`, `slug`, `title`, `viewport`, `client`, `within`, `matched`, `truncated`, `total_nodes`, `included_nodes`, `warnings`, `tree`, `outline`). When no live frame is open, the CLI exits `0` and prints the honest message (or `{"live":false,...}` with `--json`).
- **REST:** `GET /api/apps/{app}/inspect?within=...&depth=...&max_lines=...` returns the snapshot; `POST /api/apps/{app}/inspect-frame` and `POST /api/apps/{app}/inspect-result` are local-owner-only internal relay routes (256 KiB hard cap on results) used by Domios UI hosts.
- **Read-only:** Inspect exposes observation only — no click, focus, or type verbs. Agents act on the app through the app's own CLI (`domios app docs <slug>`).

Example text outline:

```text
# Video Studio (app_8f2c1a90) — desktop, focused, 1440x900
toolbar "Playback" [0%,0% 100%x6%]
  button "Play" [2%,1% 5%x4%]
  button "Export" [disabled] [91%,1% 7%x4%]
list "Timeline" #timeline [0%,65% 100%x35%]
  listitem "S03 · planned · 3.0s" #slot-S03 [selected] [18%,70% 16%x14%]
    ... (+5 nodes; run: domios app inspect app_8f2c1a90 --within slot-S03)

Warnings (1):
- unnamed button at [84%,1% 3%x4%]
```

### Authority, redaction & bounds

- **Same read authority as `domios app state`:** Authorized controllers (owning tab, same-team tab for `team` apps, General tab for `general` apps), Owner UI (local or paired Full-access Owner Mesh), and same-workspace local agent tabs may inspect. Foreign-workspace agent tabs, remote agents, Neighbors, and unauthenticated callers are refused with `403`.
- **Credential redaction:** Values of `<input type="password">` and any field whose `autocomplete` attribute contains a credential token (`current-password`, `new-password`, `one-time-code`, `cc-number`, `cc-csc`, `cc-exp`, `cc-exp-month`, `cc-exp-year`, `cc-name`, `cc-type`, `webauthn`) are always replaced with `"[redacted]"` inside the app frame before leaving the iframe.
- **Hard size caps:** In-frame traversal enforces hard ceilings on node count (`500`), depth (`20`), string length (`200` chars), warnings (`50`), and serialized payload (`128 KiB` in-frame; `256 KiB` server-side).
- **Unnamed-control warnings:** Every visible interactive control (`button`, `link`, `textbox`, `searchbox`, `checkbox`, `radio`, `combobox`, `switch`, `slider`, `spinbutton`, `tab`, `menuitem`, etc.) with an empty accessible name is reported in `warnings` with its role and frame-relative bounds so app authors can add proper labels.

## Chat embeds (`embeds[]` in `domios-app.json`)

Any Workspace App may declare up to 16 named embed views in `domios-app.json` so agents can render interactive slices or live status cards directly inside chat with `<ds-app app="<slug>" view="<id>" params='{...}' />` (the CHAT-BLOCKS guide):

```json
{
  "embeds": [
    {
      "id": "board",
      "title": "Board preview",
      "description": "Live slice of a board.",
      "route": "/embed/board",
      "params": { "type": "object", "required": ["boardId"], "properties": { "boardId": { "type": "string" } }, "additionalProperties": false },
      "height": { "min": 180, "max": 480, "default": 320 },
      "live": false,
      "throttle_ms": 500,
      "open_object": "boardId"
    }
  ]
}
```

- **Discovery:** `domios app embeds <slug>` (`GET /api/apps/saved/{slug}/embeds`) prints every declared view and its `params` JSON Schema; `domios capabilities` lists declared view IDs inline.
- **Isolation & routing:** Embeds load on the app's isolated loopback origin (or Owner Mesh `/mesh-apps/<peer>/<id>/...` proxy) inside `sandbox="allow-scripts allow-same-origin allow-forms"` (no modals, popups, or `autoplay`). Static `dir` and `core` SPAs automatically fall back to `entry` on extensionless embed routes with a relative `<base>` tag.
- **Live status & media rules:** Set `"live": true` for progress views and push bounded snapshots via `window.domios.embedState({ status, progress, summary, thumbnailUrl })` (host-throttled `500..=5000` ms, frozen offscreen with zero height shift). Video/clip embeds must render a static poster frame first and attach `<video>` only on an explicit play click.

## Apps folder (configurable root)

Saved apps (`apps/`), per-app persistent data (`apps-data/`, including `DOMIOS_APP_DATA_DIR`, `window.domios.revealPath`, and Canvas boards), and managed ephemeral runtime apps (`runtime/apps/`) resolve through one per-machine root (`apps.root` in `config.toml`; default `<data_dir>`).

- **Safe move:** Changing the folder in **Settings → General → Apps folder**, via `POST /api/apps/root`, `domios app root set <PATH>` (or `--default`), or `domios config set apps.root <PATH>` stops running managed app backends, copies all managed app directories, verifies file count, sizes, and SHA-256 hashes, switches `config.toml` and active app paths atomically, and restarts the backends on the new root. Both `DOMIOS_APP_DATA_DIR` and `revealPath` follow the new root automatically.
- **Old folder kept until owner deletes:** The previous apps folder stays intact on disk and appears in Settings as `Old folder kept at … · Delete` until the owner explicitly deletes it (`DELETE /api/apps/root/previous`, owner-only).
- **Typed refusals:** Targets inside or overlapping the current apps folder (`target_inside_source`), non-empty unrelated folders (`target_not_empty`), unwritable paths (`target_not_writable`), and invalid/relative paths (`invalid_path`) are refused before modifying anything.
- **Authority & Mesh:** `apps.root` is a per-machine host setting. Only the owner or the local General agent (and only when the owner explicitly asks) may change it; worker, team, and remote agents receive `403 apps_root_forbidden`.

```bash
domios app root show
domios app root set /path/to/domios-apps
domios app root set --default
```

<!-- revision: 45 -->
