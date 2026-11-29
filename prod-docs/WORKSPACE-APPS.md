# Workspace Apps

A Domios App is a full-viewport interactive web application scoped to a **Tab**, a **Team**, or **General**, served on an isolated loopback origin and stored in the shared global Apps catalog (`protocol: "domios.app/1"`). Bare workspace-scoped apps are not supported; every app requires an explicit `--icon` and `--description`.

## When to use an App vs chat blocks

- **`<ds-html>`** — small self-contained chat widgets (200 KiB max, no network, inline inside a single turn). See `domios docs HTML`.
- **`<ds-model3d>` / `<ds-canvas>`** — quick `.glb` previews or side-by-side asset/note boards. See `domios docs CHAT-BLOCKS`.
- **Domios App (`domios app`)** — full interactive tools: Three.js / WebGL 3D games and editors, video/audio players or editors (HTTP `Range` streaming), multi-file ESM bundles, local Vite/React dev servers, and live dashboards with bidirectional agent control.

## CLI workflow

```bash
domios app list
domios app list --all --json
domios app list --scope team --team <TEAM_ID> --json
domios app list --scope general
domios app open --title "3D Viewer" --icon box --description "Interactive glTF inspector"
domios app open --title "Standup Board" --icon users --description "Live team standup tracker" --scope team --open-handle checkin --open-handle todo_done
domios app open --title "Editor" --icon code --description "Project file editor" --dir ./app --entry index.html --save --slug editor
domios app open --title "Vite Dev" --icon monitor --description "Local Vite dev preview" --url http://127.0.0.1:5173
domios app handles <APP_ID> --open-handle checkin --open-handle todo_done
domios app handles <APP_ID> --clear
domios app reload <APP_ID>
domios app post <APP_ID> '{"cmd":"load","asset":"hero.glb"}'
domios app post <APP_ID> --handle checkin '{"status":"ready"}'
domios app state <APP_ID> --json
domios app save <APP_ID> --slug scene-viewer --title "Scene Viewer" --description "Reusable inspector" --icon box --open-handle checkin
domios app install scene-viewer --scope team --team <TEAM_ID>
domios app launch scene-viewer --scope team --team <TEAM_ID>
domios app close <APP_ID>
```

Quick zero-boilerplate flow when building a fresh app:
1. Run `domios app open --title "My Tool" --icon wrench --description "Interactive helper"` without `--dir` (agents default to `--scope tab` on themselves; pass `--scope team` for a shared team app or `--scope general` from a General tab). Domios allocates a managed ephemeral directory under `<data_dir>/runtime/apps/<app_id>/` and returns its path in `dir` alongside `app_id` and `serve_url`.
2. Write `index.html` and any assets (`.js`, `.mjs`, `.css`, `.glb`, `.mp4`, `.wasm`, etc.) into that `dir`.
3. Call `domios app reload <APP_ID>` to refresh the iframe (static responses send `Cache-Control: no-store`).
4. Exchange structured state/messages with `domios app post` and `domios app state`.
5. Keep it permanently in the global Apps catalog with `domios app save <APP_ID> --slug <SLUG>`, install it into another Team/General/Tab scope with `domios app install <SLUG> --scope <tab|team|general>`, or close it with `domios app close <APP_ID>`.

## Scopes, required metadata & global catalog

