use std::collections::{BTreeMap, BTreeSet};

use super::super::mission_control::{ProviderAllowance, KPI_ENABLED_SETTING};
use super::measurement::{
    identity_id, identity_sentinel, normalize_group_tree, normalize_role, role_label, roles_equal,
    team_from_row_id,
};
use super::{
    AllowanceAttribution, AllowanceEntry, AnalyticsFilters, AnalyticsGroupBy, AnalyticsQuery,
    AnalyticsRefusal, AnalyticsScope, AnalyticsSnapshot, BounceTaskRow, BucketBound, Coverage,
    Dimension, GroupKey, GroupRow, GroupTotals, KeyReason, LedgerCoverage, LedgerRead, MoneyBlock,
    OwnerMessageUnit, QualityMinusRow, RecordingBlock, RecordingState, ScopeDirectory, TabBucket,
    TabCreatedKind, TabKindCounts, TabsCreatedBlock, TabsCreatedState, TokenAggregateRow,
    TokenBlock, TokenBucket, Totals, MACHINE_SCOPE,
};

const MIN_RANK_N: u64 = 3;

/// Accuracy inputs for the Overview Breakdown. Volumes, time and quota come from the
/// ledger rows alone; these only say which units missed.
#[derive(Clone, Copy)]
pub struct TaskFoldInput<'a> {
    pub bounces: &'a [BounceTaskRow],
    pub owner_units: &'a [OwnerMessageUnit],
    /// Executor self-minus events for quality rate (never carry message text).
    pub quality_minuses: &'a [QualityMinusRow],
    /// Task id -> `work:<value>`; a unit absent here has kind `unset`.
    pub task_kinds: &'a BTreeMap<String, String>,
    /// When false, ignore any `jev_judgment` on owner units (no invented labels).
    pub use_jev: bool,
}

pub struct ProjectionInput<'a> {
    pub query: &'a AnalyticsQuery,
    pub buckets: &'a [BucketBound],
    pub directory: &'a ScopeDirectory,
    pub ledger: &'a LedgerRead,
    pub allowance: &'a [(String, ProviderAllowance)],
    pub now: u64,
    pub task_fold: Option<TaskFoldInput<'a>>,
}

pub fn project_snapshot(
    input: &ProjectionInput<'_>,
) -> Result<AnalyticsSnapshot, AnalyticsRefusal> {
    refuse_foreign_scope(input)?;
    Ok(AnalyticsSnapshot {
        scope: AnalyticsScope {
            kind: MACHINE_SCOPE,
            includes_mesh_peers: false,
        },
        as_of: input.now,
        range: input.query.range.clone(),
        bucket: input.query.bucket,
        group_by: input.query.group_by,
        recording: recording_block(input.ledger),
        tokens: token_block(input),
        tabs_created: tabs_block(input),
        allowance: allowance_entries(input),
        money: MoneyBlock::NOT_RECORDED,
    })
}

/// Every workspace, team and plan passes the same rule: an id is in scope when this
/// machine holds its record or its ledger recorded it inside the range.
fn refuse_foreign_scope(input: &ProjectionInput<'_>) -> Result<(), AnalyticsRefusal> {
    let directory = input.directory;
    let mut workspaces: BTreeSet<&str> = directory.workspaces.keys().map(String::as_str).collect();
    let mut plans: BTreeSet<&str> = directory.plans.keys().map(String::as_str).collect();
    let mut teams: BTreeSet<&str> = directory.teams.keys().map(String::as_str).collect();
    teams.extend(
        directory
            .plans
            .values()
            .filter_map(|plan| plan.team_id.as_deref()),
    );
    if let LedgerRead::Recorded(aggregates) = input.ledger {
        for row in &aggregates.tokens {
            workspaces.extend(row.workspace_id.as_deref());
            plans.extend(row.plan_id.as_deref());
            teams.extend(
                identity_id(row.team_id.as_deref(), identity_sentinel::NO_TEAM).into_iter(),
            );
        }
        for row in &aggregates.tabs {
            workspaces.extend(row.workspace_id.as_deref());
        }
    }
    let filters = &input.query.filters;
    require_known(&filters.workspaces, "workspace", &workspaces)?;
    require_known(&filters.teams, "team", &teams)?;
    require_known(&filters.plans, "plan", &plans)
}

