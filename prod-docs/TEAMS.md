# Team templates

Every Team starts from a template: the builtin default unless one is named. A template is an ATP package (`domios docs TEAM-FORMAT`): one `roles` map whose every role has a `kind` (manager or worker) and its own instructions, plus what travels with them (files, memory, skills, Blueprints). Team registrations recommend specialists; builtin Workers remain available even when the package omits them. Only the `with_team` managers start with the Team; every other role is registered and started on demand through ordinary `--role`.

## Choose a template

Ask recall before you start a Team for a goal:

```
domios team recall "<what the owner wants done>"
```

It returns the best matches first and always the builtin default as the fallback; when nothing fits, use the default. `domios team template list` lists builtins, subscribed channel teams and saved templates (My templates); `domios team template preview <name>` shows what one starts, asks for and brings. `domios team delete-template <name>[@version]` removes a saved one.

## Team channels

The official `domios-teams` channel is always present and cannot be removed. It refreshes once at daemon startup and on explicit refresh. Its checked, compatible packages are trusted like bundled builtins and need no consent. An official package replaces a bundled builtin only when its version is strictly newer; the summary names its channel and bundled version. The bundled copy remains the offline floor if the channel is unavailable or unsuitable. Updates affect new starts; a running Team keeps its registered template version and instructions.

```
domios team channel list
domios team channel add <url> --name <channel-name>
domios team channel refresh <channel-name>
domios team channel refresh
domios team channel remove <channel-name>
```

Adding a community channel fetches it once. Community channels then stay frozen until the owner explicitly refreshes them; refresh without a name explicitly refreshes all channels. Their teams appear in the same list, preview and recall catalog with their channel name and unverified provenance. Starting requires consent once per exact package (name, version and content hash); changing the version or contents asks again. Community packages cannot claim `dev.domios/*`. Channel refreshes never modify My templates, and a saved template takes precedence over a same-name community package.

Channel status reports its last refresh outcome, how many of its teams this Domios can use, and every skipped entry. A refused add or refresh carries a stable `code` (`folder_not_found`, `not_a_repository`, `not_found`, `access_denied`, `unreachable`, `integrity_failed`, `not_a_channel`, `already_registered`, `fetch_failed`) with a plain message. A local path is recognised by its spelling, so a missing folder is reported as missing, never cloned. Entries with invalid ATP packages, mismatched name/version or a newer required Domios version are skipped. A failed fetch or invalid channel index preserves the previous cache. Channels accept local directories, git repositories and published `.tar.gz` archives with `.sha256` sidecars. `CODETERM_TEAM_CHANNEL_URL` overrides the official source for an installation.

## Start a Team

```
domios workspace list
domios team pair --orchestrator <provider[:model]> --planner <provider[:model]> --workspace <workspace-id> [--template <name>]
domios send "<objective>" --tab <orchestrator-tab-id>
```

Without `--template` the standard pair starts from the default. Send the objective directly; the Team reports back to you.

- **Managers without a model** in the template are chosen at start. When the owner did not name one, the start returns `needs_choice` with the candidates; ask with `domios notify send "<question>" --level action_needed --choice "<model>"` (one `--choice` per candidate) and start again with the tapped model. Never pick for the owner.
- **Workers without a model** use the normal Worker defaults when they are dispatched.
- **The simple local form** comes first: the template, the manager models and the inputs. Where a role runs and what the template asks for (network, repo writes, shell, browser, secrets, tools, scripts) appear only when the template declares them or this machine lacks something.
- **Consent** is required for community channel, imported or friend-shared packages, once per exact package (name, version and content hash). Builtin templates and templates saved by you or your agents on this machine need no consent; their declared permissions stay visible in the form and About > Permissions. A received template has zero grants and never starts by itself.
- **Payload**: files land in the Team's knowledge directory (`<data dir>/teams/<team-id>/knowledge/`) and are listed with their descriptions in the roles that use them; memory is saved to mem with the Team as its source; skills become skills of the Team's plan; automation becomes the Team's Blueprints, imported stopped under its Orchestrator (start one when the Team needs it). The owner may opt out of any item in the preview.
- A remote role runs on a paired peer Main that admits the start there; the owner consents on that peer (see *Peer Mains*).

- `domios team template preview <name>` shows what a template starts, asks for and brings. When it needs consent it prints a `decision_id`.
- `domios team template start <name> --orchestrator <provider[:model]> --planner <provider[:model]> [--input key=value] [--secret NAME=entry] [--opt-out item] [--decision <decision_id>]` starts it; `--team <team-id>` re-runs it on an existing Team and adds only missing registrations.