- **Required metadata:** `domios app open` always requires `--icon <ICON>` (`^[a-z0-9][a-z0-9_-]{0,31}$`, e.g. `box`, `gamepad`, `film`, `music`, `sparkles`, `layout`, `monitor`, `git`, `globe`, `terminal`, `code`, `chart`, `sliders`, `layers`, `cpu`, `database`, `palette`, `wrench`, `bot`, `users`, `shield`, `rocket`, `compass`, `radio`, `video`, `headphones`, `folder`, `zap`) and `--description <TEXT>` (1..=240 chars). Blank or missing values are refused with `400`.
- **Scopes (`--scope tab|team|general`):**
  - **`tab` (default for agents):** Tethered to one tab; controlled by that tab and the Owner UI.
  - **`team`:** Shared with a Team (`--team <TEAM_ID>`, defaulting to the calling tab's team). **Any member tab of that team** and the Owner UI can `post`, `state`, `reload`, `save`, `launch`, and `close`.
  - **`general`:** Shared with General. **Any General tab** and the Owner UI can control it.
  - Bare workspace-scoped apps without a tab, team, or general scope are refused (`400`).
- **Ephemeral (`saved: false`):** Created on demand for immediate work. Closing an unsaved app deletes **only** its managed directory under `<data_dir>/runtime/apps/<app_id>/`; user or workspace directories passed via `--dir` are never deleted.
- **Global saved catalog (`saved: true`):** Persisted to `<data_dir>/apps/<slug>/` with a `domios-app.json` manifest (`protocol_version: 1`, bounded copy up to 50 MiB and 500 files; slug matches `[a-z0-9][a-z0-9-]{0,63}`, excluding Windows reserved names). Any Team, General, or Tab can install an existing saved app into its own scope with `domios app install <SLUG> --scope <tab|team|general>` and launch instances with `domios app launch <SLUG> --scope <tab|team|general>`.
- **Bundled-team protection:** Apps shipped bundled with a team (`--bundled-by-team <TEAM>`) cannot be deleted (`403 app_bundled_with_team`) or uninstalled from their bundled team, though other teams can still install and uninstall them freely.
- **Loopback URLs (`--url`):** Only `http://127.0.0.1:<port>` or `http://localhost:<port>` are accepted. Domios's own API ports are strictly refused.

## Isolation & control protocol

- **Isolated origin:** Static `--dir` apps are served from a dedicated loopback HTTP server on an OS-assigned ephemeral port (`127.0.0.1:<port>`), strictly distinct from Domios's host origin. Browser Same-Origin Policy prevents app scripts from touching Domios DOM, `localStorage`, tokens, or `/api/*`. Path traversal and symlink escapes outside the app root are rejected.
- **Local-only / Owner-Mesh control plane:** Every `/api/apps*` endpoint requires direct local authentication or a paired full-access Owner Mesh session. Remote agents, Neighbors, and unauthenticated callers are refused with `403`.
- **Multi-instance & 1:N ownership:** One agent tab can own and control multiple apps simultaneously, and calling `domios app launch <SLUG>` spawns a new independent instance with its own `app_id`, `scope`, `state`, and `controller_tab_id`.
- **Owner-only actions:** Binding/rebinding scope or controller and deleting standalone saved apps are restricted to the Owner UI (agents receive `403`).
- **Open handles (same-workspace collaboration):** Declare named open handles (`--open-handle checkin`, or wildcard `--open-handle '*'`; up to 32 handles matching `^[a-z0-9][a-z0-9_.-]{0,63}$`) on `open`, `save`, or live via `domios app handles`. Other local agent tabs in the **same workspace** can post to those handles via `domios app post <APP_ID> --handle <NAME> <JSON>` without owning the app, while lifecycle operations (`close`, `save`, `reload`, `handles`, and non-open-handle `post`) remain restricted to authorized scope controllers/Owner and foreign-workspace tabs always get `403`. Domios stamps verified `senderTabId` and `senderTabTitle` from the authenticated caller onto every delivered message.

## `window.domios` JS bridge (`domios.app/1`)

For static `--dir` apps, Domios injects `<script src="/__domios/bridge.js"></script>` into HTML entrypoints automatically, exposing `window.domios` and applying Domios `--ct-*` CSS theme tokens to `:root`.

All `postMessage` frames carry `protocol: "domios.app/1"`:
- **Host to App:** `domios:init` (`appId`, `title`, `controllerTabId`, `openHandles`, `theme`), `domios:theme` (`theme`), `domios:message` (`handle`, `sender_tab_id`, `sender_tab_title`, `payload` from `domios app post`).
- **App to Host** (host verifies `event.source === iframe.contentWindow`): `domios:ready`, `domios:state` (`state`), `domios:action` (`action`, `payload`), `domios:send` (`text`).

| API | Purpose |
| --- | --- |
| `window.domios.theme` | Current `{ mode, vars }` theme snapshot (`--ct-*` CSS tokens are synced on `:root`) |
| `window.domios.openHandles` | Active array of declared open handles for this app |
| `window.domios.onTheme(fn)` | Subscribe to live theme changes (`fn(theme)`) |
| `window.domios.onMessage(fn)` | Receive all pushed messages: `fn(payload, { handle, senderTabId, senderTabTitle })` |
| `window.domios.onHandle(name, fn)` | Subscribe to a specific handle (or `"*"` for all handle events); returns unsubscribe function |
| `window.domios.setState(obj)` | Publish bounded JSON snapshot readable via `domios app state <APP_ID>` |
| `window.domios.sendToAgent(text)` | Send a message to the bound controller agent tab (no-op when `OwnerOnly`) |
| `window.domios.action(name, payload)` | Forward a structured `{ action, payload }` event to the bound controller agent tab |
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

<!-- revision: 4 -->
