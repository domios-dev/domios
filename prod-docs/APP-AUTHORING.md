# Authoring Workspace Apps for agents

Build Workspace Apps so agents do the heavy editing and the owner watches, steers, and approves. For technical mechanics — `domios app` CLI, scopes, managed backends, open handles, packaging, and `window.domios` bridge — read `domios docs WORKSPACE-APPS`.

## Quick path: "make me an app"

A request for an app, tracker, timer or dashboard means a Domios App, not a loose HTML file in a temp folder. This section is enough for a simple app; the rest is for larger ones.

1. **Look first:** `domios app search <words>` (English). If an installed app fits, `domios app open <slug>` and stop; if an official channel app matches as not installed, install it in one step with `domios app install <slug>` (local unconfined agent tabs install directly; owner shells approve backend apps with `domios app install <slug> --yes` or in **Store › Apps**).
2. **Create:** `domios app open --title "Water" --icon zap --description "Daily water intake tracker"` returns `app_id` and an empty managed `dir`.
3. **Write `dir/index.html`** (plain HTML/CSS/JS, theme with `--ct-*` CSS variables, `localStorage` for small data). Saving the file reloads the app. Check it with `domios app inspect <app_id>`.
4. **"Next to the chat":** `domios app dock <app_id> --zone right`.
5. **Keep it:** `domios app save <app_id> --slug water --when "track water intake"`. An unsaved app is gone once closed.
6. **Tell the user where it is,** in their words and language, not only a command or a file path:
   - running, tab app: in the sidebar under your tab; Team app: in that Team's apps section; General app: sidebar › General › Apps;
   - saved: **Store › Apps** (titlebar gear menu › Apps), where they reopen it, add it to a Team or General, and export it as a `.domapp` file to share (`domios app export <slug>`).

"Where are my apps?" has the same answer: Store › Apps lists them all and running ones also sit in the sidebar; then name them from `domios app list --all`.

External data: the page may call public APIs directly; show a clear message when the network fails. Keys or server logic need a managed backend (`--backend-cmd`, see `WORKSPACE-APPS`).

## 1. Agent-first model

- **Agents edit; the owner watches.** Keep manual editing forms out of the inspector. Render agent-owned properties read-only (metadata, parameters, source attribution, task link, usage).
- **Small owner surface.** Give the owner navigation, playback or zoom, selection, commenting, and a few explicit direct actions (export, approve, drag-to-place, "Show in folder", settings). Everything else flows through agents.
- **Reveal files safely (`window.domios.revealPath`).** Wire item context / `⋯` menus to `await window.domios.revealPath(path)` directly inside the owner's click handler — the host verifies transient user activation, confines paths strictly inside the app's own roots (workspace/`--dir`, app data dir, or granted library roots), and reveals without executing. In remote Mesh views (`window.domios.isRemoteMesh` is `true`, and `revealPath` returns `{ ok: false, error: "reveal_local_only" }`), show **"Copy path"** instead.
- **Store app data in `DOMIOS_APP_DATA_DIR`.** Managed backends receive `DOMIOS_APP_DATA_DIR` pointing to the app's persistent data root (`<apps_root>/apps-data/<slug>` when saved, otherwise `<app_id>`, created if missing; `<apps_root>` defaults to `<host_data_dir>` and is configurable per machine via `apps.root`). Store projects, local databases, caches, and generated exports here instead of hard-coding or guessing host data paths — it follows `apps.root` moves automatically and is already an allowed `window.domios.revealPath` ("Show in folder") root.
- **Open linked objects in another app (`window.domios.openApp` / `onHandle("open", ...)`).** To jump from a linked item to another installed app in the same scope (for example opening an audio project in Audio Studio from a clip in Video Studio), call `await window.domios.openApp(slug, { object, payload? })` directly inside the owner's click or double-click handler. Handle `{ ok: false, error: "app_not_available", installHint }` gracefully by surfacing the install hint — never assume the target app is installed. On the receiving side, register `window.domios.onHandle("open", ({ object, payload }) => { ... })` during startup (the bridge buffers early link messages arriving before registration) and declare the object kinds your app accepts in manifest `opens` (e.g. `"opens": ["audio-project"]`).
- **Accept OS file drops (`window.domios.onDrag` / `onFiles` / `onFilesProgress`).** Subscribe to `onDrag` for hover feedback (`phase`, frame-relative `x`/`y`, `count`, extension-only `kinds`), `onFilesProgress` for large-file copy progress, and `onFiles` for dropped files. Handle both desktop (`source === "host-inbox"`, where each entry carries relative `path` inside `.domios-inbox/` alongside `name`, `size`, `mime`) and browser web client over Tailnet (`source === "html5"`, where each entry carries the browser `file` object with no host copy). Folders and over-cap drops return `{ ok: false, error, message }` clearly.
- **Comments route to the controller agent.** Pin comments to an item, timestamp, or normalized region `{ x, y, w, h }` with optional captured stills, and deliver them over an open handle (`--open-handle review_note`) or `window.domios.action(...)`. Agents reply and resolve through the CLI or ops API.