fn require_known(
    values: &Option<Vec<Option<String>>>,
    dimension: &str,
    known: &BTreeSet<&str>,
) -> Result<(), AnalyticsRefusal> {
    for id in values.iter().flatten().flatten() {
        if !known.contains(id.as_str()) {
            return Err(AnalyticsRefusal::foreign(format!(
                "{dimension} {id} is not held by this machine"
            )));
        }
    }
    Ok(())
}

fn recording_block(ledger: &LedgerRead) -> RecordingBlock {
    let empty = RecordingBlock {
        state: RecordingState::Disabled,
        reason: None,
        enable_setting: None,
        first_recorded_at: None,
        last_recorded_at: None,
        workspace_recorded_since: None,
    };
    match ledger {
        LedgerRead::Disabled => RecordingBlock {
            enable_setting: Some(KPI_ENABLED_SETTING),
            ..empty
        },
        LedgerRead::Unavailable { reason } => RecordingBlock {
            state: RecordingState::Unavailable,
            reason: Some(reason.clone()),
            ..empty
        },
        LedgerRead::Recorded(aggregates) => RecordingBlock {
            state: RecordingState::Recording,
            first_recorded_at: aggregates.coverage.first_recorded_at,
            last_recorded_at: aggregates.coverage.last_recorded_at,
            workspace_recorded_since: aggregates.coverage.workspace_recorded_since,
            ..empty
        },
    }
}

/// The ledger upgrade mark proves recording was running even before a first row,
/// which is what lets an idle recorded bucket read as a real zero.
fn recording_since(coverage: &LedgerCoverage) -> Option<u64> {
    match (
        coverage.first_recorded_at,
        coverage.workspace_recorded_since,
    ) {
        (Some(first), Some(mark)) => Some(first.min(mark)),
        (first, mark) => first.or(mark),
    }
}

/// Recording is not known to have covered a bucket before `since` or from `now` on.
fn coverage(bound: &BucketBound, since: Option<u64>, now: u64, has_rows: bool) -> Coverage {
    let covered = match since {
        None => Coverage::NotRecorded,
        Some(_) if bound.start >= now => Coverage::NotRecorded,
        Some(since) if bound.end <= since => Coverage::NotRecorded,
        Some(since) if bound.start < since || bound.end > now => Coverage::Partial,
        Some(_) => Coverage::Recorded,
    };
    if has_rows && covered == Coverage::NotRecorded {
        return Coverage::Partial;
    }
    covered
}

fn within<T>(values: &Option<Vec<T>>, hit: impl Fn(&T) -> bool) -> bool {
    match values {
        Some(values) if !values.is_empty() => values.iter().any(hit),
        _ => true,
    }
}

pub(super) fn row_matches(filters: &AnalyticsFilters, row: &TokenAggregateRow) -> bool {
    let workspace = identity_id(
        row.workspace_id.as_deref(),
        identity_sentinel::WORKSPACE_NOT_RECORDED,
    );
    let plan = identity_id(row.plan_id.as_deref(), identity_sentinel::NO_PLAN);
    let team = identity_id(row.team_id.as_deref(), identity_sentinel::NO_TEAM);
    within(&filters.providers, |provider| provider == &row.provider)
        && within(&filters.models, |key| {
            key.provider == row.provider && key.model == row.model
        })
        && within(&filters.workspaces, |selected| {
            selected.as_deref() == workspace
        })
        && within(&filters.plans, |selected| selected.as_deref() == plan)
        && within(&filters.teams, |selected| selected.as_deref() == team)
        && within(&filters.roles, |selected| {
            roles_equal(selected, row.role.as_deref())
        })
}

