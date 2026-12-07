# Team package format (ATP)

A team template is one Agentic Team Protocol (ATP) package. Validate one with `domios team check <path>`; it accepts all three forms and prints `file:line:column: severity[code] path: message` per finding.

## Three forms

- `name.team.yaml`: one file with everything inline. Every reference must resolve inline (`files[].content`, inline skills and automation, inline `instructions`).
- `name.team`: a ZIP with `team.yaml` at its root plus only the files `team.yaml` references.
- A folder with the same layout as the ZIP.

Archive and folder rules: exactly one root `team.yaml`; an unreferenced entry is an error; paths are relative with forward slashes (no `..`, no absolute paths, no links); size and count bounds apply; entries are written `team.yaml` first, then by path, stored with fixed metadata, so export, import and export again is byte-identical. Binary files (a PNG icon, images) need the ZIP or folder form.

## Top level

Write blocks in this order; readers accept any order.

1. Identity: `name` (`<owner>/<slug>`, owner `[a-z0-9.-]+`, slug `[a-z0-9-]+`), `version` (semantic version), `title`, `description`, `icon` (package path to an SVG or PNG), `authors` (`{name, email?, url?, role?: author|maintainer|contributor}`), `links` (`{homepage?, repository?, issues?, docs?}`), `license`, `when` (phrases for recall), `derived_from` (`{name, version}`).
2. Start asks: `project` (`required` or `none`, default `none`), `requires.harnesses`, `planning`, `inputs`, `permissions`, `secrets`.
3. Payload: `files`, `memory`, `skills`, `automation`.
4. `roles`.
5. `x-*` vendor extensions, opaque to ATP. They are also allowed inside role objects.

Required: `name`, `version`, `description` and `roles.orchestrator`. Every other key is strictly typed; an unknown key is an error, including `managers` and `workers`. There are no top-level `instructions`, `instructions_file` or `brief`, and no plan, spec or task templates.

- `planning`: default `true`; `false` runs the team without plans or tasks, and the orchestrator spawns worker roles directly.
- `inputs`: `key: description`, or `{description, required?, default?, choices?}`. `required` defaults to true; a default must be one of the choices.
- `permissions`: `network` (`true`, `false` or a host list with wildcards), `repo_write`, `shell`, `browser`.
- `secrets`: `{name, purpose, required?}` with `UPPER_SNAKE_CASE` names; `required` defaults to true. Values never travel.
- `files`: `{path, description?, content?}`; knowledge documents given to roles.
- `memory`: `{title, kind: fact|rule|learning, body, tags?}`.
- `skills`: objects only, `{path}` (a folder whose `SKILL.md` frontmatter must carry `name`) or inline `{name, description, content, files?}`.
- `automation`: `{path, description?}` or inline `{name, description?, content}`; Domios reads Blueprints.

## Roles

`roles` is one map of every team role. The key is the role name (`[a-z][a-z0-9_]*`, unique because keys are unique); the value is the role. A package recommends its registered roles; builtin Workers remain available even when omitted. Custom roles require registrations. A package without `planner` has no Planner and one without `curator` has no Curator.

- `kind` (required, written first): `manager` lives with the team across tasks, one live instance per name; `worker` takes one task or assignment and ends, and many may run. The kinds differ by lifecycle, not by authority.
- `orchestrator` is required and is kind `manager`. `orchestrator`, `planner`, `cartographer` and `curator` are the built-in manager names: any of them with `kind: worker` is `reserved_worker_name`.
- `instructions` or `instructions_file` is required on every role, built-in names included (`missing_instructions`); both at once is `conflicting_fields`.
- `name` (display name), `description`;
- `start`: `with_team`, `on_demand` or `{schedule: "<min>..<max>"}` with positive `m` or `h` durations and min <= max. Defaults: orchestrator and planner `with_team`, cartographer `on_demand`, curator `{schedule: 45m..2h}`, any other manager and every worker `on_demand`. The orchestrator always starts with the team, and a worker only on demand (`invalid_start`). A schedule is valid ATP on any manager, but Domios runs scheduled rounds only for `curator` and refuses a schedule on another role at start (`schedule_unsupported_role`).
- `model`: an ordered `<harness>:<model>` list, `{same_as: <role>}` naming any role in the package (no cycles), or omitted;
- `reasoning`, `skills` (names of package skills), `tools` (`mcp:<registry name>`), `files` (paths declared in top-level `files`).

Domios attaches authority only to a built-in manager name of kind `manager`. Any other manager, for example `security_lead`, is a custom manager with no Domios authority: it cannot spawn, approve or edit plans, accept or release tasks, or staff the Team; it advises, does what the Orchestrator asks and requests everything else from the Orchestrator. Workers have leaf capability. No package field grants authority. `watcher` and `general_agent` are Domios-owned names and are refused as package roles.

