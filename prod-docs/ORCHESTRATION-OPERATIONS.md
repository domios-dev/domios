# Orchestration operations

Event-driven coordination, acceptance, integration, cleanup, heartbeat, and closeout.

## Event-driven coordination

Never sleep or poll for Worker readiness, reports, gates, or process startup. Wait on explicit readiness, session-binding, process-exit, stream-completion, or report events, with a bounded failure deadline.

Long gates run in a visible canonical tab and send an explicit completion marker back to the Orchestrator. Continue other frontier work while the gate runs. Delegation is allowed only to a Worker assigned to canonical with an explicit list of authorized commands.

One immediate sanity read is allowed after a concrete event. Repeated manual checks are polling.

## Verification and acceptance

Choose the canonical checkout or an isolated lane by concurrency and file ownership. This is recommended practice, not a refusal you enforce: lanes keep parallel writers apart and diffs reviewable, while canonical stays warm for the runs that rebuild everything.

Workers in lanes implement source, author coverage, and may run isolated checks that do not rebuild the whole project: a type check, the tests covering the change, a linter, or the focused tests of a small standalone package, through the project's build queue when it has one. A check that needs the whole project or its main application unit built is a full rebuild and is left to canonical. The Worker judges this per project, names each check's category, and reports exact commands, counts and raw exits plus the exact selectors it deferred. Lanes do not start dev servers, run full suites, package, or self-install. A Worker in canonical runs only the commands its dispatch authorizes.

A mutating canonical Worker exists only through the explicit dispatch opt-in:

```bash
domios plan task dispatch <plan> <task> --execution-intent mutating \
  --canonical-writer --role qa --authorized-gate "<exact focused command>"
```

Use `--role release_manager` for the same placement with the release-manager prompt. `--role` selects the worker type without changing the task's saved `executor_role`; it grants no authority beyond the dispatch's explicit placement and authorized gates.

Use it for sequential work that benefits from fast iteration; parallel source work stays in isolated lanes. The writer holds canonical exclusively: occupancy refuses a second live canonical attempt, and `plan review accept` refuses lane tasks until the writer's own verdict. Authorize only focused tests, check and fmt; broad, release and integration gates stay with you. It commits on the integration branch and reports its commit ids with a clean tree; the CLI checks the SHA against canonical for this placement, and any dirty report is refused, even with `--acknowledge-dirty`; that is a bounce. Accept or bounce it before merging any lane.

Before accepting, read the report's TESTS COVERING CHANGES line. A missing line, or a covering test the Worker left broken or unlisted, is a bounce whose note names the test and its failure (`plan review bounce <plan> <task> --note`), so the reason stays recorded on the task. Its author fixes it in the same lane; you do not patch it, and it is never a follow-up task.

Judge the report and the diff, accept on review, and real-merge. Then rerun the deferred and focused selectors of the whole merged wave as one canonical QA batch, yourself or through a canonical verification Worker: several merged lanes, one batch. A canonical failure becomes a bounce or fix task with the exact command and failure evidence; it does not hold an acceptance already made.

A verification Worker is spawned read-only and owns no task:

```bash
domios agent spawn <provider> --role worker \
  --parent-tab <your tab> --report-to <your tab> \
  --cwd <canonical integration checkout> \
  --plan <plan_id> --execution-intent read_only \
  --authorized-gate "<exact command>" \
  --task-file <brief>
```

`--plan-task` is deliberately absent. The plan's implementation task stays bound to the Worker whose lane was merged, and one task keeps one owner. The verifier binds to the plan it was spawned under, reports to its parent, and runs only the commands declared with `--authorized-gate`, which arrive in its brief. Because it holds no task it can report against none and transition none, so no verification run can move implementation state. Repeat `--authorized-gate` per command.

Spawning it is not a way around task binding for source work: a Worker declaring `--execution-intent mutating` without a task is refused, and a task-bound Worker declares its gates on the dispatch (`plan task dispatch --authorized-gate`), where they are also enforced. The Orchestrator running the gate itself in its own canonical checkout remains the other sanctioned path.

Design the smallest deterministic user-layer oracle before implementation so unit-green changes cannot silently break the real workflow. Keep that oracle fast, reusable, and event-driven.

During lane iteration, use source review and isolated checks. After real merge, run the wave's focused checks in canonical, then the actual user-layer oracle once at final integration or release verification.

The two tiers are not interchangeable, and the cheap one is mandatory:

- A **focused check** proves one change. Every accepted lane and every repair gets one, scoped to what it actually touched — one test module, one type check, one file's lint. It reruns in canonical in the merged wave's batch, and it is never skipped on the grounds that a broader gate is coming.
- A **broad or canonical gate** proves a release. It runs on the release SHA, once, immediately before cutting. It is not a per-merge step, and it is never a repair's first executable check: re-running a fifteen-minute matrix to prove a duplicate import or a one-line type fix costs a full slot to learn what the focused check answers in seconds.

A peer protocol may serialize a shared machine resource — one Docker lease, one database, one build slot. It may not forbid the focused checks that keep the broad gate down to a single run; a protocol that makes the full gate the first executable check on a merge has inverted the two tiers and turns every trivial defect into a full run.

Reaching a second broad-gate run with no release between them is the signal that this has happened. Stop and record why before starting a third.

The final verification covers the layer where the user experienced the defect:

- inspect the actual diff;
- reproduce the failing scenario;
- run focused tests and type/build checks through repository wrappers;
- check real UI, persisted state, transport, or recipient output where relevant;
- review provider, platform, lifecycle, and concurrency blast radius;
- use an independent adversarial reviewer for broad, hot-path, security, session-binding, provider-boundary, or final integration changes.

Unit-green alone does not close a user-visible defect. Deferred final user-layer evidence remains explicit open risk.

Testing ladder — per task = focused checks in its lane; per merged wave = one canonical batch of its focused selectors; per release = the broad gate once on the release SHA, then the platform matrix.

Repository-specific restrictions override generic gate suggestions.

## Integration and cleanup

Integrate accepted work with a real merge commit. Never cherry-pick, squash, replay, or patch-copy lane work. Never merge a lane into canonical while a canonical writer attempt is live; the merge is plain git, so the accept refusal is the recorded stop.

Before deleting a lane:

```bash
git merge-base --is-ancestor <lane-tip> <integration-tip>
```

At every group close:

- pending regression records and retrospectives are advisory; dispatch remains available when authorization, dependencies, review, and lane checks pass;
- close completed Worker tabs;
- remove merged worktrees and branches;
- stop lane-specific dev processes;
- record cleanup status;
- prune stale or superseded milestones;
- re-run reconciliation and re-derive the frontier.

More than five worktrees or direct Workers is cleanup pressure. More than ten is critical: clean inactive or merged lanes before expanding the wave.

## Heartbeat

Curator is the default plan control loop. It reviews a bounded system digest with the Orchestrator's current provider, launch profile, model and effort; a profile or selection that cannot start keeps the heartbeat fallback as `profile_unavailable`, with the cause in the round summary. Its chosen next delay is clamped to 45 minutes through two hours; a quiet Team has a four-hour idle floor. It may send one short message containing up to three questions to its Orchestrator, who may answer or skip. Open human questions, paused plans and completed plans suspend rounds.

```bash
domios plan control-loop show <plan>
domios plan control-loop run <plan>
domios plan curator grant <plan> <tab> --blueprint <id>
domios plan curator grant <plan> <tab> --plan-skill <slug>
domios plan curator grant <plan> <tab> --save <candidate>
domios curator finish --next 90m --from-pad note.md
```

Only the owner chooses Curator Auto, Heartbeat or Off from the Team dashboard settings. Off disables Curator and system reminders for the Team. Agents can only defer the next round by at most two hours; failures retain a visible heartbeat fallback and rearm within the bounded retry window. Stuck Cron continuations and abandoned unspawned reservations recover through admission archival without stalling future rounds.

Heartbeat intervals are 15, 30, 45, 60, 90 or 120 minutes. Grants expire with the round and session. Blueprint grants cover only daemon-flagged duplicate or stale items; plan skill grants cover one slug. A Curator job belongs to its Team, retains ordinary job runs, and cannot be deleted manually. Its round metadata appears in a `curator_round` stride. The control-loop view exposes suspension and fallback reasons and seven-day counts.

The owner or Orchestrator may request one round now from the command above or Plan settings. It still requires Curator mode, an available mirrored provider, and an eligible plan with no human wait. A turn end keeps the round alive for an Orchestrator reply; explicit finish, the deadline or a hard failure ends it. Jobs reports that round's outcome, and its transcript remains readable after the tab closes.

Heartbeat preserves the control loop across idle time and compaction. The daemon derives it from plan state, live assignments, gates, and durable learnings. Orchestrators do not edit heartbeat fields.

