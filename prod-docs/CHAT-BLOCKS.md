# Chat blocks

Inline references use explicit markers: `<domios type="task" id="task_xxx" plan="pl_xxx" />`,
`<domios type="plan" id="pl_xxx" />`, `<domios type="section" id="sec_xxx" plan="pl_xxx" />`,
`<domios type="tab" id="TAB_ID" />`, or `<domios type="tab" id="TAB_ID" peer="PEER" />`
(equivalently `<domios type="tab" id="mesh:PEER/TAB_ID" />`) for a remote mesh tab.
Use the installation ID printed in parentheses by `domios mesh peers` for `PEER`.
Use the remote tab ID from `domios tab list --mesh <instance-name>` for `TAB_ID`, or its unique prefix.
A unique instance ID, advertised or configured instance name, named DEV instance, or machine display name also resolves.
An ambiguous reference shows an inactive label. Use the full installation and tab IDs to disambiguate.
Tasks may omit `plan` when their canonical id is known. Bare ids remain text;
incomplete or malformed `<domios` tags render as literal text; markers inside code remain
code. The @ menu inserts markers. Embed a YouTube video inline with
`<domios type="youtube" id="VIDEO_ID" [start="123"] [title="..."] />` (or `url="https://youtu.be/..."`;
renders a lightweight click-to-play poster until clicked).

## Cards for what you created

After you create a Team, plan, workspace or Workspace App, show it to the user
with its marker alone on its own line. It renders a live card: a Team shows its
name, goal, members with role, model and state, its workspace and active plan
with progress, and Open team / Open board. A plan shows its goal and task
progress, a workspace its folder and size, an app its purpose and whether it is
running. The same marker inside a sentence renders a chip.

```text
Here is the Team I created for you:

<domios type="team" id="team_xxx" />
```

Use `<domios type="plan" id="pl_xxx" />`, `<domios type="workspace" id="WORKSPACE_ID" />`
or `<domios type="app" id="APP_ID" />` the same way. Post the app id that
`domios app` printed, not its slug: a slug shared by apps in several workspaces
or Teams shows as ambiguous. When you run on a
mesh peer, a bare id resolves on your machine, so the owner sees the same live
card from theirs. To show something on another paired machine, add
`peer="PEER"` (its id or machine name). If that machine is offline or
unreachable, the card says so and names it.
A missing or closed one shows that plainly, so post the card right after
creating it, with the id the CLI printed. A marker in a list item, quote or
table stays a chip.

A chat block is a live card for a Domios object. Use a complete typed tag at a
Markdown block boundary, outside code, quotes, lists and context/handoff excerpts.
Several complete tags on separate lines render as stacked cards. Incomplete,
malformed and untrusted tags stay inert. Examples inside code fences stay code.

```text
<ds-guide section="messenger-plugins" />
<ds-plugin id="telegram-client" />
<ds-plugin id="teams-client" />
<ds-connect bridge="telegram" />
```

Attributes are unique lower-case names with quoted values. Escape `&`, `"`, `<`
and `>` in values as entities; entities decode once. JSON arrays carry galleries,
choices, task refs and statuses. Backslashes in path attributes are literal;
backslashes inside JSON follow JSON escaping. No aliases or history rewrites exist.

Every block shares one frame: an icon, a title and a status chip; a one-line
summary with a Details toggle; an actions row; and extras to ask about it in
the composer, pin it to the tab's side panel, and open its full page. The card
reads the real state when it appears and follows it afterwards, so it never
shows a stale snapshot. Showing a card changes nothing:
every action runs only when the user clicks it, risky actions ask first, and
the result appears in the card.

Answer the user's question directly. Add a card when it provides a useful next
step and its target is verified. For example, a missing plugin can have an
install card. Never say a plugin is installed when its card shows otherwise.
General offers a Guide only on explicit request. A topic mentioned in an
ongoing conversation does not restart the introduction.