fn key(dimension: Dimension, id: Option<&str>, reason: Option<KeyReason>) -> GroupKey {
    GroupKey {
        dimension,
        id: id.map(str::to_string),
        provider: None,
        model: None,
        reason,
    }
}

fn provider_key(provider: &str) -> GroupKey {
    if provider.trim().is_empty() {
        return key(
            Dimension::Provider,
            None,
            Some(KeyReason::ProviderNotReported),
        );
    }
    key(Dimension::Provider, Some(provider), None)
}

fn model_key(row: &TokenAggregateRow) -> GroupKey {
    GroupKey {
        dimension: Dimension::Model,
        id: row.model.clone(),
        provider: Some(row.provider.clone()),
        model: None,
        reason: row.model.is_none().then_some(KeyReason::ModelNotReported),
    }
}

fn effort_key(row: &TokenAggregateRow) -> GroupKey {
    let effort = row
        .effort
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    GroupKey {
        dimension: Dimension::Effort,
        id: effort.map(str::to_string),
        provider: Some(row.provider.clone()),
        model: row.model.clone(),
        reason: effort.is_none().then_some(KeyReason::EffortNotReported),
    }
}

fn record_key(
    dimension: Dimension,
    id: Option<&str>,
    held: bool,
    absent: KeyReason,
    deleted: KeyReason,
) -> GroupKey {
    match id {
        None => key(dimension, None, Some(absent)),
        Some(id) => key(dimension, Some(id), (!held).then_some(deleted)),
    }
}

fn role_key(row: &TokenAggregateRow) -> GroupKey {
    let role = normalize_role(row.role.as_deref());
    let missing = role.is_none();
    key(
        Dimension::Role,
        role.as_deref(),
        missing.then_some(KeyReason::NoRole),
    )
}

fn group_path(input: &ProjectionInput<'_>, row: &TokenAggregateRow) -> Vec<GroupKey> {
    let directory = input.directory;
    match input.query.group_by {
        AnalyticsGroupBy::ProviderModel => {
            vec![provider_key(&row.provider), model_key(row), effort_key(row)]
        }
        AnalyticsGroupBy::Role => vec![role_key(row), model_key(row), effort_key(row)],
        AnalyticsGroupBy::Workspace => {
            let id = identity_id(
                row.workspace_id.as_deref(),
                identity_sentinel::WORKSPACE_NOT_RECORDED,
            );
            let held = id.is_some_and(|id| directory.workspaces.contains_key(id));
            let reasons = (KeyReason::WorkspaceNotRecorded, KeyReason::WorkspaceDeleted);
            vec![
                record_key(Dimension::Workspace, id, held, reasons.0, reasons.1),
                model_key(row),
                effort_key(row),
            ]
        }
        AnalyticsGroupBy::Plan => {
            let id = identity_id(row.plan_id.as_deref(), identity_sentinel::NO_PLAN);
            let held = id.is_some_and(|id| directory.plans.contains_key(id));
            vec![
                record_key(
                    Dimension::Plan,
                    id,
                    held,
                    KeyReason::NoPlan,
                    KeyReason::PlanDeleted,
                ),
                model_key(row),
                effort_key(row),
            ]
        }
        AnalyticsGroupBy::TaskKind => {
            let kinds = input.task_fold.as_ref().map(|fold| fold.task_kinds);
            let kind = unit_kind(kinds, unit_id(row));
            vec![
                key(Dimension::TaskKind, Some(kind), None),
                model_key(row),
                effort_key(row),
            ]
        }
        AnalyticsGroupBy::Team => {
            let (id, reason) = team_from_row_id(directory, row.team_id.as_deref());
            vec![
                GroupKey {
                    dimension: Dimension::Team,
                    id,
                    provider: None,
                    model: None,
                    reason,
                },
                model_key(row),
                effort_key(row),
            ]
        }
    }
}