A start that cannot begin changes nothing and answers `template_start` with a typed result:
- `needs_choice`: a manager has no model. Ask the owner with `domios notify send "Choose a model" --level action_needed --choice "<harness:model>"` (one `--choice` per listed alternative), then start again with the chosen model.
- `refused`: `missing_inputs` (pass them), `consent_required` (preview, show the owner what it asks for, start with the issued `decision_id` only after they agree), `not_found` or `invalid_package`.
- `manager_failed`: a manager could not start; report the reason and choices to the owner. Nothing is retried for you.

After the Orchestrator is up, anything else that fails reaches the Orchestrator once as a summary with a line per role.

Good to know:
- Accepted package consent is remembered across Domios restarts. Starting the same imported or shared package again needs no `--decision`; a changed version or content requires fresh consent. Preview decision IDs are temporary: if you have not accepted a package before restarting, preview it again.
- A reasoning effort the chosen model does not offer runs at the nearest level it does offer instead of being refused.
- Manager models are checked before anything is created: a harness that is not installed, signed in or within quota answers `needs_choice` and no Tab or Team appears.
- A curator manager with `start: {schedule: "<min>..<max>"}` sets how often the Curator visits, kept within 45m..2h; owner Auto, Heartbeat and Off modes still decide whether it runs. A Team without a scheduled curator has no Curator rounds. A schedule on any other role is refused at preview and start with `schedule_unsupported_role`.
- Every Team starts with its Orchestrator. A Planner starts only when the template lists a `planner` manager that starts with the Team; without one the Orchestrator drafts the plan itself. Other `with_team` managers, custom ones included, join at start.
- `refused` can also be `schedule_unsupported_role` or `host_owned_role` (`watcher` and `general_agent` are Domios names, never package roles).
- `domios team check <path>` validates a package; TEAM-FORMAT (linked above) defines its format.

`domios role list --team <team-id>` shows the Team's registered recommendations, each with its kind, its Domios authority (a built-in manager's, or none) and the package it comes from; `domios role show <name> --team <team-id>` renders one. A Team with no registrations is the builtin default package as a whole. A Team keeps the template version it started from: saving or importing a newer version never changes an active Team.

## Roles at run time

To update a pinned built-in manager's instructions from this binary's shipped default:

```
domios role sync curator --team <team-id> --preview
domios role sync curator --team <team-id> --apply --current-hash <current-hash> --replacement-hash <replacement-hash>
```

Preview shows the diff, SHA-256 hashes (base64url), source package and effective time. Apply asks the owner to choose **Sync** or **Cancel** in a host notification; a flag or agent reply cannot approve it. The owner approves exactly that Team, role and both hashes. A changed pinned or shipped instruction body requires a fresh preview. An already-synced body is a no-op. Custom packages, workers and unregistered roles are refused.

Sync changes only instructions, atomically saves them and then refreshes the cache. Model, reasoning, schedule, files, skills and other roles stay pinned. The next fresh launch, including the next Curator round, receives the new instructions; running sessions retain their current prompt. The Team keeps a bounded per-manager approval record with source identity and hashes; approval alone does not claim a successful write. Updates remain explicit, with no automatic sync.

- **Managers** are started by the Orchestrator with `domios agent spawn --role <name>`: built-in or custom, one live instance per name per Team (a second is refused with `team_role_already_live`). A manager is a Team member parented to the Orchestrator and never takes a task binding.
- **Workers** are dispatched with `domios plan task dispatch <plan> <task> --role <name>`. Team-registered Workers and builtin worker, qa, reviewer and release_manager are accepted. Manager and unknown names refuse before spawning. Without `--role` dispatch uses `worker` only when the Team lists it.
- **Sleeping idle Workers**: while a finished idle Worker waits for a later merge or QA wave, the Orchestrator puts it to sleep with `domios agent sleep --tab <id>` to free its live process and fold it into the Team Workers' collapsed `Sleeping` area while preserving its session history, lane, and bindings. Opening the tab or sending to it with `domios send` wakes it automatically into the same session if QA bounces a defect; once merged and verified, close the Worker permanently.
- **Authority** follows the built-in manager names only: `orchestrator`, `planner`, `cartographer` and `curator` of kind manager keep their Domios duties. A custom manager has none: it cannot spawn, approve or edit plans, accept or release tasks, or staff the Team. It advises, does what the Orchestrator asks, and asks the Orchestrator for anything else. Package text never grants authority.

## Move a Team

To relocate an existing Team into another workspace without splitting its tabs, card, plan binding, or crons:

```
domios team move <team-id> <workspace-id>
```

- Moves every member tab of the Team (including sleeping Workers and utility tabs), updates the Team record and sidebar card, updates bound plan project paths and task lane workspace references, and retargets the Team's cron and Curator jobs (`workspace_id` and `cwd`) to the destination workspace.
- Callable by the local owner, the General Agent, or the Team's own Orchestrator/Planner Manager; destination must be a non-protected project workspace (not General).
- `domios workspace move-tab` refuses to move any member tab out of its Team's workspace and directs the caller to `domios team move <team-id> <workspace-id>`, so a Team is never split. Bringing a stray member back to the Team's workspace is allowed.