| Block | When to use |
|---|---|
| `<ds-guide section="SECTION_ID" />` | Point the user at an in-app Guide section that explains a feature or a setup. |
| `<ds-plugin id="PLUGIN_ID" />` | Offer a plugin the user may need, with its install status and an Install, Update or Open button. |
| `<ds-connect bridge="BRIDGE_ID" />` | Show whether a messenger bridge is connected, and let the user connect it in place. |
| `<ds-setting key="plugins.example.enabled" />` | Show one setting with its current value, so the user can change it in place. |
| `<ds-choice options='["Ship it","Hold"]' />` | Ask a question with tappable answers instead of asking the user to type one. |
| `<ds-agent tab="TAB_ID" />` | Show an agent's live state, current task, and Open and Stop controls. |
| `<ds-job ref="JOB_ID_OR_NAME" />` | Show a Cron or Blueprint with its schedule and last result, and Run now, Pause or Resume. |
| `<ds-checklist id="getting-started" />` | Show a setup checklist with automatic progress when the user asks for one. |
| `<ds-tasks plan="pl_example" />` | Show plan tasks grouped by status, live from the plan. |
| `<ds-canvas src="ABSOLUTE_PATH.canvas.json" />` | Show a read-only `domios.canvas/2` snapshot of images, media, 3D, compare, HTML cards and notes; use `domios canvas` (`domios docs CANVAS`) for live collaborative boards. |
| `<ds-audio src="ABSOLUTE_PATH" label="..." meta="..." />` | Play an audio clip or voice audition inline with Range streaming. |
| `<ds-video src="ABSOLUTE_PATH" poster="..." label="..." meta="..." />` | Play a video render inline with Range streaming, offscreen auto-pause and side inspector. |
| `<ds-model3d src="ABSOLUTE_PATH.glb" poster="..." clip="..." label="..." meta="..." />` | Preview an animated 3D `.glb` model with click-to-mount WebGL, NLA clips and side inspector. |
| `<ds-compare before="ABS_A" after="ABS_B" label="..." />` | Compare two raster images with an interactive before/after wipe slider and side inspector. |
| `<ds-appearance id="PROPOSAL_ID" machine="INSTALLATION_ID" />` | Show a saved Appearance Lab proposal with its preview, measured contrast and owner actions. |
| `<ds-app app="APP_SLUG" view="VIEW_ID" params='{...}' />` | Embed a live, interactive or live-status slice of a Workspace App declared in its manifest. |

## `ds-guide`

Renders the Guide section's title and summary with an Open guide action that
opens Settings > Guide, scrolls to the section and focuses its heading. An
unknown id shows a notice and opens the first section. Useful ids include
`overview`, `agents`, `memory`, `supporter-agent`, `mesh`, `blueprints` (turn a
repeated check into a Blueprint), `messengers` (the Telegram bot bridge in
Settings > General > Messengers), `phone` (answer agents
from a Telegram bot) and `messenger-plugins` (let agents use the owner's
Telegram and Teams accounts).

## `ds-plugin`

The id is the plugin id from `domios plugin list` or a channel, such as
`telegram-client`; ids use lowercase letters, digits, `.`, `_` and `-`. The card
shows the plugin's icon, name and one-line outcome, and a status chip:
Installed, Update available or Not installed. Install and Update use the same
path and permissions as the Plugins view and run only on the user's click;
installed plugins with a page offer Open. Open in Plugins shows the full plugin
page. An id that no channel lists renders a small "not found" note, so check
the id before emitting it.

## `ds-connect`

The id names a messenger bridge; `telegram` is the one available today. The
card shows Connected (with the bot it acts as), Connecting, Not responding or
Not connected. When it is not connected, the user pastes the @BotFather token
into the card and presses Connect: the token goes to the secret store, never to
a config file or the chat, and the bridge starts. A saved token connects
without being entered again. Disconnect asks first and keeps the token. Open
Messengers settings shows Settings > General > Messengers, where allowed users
live. Never ask the user to paste a token into the chat; offer this card.

## `ds-setting`

