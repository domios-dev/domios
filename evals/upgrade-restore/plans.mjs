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

// Mirrors codeterm-plan text_bounds::validate_plan, which fixture import runs on every plan
// (store_index.rs import_fixture_plans) and the product's stored-row paths never run on reads.
export const MAX_PLAN_TEXT_BYTES = 256 * 1024;
const MAX_PLAN_LABEL_CHARS = 256;
const MAX_PLAN_TEXT_FIELDS = 1024;
const MAX_STORED_ROW_BYTES = 4 * 1024 * 1024;
const bytes = text => Buffer.byteLength(text, 'utf8');

function budget() {
  const state = {bytes: 0, fields: 0};
  return (field, value) => {
    if (value == null) return null;
    state.fields++;
    state.bytes += bytes(value);
    if (state.fields > MAX_PLAN_TEXT_FIELDS) return `${field}: more than ${MAX_PLAN_TEXT_FIELDS} text fields`;
    if (state.bytes > MAX_PLAN_TEXT_BYTES) return `${field}: text exceeds ${MAX_PLAN_TEXT_BYTES} UTF-8 bytes`;
    return null;
  };
}

function label(add, field, value) {
  const added = add(field, value);
  if (added) return added;
  if (!value.trim()) return `${field} must not be empty`;
  if ([...value].length > MAX_PLAN_LABEL_CHARS) return `${field} exceeds ${MAX_PLAN_LABEL_CHARS} characters`;
  if (/[\n\r\t\u2028\u2029]/.test(value)) return `${field} must be one line`;
  return null;
}

function sectionViolations(section, path) {
  const found = [label(budget(), `${path}.title`, section.title), budget()(`${path}.body`, section.body),
    ...(section.tags ?? []).map(tag => label(budget(), `${path}.tags`, tag)),
    section.handle == null ? null : label(budget(), `${path}.handle`, section.handle)];
  (section.subsections ?? []).forEach((child, index) => found.push(...sectionViolations(child, `${path}.subsections[${index}]`)));
  return found;
}

function taskViolations(task, path) {
  const add = budget();
  const lane = task.lane ?? {};
  const found = [label(add, `${path}.name`, task.name), label(add, `${path}.type`, task.type)];
  const text = (field, value) => found.push(add(`${path}.${field}`, value));
  const many = (field, values) => (values ?? []).forEach(value => text(field, value));
  ['model', 'model_rationale', 'personality'].forEach(field => text(field, task[field]));
  many('acceptance_criteria', task.acceptance_criteria);
  for (const ref of task.external_refs ?? []) { text('external_refs.repository', ref.repository); text('external_refs.canonical_url', ref.canonical_url); }
  ['test_plan', 'qa_plan', 'correctness', 'status_label', 'handle'].forEach(field => text(field, task[field]));
  many('tags', task.tags);
  many('section_ids', task.section_ids);
  ['body', 'role_guidance', 'executor_role', 'intent', 'parent_task_id'].forEach(field => text(field, task[field]));
  many('depends_on', task.depends_on);
  ['assigned_tab_id', 'group'].forEach(field => text(field, task[field]));
  ['tab_id', 'workspace_id', 'workspace_name', 'worktree_path', 'branch', 'base', 'destination', 'cleanup_status']
    .forEach(field => text(`lane.${field}`, lane[field]));
  many('lane.cleanup_hints', lane.cleanup_hints);
  if (task.competition) { many('competition.models', task.competition.models); text('competition.judge_hint', task.competition.judge_hint); }
  return found;
}

function oversizedStrings(value, path, found) {
  if (typeof value === 'string') {
    if (bytes(value) > MAX_PLAN_TEXT_BYTES) found.push(path);
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => oversizedStrings(item, [...path, item?.id ? {id: item.id} : index], found));
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (bytes(key) > MAX_PLAN_TEXT_BYTES) found.push([...path, key]);
      oversizedStrings(item, [...path, key], found);
    }
  }
  return found;
}

function rowViolations(plan) {
  const found = [];
  const row = (name, value) => {
    if (bytes(JSON.stringify(value)) > MAX_STORED_ROW_BYTES) found.push(`${name}: row exceeds ${MAX_STORED_ROW_BYTES} bytes`);
  };
  for (const task of plan.tasks) {
    const {milestones = [], execution_attempts = [], ...rest} = task;
    row(`task ${task.id}`, rest);
    milestones.forEach(milestone => row(`task ${task.id} milestone`, milestone));
    execution_attempts.forEach(attempt => row(`task ${task.id} attempt`, attempt));
  }
  const {tasks, ...header} = plan;
  row('plan header (upper bound)', header);
  return found;
}