## Peer Mains

A paired peer with Full access can host a Team or a role type when its own `identify` advertises `template_hosting`; a peer without it is refused up front.

**Deploy a template on a peer** (for example "bake this Team and deploy it on Air"):

```
domios team distill <team-id> --name <owner/slug> --version 1.0.0 --description "<what it does>" --runbook-file <pad-file> --save
domios team template transfer <owner/slug> --mesh <peer> --tab <peer-tab-id>
domios team template start <owner/slug> --mesh <peer> --workspace <peer-workspace-id> [--orchestrator <provider[:model]>] [--planner <provider[:model]>] [--input key=value] [--secret NAME=entry]
```

- `transfer` exports a `.team` through the one exporter, carries it over the mesh attachment rail to `<peer-tab-id>` (a tab on that peer, chosen by the owner) and imports it there into My templates as unverified.
- `start --mesh` starts the Team in the peer workspace `--workspace` names (`domios workspace list --mesh <peer>` lists them); the peer never falls back to, or switches, its active workspace. It starts at once and returns `finished` with the outcome. Only while the package still carries a consent reason on the peer (an unverified import, new grants) does the peer's owner decide on its **Start here** notification; then it returns `awaiting_owner` with a `request_id`, and the outcome (`started`, `declined`, `refused` with a typed result, or `failed`) arrives in this tab once the owner answers. `domios team template outcome <request_id> --mesh <peer>` reads it again.
- The peer becomes the managers' home: the Team is new there, secrets bind from the peer's own vault by entry name (`--secret NAME=entry` names the peer's entry), and no Team state, plan or secret value travels. Each owner answer starts at most one Team.
- A refusal before the question (`missing_inputs`, `invalid_package`, `not_found`) comes back typed, as for a local start.

**Dispatch a role type to a peer**: `domios plan task dispatch <task> --role <type> --mesh <peer>`. The Worker is an ordinary remote member (report over mesh, `plan task merge-remote-lane`, close and restore). A peer offline before or during the run leaves an explicit state on the attempt; dispatch again elsewhere, never blindly to the same attempt.

**Missing project on the peer**: the dispatch is refused with `peer_missing_repo` and a choice of placement. When the origin's remote URL is known, the peer asks its owner "Clone <url> into <path>?" with the credentials removed from the URL; it clones only after **Clone**, then opens the checkout as a workspace. Dispatch again after that.

**Keep awake**: a peer holds itself awake while it hosts a role and lets go when the Worker's tab closes or the launch fails. Known V1 limit: Domios has one keepawake session with no owner, so if the owner starts their own keepawake while a hosted role holds one, the last release also ends the owner's session. A hosting keepawake also ends on its own after 12 hours.

## Bake a Team into a template

Coordinators bake a Team whose way of working should be reused. Distil only what the Team already holds; never invent roles.

1. Read the roles: `domios role list --team <team-id>`. Every registered role is baked with its kind and full instructions, custom managers and roles that were never spawned included.
2. Write the runbook into a pad file: how this Team works, in order, as instructions to the next orchestrator (how work is split, who checks what, when to stop). Put durable lessons there; chats and session history never travel.
3. Review without writing anything:
   ```
   domios team distill <team-id> --name <owner/slug> --version 1.0.0 --description "<what it does>" --runbook-file <pad-file> --dry-run --json
   ```
   The result holds the exact `team.yaml`, the Includes list (each item has an opt-out id) and the scrub report. Show the owner the YAML and the report; secrets appear only as names.
4. Save or export: repeat without `--dry-run`, adding `--opt-out <id>` per item the owner leaves out, `--license <spdx>` when the owner names one, and `--save` to put it in My templates. `--format yaml` (default) writes one file; a PNG icon or other binary files need `--format team` (ZIP) or `--format folder`.

The bake writes the `roles` map with `kind` first in each role and keeps each role's full instructions, models (a role without a model stays without one), effort and start, the runbook inside the orchestrator's instructions, the Team's knowledge files, seeded memory, plan skills, Blueprints and bundled Team Apps (`x-domios.apps`). When the Team was started from a template, `derived_from` records that template's name and version.

**The scrub report** says what left the package: machine names (placements become needs), personal and workspace paths (rewritten to the literal `{workspace}`), secret values (the name stays and becomes a secret ask), and chats/history. Prose, authors and the license are kept as written. Nothing is interpolated: `{workspace}` and `[secret NAME]` are plain text.

## Bundle a Workspace App with a Team

To ship an interactive UI or dashboard inside a Team template:

1. **Build and save a Team-scoped app** attached to the Team before baking:
   ```
   domios app open --dir ./app --scope team --team <team-id> --save --slug <slug> \
     --title "<title>" --icon <icon> --description "<description>"
   ```
   If the app needs local server logic, declare a managed backend (`--backend-cmd node --backend-arg server.mjs --backend-mount /api --backend-health /api/health`) instead of spawning a separate shell.
2. **Keep the app portable and themed:** call relative `./api/...` URLs from the UI (never `http://127.0.0.1:<port>` or absolute `/api/...`), bind the backend strictly to `127.0.0.1` using `DOMIOS_APP_PORT` or `PORT`, and style with live `--ct-*` CSS theme tokens injected by Domios.
3. **Bake the Team** with `domios team distill` (use `--format team` or `--format folder` when the app includes binary assets or multi-file bundles). Domios embeds `x-domios.apps`, writes app files under `apps/<slug>/...` in standard `files:`, automatically strips `node_modules`, `.venv`, and build caches while preserving manifests/lockfiles, and adds an automatic `npm ci --omit=dev` / `npm install --omit=dev` setup step when `node_modules` is stripped from a managed-backend Node app.
4. **Start & consent:** on Team start, Domios previews bundled apps, backends, and setup commands for owner consent, registers opted-in apps in the Workspace Apps catalog (`scope: team`, `bundled_by_team`) instead of copying app files into `teams/<id>/knowledge/`, and protects them from standalone deletion (`403 app_bundled_with_team`).

See `domios docs WORKSPACE-APPS` for the full app CLI, bridge, and Managed Backend contract, and TEAM-FORMAT (linked above) for the `x-domios.apps` package schema.

## Harness specializations

A Team role (such as `orchestrator` or a specialist Worker) can bind a declarative harness specialization from Rotterdom's bundled profiles (`bundled`), another installed plugin (`plugin:<plugin-id>`), or a Team-authored definition (`team`) persisted in the Team's `roles.json` and preserved across `domios team distill`, `export`, and `import`.

1. **Inspect available profiles and Team bindings:**
   ```
   domios plugin rotterdom profile list
   domios plugin rotterdom profile show <profile>
   domios team show <team-id>
   domios team specialization show <team-id> --role orchestrator
   ```
   `domios team show` surfaces which plugin or Team specialization manages the Team (`source`, `profile`, `revision`, and `summary`).
2. **Author or revise a Team role specialization:**
   Write a JSON or YAML specialization profile (`id`, `harness`, optional `displayName`, `summary`, `basePrompt`, `promptMode: normal|full_custom`, `context` with `mode: compact|limited` and optional `compactInstructions`, and `tools` with `policy: default|exclusive`, `allow`, and `deny`) and apply it with monotonic revision auditing:
   ```
   domios team specialization revise <team-id> --role orchestrator --harness rotterdom --profile <profile-id> --source team --profile-file <path> --reason "<why>"
   ```
   Use `--expected-revision <n>` to guard against concurrent edits, or omit `--profile-file` when binding `--source bundled` or `--source plugin:<plugin-id>`. Revisions require local owner or same-Team manager authority, never broaden host or plugin grants, and take effect on the next fresh session.
3. **Spawn a specialized Rotterdom lead or Worker:**
   ```
   domios agent spawn rotterdom --role orchestrator --workspace <workspace-id> --description "<activity>"
   domios agent spawn rotterdom --role worker --parent-tab <parent-tab-id> --preset <profile-id> --description "<activity>"
   ```
   With `tools.policy: "exclusive"`, only the listed built-in, Domios, `plugin:<id>:<verb>`, `blueprint:<ref>`, or `mcp:<name>` tools are offered (`deny` always wins). A specialized Team lead can spawn helpers through `agent_spawn` when its `exclusive` allowlist permits it and its Domios role allows spawning. Unknown profiles or ungranted plugins fail closed.

## Move templates

- `domios team export <name>[@version] --format yaml|team|folder [--out <path>]` writes a builtin or saved template through the same exporter.
- `domios team import <path>` checks a `.team.yaml`, a `.team` archive or a folder and saves it to My templates as unverified. A malformed package, or one that still carries a secret value, is refused before it reaches My templates. Importing another version of a saved template reports what changed; the same version with other content is refused.
- **Neighborhood**: share a `.team.yaml` or `.team` as an ordinary file attachment (at most four files, each under 2 MiB). The receiver sees a card with Preview and Dismiss; Preview checks the package and adds it to My templates as unverified. Nothing starts from the card.
- **Double-click**: the installed app opens `.team` archives (not `.team.yaml`). Domios comes forward with the session dialog on that package's review in the active workspace, after the same check and save as unverified. Nothing starts until the owner accepts and presses Start.

Operations a build does not provide yet answer `template_unavailable` and change nothing.

<!-- revision: 20 -->
