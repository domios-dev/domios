import {leaves} from './model.mjs';

// An archived plan may keep the team_id of a Team that no longer exists: the product's startup
// reconcile only archives Active plans without a live Team (team_plan_detach.rs
// archive_active_plans_without_live_team), and team binding validation skips Archived plans
// (codeterm-orchestration team/validation.rs). Fixture import refuses that reference, so the bench
// stages the reconcile's own shape for a plan without a live Team, team_id cleared, and records it.
export function detachDanglingTeamPlans(document) {
  const teams = new Set(document.snapshot.teams.map(team => team.id));
  const bound = new Set(leaves(document).map(tab => tab.agent_identity?.task_binding?.plan_id).filter(Boolean));
  const detached = [];
  for (const plan of document.plans) {
    if (!plan.team_id || teams.has(plan.team_id)) continue;
    const refuse = reason => {
      throw new Error(`plan=${plan.id}: Team ${plan.team_id} is missing and the plan ${reason}`);
    };
    if (plan.status !== 'archived') refuse(`is ${plan.status}, not archived`);
    if (plan.orphaned || plan.closed_team_id) refuse('already records a closed or orphaning Team');
    if (plan.tasks.some(task => task.execution_attempts?.some(attempt => !attempt.closed_at && !attempt.retired_at))) {
      refuse('still has a live execution attempt');
    }
    if (bound.has(plan.id)) refuse('is bound by a restored tab');
    detached.push({plan_id: plan.id, captured_team_id: plan.team_id});
    plan.team_id = null;
  }
  document.replay_detached_team_plans = detached;
  return detached;
}

// Every plan Team reference must resolve, and each recorded detach must still describe its plan.
export function requirePlanTeams(document) {
  const teams = new Set(document.snapshot.teams.map(team => team.id));
  for (const plan of document.plans ?? []) {
    if (plan.team_id && !teams.has(plan.team_id)) {
      throw new Error(`plan=${plan.id}: Team ${plan.team_id} is missing; prepare records no detach for it`);
    }
  }
  for (const row of document.replay_detached_team_plans ?? []) {
    const plan = document.plans.find(plan => plan.id === row.plan_id);
    if (!plan || plan.team_id != null || plan.status !== 'archived' || !row.captured_team_id
      || teams.has(row.captured_team_id)) {
      throw new Error(`plan=${row.plan_id}: recorded Team detach no longer matches the prepared plan`);
    }
  }
}

// The restored plans keep every live Team binding and exactly the recorded detaches.
export function planTeamVerdict(document, restored) {
  const detached = new Set((document.replay_detached_team_plans ?? []).map(row => row.plan_id));
  const failures = [];
  for (const plan of document.plans) {
    if (!plan.team_id && !detached.has(plan.id)) continue;
    const actual = restored.get(plan.id);
    if (!actual) {
      failures.push(`plan=${plan.id}: not restored`);
    } else if ((actual.team_id ?? null) !== (plan.team_id ?? null)) {
      failures.push(`plan=${plan.id}: Team ${actual.team_id ?? 'none'} restored, expected ${plan.team_id ?? 'none (recorded detach)'}`);
    } else if (actual.status !== plan.status) {
      failures.push(`plan=${plan.id}: status ${actual.status} restored, expected ${plan.status}`);
    }
  }
  return failures;
}