// Everything validate_plan and the fixture row-size check would refuse in one plan.
export function planTextViolations(plan) {
  const found = [label(budget(), 'title', plan.title),
    ...(plan.sections ?? []).flatMap((section, index) => sectionViolations(section, `sections[${index}]`)),
    ...plan.tasks.flatMap(task => taskViolations(task, `tasks{${task.id}}`)),
    ...oversizedStrings(plan, [], []).map(path => `${formatPath(path)}: plan text exceeds ${MAX_PLAN_TEXT_BYTES} UTF-8 bytes`),
    ...rowViolations(plan)];
  return found.filter(Boolean);
}

export function formatPath(path) {
  return path.map(segment => typeof segment === 'object' ? `{${segment.id}}` : typeof segment === 'number' ? `[${segment}]` : `.${segment}`)
    .join('').replace(/^\./, '');
}

export function valueAt(root, path) {
  return path.reduce((value, segment) => value == null ? undefined
    : typeof segment === 'object' ? value.find?.(item => item?.id === segment.id) : value[segment], root);
}

function setAt(root, path, next) {
  valueAt(root, path.slice(0, -1))[path.at(-1)] = next;
}

function truncateUtf8(text, limit) {
  let used = 0;
  let end = 0;
  for (const character of text) {
    const size = bytes(character);
    if (used + size > limit) break;
    used += size;
    end += character.length;
  }
  return text.slice(0, end);
}

// No 1.24.2 startup or routine path rewrites or rejects stored over-bound text, and reads never
// validate it; only fixture import does. An archived plan is staged with each over-bound string
// cut to the bound at a character boundary and every cut recorded. Any other violation refuses.
export function truncateArchivedPlanText(document) {
  const truncated = [];
  for (const plan of document.plans) {
    const paths = oversizedStrings(plan, [], []);
    if (!paths.length) continue;
    if (plan.status !== 'archived') {
      throw new Error(`plan=${plan.id}: ${plan.status} plan holds text over ${MAX_PLAN_TEXT_BYTES} bytes at ${formatPath(paths[0])}`);
    }
    for (const path of paths) {
      const text = valueAt(plan, path);
      if (typeof text !== 'string') throw new Error(`plan=${plan.id}: over-bound object key at ${formatPath(path)}`);
      const staged = truncateUtf8(text, MAX_PLAN_TEXT_BYTES);
      setAt(plan, path, staged);
      truncated.push({plan_id: plan.id, path, captured_bytes: bytes(text), staged_bytes: bytes(staged)});
    }
  }
  document.replay_truncated_plan_text = truncated;
  requirePlanText(document);
  return truncated;
}

export function requirePlanText(document) {
  for (const plan of document.plans ?? []) {
    const [violation] = planTextViolations(plan);
    if (violation) throw new Error(`plan=${plan.id} (${plan.status}): ${violation}`);
  }
  for (const row of document.replay_truncated_plan_text ?? []) {
    const plan = document.plans.find(plan => plan.id === row.plan_id);
    const text = plan && valueAt(plan, row.path);
    if (plan?.status !== 'archived' || typeof text !== 'string' || bytes(text) !== row.staged_bytes
      || row.staged_bytes > MAX_PLAN_TEXT_BYTES || row.captured_bytes <= MAX_PLAN_TEXT_BYTES) {
      throw new Error(`plan=${row.plan_id}: recorded text truncation no longer matches ${formatPath(row.path)}`);
    }
  }
}

// Each recorded cut must restore as exactly the staged text.
export function planTextVerdict(document, restored) {
  return (document.replay_truncated_plan_text ?? []).flatMap(row => {
    const expected = valueAt(document.plans.find(plan => plan.id === row.plan_id), row.path);
    const actual = restored.get(row.plan_id);
    if (!actual) return [`plan=${row.plan_id}: not restored`];
    const text = valueAt(actual, row.path);
    return text === expected ? [] : [`plan=${row.plan_id}: ${formatPath(row.path)} restored as ${typeof text === 'string'
      ? `${bytes(text)} bytes` : 'missing'}, expected the ${row.staged_bytes}-byte staged cut of ${row.captured_bytes} bytes`];
  });
}