The key is a dot path into the config, the same one `domios config set`
takes, for a setting that a plugin or agent provider declares in its settings
schema: `plugins.<plugin-id>.<key>` or `agents.<provider-id>.<key>`. The card
shows the setting's label and description from the schema and a control for its
type: a switch for a boolean, side-by-side options or a list for a choice, minus
and plus buttons for a number, and a field with Save for text. A change is
written once, through the config set path, when the user clicks; a change made
elsewhere shows in the card. Secrets, tokens, keys and any key the schema does
not declare render a muted "not available" note, so use the setting's exact
schema key.
## `ds-choice`

Put the question in a lead sentence, then a tag such as
`<ds-choice options='["Ship it","Hold","Ask me later"]' />`. Use 2 to 8 distinct
answers of at most 80 characters. JSON escapes preserve literal bars and quotes;
labels normalize whitespace and compare without case. Invalid choices stay inert.
A tap sends that label once, as the user's own reply in this
chat, exactly as if they had typed it; the other answers then disable and the
card shows the choice. A reply the user types instead closes the question. The
card is tied to its message, so it is never pinned, and it sends nothing in any
other view. Act on the reply you receive, not on the card.

For General's introduction only, add `variant="first-run"` with exactly two or
four localized labels. Four labels cover 3D and animation, development, video
and audio, then other. This presents compact tiles with fixed icons, four across when space
allows and two across on narrow screens. It preserves the same one-reply and
typed-answer behavior. Two labels present calm action pills, each full width on
narrow screens, with no header, hint or technical disclosure. After an area
selection, explain how to achieve a relevant result in Domios. Add a second
card only if two actions help the user decide. Do not supply icon attributes or markup, or promise
unverified tools. Choices outside the introduction omit this variant.

## `ds-agent`

The argument is a tab id or its 8-character prefix, as `domios tab list` and
routing markers show it. The card shows the agent's name, role, provider or
model, state (Working, Idle, Waiting for you, Starting or Not running) and the
plan task it is bound to, following them live. Open focuses the tab; Stop, shown
only while the agent works, asks first and then interrupts the current turn
like `domios tab stop`. A tab that has closed renders a "not found" note.

## `ds-job`

The argument is a Cron id or a Blueprint id from `domios cron list` or the
Jobs view; an exact name works when it names one job. The card shows the
schedule, the next run, the last result and the state. A Cron offers Run now,
and Pause or Resume after a confirmation; a running job offers a confirmed
Stop. Blueprints start from their own trigger, so their card offers only Stop
while running. Open in Jobs shows the full job.

## `ds-checklist`

`getting-started` lists first steps: start an agent, connect a phone, install
a plugin, create a Blueprint and save a memory. Each step ticks from real state
when it is done, and an unfinished step offers one click: a deep link, or a
nested block such as `<ds-guide section="phone" />`. Offer it to a new user or when they ask
how to begin.

## `ds-tasks`

Use an explicit plan, with optional typed refs and status arrays:

```text
<ds-tasks plan="pl_example" refs='["COD-1","task_example"]' statuses='["in_progress","blocked"]' />
```

With neither filter, the card shows every task except cancelled ones. Statuses
include `in_progress`, `in_review`, `blocked`, `todo`, `pending`, `paused`, `done`
and `cancelled`; pending and paused group under To do. Rows show executor, model
and progress live and open the task on click; Open plan opens the plan.

In the composer, a complete `<ds-tasks />` may omit the plan only while Domios
resolves the composing tab's Team/workspace plan. Missing scope refuses sending;
the delivered tag always has an explicit plan. The composer expands selection to
a paired snapshot with strict JSON and keeps detached rows if a task disappears:

```text
<ds-tasks plan="pl_example">{"title":"Example","items":[{"id":"task_example","key":"COD-1","status":"pending","name":"A task"}]}</ds-tasks>
```

## `ds-canvas`

A canvas puts several visuals in one frame: before and after screenshots, an
HTML mock beside a note, or design options under named views. Keep the board in
a `NAME.canvas.json` file and show it with a self-closing tag:

```text
<ds-canvas src="/absolute/board.canvas.json" view="compare" />
```

A minimal board file starts with `"format": "domios.canvas/2"` as its first
field and can mix screenshots, sandboxed HTML cards, notes, and named regions:

```json
{
  "format": "domios.canvas/2",
  "title": "Header options",
  "revision": 1,
  "regions": [
    {"id": "ui", "name": "UI", "owner_label": "Milo", "x": 0, "y": 0, "w": 1200, "h": 520}
  ],
  "items": [
    {"kind": "image", "src": "/absolute/before.png", "x": 24, "y": 48, "w": 640, "h": 400, "region": "ui", "author": {"label": "Milo"}},
    {"kind": "html", "html": "<div class='p-4'>Option B</div>", "x": 688, "y": 48, "w": 480, "h": 400, "region": "ui"},
    {"kind": "note", "markdown": "**A** is calmer, **B** is denser."}
  ],
  "views": [{"name": "compare", "x": 0, "y": 0, "w": 1200, "h": 520}]
}
```

A canvas file has up to 64 items and up to 32 named `regions`. `kind` is:

- `image`, `page`, `document`, `audio`, `video`, or `model3d` with an absolute `src` (media items may also include optional `poster`, `clip`, `label`, and `meta` matching their standalone chat blocks);
- `compare` with absolute `before` and `after` raster image paths (plus optional `label` and `meta`);
- `html` with an `html` body that runs in the same sandbox as `ds-html`; or
- `note` with `markdown`.

Every item may add an `id` (letters, digits, `_` and `-`), a `title`, `region`
(referencing a region id), `author` (`{ "tab_id"?: "...", "label": "..." }`),
and `x`, `y`, `w` and `h` in canvas pixels. Give `x` and `y` together; items
without both flow into rows below the placed ones at a default size. Up to 16
`views` name rectangles, and up to 32 `regions` (`{ id, name, owner_tab_id?, owner_label?, x, y, w, h, color? }`)
frame collaborative areas. Unknown fields, relative paths and duplicate ids or
view names make the canvas invalid. The file is limited to 200,000 bytes, and
its file items count toward the message's 32 file previews.

In the chat the canvas shows a static preview about 320px high that never pans
or zooms; click it or press Enter to open the read-only fullscreen canvas with
Fit, zoom, pan, region frames, author attribution, and a pager that steps
through views and regions (or through items when there are none). Click an item
to select it: a selected HTML item or document takes the pointer and wheel, and
Escape returns to the canvas. HTML items load only while visible, and at most 4
run at once; the rest show their title until selected. An item that cannot load
shows one quiet sentence with its cause under Details. Legacy `domios.canvas/1`
files, unknown format versions, missing format headers, and malformed JSON are
refused calmly with `"This board uses an old format and cannot be shown."` and
never crash chat or the Canvas App. Notes are Markdown only, so ds tags inside
them stay text. Mesh delivery does not transfer canvas files, so a canvas sent
to another machine shows those items as unavailable.

In the opened viewer, Space+drag or middle-button drag pans from anywhere on
the board, including over items. Primary-button drag on empty board space also
pans. Space keeps its normal meaning while an HTML item has focus. The static
chat preview does not pan or zoom.

### Canvas files and multi-agent boards

A standalone board snapshot belongs in a `NAME.canvas.json` file:

```text
<ds-canvas src="/absolute/board.canvas.json" view="compare" />
```

Name the file `NAME.canvas.json`. Don't use a bare `.canvas`, which is another
format. The file's first field MUST be `"format": "domios.canvas/2"`, followed
by the board fields, up to 200,000 bytes in all:

```json
{
  "format": "domios.canvas/2",
  "title": "Header options",
  "revision": 1,
  "regions": [],
  "items": [
    {"id": "a", "kind": "image", "src": "/absolute/a.png", "x": 0, "y": 0, "w": 640, "h": 400},
    {"id": "n", "kind": "note", "markdown": "**A** is calmer.", "x": 0, "y": 440, "w": 640, "h": 120}
  ]
}
```

Legacy `domios.canvas/1` files, files without the `"format"` header first,
unknown major versions, and malformed JSON are not migrated or read — both chat
`<ds-canvas>` and the Core Canvas App display `"This board uses an old format and cannot be shown."`.
`view` is optional and opens the board on that named view. The file follows the same rules as `ds-document`: the tab
must reference it, private paths stay refused, and mesh delivery copies the
file itself but not its items. Its items need no reference of their own, but
private paths still apply to them. The file also appears in the tab's file
list.

