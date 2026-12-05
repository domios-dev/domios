# Team templates: portable teams on one start rail

A Team template is one package in the Agentic Team Protocol (ATP): a portable description of a Team's roles, their instructions and model preferences, what the Team asks of its host, and what it brings with it. Every Team starts from a template, the builtin default unless the owner names another, through the one existing Team creation path. Templates describe a way of working; they carry no live state, plans, secrets or machine details. [Orchestration](orchestration.md) owns the roles and authority a started Team runs with.

## One package, three forms

The same package exists as one inline YAML file, as a ZIP archive or as a folder; the two archive-shaped forms hold a root `team.yaml` plus only the files it references. One shared schema, parser and validator reads every form for the daemon, the CLI and any external validator, so the same input yields the same document and the same findings everywhere. Findings carry stable codes and locations. A malformed or unsafe package is refused before anything starts or is saved; a portable but incomplete one (a role naming a skill the package lacks) is valid with a warning. Host gaps, such as a missing harness, tool or secret binding, are runtime needs shown at start, distinct from format errors.

One canonical writer produces every export, so export, import and export again yields the same bytes in every form.

## Roles

A package lists its roles in one map; each role names its kind, manager or worker. A manager lives with the Team across tasks as one instance per name; a worker serves one task or assignment and many may run. The kinds differ by lifecycle, not by authority. Exactly one role is the orchestrator, and it anchors the Team. Team packages recommend specialists without prohibiting builtin Workers: worker, qa, reviewer and release_manager remain available even when omitted. Custom roles require a registration; an omitted planner or curator means the Team has none. Role selection preserves task executor framing, machine access and authority. A Team created without a template is the builtin default package as a whole.

Every role carries its own instructions; there is no package-wide instruction or brief, and the Team's way of working lives in the orchestrator's instructions. Host runtime text is appended by the host per kind and per built-in manager name, and can never be removed or replaced by a package.

Authority comes from the host, never from the package: it is keyed only by the built-in manager names orchestrator, planner, cartographer and curator, and only when that role is a manager. Any other manager is a custom manager with no host authority; it advises and works through the orchestrator and can never spawn, approve, accept or release. Workers are leaves.

A role's model is an ordered preference list, a reference to another role's resolved model, or left to the owner (managers) and the normal defaults (workers). Only the managers that start with the Team start; every other role is registered and started on demand.

## Consent and provenance

Packages received from others stay unverified with no default grants. Builtin packages and templates saved by the owner or their agents on this machine need no consent. Imported or shared packages require the owner's consent once per exact name, version and content hash, enforced by the host and remembered across restarts. Package updates never automatically change an active Team's registrations. The owner may explicitly sync one built-in manager's instructions from the shipped default after reviewing a diff and approving both content hashes; other role settings remain pinned and new instructions take effect on the next fresh launch. Lineage records which package a baked template was derived from.

## Bundled apps

A package may carry [Workspace Apps](workspace_apps.md) without changing the base package format: app files travel as ordinary package files under `apps/<slug>/` and Domios metadata travels in the opaque `x-domios` vendor extension, which other hosts ignore. Export strips dependency, build, VCS, environment, database, log and key artifacts and refuses detected secrets in app files. Consent shows each app as one collapsed `app:<slug>` item alongside the grants it adds. Starting a Team installs its apps for that Team, prepares dependencies without running package install scripts and inside an isolated environment, refuses a slug owned by another Team or plugin, and Team close removes the apps it installed.

## Scope

Version one has no plan, spec or task templates and never exports plans.

```map
anchors:
  - core:plans-and-orchestration
  - capability:teams-and-roles
  - capability:task-fitted-personality
  - capability:memory-and-skills
```