```js
window.domios.action("review_note", {
  project: slug,
  itemId,
  region: { x: 0.15, y: 0.2, w: 0.4, h: 0.3 },
  text: "Tighten spacing on the second card.",
});
```

## 2. State and API

Keep one typed project or board document per unit of work and serve its JSON Schema at `GET ./api/schema` (document, ops, and adapter/config schemas).

- **GET never mutates state:** Any web page may read across app sites, but only the app itself (and agents and tools) may write, so a `GET` or `HEAD` that changes data is open to any page in the owner's browser. Put every change behind `POST`, `PUT`, `PATCH` or `DELETE`.

- **Serialized ops endpoint:** Route all routine writes through `POST ./api/projects/:slug/ops` (or `POST ./api/boards/:id/ops`). Validate every op against the schema, stamp actor attribution (`tab`, `task`, or `owner`) from verified caller context when available, append a reversible changelog entry for undo (`POST ./api/projects/:slug/ops/:entryId/undo`), and return the new `revision` and diff.
- **Optimistic concurrency (`409`) and ownership (`403`):** Require `expectedRevision` (or `If-Match: "<rev>"`). On mismatch, write nothing and return HTTP `409` with `{ "error": "revision_conflict", "currentRevision": 12 }`. In multi-agent workspaces with owned regions, reject foreign mutations with HTTP `403` (`region_owned_by_another_tab`). Reserve whole-document `PUT` for import or restore only.
- **Live SSE updates:** Stream events from `GET ./api/events` (for example `ops_applied`). Highlight changed items with a brief subtle outline and append to a readable Changes list; never steal the owner's focus, scroll, or playhead, and avoid noisy toasts.
- **Mesh-safe relative URLs:** Always use `./api/...` from the UI so requests resolve identically locally (`/apps/<id>/api/...`) and over Owner Mesh (`/mesh-apps/<peer>/<id>/api/...`). Never hard-code `127.0.0.1:<port>` or absolute `/api/...`.

```js
export const apiUrl = (path) => `./api/${path.replace(/^\/+|api\/+/g, "")}`;

const res = await fetch(apiUrl(`projects/${slug}/ops`), {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    expectedRevision: 7,
    actor: { kind: "agent", tab: tabId, task: taskKey },
    ops: [{ op: "update_item", id: "item_1", title: "Revised draft" }],
  }),
});
const events = new EventSource(apiUrl("events"));
```

## 3. The CLI for agents

The app's CLI is the primary agent interface. Ship a small zero-URL script inside the app payload directory and declare `cli.entry` in `domios-app.json` (e.g. `{ "command": "myapp", "entry": "cli/myapp.mjs", "help": "myapp --help" }`) so agents invoke it in one short command via `domios app run <slug> <args...>`.