fn label_for(directory: &ScopeDirectory, key: &GroupKey) -> Option<String> {
    let id = key.id.as_deref()?;
    match key.dimension {
        Dimension::Provider => Some(
            directory
                .providers
                .get(id)
                .cloned()
                .unwrap_or_else(|| id.to_string()),
        ),
        Dimension::Model | Dimension::Effort | Dimension::TaskKind => Some(id.to_string()),
        Dimension::Role => Some(role_label(id)),
        Dimension::Workspace => directory.workspaces.get(id).cloned(),
        Dimension::Team => directory.teams.get(id).cloned().flatten(),
        Dimension::Plan => directory.plans.get(id).map(|plan| plan.title.clone()),
    }
}

/// Heaviest first; on a tie a resolved id sorts before a null one.
pub(super) fn rank(a: (&Totals, &GroupKey), b: (&Totals, &GroupKey)) -> std::cmp::Ordering {
    b.0.weight()
        .cmp(&a.0.weight())
        .then_with(|| (a.1.id.is_none(), a.1).cmp(&(b.1.id.is_none(), b.1)))
}

fn ranked_totals(groups: BTreeMap<GroupKey, Totals>) -> Vec<GroupTotals> {
    let mut rows: Vec<GroupTotals> = groups
        .into_iter()
        .map(|(key, totals)| GroupTotals { key, totals })
        .collect();
    rows.sort_by(|a, b| rank((&a.totals, &a.key), (&b.totals, &b.key)));
    rows
}

fn ranked_rows(
    directory: &ScopeDirectory,
    groups: BTreeMap<GroupKey, GroupFold>,
    inaccurate: &BTreeSet<String>,
) -> Vec<GroupRow> {
    let mut rows: Vec<GroupRow> = groups
        .into_iter()
        .map(|(key, fold)| GroupRow {
            label: label_for(directory, &key),
            key,
            task_metrics: (!fold.units.is_empty())
                .then(|| metrics_from_units(&fold.units, fold.totals.turns, inaccurate)),
            totals: fold.totals,
            children: ranked_rows(directory, fold.children, inaccurate),
        })
        .collect();
    rows.sort_by(|a, b| rank((&a.totals, &a.key), (&b.totals, &b.key)));
    rows
}

/// One node of the Breakdown tree: its volumes and the units that produced them.
#[derive(Default)]
struct GroupFold {
    totals: Totals,
    units: BTreeMap<String, UnitAcc>,
    children: BTreeMap<GroupKey, GroupFold>,
}

/// Provider and model that carry most of each unit's rounds. A side response from another
/// model adds tokens to the unit's rows but never opens a task there.
struct UnitOwners(BTreeMap<String, ((String, Option<String>), u64)>);

impl UnitOwners {
    fn of<'a>(rows: impl Iterator<Item = &'a TokenAggregateRow>) -> Self {
        let mut turns: BTreeMap<&str, BTreeMap<(&str, Option<&str>), u64>> = BTreeMap::new();
        for row in rows {
            if let Some(unit) = unit_id(row) {
                let entry = turns
                    .entry(unit)
                    .or_default()
                    .entry((row.provider.as_str(), row.model.as_deref()))
                    .or_insert(0);
                *entry = entry.saturating_add(row.turns);
            }
        }
        Self(
            turns
                .into_iter()
                .filter_map(|(unit, by_model)| {
                    let ((provider, model), top) = by_model
                        .into_iter()
                        .max_by_key(|(key, turns)| (*turns, std::cmp::Reverse(*key)))?;
                    Some((
                        unit.to_string(),
                        ((provider.to_string(), model.map(str::to_string)), top),
                    ))
                })
                .collect(),
        )
    }

    fn owner(&self, row: &TokenAggregateRow) -> Option<&(String, Option<String>)> {
        self.0.get(unit_id(row)?).map(|(owner, _)| owner)
    }

    fn provider_counts(&self, row: &TokenAggregateRow) -> bool {
        self.owner(row)
            .is_none_or(|(provider, _)| *provider == row.provider)
    }

    fn model_counts(&self, row: &TokenAggregateRow) -> bool {
        self.owner(row)
            .is_none_or(|owner| owner.0 == row.provider && owner.1 == row.model)
    }
}