`<ds-canvas>` blocks in chat are read-only snapshots. For live interactive
editing and multi-agent collaboration, use `domios canvas` (the CANVAS guide)
or launch the preinstalled Core Canvas App (`domios app launch canvas --scope team|tab|general`).
Mutations flow exclusively through the daemon-serialized ops API (`POST /api/canvas/boards/{id}/ops`
with `expected_revision` / `If-Match`, `POST /api/canvas/boards/{id}/regions/claim`,
and `GET /api/canvas/boards/{id}/export`). Stale revisions return `409 Conflict`
with `{ current_revision, board }`, cross-agent mutations return `403 region_owned_by_another_tab`,
and committed ops stream immediately to open Canvas App views over SSE.

## File previews and HTML

Use `<ds-image src="ABSOLUTE_PATH" />`, `<ds-page src="ABSOLUTE_PATH" />` or
`<ds-document src="ABSOLUTE_PATH" />` at a block boundary. `<ds-document>` renders Markdown,
PDF (on click, up to 32 MiB when a built-in viewer is available),
syntax-highlighted code, and interactive tables for `.csv`, `.tsv`, and JSON arrays of objects
(sticky headers, click-to-sort columns, instant row filter, right-aligned numeric columns,
bounded row pagination, and a Raw toggle). Binary `.xlsx`/`.xls` files are grouped under Tables
in the Documents panel and should be revealed externally or exported to `.csv`/`.tsv` for inline
inspection. Inline HTML executes
only as `<ds-html>HTML body</ds-html>`; HTML code fences stay copyable code.
Only the complete matching outer close in HTML data state commits the body;
quoted attrs, comments, raw text and inner slash closes cannot terminate it.
Nested ds-html containers are invalid; ds-looking elements inside HTML are inert.

The owner's authenticated desktop, web and phone clients can preview ordinary
supported local files in any folder on any local disk, including pictures,
documents, HTML pages, media, 3D and canvas files. No message needs to name the
file, including when the owner views a chat on another of their computers.
The server judges the credential and authenticated relay origin, never a
client-supplied owner flag. Local file URLs and URL-shaped drive paths normalize
before validation (`file:///B:/folder/image%20name.png`, `/B:/folder/image.png`).
Percent escapes decode only in file URLs; raw paths keep literal percent signs.
Only the Windows host of the file removes a leading drive slash; Unix hosts keep it.
SSH, cloud and browser credentials, key stores, Domios secret/state storage,
`.env` files and configured private roots stay closed. Network/UNC and device
paths remain refused, including link targets before they are followed. Owner
reads through ordinary local links remain available. HTML stays sandboxed without network or file access,
and format, size and count limits stay in force. This read permission grants no writes.

Other viewers and callers keep their existing scope: Neighbors, contacts,
share guests, plugin/app views, agents' tab credentials and a peer acting
by itself do not get the owner's access. For an agent reading its own tab,
files in its own pad and working directory preview without a message reference.
Key and sign-in files (such as `.env*`, `id_rsa*`), anything in a folder such as
`secrets` or `credentials`, data or config files named after a secret, and paths
through a link inside the folder need the chat to name them. A word such as
`token` in the name of a picture, media or source file does not matter, and
program code in a folder such as `src/password` opens too. A picture or media
file never opens as a document, except an SVG or glTF file the chat names. A working directory that is a local drive
root, the home folder, or a private folder of it (such as `~/.ssh`, `~/.config`),
or is inside `.git` or Domios data, gives no such right; name the file in the
chat instead. `<ds-compare>` images have no byte limit; `<ds-image>` accepts PNG and
JPEG up to 150 MB and 100 megapixels, other image formats up to 10 MB. A
refused card names the reason and offers Retry.

For restricted callers, a referenced PNG, JPEG, GIF, WebP or SVG can render directly
from any local agent pad. A tab-to-tab send on one host shares file cards
from the sender's own pad with the recipient's chat in the owner's UI,
including over Mesh. A shared canvas can read its items from the sender's
pad when they were named at send time. Shares allow preview reads until
either tab closes.

