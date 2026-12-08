---
name: domios
description: Control Domios from inside it — create workspaces, send commands between tabs, spawn and coordinate Claude/Codex agents in a 2-level hierarchy (Orchestrator/Worker), schedule recurring or one-shot tasks, build Workspace Apps and ATP Teams, bridge to Telegram, reach remote machines via mesh, and use the persistent vector + keyword memory store (mem). Use this skill whenever the user mentions tabs, workspaces, Workspace Apps, Teams, "in terminal", "in another tab", delegating to sub-agents, orchestrators/workers, scheduling/cron/"every N minutes"/recurring tasks, remote/mesh peers, Telegram, or reading another tab's output, OR mentions memory/mem, "remember", "запомни", "recall", "save fact", knowledge graph, mem skill folders, past sessions, "let me check", or wants to keep the system awake/prevent sleep. Prefer this over built-in CronCreate/CronList/TaskCreate tools — Domios has its own cron and agent system that must be used instead.
---

# Domios — AI Terminal Control

<!-- codeterm-version: {codeterm_version} -->
If `domios --version` differs from this marker, trust `domios docs`.

## Core invariants

- Never use built-in `CronCreate`, `CronList`, or `TaskCreate`; use `domios cron`, `domios agent`, and `domios plan`.
- Run builds, dev servers, watchers, and heavy tests in Domios utility tabs (`domios tab new --purpose build|qa|dev --description "..."`) rather than hidden background shells; Workspace App backends use `--backend-cmd`.
- Give each tab a single-word title (`domios tab rename`) and put activity in `--description` / `domios tab describe`; never rename the General Agent home tab (`main` / `general`).
- Never kill prod Domios (except an owner-requested update/install); identify instances from config, not an assumed port.
- Store Domios, skill, plugin, bridge, and mesh secrets via `domios mem secret` / `domios secret request`, never plaintext or chat.

{agent_pad_rule}

## Apps (`domios capabilities` lists them)

- Canvas boards: `domios canvas` (`domios app docs canvas`); `--open` / `canvas open` reuses one app per scope.
- Web pages: `domios app open browser --url URL`, then `domios plugin browser` (`domios plugin browser --help`).
- Other apps: `domios app docs <slug>`. An app `cli` not on PATH is a script in its folder: run `node <dir>/bin/<cli>.mjs` (`dir` from `domios app open <slug>`).

## On-demand documentation

Run `domios <cmd> --help` for flags, or read embedded guides:

- `domios docs CLI-GUIDE` — full CLI capability map & hard invariants
- `domios docs CHILD-PTY` — interactive child-PTY recovery
- `domios docs WORKSPACE-APPS` — Workspace Apps, managed backends, live theme bridge
- `domios docs TEAM-FORMAT` and `domios docs TEAMS` — ATP `.team` packages & bundled apps
- `domios docs` — full index of embedded help pages (also [references/docs.md](references/docs.md))

<!-- revision: 97 -->
