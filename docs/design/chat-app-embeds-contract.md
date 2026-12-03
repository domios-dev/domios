# Chat App Embeds Contract (`domios.app/1` + `<ds-app>`)

Authoritative contract for Workspace Apps declaring interactive and live-status embed views rendered inside Domios chat messages. Any Workspace App opts in solely through `domios-app.json` — the chat host, embed manager, bridge, and action router contain no app-specific code.

---

## 1. Manifest Declaration (`domios-app.json`)

Declare an optional `"embeds"` array (up to **16** views per app) in `domios-app.json`:

```json
{
  "embeds": [
    {
      "id": "shots",
      "title": "Shots",
      "description": "Shot strip with thumbnails, captions, status, and approve/redo controls.",
      "route": "/embed/shots",
      "params": {
        "type": "object",
        "required": ["ids"],
        "properties": {
          "project": { "type": "string", "minLength": 1 },
          "ids": {
            "type": "array",
            "items": { "type": "string", "minLength": 1 },
            "minItems": 1,
            "maxItems": 24
          }
        },
        "additionalProperties": false
      },
      "height": { "min": 180, "max": 420, "default": 260 },
      "open_object": "project"
    },
    {
      "id": "timeline-range",
      "title": "Timeline range",
      "description": "Interactive slice of the timeline between two timecodes.",
      "route": "/embed/timeline-range",
      "params": {
        "type": "object",
        "required": ["startSec", "endSec"],
        "properties": {
          "project": { "type": "string", "minLength": 1 },
          "startSec": { "type": "number", "minimum": 0 },
          "endSec": { "type": "number", "minimum": 0 }
        },
        "additionalProperties": false
      },
      "height": { "min": 160, "max": 360, "default": 220 },
      "open_object": "project"
    },
    {
      "id": "take-compare",
      "title": "Take comparison",
      "description": "Side-by-side comparison of candidate takes for a shot.",
      "route": "/embed/take-compare",
      "params": {
        "type": "object",
        "required": ["shotId", "takes"],
        "properties": {
          "project": { "type": "string", "minLength": 1 },
          "shotId": { "type": "string", "minLength": 1 },
          "takes": {
            "type": "array",
            "items": { "type": "string", "minLength": 1 },
            "minItems": 2,
            "maxItems": 6
          }
        },
        "additionalProperties": false
      },
      "height": { "min": 220, "max": 480, "default": 320 },
      "open_object": "shotId"
    },
    {
      "id": "render-progress",
      "title": "Render progress",
      "description": "Live stage, percent, ETA, and latest rendered frame thumbnail.",
      "route": "/embed/render-progress",
      "live": true,
      "throttle_ms": 500,
      "params": {
        "type": "object",
        "required": ["jobId"],
        "properties": {
          "project": { "type": "string", "minLength": 1 },
          "jobId": { "type": "string", "minLength": 1 },
          "shotId": { "type": "string", "minLength": 1 }
        },
        "additionalProperties": false
      },
      "height": { "min": 140, "max": 280, "default": 180 },
      "open_object": "shotId"
    },
    {
      "id": "references",
      "title": "Reference frames",
      "description": "Compact keyframe and reference thumbnails with open/compare actions.",
      "route": "/embed/references",
      "params": {
        "type": "object",
        "required": ["shotId"],
        "properties": {
          "project": { "type": "string", "minLength": 1 },
          "shotId": { "type": "string", "minLength": 1 },
          "refs": {
            "type": "array",
            "items": { "type": "string", "minLength": 1 },
            "maxItems": 16
          }
        },
        "additionalProperties": false
      },
      "height": { "min": 180, "max": 400, "default": 240 },
      "open_object": "shotId"
    }
  ]
}
```

### Field Rules
| Field | Required | Rules |
| --- | --- | --- |
| `id` | Yes | Unique within the app, matching `^[a-z0-9][a-z0-9_-]{0,63}$`. |
| `title` | Yes | `1..=120` non-control characters. |
| `description` | No | `1..=240` non-control characters; shown in `domios app embeds <slug>` and fallback cards. |
| `summary` | No | Optional human-readable display summary (or `{param}` template) shown on overflow/fallback cards instead of raw params. |
| `route` | Yes | Relative path starting with `/`, `<= 256` chars, no `..`, `\`, `\0`, control chars, or `//`. |
| `params` | No | Bounded JSON Schema object (`<= 16 KiB` serialized): `type: "object"`, `properties`, `required`, `enum`, `const`, `minLength`, `maxLength`, `minimum`, `maximum`, `minItems`, `maxItems`, `items`, `pattern`, `additionalProperties`, `default`, `description`. Omitting accepts any bounded JSON object (`<= 4 KiB`). |
| `height` | No | `{ min?, max?, default? }` in CSS px, clamped to host bounds **`80..=640`**. `default` defaults to `clamp(260, min, max)`. |
| `live` | No | Boolean (default `false`). Marks views that stream live status snapshots (e.g. render progress). |
| `throttle_ms` | No | Host-clamped to **`500..=5000` ms** (default `500` ms = max **2 Hz**). Apps can never bypass the host throttle. |
| `open_object` | No | Optional param key name (e.g. `"project"`, `"shotId"`, `"boardId"`) whose string value is passed as `object` when the owner clicks the card header's **Open in app** button. |