fn absorb_path(
    groups: &mut BTreeMap<GroupKey, GroupFold>,
    path: &[GroupKey],
    row: &TokenAggregateRow,
    window: &BTreeMap<String, u64>,
    owners: &UnitOwners,
) {
    let Some((head, rest)) = path.split_first() else {
        return;
    };
    let fold = groups.entry(head.clone()).or_default();
    fold.totals.add_row(row);
    let counts = match head.dimension {
        Dimension::Provider => owners.provider_counts(row),
        Dimension::Model | Dimension::Effort => owners.model_counts(row),
        _ => true,
    };
    if let Some(unit) = unit_id(row).filter(|_| counts) {
        fold.units
            .entry(unit.to_string())
            .or_default()
            .add_row(row, window);
    }
    absorb_path(&mut fold.children, rest, row, window, owners);
}

fn token_block(input: &ProjectionInput<'_>) -> TokenBlock {
    let LedgerRead::Recorded(aggregates) = input.ledger else {
        return TokenBlock {
            totals: None,
            series: input
                .buckets
                .iter()
                .map(|bound| TokenBucket {
                    start: bound.start,
                    end: bound.end,
                    label: bound.label.clone(),
                    coverage: Coverage::NotRecorded,
                    totals: None,
                    groups: Vec::new(),
                })
                .collect(),
            groups: Vec::new(),
            normalized_groups: Vec::new(),
        };
    };
    let len = input.buckets.len();
    let mut bucket_totals = vec![Totals::default(); len];
    let mut bucket_rows = vec![false; len];
    let mut bucket_groups: Vec<BTreeMap<GroupKey, Totals>> = vec![BTreeMap::new(); len];
    let mut groups: BTreeMap<GroupKey, GroupFold> = BTreeMap::new();
    let mut overall = Totals::default();
    let window = provider_window_tokens(&aggregates.tokens);
    let owners = UnitOwners::of(
        aggregates
            .tokens
            .iter()
            .filter(|row| row.bucket < len && row_matches(&input.query.filters, row)),
    );
    for row in aggregates.tokens.iter().filter(|row| row.bucket < len) {
        if !row_matches(&input.query.filters, row) {
            continue;
        }
        let path = group_path(input, row);
        // Chart segments are the Breakdown tops for the active group-by.
        let Some(root) = path.first().cloned() else {
            continue;
        };
        overall.add_row(row);
        bucket_totals[row.bucket].add_row(row);
        bucket_rows[row.bucket] = true;
        bucket_groups[row.bucket]
            .entry(root)
            .or_default()
            .add_row(row);
        absorb_path(&mut groups, &path, row, &window, &owners);
    }
    let since = recording_since(&aggregates.coverage);
    let series: Vec<TokenBucket> = input
        .buckets
        .iter()
        .zip(bucket_groups)
        .enumerate()
        .map(|(index, (bound, groups))| {
            let coverage = coverage(bound, since, input.now, bucket_rows[index]);
            let recorded = coverage != Coverage::NotRecorded;
            TokenBucket {
                start: bound.start,
                end: bound.end,
                label: bound.label.clone(),
                coverage,
                totals: recorded.then_some(bucket_totals[index]),
                groups: ranked_totals(groups),
            }
        })
        .collect();
    let any_recorded = series
        .iter()
        .any(|bucket| bucket.coverage != Coverage::NotRecorded);
    let inaccurate = input
        .task_fold
        .as_ref()
        .map(inaccurate_units)
        .unwrap_or_default();
    let groups = ranked_rows(input.directory, groups, &inaccurate);
    let normalized_groups = if groups.iter().any(|row| row.task_metrics.is_some()) {
        normalize_group_tree(&groups)
    } else {
        Vec::new()
    };
    TokenBlock {
        totals: any_recorded.then_some(overall),
        series,
        groups,
        normalized_groups,
    }
}