Use `domios send --tab ID --attach FILE` to add a pad-relative file card.
Repeat `--attach` for several files. Add `--copy` to snapshot the attachments
and their canvas items into the receiving tab's pad inbox.

For a cross-host send, write a file card with an absolute sender pad path in
the message and use `domios send --mesh PEER --tab ID --from-pad MESSAGE.md`.
Both `--attach` and `--copy` require local tabs. Mesh file cards use the target
host's attachment storage.

Paths belong to the machine authoring the message. A mesh tab send, delayed send
or mesh-routed agent report transfers these files to the target tab's host
before delivering the message, then replaces file-card path attributes with the returned
target-local paths. A failed transfer refuses delivery; it never reads a
same-named file on the receiving machine. A chat message shows at
most 32 file previews, plus 256 files in `<ds-compare>`, audio, video and 3D
cards; a message sent to another tab carries at most 32 in all. Mesh transfers retain the 25 MiB attachment bound. Preview limits
are 200,000 bytes for HTML, 1,000,000 bytes for documents and 10 MiB for
GIF, WebP and SVG. PNG and JPEG previews use bounded host thumbnails.
Notification previews require the originating tab identity.

A gallery uses a JSON array of 1 to 32 absolute paths, with exactly one of
`src` or `sources`:

```text
<ds-image sources='["/absolute/path/first image.png","/absolute/path/second image.png"]' />
```

A gallery shows at most 32 images and loads them progressively. Unavailable
images retain a tile with the refusal reason. Fullscreen opens a zoomable canvas
inside the Domios window. Wheel zooms images; plain scroll pans Mermaid.
Ctrl/Cmd+wheel or pinch zooms either viewer, and dragging pans. Double-click or
double-tap fits the set. Previous/next arrows or a horizontal swipe fly to an
image; select an image to focus it, or use Show all to fit the gallery. Late image
loads preserve your chosen view. Reset restores 100% scale. Focus the canvas to use arrow keys for gallery navigation or diagram pan, +/- to zoom, 0 for 100%,
and Home to fit. Mermaid remains vector artwork at every zoom.

## Rich media, 3D and compare blocks

Use passive media blocks at a Markdown block boundary to play audio, video, animated 3D `.glb`
models, and interactive before/after comparisons directly in chat. All four blocks support optional
`label`, `meta`, `caption`, and `title` attributes. Media blocks are display and inspection blocks
with no inline pick button; ask the user to choose with a standalone `<ds-choice>` block.

### `ds-audio`

```text
<ds-audio src="/absolute/take-02.wav" label="Take 2 — warm baritone" meta="0:14 · 48kHz WAV" />
```

Renders an inline audio player with `preload="metadata"`, play/pause, scrub timeline, duration, and
card actions menu. Adjacent `<ds-audio>` cards group cleanly for side-by-side voice auditions.
Starting any `<ds-audio>` or `<ds-video>` pauses all other active audio/video players.

### `ds-video`

```text
<ds-video src="/absolute/shot-04.mp4" poster="/absolute/shot-04-poster.png" label="Shot 04 — final grade" meta="9:16 · 1080x1920" />
```

Renders a Range-streamed `<video controls>` player with `preload="metadata"`, optional `poster`
thumbnail, steady locked inline aspect frame, single active playback, automatic pause when scrolled
out of view, fullscreen lightbox, and an **Inspect** button.

### `ds-model3d`

```text
<ds-model3d src="/absolute/hero-rig.glb" poster="/absolute/hero-thumb.png" clip="Idle_Loop" label="Hero rig v3" meta="12k tris · 3 NLA clips" />
```

Renders a lightweight **click-to-mount** preview card (`poster` image or 3D placeholder, play/mount
trigger, fullscreen lightbox, and **Inspect** button). Chat never auto-mounts WebGL while scrolling.