Saved/bundled `--dir` apps may also declare `"embeds"` inside `<dir>/domios-app.json` (auto-loaded on `open`/`save` if not overridden by the request).

---

## 2. Chat Block Syntax (`<ds-app>`) & Agent Discovery

Agents emit a standalone self-closing tag at a Markdown block boundary (outside code fences, blockquotes, lists, and inert envelopes):

```xml
<ds-app app="video-studio" view="shots" params='{"project":"teaser","ids":["S01","S03"]}' />
<ds-app app="video-studio" view="render-progress" params='{"project":"teaser","jobId":"rnd_16","shotId":"S16"}' />
```

Attributes:
- `app` (required): lowercase app slug (`^[a-z0-9][a-z0-9-]{0,63}$`).
- `view` (required): declared embed `id` (`^[a-z0-9][a-z0-9_-]{0,63}$`).
- `params` (optional): JSON object string (default `{}`), max **`4096` UTF-8 bytes**, max nesting depth **`6`**. Validated against the view's declared `params` schema.
- `title` (optional): short display override (`1..=120` non-control chars).
- `height` (optional): integer CSS px hint (`80..=640`), clamped to the view's `[min, max]`.

Discovery:
- `domios capabilities` lists declared view IDs inline on each visible app's line (`embeds: shots, timeline-range, ...`).
- `domios app embeds <slug> [--json]` (`GET /api/apps/saved/{slug}/embeds`) returns every declared view's metadata, height bounds, `params` schema, and an example `<ds-app>` tag.

---

## 3. Isolation, URL Routing & Bridge (`domios.app/1`)

### URL & Origin Isolation
- Embed iframes render on the app's own isolated loopback origin — identical to full Workspace App frames:
  - Local `dir` / `core` / `backend`: `http://127.0.0.1:<app_port>/apps/<app_id><route>?embed=<view>&params=<URI-encoded JSON>&rev=<revision>`
  - Owner Mesh: `http://127.0.0.1:<local_app_port>/mesh-apps/<peer_id>/<app_id><route>?embed=<view>&params=<URI-encoded JSON>&rev=<revision>`
  - Local `--url`: `http://127.0.0.1:<dev_port><route>?embed=<view>&params=<URI-encoded JSON>&rev=<revision>`
- For static `dir` and `core` SPAs, extensionless embed routes (such as `/embed/shots`) automatically fall back to the app's `entry` HTML with `/__domios/bridge.js` and `<base href="/apps/<app_id>/">` (or `/mesh-apps/<peer>/<app_id>/`) injected when no `<base>` tag is present.
- Sandbox attribute: **`sandbox="allow-scripts allow-same-origin allow-forms"`** (modals, popups, and `autoplay` are intentionally omitted for inline chat safety).

### `window.domios` Embed Additions (Strictly Additive)
| API | Meaning |
| --- | --- |
| `window.domios.isEmbed` | `true` inside a `<ds-app>` chat embed; `false` in full/docked/floating/detached windows. |
| `window.domios.embed` | `{ mode: "embed", embedId, view, params, readOnly, sourceTabId, live, throttleMs, height: { min, max, current } }` (delivered in `domios:init`; `params` also available synchronously in `?params=...` on load). |
| `window.domios.appBasePath` | Mesh-safe app base path (`"/apps/<id>/"`, `"/mesh-apps/<peer>/<id>/"`, or `"/"`). |
| `window.domios.apiUrl(rel)` | Builds a Mesh-safe API URL from any sub-route (e.g. `window.domios.apiUrl("shots")` -> `/apps/<id>/api/shots` or `/mesh-apps/<peer>/<id>/api/shots`). |
| `window.domios.embedState(snapshot)` | Publishes a bounded status snapshot (`{ status?, progress?, summary?, thumbnailUrl?, updatedAt? }`) for live status views and offscreen freezing. |
| `window.domios.resize(heightPx)` | Optional one-time initial height request clamped to `[min, max]` while the chat is not scrolling; ignored on subsequent ticks. |

Call `window.domios.ready()` once mounted (within 10s), and subscribe to `--ct-*` theme vars via `window.domios.onTheme(...)` as usual. If a mounted embed does not call `ready()` within the 10s failure bound, the host tears down its iframe, frees the live slot, and shows a calm fallback card with a manual **Retry** button (never auto-retrying in a loop).

---

## 4. Lifecycle, Budget & Live Status Rules