- **Zero-config instance & caller binding:** When called through `domios app run <slug> ...`, Domios resolves the caller's nearest running instance (`tab > team > general`, or explicit `--instance` right after `<slug>`) and injects `DOMIOS_APP_URL` (the app's process-facing base URL `.../apps/<app_id>/` from `serve_url`, matching the value given to managed backends; unset for external `--url` apps), `DOMIOS_APP_BACKEND_URL` (direct loopback base URL `http://127.0.0.1:<port>` of the running managed backend; unset when the app has no managed backend), `DOMIOS_APP_PORT` (running managed backend port), `DOMIOS_APP_ID`, `DOMIOS_APP_SLUG`, `DOMIOS_APP_DIR`, `DOMIOS_APP_DATA_DIR`, `DOMIOS_CALLER_TAB_ID`, and `DOMIOS_CALLER_AGENT` (the calling tab's agent name). Honour `DOMIOS_APP_BACKEND_URL` / `DOMIOS_APP_URL` / `DOMIOS_APP_PORT` first (and `DOMIOS_CALLER_AGENT` / `DOMIOS_CALLER_TAB_ID` for default actor attribution so agents do not need a per-app `--agent` flag); fall back to `domios app list --json` filtered by slug (`serve_url` or `backend_runtime.port`) only when run standalone. Never use `frame_url` from a CLI: it is the browser-only site and the OS resolver may not resolve it. Agents never paste URLs, paths, or ports.
- **Authority & data-dir boundaries:** The app CLI inherits the caller's environment and runs with the caller's OS and Domios authority. Treat `DOMIOS_CALLER_TAB_ID` and `DOMIOS_CALLER_AGENT` as attribution labels only, **not** security credentials or authority proofs. `DOMIOS_APP_DATA_DIR` is per-slug (`<apps_root>/apps-data/<slug>`) and shared across running instances of that slug; namespace per-instance files by `DOMIOS_APP_ID` if an app runs multiple concurrent instances.
- **Consistent `<noun> <verb>` grammar:** Group subcommands cleanly (`item list|show|add|rm`, `ops apply <file|->`, `comment ls|reply|resolve`, `config get|set`, `undo`, `log`).
- **Predictable output and errors:** Support `--json` on every command, concise human-readable defaults, and `--help` with runnable examples. Print one plain sentence to stderr with a non-zero exit code on failure — for `409`: `project changed (rev 12), re-read with domios app run myapp status`. Accept optional `--expect-rev <N>`; without it, retry at most once only for provably non-conflicting ops.
- **Ship `doctor`:** Provide `domios app run myapp doctor` to verify backend health, required local tools, config validity, and active project state in one command.

```bash
domios app run myapp status
domios app run myapp item add --title "Hero block" --json
domios app run myapp ops apply - <<'JSON'
{"expectedRevision":7,"ops":[{"op":"move_item","id":"item_1","x":120,"y":80}]}
JSON
domios app run myapp comment ls --status open
domios app run myapp doctor --json
```

## 4. Discovery

Declare discovery metadata in `domios-app.json` (or via `domios app open` / `domios app save`):

- `when`: up to 16 short trigger phrases describing when an agent should pick this app.
- `cli`: `{ "command": "myapp", "entry": "cli/myapp.mjs", "help": "myapp --help" }` (optional `"runtime"` overrides extension inference; bundled core apps with installed binaries omit `entry`).
- `skill`: a skill slug paired with a `SKILL.md` that teaches the end-to-end workflow (inspect, apply ops, lint/verify, handle comments, export).
- `open_handles`: named handles other tabs in the same workspace may post to.
- `opens`: up to 16 object kinds this app can open via deep links (`window.domios.openApp` / `domios app open-link`, e.g. `["board"]`, `["audio-project"]`), surfaced in `domios capabilities`.
- `embeds`: up to 16 named interactive or live-status chat embed views (`{ id, title, route, params?, height?, live?, throttle_ms?, open_object? }`) discoverable via `domios app embeds <slug>` and rendered in chat with `<ds-app>` (see the WORKSPACE-APPS guide).
- `audience` (core and official channel apps): `"managers"` (default — General, Orchestrator, Planner, Curator) or `"all"` (also visible to Workers).

Agents discover visible saved, bundled, core, and uninstalled official channel apps through `domios capabilities` (one compact line per app showing installed status, `when`, `opens`, scopes, running instances, `cli` — rendered as `domios app run <slug>` when `cli.entry` is declared — `skill`, and launch or install command; Worker capabilities omit `"managers"`-only channel apps) and `domios app search <words>`.

```json
{
  "protocol_version": 1,
  "slug": "review-board",
  "title": "Review Board",
  "icon": "layout",
  "description": "Agent-driven workspace board with revisioned ops and review notes.",
  "entry": "index.html",
  "open_handles": ["review_note"],
  "opens": ["review-board"],
  "when": ["organize visual review", "collect owner feedback on assets"],
  "cli": { "command": "rboard", "entry": "cli/rboard.mjs", "help": "rboard --help" },
  "skill": "review-board",
  "audience": "managers"
}
```

## 5. In-bundle documentation

Ship a `SKILL.md` at the root of every app bundle so agents can read how to use it without launching the app — via the manifest's `skill` pointer or `domios app docs <slug>` (works for core, bundled, imported, and forked apps). Keep a fixed 8-section shape:

1. **What it is for:** 2–3 lines stating the app's job and scope.
2. **When to use it:** mirrors the manifest `when` triggers.
3. **Quick start:** launch command plus the first 3 commands.
4. **CLI reference:** verbs with one example each, or point to `<cli> --help`.
5. **Core workflow:** end-to-end sequence with copy-paste commands.
6. **Data model essentials:** IDs, revisions, and conflict handling (`409` / `403`).
7. **Owner surface:** what the owner can do directly and how comments reach agents.
8. **Limits and troubleshooting:** one-sentence error messages and the exact recovery step.

Keep `SKILL.md` in sync with the CLI automatically: include a test asserting that every CLI verb referenced in `SKILL.md` exists.

```markdown
# Review Board

Agent-driven visual review board for grouping artifacts and collecting owner notes.

## When to use it
- Organize visual review for a deliverable
- Collect owner feedback pinned to items or regions

## Quick start
- Launch: `domios app launch review-board --scope team`
- Inspect: `rboard status --json`
- Add item: `rboard item add --title "Draft A" --json`
- Check notes: `rboard comment ls --status open`

## CLI reference
Run `rboard --help`. Core verbs: `status`, `item list|show|add|rm`, `ops apply`, `comment ls|reply|resolve`, `undo`, `doctor`.

## Core workflow
1. `rboard status --json` (read `revision`).
2. `rboard ops apply - <<'JSON'` with `expectedRevision` and typed ops.
3. `rboard comment reply <id> --text "Updated"` then `rboard comment resolve <id>`.

## Data model essentials
One board document per project with monotonic `revision`. Stale writes return `409` with `currentRevision`; foreign-region writes return `403`.

## Owner surface
The owner pans, selects, exports, and pins comments on regions (`review_note` handle).

## Limits and troubleshooting
- `project changed (rev N), re-read with rboard status` — fetch latest state and retry.
- `backend unreachable` — run `rboard doctor` or `domios app reload <APP_ID>`.
```

## 6. Pluggable integrations

Treat external engines, generators, importers, and delivery targets as **adapters declared as data**, never hard-coded branches in app code.

- **Declarative adapter manifests:** Validate adapter files against `GET ./api/schema`. Declare typed `inputs` (slot name, role, cardinality, required), `params` (type, default, range, unit), `outputs`, `recipes` (named parameter presets), `transport` (local command, HTTP job API, file queue, mesh peer, or open handle), and capability flags (`progress`, `eta`, `thumbnail`, `cancel`).
- **Generic UI:** Render declared inputs and params in manifest order using manifest labels. Omit undeclared capabilities completely — if `cancel` or `eta` is absent, render no button or placeholder.
- **No hard-coded environment:** Never embed machine names, hostnames, ports, personal paths, model identifiers, or agent names in source or defaults. Keep runtime settings in a project-local config file so forks work standalone.
- **Secrets by reference only:** Never store raw secrets in config files or render paste fields in the UI. Store a reference (`Uses secret <NAME>`) and trigger Domios secure input (`domios secret request --target vault:<NAME> --kind token --reason "..."`; see `domios docs SECRETS`).

```json
{
  "id": "generic-http-worker",
  "name": "HTTP Job Adapter",
  "inputs": [{ "id": "source", "role": "input_file", "cardinality": 1, "required": true }],
  "params": [{ "id": "quality", "label": "Quality", "type": "number", "default": 80, "min": 1, "max": 100, "unit": "%" }],
  "outputs": [{ "kind": "artifact" }],
  "transport": { "kind": "http", "submitUrl": "configured-per-node", "authSecretRef": "Uses secret worker_token" },
  "capabilities": { "progress": true, "eta": false, "thumbnail": false, "cancel": true }
}
```

## 7. UI rules

- **Theme tokens only:** Style with Domios `--ct-*` CSS variables (`--ct-bg`, `--ct-fg`, `--ct-border`, `--ct-accent`, `--ct-muted-fg`, `--ct-titlebar-bg`, `--ct-font-ui`) injected by `bridge.js`, so the app follows light, dark, and custom themes live. Literal colours appear only as fallbacks inside `var(...)`.
- **Status is a dot plus a word:** Show state as a tone dot and label (`Online`, `Busy`, `Offline`) — never colour alone.
- **One primary action:** Keep at most one primary button per view; use quiet or outline buttons for secondary and row actions.
- **Sheets, not modals:** Open secondary editors, export controls, and settings in side sheets or full views rather than blocking centered modals.
- **Sentence case everywhere:** No `ALL CAPS` headings, badges, or tracked uppercase labels. Lead rows with human names rather than raw IDs, and give empty or failed states one short title plus one next-step line.
- **Zone-friendly responsive layout:** Design the app UI to stay calm across every dock zone — full tab, horizontal `top`/`bottom` strips (down to 120–140px tall), vertical `right` docks (320px+ wide), and the compact `bottom-right` corner cell (320×140px min). Agents can position apps they control live with `domios app dock <APP_ID> --zone top|right|bottom|bottom-right`, `domios app undock <APP_ID> --to tab|floating`, and `domios app focus <APP_ID>` without reloading the iframe or losing client state.
- **Reserved host Ask shortcut:** Domios reserves `Ctrl+Shift+A` (`Cmd+Shift+A` on macOS, matched by `e.code === "KeyA"`) to toggle host **Ask about an area** on the focused app frame from host chrome or inside the iframe. Apps must not bind `Ctrl/Cmd+Shift+A`.

```css
.status { display: inline-flex; align-items: center; gap: 6px; color: var(--ct-muted-fg, #94a3b8); }
.status-dot { width: 8px; height: 8px; border-radius: 999px; background: var(--ct-accent, #3b82f6); }
.sheet { background: var(--ct-bg, #0d1117); color: var(--ct-fg, #e6edf3); border-left: 1px solid var(--ct-border, #334155); }
```

## 8. Lifecycle and packaging

Develop one app with one running instance. Reload it or restart it with `domios app reload <ID>`. Workers verify in that same instance and skip separate proof, lane, or QA copies. Stop any temporary instance you started before you finish.

- **Live reload and hot-upgrade:** Edits in a `--dir` app reload static assets automatically without restarting the managed backend (`domios app reload <ID>` restarts the backend and bumps `revision`). Re-saving or running `domios app open --dir <DIR> --save --slug <SLUG>` hot-upgrades the same slug in place and live-reloads every running instance across tabs, docks, floating windows, and detached windows.
- **Checkout development:** On DEV, the local owner or local General may point an existing core, plugin or saved app to its checkout payload with `domios app source <slug> --dir <directory>`. Inspect the active source with `domios app source <slug>`, then restore the shipped source with `domios app source <slug> --released`. File changes reload the running app; use `domios app reload <APP_ID>` to restart its backend. The source switch preserves identity, scopes and app data.
- **Plugin-delivered apps:** With host 1.24.0 or later, include app `when`, `cli`, `skill`, `embeds`, `audience` and positive `revision` in the plugin's `apps[]` entry, and mirror each app's `slug`, `title`, `description`, `when`, `icon`, `audience`, and `hasBackend` in the channel's `channel.json` entry so uninstalled apps show in `domios app search`, `domios capabilities`, and **Store › Apps** without fetching plugins. Use a confined app directory and place `SKILL.md` there. Run the app's CLI from its payload; the host does not add it to PATH. Store backend data in `DOMIOS_APP_DATA_DIR`, outside the read-only plugin directory. For an official channel update to a core app, use the app's shared semantic version as the plugin version and advance it for each distinct release; only a newer version shadows the core copy. Local unconfined agent tabs can install plugins and apps from any source (official channels, user-added channels, `--from-dir`, and `.domapp`/`.dompl` packages with `--yes`/`--accept`) and record the agent tab in the consent ledger, while owner installs of official backend apps still prompt for explicit consent (`--yes` or **Store › Apps**) and confined/restricted launch profiles, mesh peers below Full access, reserved system plugin IDs from non-official sources, and `codeterm-core` shadowing remain refused.
- **Team bundling and fork:** Bundled apps (Team, plugin, or core) are read-only — overwriting them returns `403`. Only the owner may fork a core or plugin-bundled app (an agent's `domios app fork <SLUG>` asks the owner to approve): the fork is an editable local copy that shadows the bundled slug everywhere, records `forked_from` with the upstream revision, shows "Upstream updated" when the bundled app moves on, and is removed with Unfork, falling back to the bundled app. Team-bundled apps cannot be forked. Plugin-bundled apps declared in a plugin's `plugin.json` travel inside portable `.dompl` plugin packages and remain read-only until the plugin is removed.
- **Keep packages small and self-contained:** Both `.domapp` app packages and `.dompl` plugin packages share the `domios.package/1` ZIP container (`manifest.json`, `files/`, optional root `SKILL.md`). Ship built frontend output, backend entry, manifest, CLI, and `SKILL.md` within the catalog copy limit (50 MiB, 500 files). Exclude `node_modules`, `.venv`, `.git`, local databases, `.env`/key files, and user media. See the WORKSPACE-APPS guide for automatic stripping, secret scanning, and install confirmation.

## 9. Tests

Maintain a fast, curated test suite with **zero network calls**, **zero arbitrary sleeps**, and **synthesized/generated fixtures only** (see `domios docs TEST-AUTHORING`):

- **Ops contract:** Atomic batch apply, HTTP `409` with `currentRevision` on stale `expectedRevision`, HTTP `403` on foreign-owned regions, verified actor attribution, and per-entry undo.
- **CLI end-to-end and docs sync:** Run the real CLI entrypoint against an in-process test backend covering auto-discovery, `--json`, exit codes, `409` single-sentence errors, and `doctor`; assert that every CLI verb named in `SKILL.md` exists.
- **Adapter rendering:** Feed a synthetic adapter manifest with unusual slots/params and disabled capabilities to prove the UI renders declared fields generically and hides undeclared controls.
- **Preview-equals-export:** Where the app renders or exports media, graphics, or structured documents, verify generated reference fixtures match between live preview and exported output within a deterministic tolerance.
- **Generalization guard:** Include a static grep test over app sources that fails if any hard-coded hostname, local port, absolute workspace path, model ID, or personal/agent name leaks into shipped code.

## 10. Agent-readable UI

Agents inspect running apps through `domios app inspect <app>` (the WORKSPACE-APPS guide), which reads the live DOM + ARIA tree from inside the app frame through `/__domios/bridge.js` without breaking origin isolation. Write your UI so a screen reader and an agent both see clear structure:

- **Semantic HTML first:** Use native `<button>`, `<a href>`, `<nav>`, `<main>`, `<section>`, `<h1>`–`<h6>`, `<ul>`/`<li>`, `<input>`, `<select>`, and `<label for="...">` instead of clickable `<div>` or `<span>` elements. Reflect live UI state with native attributes or ARIA (`disabled`, `aria-expanded`, `aria-selected`, `aria-checked`, `aria-pressed`, `aria-current`).
- **Name every icon button and control:** Give icon-only buttons, sliders, search boxes, and panels an explicit `aria-label` (or `aria-labelledby`), and mark decorative icons `aria-hidden="true"`. `domios app inspect` flags every visible interactive control with no accessible name under `Warnings` so you can catch and fix gaps during development.
- **Tag domain objects with `data-agent-id`:** Put `data-agent-id="<ID>"` on key domain objects — clips, timeline slots, board items, cards, and inspectors — using the **exact same IDs** your app's CLI accepts (for example `data-agent-id="slot-S03"` renders as `listitem "S03 · planned · 3.0s" #slot-S03` and lets an agent drill in with `domios app inspect <app> --within slot-S03` and then act through your CLI).
- **Mark credential inputs honestly:** Always use `type="password"` or standard `autocomplete` credential tokens (`current-password`, `new-password`, `one-time-code`, `cc-*`) on sensitive fields so Domios automatically redacts their values inside the app frame.
- **Keep inspect read-only:** Do not build hidden click/type hooks into `window.domios`; agents read the UI with `domios app inspect` and perform mutations through your app's typed CLI / ops API.

```html
<ul role="list" aria-label="Timeline" data-agent-id="timeline">
  <li data-agent-id="slot-S03" aria-selected="true">
    <span>S03 · planned · 3.0s</span>
    <button type="button" aria-label="Preview S03"><svg aria-hidden="true"></svg></button>
  </li>
</ul>
```

<!-- revision: 21 -->