fn tabs_block(input: &ProjectionInput<'_>) -> TabsCreatedBlock {
    let blank_series = |since: Option<u64>| -> Vec<TabBucket> {
        input
            .buckets
            .iter()
            .map(|bound| TabBucket {
                start: bound.start,
                end: bound.end,
                label: bound.label.clone(),
                coverage: coverage(bound, since, input.now, false),
                total: None,
            })
            .collect()
    };
    let not_counted = || TabsCreatedBlock {
        state: TabsCreatedState::NotCounted,
        counted_since: None,
        total: None,
        by_kind: None,
        series: blank_series(None),
    };
    let LedgerRead::Recorded(aggregates) = input.ledger else {
        return not_counted();
    };
    let Some(since) = aggregates.coverage.tabs_counted_since else {
        return not_counted();
    };
    if input.query.filters.narrows_beyond_workspace() {
        return TabsCreatedBlock {
            state: TabsCreatedState::NotAttributed,
            counted_since: Some(since),
            total: None,
            by_kind: None,
            series: blank_series(Some(since)),
        };
    }
    let len = input.buckets.len();
    let mut per_bucket = vec![0u64; len];
    let mut bucket_rows = vec![false; len];
    let mut kinds = TabKindCounts::default();
    for row in aggregates.tabs.iter().filter(|row| row.bucket < len) {
        if !within(&input.query.filters.workspaces, |workspace| {
            workspace == &row.workspace_id
        }) {
            continue;
        }
        per_bucket[row.bucket] = per_bucket[row.bucket].saturating_add(row.count);
        bucket_rows[row.bucket] = true;
        match row.tab_kind {
            TabCreatedKind::Agent => kinds.agent = kinds.agent.saturating_add(row.count),
            TabCreatedKind::Terminal => kinds.terminal = kinds.terminal.saturating_add(row.count),
        }
    }
    let series: Vec<TabBucket> = input
        .buckets
        .iter()
        .enumerate()
        .map(|(index, bound)| {
            let coverage = coverage(bound, Some(since), input.now, bucket_rows[index]);
            TabBucket {
                start: bound.start,
                end: bound.end,
                label: bound.label.clone(),
                coverage,
                total: (coverage != Coverage::NotRecorded).then_some(per_bucket[index]),
            }
        })
        .collect();
    let any_counted = series
        .iter()
        .any(|bucket| bucket.coverage != Coverage::NotRecorded);
    TabsCreatedBlock {
        state: TabsCreatedState::Counted,
        counted_since: Some(since),
        total: any_counted.then(|| kinds.agent.saturating_add(kinds.terminal)),
        by_kind: any_counted.then_some(kinds),
        series,
    }
}

fn allowance_entries(input: &ProjectionInput<'_>) -> Vec<AllowanceEntry> {
    input
        .allowance
        .iter()
        .filter(|(provider, _)| {
            within(&input.query.filters.providers, |selected| {
                selected == provider
            })
        })
        .map(|(provider, allowance)| AllowanceEntry {
            provider: provider.clone(),
            allowance: allowance.clone(),
            attribution: AllowanceAttribution::UNAVAILABLE,
        })
        .collect()
}

#[path = "overview_fold.rs"]
pub(super) mod overview_fold;
use overview_fold::{
    inaccurate_units, metrics_from_units, provider_window_tokens, unit_id, unit_kind, UnitAcc,
};
pub use overview_fold::{jev_unit_splits, work_kind_from_tags};