### Global Embed Manager (All Chat Tabs)
- **Global live cap:** at most **6 live embed iframes** across all open chat tabs combined, so 3–4+ stacked embeds in one reply remain live simultaneously when visible.
- **Scroll-idle mounting (no timer polling):** embeds mount only when intersecting the viewport **and** the chat reports scroll idle (`!userScrolling` / `scrollend`). Fast flick-scrolling past dozens of embeds mounts nothing.
- **Immediate teardown & LRU eviction:**
  - Scrolling an embed offscreen or switching to another chat tab (`active === false`) tears down its iframe immediately, freeing memory, network connections, and listeners, and leaves a static placeholder at the **exact reserved height**.
  - When more than 6 embeds are visible simultaneously, the 6 most-recently-used embeds remain live; overflow cards show the last frozen snapshot or a calm view card (never raw params) with a quiet **Show** click action that LRU-evicts the oldest live embed.
- **Zero height jump:** height is locked to `clamp(block.height ?? view.height.default ?? 260, view.height.min, view.height.max)` (or the one-time accepted initial `resize()` snapshot, remembered per embed slot). Unloading and reloading on return produce **0 px** height delta.
- **Expect teardown & remount:** embeds must hydrate cleanly from URL/params + app API on every mount without relying on long-lived iframe memory.

### Live Status Views (`live: true`)
- Apps push compact progress updates via `window.domios.embedState({ status, progress, summary, thumbnailUrl })` (or fetch from their own API while mounted and call `embedState` so the host has a fresh freeze snapshot):
  - `status`: string `<= 160` chars (e.g. `"Stage 2 · 48% · ~7 min"`).
  - `progress`: optional finite number `0..=100` (or `null`).
  - `summary`: optional string `<= 240` chars.
  - `thumbnailUrl`: optional same-origin app URL (e.g. `window.domios.apiUrl("jobs/rnd_16/thumb.jpg")`) or small image `data:` URI (`<= 64 KiB`).
- **Host throttle (~1–2 Hz):** visible updates are rate-limited to at most 1 per `throttle_ms` (min `500` ms).
- **Offscreen freeze:** once offscreen or in a background tab, the iframe is torn down (zero network or timer churn) and the static placeholder displays the **last accepted snapshot** (status, progress bar, thumbnail) inside the exact locked height.
- **Fixed height on ticks:** progress ticks never alter embed height (`contain: strict; overflow: hidden`).

### Media & Short Clip Preview Rule
- **Poster frame first:** embed views presenting video or animated clips must render a static poster thumbnail first (`<img>` or poster frame).
- **Click-to-load video:** attach/load `<video>` only after an explicit owner play click. Do not preload video streams or rely on autoplay (embed iframes omit `allow="autoplay"`).
- **Automatic offscreen cleanup:** scrolling away tears down the iframe, stopping playback and releasing decoders/buffers automatically.

---

## 5. Actions, Deep Links, Fallback & Authority

### Agent Actions (`window.domios.action`)
Call inside a direct user click handler:
```js
window.domios.action("approve", {
  label: "Approve S03",
  project: "teaser",
  shotId: "S03",
});
```
- **Host verification:** requires `readOnly === false`, host-observed transient user activation inside the focused visible frame, and a **one-in-flight guard** per embed until the tracked send settles (no sleep/cooldown timers).
- **Owner chat delivery:** sends a tracked owner message to the agent tab that posted the `<ds-app>` block. The owner bubble displays the clean human `label` (`Approve S03`) with a small collapsed **"Embed action"** chip holding the structured metadata (`app`, `view`, `action`, JSON) — never raw JSON in the bubble — while the agent receives both the label and structured payload.

### Deep Link to Full App (`window.domios.openApp`)
Call inside a direct user click handler:
```js
await window.domios.openApp("video-studio", {
  object: "S03",
  payload: { project: "teaser", view: "shots" },
});
```
Uses Domios's existing `POST /api/apps/open-link` / `onHandle("open", ...)` path, reusing or launching the app in the same scope and restoring its placement.

### Fallback Cards & Read-Only Authority
- **Stopped app:** renders a calm card (`"<App Title> · <View Title>"` + compact param summary) at the reserved height with a **Launch & load** button (never auto-launches app backends on scroll).
- **Not installed / unknown view / invalid params:** clear card with status dot, param summary, collapsible error details (for invalid params), and **Open in app** / **Open Apps** action.
- **Remote / Read-only (`embed.readOnly === true`):** Owner Mesh sessions proxy via `/mesh-apps/<peer_id>/<app_id>/...` with `isRemoteMesh: true`. Viewers lacking authority receive `readOnly: true` in `domios:init`; the embed must disable/hide mutating controls, and the host refuses `domios:action`, `domios:send`, `domios:open-app`, `domios:reveal`, and Launch buttons.
