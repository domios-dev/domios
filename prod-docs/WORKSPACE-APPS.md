# Workspace Apps

A Workspace App is a full-viewport interactive web application owned by a Domios Workspace, served on an isolated loopback origin and governed by exclusive single-controller ownership (`protocol: "domios.app/1"`).

## When to use a Workspace App vs chat blocks

- **`<ds-html>`** — small self-contained chat widgets (200 KiB max, no network, inline inside a single turn). See `domios docs HTML`.
- **`<ds-model3d>` / `<ds-canvas>`** — quick `.glb` previews or side-by-side asset/note boards. See `domios docs CHAT-BLOCKS`.
- **Workspace App (`domios app`)** — full interactive tools: Three.js / WebGL 3D games and editors, video/audio players or editors (HTTP `Range` streaming), multi-file ESM bundles, local Vite/React dev servers, and live dashboards with bidirectional agent control.

## CLI workflow

```bash
domios app list
domios app list --workspace <WORKSPACE_ID> --json
domios app open --title "3D Viewer" --icon box --description "Interactive glTF inspector"
domios app open --title "Standup Board" --open-handle checkin --open-handle todo_done
domios app open --title "Editor" --dir ./app --entry index.html --save --slug editor
domios app open --title "Vite Dev" --url http://127.0.0.1:5173
domios app handles <APP_ID> --open-handle checkin --open-handle todo_done
domios app handles <APP_ID> --clear
domios app reload <APP_ID>
domios app post <APP_ID> '{"cmd":"load","asset":"hero.glb"}'
domios app post <APP_ID> --handle checkin '{"status":"ready"}'
domios app state <APP_ID> --json
domios app save <APP_ID> --slug scene-viewer --title "Scene Viewer" --description "Reusable inspector" --open-handle checkin
domios app launch scene-viewer
domios app close <APP_ID>
```

Quick zero-boilerplate flow when building a fresh app:
1. Run `domios app open --title "My Tool"` without `--dir`. Domios allocates a managed ephemeral directory under `<data_dir>/runtime/apps/<app_id>/` and returns its path in `dir` alongside `app_id` and `serve_url`.
2. Write `index.html` and any assets (`.js`, `.mjs`, `.css`, `.glb`, `.mp4`, `.wasm`, etc.) into that `dir`.
3. Call `domios app reload <APP_ID>` to refresh the iframe (static responses send `Cache-Control: no-store`).
4. Exchange structured state/messages with `domios app post` and `domios app state`.
5. Keep it permanently in the Workspace `Apps` shelf with `domios app save <APP_ID> --slug <SLUG>`, or close it with `domios app close <APP_ID>`.

## Ephemeral vs saved lifecycle

- **Ephemeral (`saved: false`):** Created on demand for immediate work. Closing an unsaved app deletes **only** its managed directory under `<data_dir>/runtime/apps/<app_id>/`; user or workspace directories passed via `--dir` are never deleted.
- **Saved (`saved: true`):** Persisted to `<data_dir>/workspaces/<workspace_id>/apps/<slug>/` with a `domios-app.json` manifest (`protocol_version: 1`, bounded copy up to 50 MiB and 500 files; slug matches `[a-z0-9][a-z0-9-]{0,63}`, excluding Windows reserved names). Saved apps survive restarts and appear in the Workspace `Apps` shelf beside `Map` and `Jobs`.
- **Loopback URLs (`--url`):** Only `http://127.0.0.1:<port>` or `http://localhost:<port>` are accepted. Domios's own API ports are strictly refused.

## Isolation & exclusive controller protocol

- **Isolated origin:** Static `--dir` apps are served from a dedicated loopback HTTP server on an OS-assigned ephemeral port (`127.0.0.1:<port>`), strictly distinct from Domios's host origin. Browser Same-Origin Policy prevents app scripts from touching Domios DOM, `localStorage`, tokens, or `/api/*`. Path traversal and symlink escapes outside the app root are rejected.
- **Local-only control plane:** Every `/api/apps*` endpoint requires direct local authentication. Mesh peers, Neighbors, and remote callers are refused with `403`.
- **Exclusive ownership:** Each running instance holds `controller_tab_id: Option<String>`:
  - **`Bound(tab_id)`:** Created by a local agent tab (`open`/`launch`) or bound by the Owner UI. Only that owning tab and the Owner UI may call `post`, `reload`, `save`, or `close`. Any other agent receives `403` (`app_controlled_by_another_tab`).
  - **`OwnerOnly (null)`:** Opened/launched from the Owner UI or unbound in the App header. All agents are refused `403` until the owner binds one.
- **Multi-instance & 1:N ownership:** One agent tab can own and control multiple apps simultaneously, and calling `domios app launch <SLUG>` spawns a new independent instance with its own `app_id`, `state`, and `controller_tab_id` — while exclusive ownership still protects each running `app_id` from other tabs (`403 app_controlled_by_another_tab`).
- **Owner-only actions:** Binding, transferring, unbinding a controller, and deleting saved apps are restricted to the Owner UI (agents receive `403`).
- **Open handles (same-workspace collaboration):** Declare named open handles (`--open-handle checkin`, or wildcard `--open-handle '*'`; up to 32 handles matching `^[a-z0-9][a-z0-9_.-]{0,63}$`) on `open`, `save`, or live via `domios app handles`. Other local agent tabs in the **same workspace** can post to those handles via `domios app post <APP_ID> --handle <NAME> <JSON>` without owning the app, while lifecycle operations (`close`, `save`, `reload`, `handles`, and non-open-handle `post`) remain exclusive to the controller/Owner and foreign-workspace tabs always get `403`. Domios stamps verified `senderTabId` and `senderTabTitle` from the authenticated caller onto every delivered message.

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

<!-- revision: 3 -->
