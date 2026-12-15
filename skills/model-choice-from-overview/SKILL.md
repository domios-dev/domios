---
title: model-choice-from-overview
area: analytics
tags: [analytics, overview, model, effort, orchestrator]
---

# model-choice-from-overview

Recommend provider / model / effort from live Overview, sliced by role, workspace, team, and plan. Use Value, Accuracy, and enough n. Thin slices stay exploratory. A probe may be any **connected** provider or model that is missing from that slice.

## When to use

Owner or Orchestrator asks which provider, model, or effort to dispatch (workers, planner, this tab). After Analytics has new rows. Before a wave that could change model or effort.

## Steps

1. **Connected catalog** (only these are legal recommendations):

```text
domios agent providers --json
domios agent models <provider> --json
```

Keep only providers `agent providers` lists and, per provider, the models `agent models` returns; drop anything it does not list or that is not signed in.

2. Load `analytics-overview-tables` and fetch JSON for the window (the machine's local zone unless the owner names another tz):

```text
domios usage overview --from YYYY-MM-DD --to YYYY-MM-DD --tz <tz> --json
domios usage overview --from YYYY-MM-DD --to YYYY-MM-DD --tz <tz> --group-by role --json
domios usage overview --from YYYY-MM-DD --to YYYY-MM-DD --tz <tz> --group-by workspace --json
domios usage overview --from YYYY-MM-DD --to YYYY-MM-DD --tz <tz> --group-by team --json
domios usage overview --from YYYY-MM-DD --to YYYY-MM-DD --tz <tz> --group-by plan --json
```

Walk `tokens.groups`. Parent volumes equal children. Money stays empty.

3. **Recommend inside a slice, never from the provider total alone.** Default slices: role (Worker vs Orchestrator vs Main), workspace, team, plan. A Worker pick does not copy the Orchestrator row.

4. **n first.** `task_metrics.tasks` (n) is the sample. Per slice:
   - n < 5: sample is thin. Say so. Ranking is weak. **Experiment is in bounds:** keep the current pick *or* probe a **connected** model/effort missing from that slice, even when the thin row looks bad (red Value / low Accuracy). A bad-looking thin slice is not a ban.
   - n ≥ 5: rank that slice.

   Ignore `effort_not_reported` / cache-only remainder when ranking.

5. **Read Value, then Accuracy, then cost.** Value is the traffic light (quota + tokens + time + inverted Accuracy). Accuracy 100% with no miss events is clean, not “best because 0%”. Fast red Accuracy is not a win. Expensive 100% Accuracy can stay red.

6. **Pick from the connected catalog ∩ this slice’s table, or a connected name missing from the slice:**
   - Green Value, Accuracy acceptable, n enough → keep that provider×model×effort for **this slice**.
   - Yellow → keep, or one probe of another **connected** model/effort not yet in this slice.
   - Red from Accuracy (misses) → one probe of a **connected** model or higher effort **not in this slice**. Prefer another model from the same provider if the catalog lists more than one; otherwise another connected provider that has no (or n<5) rows in this slice.
   - Red from quota/tokens with Accuracy already high → a **connected** cheaper model or lower effort already in the slice, or one not yet measured.

   A probe is a routing switch for the next few ordinary tasks in that slice (never a dedicated task); re-read Overview after them, switch back if worse. Do not recommend a provider or model that is not in the connected catalog.

7. Say the slice, n, Value, Accuracy, catalog source (`agent providers` / `agent models`), and the action (keep / probe). Do not invent dollars. Do not use spawn/report/send as volume.

## Gotchas

- Same model can win for Orchestrator and lose for Worker. Quote both. A provider with no login is not a recommendation.
- Plan and workspace slices can disagree with team. Prefer the slice the owner asked about; if they did not, give Worker and Orchestrator separately.
- After a KPI wipe, n restarts at 0. Probe, do not recycle pre-wipe ranking.
- `domios usage compare` is per-task cells, not this ranking.
- Quality minus is Accuracy, not a second ranking column.

## Scripts

None. CLI fetch is `analytics-overview-tables`.

## Time-aware cohort verdicts

For per-task comparison inside one cohort use `domios plugin analytics cohorts` (local-zone window; the scheduled review uses the time since its previous successful run, or its cadence length when there is none). The verb judges; quote it, never recompute or state thresholds. Order: quality gate, then time (minutes per task on the cohort's `time_basis`: wall, model or none; never mix bases), then cost (`cost_basis`: quota, tokens or none). Advice kinds: `try_cheaper` (similar time, rival costs less), `try_faster` (rival faster beyond the time margin, may cost more; not a saving), `raise_effort_or_model` (quality fails), `keep`, `explore` (thin or exploratory: no ranking as fact). A faster or cheaper cell that fails quality never wins. `raise_model` (a lower effort of the same model is not below the best cell: stronger model, never more effort). The scheduled review (`plugins/analytics/review-prompt.md`) reads the catalog and per-provider quota every run and reports to Main with `domios send --tab main`, stating the window it covered: verb-quoted Evidence, plus at most 3 labelled Experiments (from missing data and the catalog and quota context, with measure and rollback). It looks up owner/project constraints in memory and explains a verdict a constraint overrides instead of hiding it. It is silent only with neither; it skips what its own previous run summary (`domios cron history <id> --json`) already proposed and does not stack a second experiment on a role and project whose last one still lacks data. An experiment is a routing switch for ordinary work (project, role, model, effort, a few tasks), not a task: the cohorts show how it went, and switching back is the rollback. Main relays to the owner and, on approval, switches the routing.

<!-- revision: 10 -->