Clicking the card loads the interactive Three.js `.glb` viewer on demand with orbit controls,
embedded **NLA animation clips** (`clip` picks the default clip; an in-viewer clip selector and
play/pause switch clips live), lighting presets (`Studio`, `Bright`, `Deakins`), and shading modes
(`PBR`, `Clay`, `Wire`). At most one WebGL context is active at a time: mounting another 3D viewer
or scrolling the active one offscreen captures a canvas snapshot into an image and disposes the
renderer, geometries, materials, and textures.

### `ds-compare`

```text
<ds-compare before="/absolute/before.png" after="/absolute/after.png" label="Denoise pass" meta="Before / After" />
```

Requires absolute `before` and `after` raster image paths. Renders an interactive wipe slider
supporting pointer drag and keyboard `ArrowLeft`/`ArrowRight`, fullscreen lightbox, and an
**Inspect** button.

### Right-side inspector

Clicking **Inspect** on `<ds-model3d>`, `<ds-video>`, or `<ds-compare>` opens the persistent
right-side panel with the live interactive inspector while keeping the chat open on the left.

### Passive media streaming vs sandboxed HTML/SVG

Passive media (`audio`, `video`, `model3d` `.glb`, and raster images for `compare` and `poster`)
streams directly over HTTP Range requests (`200`, `206`, `416`, `Accept-Ranges: bytes`,
`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`) using short-lived opaque capability
leases instead of base64-in-DOM or Bearer tokens in URLs.

- **Allowed passive MIME types:** `audio/{mpeg,wav,ogg,mp4,webm,flac}`,
  `video/{mp4,webm,quicktime}`, `model/gltf-binary` (`.glb`), and raster
  `image/{png,jpeg,gif,webp,avif,bmp}`.
- **Strict HTML/SVG isolation:** `text/html` and `image/svg+xml` are refused on the passive media
  stream and stay isolated in sandboxed `<ds-html>` / `<ds-page>` / image preview paths.
- **Path authorization:** Referenced passive media works from the tab's AgentPad, cross-tab
  AgentPads, and non-secret host working folders. Canonicalization, symlink/traversal checks, and
  secret-path denylists (`~/.ssh`, `.env*`, `*token*`, `*key*`, `.domios*` outside `agent-pads`)
  remain enforced.
- **Mesh streaming:** Remote Mesh tabs stream passive media on demand with Range header forwarding
  and chunked piping (no full-file buffering or upfront cross-host copy required).

## `ds-app`

Embeds a named, manifest-declared view of a Workspace App inside a chat message:

```text
<ds-app app="canvas" view="board" params='{"boardId":"brd_1a2b3c4d"}' />
<ds-app app="video-studio" view="shots" params='{"project":"teaser","ids":["S01","S03"]}' />
```

Discover an app's declared views and parameter schemas with `domios app embeds <slug>` (view IDs also
appear in `domios capabilities`). Attributes:

- `app` (required): lowercase app slug visible in the tab's scope (`tab`, `team`, or `general`).
- `view` (required): declared embed `id` from the app's `domios-app.json` `"embeds"` list.
- `params` (optional): JSON object (default `{}`, max 4096 UTF-8 bytes, max depth 6) validated against the view's declared JSON Schema.
- `title` (optional): short label override (`<= 120` chars).
- `height` (optional): integer CSS px hint (`80..=640`), clamped to the view's declared `[min, max]`.

Each embed runs on the app's own isolated loopback origin (or Owner Mesh proxy) inside a sandboxed
iframe (`allow-scripts allow-same-origin allow-forms`) using the `domios.app/1` bridge. A single
global embed manager enforces a cap of 3 live embed iframes across all tabs, mounts only when visible
and scroll-idle, immediately tears down offscreen and background-tab embeds to exact-height static
placeholders (freezing live status views to their last throttled snapshot with zero height change),
and maps interactive `window.domios.action(...)` clicks to tracked owner replies (rendering a compact
collapsed "Embed action" chip in the owner bubble) or `window.domios.openApp(...)` deep links. When
an app is stopped or unavailable, the block shows a calm fallback card with a **Launch & load** or
**Open** action rather than auto-launching app backends while scrolling.

<!-- revision: 40 -->