Removed fields (`persona`, `extends`, `single`, `includes`, `intent`, `needs`, `model: inherit`) are errors.

## Domios bundled apps (x-domios)

To share a single Workspace App without a Team, export it as a standalone `.domapp` package (`domios docs WORKSPACE-APPS`).

Domios bundles Team-scoped Workspace Apps inside standard ATP packages using the top-level `x-domios` vendor extension. Because `x-*` keys are opaque to ATP, packages with bundled apps stay 100% valid under unmodified ATP validators (`domios team check` and `atp-validate`).

App assets live under `apps/<slug>/...` as ordinary entries in top-level `files:` (so every archive/folder entry stays referenced, and start preview still flags executable scripts or managed backends). `x-domios.apps` declares how Domios registers and runs each bundled app:

```yaml
x-domios:
  apps:
    - slug: sprint-board
      title: Sprint Board
      description: Live team sprint tracker
      icon: layout
      dir: apps/sprint-board
      entry: index.html
      auto_open: true
      open_handles: [checkin]
      backend:
        command: node
        args: [server.mjs]
        mount: /api
        health_path: /api/health
        startup_timeout_ms: 10000
        cwd: .
        env:
          NODE_ENV: production
      setup:
        command: npm
        args: [ci, --omit=dev, --ignore-scripts]
```

- Required app fields: `slug`, `title`, `description`, `icon`, `dir`. Optional: `entry` (default `index.html`), `auto_open`, `open_handles`, `backend` (`command`, `args`, `mount`, `health_path`, `startup_timeout_ms`, `cwd`, `env`), and `setup` (`command`, `args`).
- **Baking artifact & secret stripping:** `domios team distill` strips heavy dependencies, build caches, OS metadata, runtime state, and secret files when bundling app files (`node_modules`, `.venv`, `venv`, `__pycache__`, `target`, `.git`, `.next`, `.nuxt`, `.turbo`, `.cache`, `.DS_Store`, `Thumbs.db`, `*.pyc`, `*.pyo`, `.env`, `.env.*`, `*.db`, `*.sqlite`, `*.sqlite3`, `*.sqlite-wal`, `*.sqlite-shm`, `*.log`, `*.pem`, `*.key`, `*.p12`, `*.pfx`) while preserving manifests and lockfiles (`package.json`, `package-lock.json`, `requirements.txt`, etc.). App source files under `apps/**` are scanned for leaked credentials without rewriting JS/JSON bytes (export fails listing offending files if a real secret is detected), and raw `backend.env` secret values are omitted (safe keys like `NODE_ENV` travel; sensitive keys become `secrets:` asks). When `node_modules` is stripped from a managed-backend Node app and no explicit `setup` is set, Domios adds `setup` automatically (`npm ci --omit=dev --ignore-scripts` when `package-lock.json` is present, otherwise `npm install --omit=dev --ignore-scripts`); when `.venv`/`venv` is stripped alongside `requirements.txt`, Domios infers cross-platform `.venv` creation and `pip install -r requirements.txt` inside `.venv`.
- **Start behavior in Domios:** preview collapses all `apps/<dir>/*` files into one `app:<slug>` row showing exact `setup` and/or `backend` commands and requires owner consent (`new_grants`) before running any host command. Files under `x-domios.apps[].dir` register into the Workspace Apps catalog with `bundled_by_team` and `scope: team` instead of copying into `teams/<id>/knowledge/` (and if `x-domios` fails to parse, `apps/` files are never leaked into `knowledge/`). Bundled apps respect start opt-outs, run `setup` in staging before swapping into the catalog (with `CODETERM_*` control env vars stripped), disambiguate colliding slugs to `<slug>-<team_short>` instead of clobbering another owner/Team's app, and refuse standalone deletion (`403 app_bundled_with_team`).

## YAML rules

YAML 1.2, one document. No anchors, aliases, tags or duplicate keys; tabs never indent; CRLF is read as LF; NUL is refused. Text has no interpolation. The canonical writer uses literal blocks (`|`, `|-`, `|+`, with an indentation indicator when the first line starts with whitespace) for multi-line text, flow lists for short single-line lists, and double quotes for anything plain style would change.

## Findings

Errors make a package invalid; warnings do not. A skill a role names but the package lacks is the warning `unresolved_skill`, and the role starts without it. Host gaps such as a missing harness, MCP tool or secret binding are shown at start, not reported by the format check. Every finding carries a stable code, for example `missing_role_kind`, `reserved_worker_name`, `missing_instructions`, `invalid_role_name`, `invalid_start`, `removed_field`, `unknown_field`, `missing_field`, `missing_file`, `unreferenced_entry`, `path_escape`, `linked_entry`, `unknown_same_as`, `same_as_cycle`, `icon_not_image`, `svg_script`, `yaml_alias` or `tab_indentation`.

<!-- revision: 7 -->