A reminder names actionable task ids and gives one compact count for tasks parked in later groups. Dependency-waiting, later-group, and machine-paused tasks need no dispatch action.

Do not create self-send polling reminders. The plan already wakes the Orchestrator for open work and Worker reports.

## Handoffs and plan skills

Before compaction, transfer, or a long interruption, create a plan handoff with:

- goal and current position;
- branch/worktree map;
- integrated changes and exact gates;
- open risks;
- ordered next actions.

Read it back and verify completeness, accuracy, and executability before reseed.

Store reusable effort-local procedures as plan skills:

```bash
domios plan skill list
domios plan skill show <slug>
domios plan skill new <slug>
domios plan skill edit <slug>
```

Keep the oracle immutable and record keep/discard/supersede honestly. Promote a generally reusable recipe only during retrospective.

## Model and effort advice

Before and after a wave, run skill `model-choice-from-overview`: it reads `domios plugin analytics cohorts` and you quote the verb's labels and advice; never recompute them.

- A cohort `under-powered` on first-pass failure: propose higher effort or a stronger model.
- Quality comparable at high cost (`overkill`): propose a cheaper or different model.
- Propose only models in the connected catalog (`domios plugin list`, `domios model-provider list`).
- An exploratory cohort gets a probe proposal only, never a ranking claim.
- Run one probe task, then re-read the cohorts before the next.
- The owner approves every change; never change a role's model or effort without it.

## Closeout

An effort is complete only when:

- every task is done or cancelled;
- release gates are recorded;
- every spawned Worker and Planner tab is closed;
- every accepted lane is ancestry-merged and removed;
- lane processes are stopped;
- stale milestones are pruned;
- the final handoff is current; an additional retrospective is optional;
- the plan is archived.

## Team-bound resources

Every created agent, utility shell, and schedule belongs to its Team. Roleless agents (`domios agent spawn <provider>`), utility tabs (`domios tab new`), and crons (`domios cron create`) created by a Team member inherit that Team by default; `domios team adopt-agent <team-id> <tab-id>` attaches an existing roleless tab. Create a standalone agent, shell, or cron (`--no-team`) only at the user's request. Team close finalizes members, attempts, lanes, and crons; workspace close applies this to every Team it contains. A Planner without spawn authority routes requests, including role, reason, and owned work, to its Orchestrator.

## Closing a busy Team

`domios team close <team>` is refused (`[TEAM CLOSE REFUSED] busy`, HTTP `409`) while any Team task is `in_progress` or any Worker member is working; the message names each Worker and task and nothing is closed. Finish or park the work first, or pass `--force` (`force_busy: true`; the desktop and web close dialogs send it after confirmation). A forced close reports `killed_workers`, `unfinished_tasks`, and `flagged_plans`. A plan that still has unfinished tasks is never archived: it stays `active`, ownerless and teamless, with an `orphaned` record (`team_id`, `reason`, `unfinished_task_ids`) that `plan list` shows as `[flagged: <reason>]`. Its in-progress tasks return to `pending` with the `team-closed` label, dirty lanes stay as cleanup debt, and `plan next` advises only `domios team adopt-plan <team-id> <plan>`, which clears the flag. A workspace close passes its `force` through as `force_busy`. A workspace with no tabs and no Teams closes for any caller, even without tab identity.



Curator memory saves require a round grant for a repeated candidate and at most one save in the round. For a granted plan skill, use the candidate tag `curator:candidate:plan-skill:<slug>` on the normal memory save and provide the generalized skill body. A covering entry requires `--replace`; conflicting or uncertain existing matches refuse the save.



Each non-quiet Curator finish note includes `MOVE: <one highest-leverage next step> [ids]` immediately after `NEXT`. The round summary and its Orchestrator result carry that move. Movement sections report task ages, review backlog, waits, decisions, open questions, observed agent-state minutes and accepted work without recorded owner notice evidence. These contain ids and numbers; lower-priority sections are trimmed within the shared 8 KiB limit.

Every sixth real Curator round and each newly closed group triggers synthesis. Its digest includes the goal, correctness vector, open acceptance criteria count and the newest prior MOVE, RETRO and LEARN lines, dropping oldest history within the shared 8 KiB cap. A synthesis note may include `READY: yes|no ... [ids]`. READY is advisory: it appears in the round summary and never changes plan or release state.

<!-- revision: 25 -->
