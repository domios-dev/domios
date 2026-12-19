use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use codeterm_usage::contract::BillingMode;

use super::KeyReason;

const MIN_RANK_N: usize = 3;
const MS_PER_MINUTE: f64 = 60_000.0;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum FairnessMode {
    SameTaskId,
    SameTaskClass,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum TaskClassKey {
    Tag(String),
    Section(String),
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[serde(deny_unknown_fields)]
pub struct CompareFilters {
    #[serde(default)]
    pub providers: Option<Vec<String>>,
    #[serde(default)]
    pub roles: Option<Vec<Option<String>>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[serde(deny_unknown_fields)]
pub struct CompareQuery {
    pub fairness: FairnessMode,
    #[serde(default)]
    pub task_class: Option<TaskClassKey>,
    #[serde(default)]
    pub filters: CompareFilters,
}

/// Host/CLI request that selects a local range, then runs the pure compare fold.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[serde(deny_unknown_fields)]
pub struct CompareReportRequest {
    pub range: super::AnalyticsRange,
    pub fairness: FairnessMode,
    #[serde(default)]
    pub task_class: Option<TaskClassKey>,
    /// When omitted, every provider and every role are included.
    #[serde(default)]
    pub filters: Option<CompareFilters>,
    #[serde(default)]
    pub plan_id: Option<String>,
    #[serde(default)]
    pub task_ids: Option<Vec<String>>,
    #[serde(default)]
    pub scope: Option<super::AnalyticsScopeRequest>,
}

impl CompareReportRequest {
    pub fn into_query(self) -> CompareQuery {
        CompareQuery {
            fairness: self.fairness,
            task_class: self.task_class,
            filters: self.filters.unwrap_or_default(),
        }
    }
}

/// Refuse mesh/foreign scope the same way analytics does; range checks reuse analytics limits.
pub fn validate_compare_report(
    request: &CompareReportRequest,
) -> Result<super::LocalDays, super::AnalyticsRefusal> {
    if let Some(scope) = &request.scope {
        if scope.kind != super::MACHINE_SCOPE || scope.includes_mesh_peers {
            return Err(super::AnalyticsRefusal::foreign(
                "analytics reads this machine only; other machines' ledgers are not read",
            ));
        }
    }
    if let Some(plan_id) = &request.plan_id {
        super::check_id(plan_id, "plan_id")?;
    }
    if let Some(task_ids) = &request.task_ids {
        super::check_len(task_ids.len(), "task_ids")?;
        for task_id in task_ids {
            super::check_id(task_id, "task_ids")?;
        }
    }
    if let Some(filters) = &request.filters {
        if let Some(providers) = &filters.providers {
            super::check_len(providers.len(), "filters.providers")?;
            for provider in providers {
                super::check_id(provider, "filters.providers")?;
            }
        }
        if let Some(roles) = &filters.roles {
            super::check_len(roles.len(), "filters.roles")?;
            for role in roles.iter().flatten() {
                super::check_id(role, "filters.roles")?;
            }
        }
    }
    let probe = super::AnalyticsQuery {
        range: request.range.clone(),
        bucket: super::AnalyticsBucket::Week,
        filters: super::AnalyticsFilters::default(),
        group_by: super::AnalyticsGroupBy::ProviderModel,
        scope: request.scope.clone(),
        jev_split: false,
    };
    super::validate_query(&probe)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompareTaskMeta {
    pub task_id: String,
    pub tags: Vec<String>,
    pub section_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompareAttemptRow {
    pub task_id: String,
    pub tab_id: String,
    /// Plan binding for this attempt/task; Overview dims read this, not bounce.
    pub plan_id: Option<String>,
    /// Workspace resolved from the attempt/task binding when known.
    pub workspace_id: Option<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub actual_reasoning_effort: Option<String>,
    pub role: Option<String>,
    pub assigned_at: Option<u64>,
    pub closed_at: Option<u64>,
    pub reported_at: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompareTokenRow {
    pub task_id: String,
    pub tab_id: String,
    pub provider: String,
    pub model: Option<String>,
    pub role: Option<String>,
    pub input_tokens: u64,
    pub output_tokens: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProviderCompareQuota {
    pub provider: String,
    pub weekly_pct: Option<f32>,
    pub billing_mode: BillingMode,
}

pub struct CompareInput<'a> {
    pub query: &'a CompareQuery,
    pub tasks: &'a [CompareTaskMeta],
    pub attempts: &'a [CompareAttemptRow],
    pub tokens: &'a [CompareTokenRow],
    pub quotas: &'a [ProviderCompareQuota],
    pub window_provider_tokens: &'a BTreeMap<String, u64>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, PartialOrd, Ord, ts_rs::TS)]
pub struct CompareCellKey {
    pub provider: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort_reason: Option<KeyReason>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum QuotaShareEmptyReason {
    WeeklyPctMissing,
    WindowTokensZero,
}

#[derive(Debug, Clone, Serialize, PartialEq, ts_rs::TS)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum QuotaShareMetric {
    Value { pct: f64 },
    Empty { reason: QuotaShareEmptyReason },
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum MoneyEmptyReason {
    SubscriptionBilling,
    UnknownBilling,
    RatePathMissing,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, ts_rs::TS)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum MoneyMetric {
    Empty { reason: MoneyEmptyReason },
}

#[derive(Debug, Clone, Serialize, PartialEq, ts_rs::TS)]
pub struct TaskCellMetrics {
    pub rounds: u64,
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub minutes: f64,
    pub quota_share: QuotaShareMetric,
    pub money: MoneyMetric,
}

#[derive(Debug, Clone, Serialize, PartialEq, ts_rs::TS)]
pub struct TaskCellRow {
    pub cell: CompareCellKey,
    pub metrics: TaskCellMetrics,
}

#[derive(Debug, Clone, Serialize, PartialEq, ts_rs::TS)]
pub struct TaskCard {
    pub task_id: String,
    pub rows: Vec<TaskCellRow>,
}

#[derive(Debug, Clone, Serialize, PartialEq, ts_rs::TS)]
pub struct MetricStats {
    pub median: f64,
    pub p75: f64,
    pub n: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, ts_rs::TS)]
pub struct CellSummary {
    pub cell: CompareCellKey,
    pub n: usize,
    pub ranked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub rank: Option<usize>,
    pub rounds: MetricStats,
    pub tokens_in: MetricStats,
    pub tokens_out: MetricStats,
    pub minutes: MetricStats,
    pub quota_share: Option<MetricStats>,
    pub money: MoneyMetric,
}

#[derive(Debug, Clone, Serialize, PartialEq, ts_rs::TS)]
pub struct CompareSnapshot {
    pub fairness: FairnessMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub task_class: Option<TaskClassKey>,
    pub task_cards: Vec<TaskCard>,
    pub cell_summaries: Vec<CellSummary>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum CompareRefusalKind {
    FairnessClassRequired,
    CrossClassMix,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, ts_rs::TS)]
pub struct CompareRefusal {
    pub error: CompareRefusalKind,
    pub message: String,
}

pub fn project_compare(input: &CompareInput<'_>) -> Result<CompareSnapshot, CompareRefusal> {
    let tasks = select_tasks(input)?;
    let task_ids: BTreeSet<&str> = tasks.iter().map(|task| task.task_id.as_str()).collect();
    let mut cards: Vec<TaskCard> = tasks
        .iter()
        .filter(|task| task_ids.contains(task.task_id.as_str()))
        .map(|task| project_task_card(input, task))
        .filter(|card| !card.rows.is_empty())
        .collect();
    cards.sort_by(|a, b| a.task_id.cmp(&b.task_id));
    let cell_summaries = summarize_cells(&cards, input.quotas);
    Ok(CompareSnapshot {
        fairness: input.query.fairness,
        task_class: input.query.task_class.clone(),
        task_cards: cards,
        cell_summaries,
    })
}

fn select_tasks<'a>(
    input: &'a CompareInput<'_>,
) -> Result<Vec<&'a CompareTaskMeta>, CompareRefusal> {
    match input.query.fairness {
        FairnessMode::SameTaskId => Ok(input.tasks.iter().collect()),
        FairnessMode::SameTaskClass => {
            let Some(class) = input.query.task_class.as_ref() else {
                return Err(CompareRefusal {
                    error: CompareRefusalKind::FairnessClassRequired,
                    message: "same-task-class fairness requires a tag or section class key".into(),
                });
            };
            let matched: Vec<&CompareTaskMeta> = input
                .tasks
                .iter()
                .filter(|task| task_matches_class(task, class))
                .collect();
            let foreign: Vec<&str> = input
                .tasks
                .iter()
                .filter(|task| !task_matches_class(task, class))
                .map(|task| task.task_id.as_str())
                .collect();
            if !foreign.is_empty() && matched.is_empty() {
                return Err(CompareRefusal {
                    error: CompareRefusalKind::CrossClassMix,
                    message: format!(
                        "no tasks share class {}; excluded {}",
                        class_label(class),
                        foreign.join(", ")
                    ),
                });
            }
            Ok(matched)
        }
    }
}

fn task_matches_class(task: &CompareTaskMeta, class: &TaskClassKey) -> bool {
    match class {
        TaskClassKey::Tag(tag) => task.tags.iter().any(|value| value == tag),
        TaskClassKey::Section(section) => task.section_ids.iter().any(|value| value == section),
    }
}

fn class_label(class: &TaskClassKey) -> String {
    match class {
        TaskClassKey::Tag(tag) => format!("tag:{tag}"),
        TaskClassKey::Section(section) => format!("section:{section}"),
    }
}

fn project_task_card(input: &CompareInput<'_>, task: &CompareTaskMeta) -> TaskCard {
    let mut by_cell: BTreeMap<CompareCellKey, Acc> = BTreeMap::new();
    for attempt in input
        .attempts
        .iter()
        .filter(|attempt| attempt.task_id == task.task_id)
        .filter(|attempt| attempt_matches(input.query, attempt))
    {
        let cell = cell_from_attempt(attempt);
        let entry = by_cell.entry(cell).or_default();
        entry.rounds = entry.rounds.saturating_add(1);
        entry.minutes += wall_minutes(attempt);
        entry.tabs.insert(attempt.tab_id.clone());
    }
    for (cell, acc) in by_cell.iter_mut() {
        for row in input.tokens.iter().filter(|row| {
            row.task_id == task.task_id
                && acc.tabs.contains(&row.tab_id)
                && row.provider == cell.provider
                && row.model == cell.model
                && role_matches(&input.query.filters.roles, &row.role)
        }) {
            acc.tokens_in = acc.tokens_in.saturating_add(row.input_tokens);
            acc.tokens_out = acc.tokens_out.saturating_add(row.output_tokens);
        }
    }
    let mut rows: Vec<TaskCellRow> = by_cell
        .into_iter()
        .map(|(cell, acc)| {
            let cell_tokens = acc.tokens_in.saturating_add(acc.tokens_out);
            let quota = quota_for(input, &cell.provider);
            TaskCellRow {
                metrics: TaskCellMetrics {
                    rounds: acc.rounds,
                    tokens_in: acc.tokens_in,
                    tokens_out: acc.tokens_out,
                    minutes: acc.minutes,
                    quota_share: quota_share(cell_tokens, &cell.provider, input, quota),
                    money: money_for(quota),
                },
                cell,
            }
        })
        .collect();
    rows.sort_by(|a, b| a.cell.cmp(&b.cell));
    TaskCard {
        task_id: task.task_id.clone(),
        rows,
    }
}

#[derive(Default)]
struct Acc {
    rounds: u64,
    tokens_in: u64,
    tokens_out: u64,
    minutes: f64,
    tabs: BTreeSet<String>,
}

fn attempt_matches(query: &CompareQuery, attempt: &CompareAttemptRow) -> bool {
    provider_matches(&query.filters.providers, attempt.provider.as_deref())
        && role_matches(&query.filters.roles, &attempt.role)
}

fn provider_matches(filter: &Option<Vec<String>>, provider: Option<&str>) -> bool {
    match filter {
        Some(values) if !values.is_empty() => {
            let Some(provider) = provider else {
                return false;
            };
            values.iter().any(|value| value == provider)
        }
        _ => true,
    }
}

fn role_matches(filter: &Option<Vec<Option<String>>>, role: &Option<String>) -> bool {
    match filter {
        Some(values) if !values.is_empty() => values.iter().any(|selected| selected == role),
        _ => true,
    }
}

fn cell_from_attempt(attempt: &CompareAttemptRow) -> CompareCellKey {
    let provider = attempt
        .provider
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("")
        .to_string();
    let effort = first_effort(
        attempt.actual_reasoning_effort.as_deref(),
        attempt.reasoning_effort.as_deref(),
    );
    let missing = effort.is_none();
    CompareCellKey {
        provider,
        model: attempt.model.clone(),
        effort,
        effort_reason: missing.then_some(KeyReason::EffortNotReported),
    }
}

fn first_effort(actual: Option<&str>, requested: Option<&str>) -> Option<String> {
    [actual, requested]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|value| !value.is_empty())
        .map(str::to_string)
}

fn wall_minutes(attempt: &CompareAttemptRow) -> f64 {
    let Some(start) = attempt.assigned_at else {
        return 0.0;
    };
    let end = attempt.closed_at.or(attempt.reported_at);
    let Some(end) = end else {
        return 0.0;
    };
    if end <= start {
        return 0.0;
    }
    (end - start) as f64 / MS_PER_MINUTE
}

fn quota_for<'a>(input: &'a CompareInput<'_>, provider: &str) -> Option<&'a ProviderCompareQuota> {
    input.quotas.iter().find(|row| row.provider == provider)
}

fn quota_share(
    cell_tokens: u64,
    provider: &str,
    input: &CompareInput<'_>,
    quota: Option<&ProviderCompareQuota>,
) -> QuotaShareMetric {
    let Some(quota) = quota else {
        return QuotaShareMetric::Empty {
            reason: QuotaShareEmptyReason::WeeklyPctMissing,
        };
    };
    let Some(weekly_pct) = quota.weekly_pct else {
        return QuotaShareMetric::Empty {
            reason: QuotaShareEmptyReason::WeeklyPctMissing,
        };
    };
    let window = input
        .window_provider_tokens
        .get(provider)
        .copied()
        .unwrap_or(0);
    if window == 0 {
        return QuotaShareMetric::Empty {
            reason: QuotaShareEmptyReason::WindowTokensZero,
        };
    }
    let share = (cell_tokens as f64 / window as f64) * f64::from(weekly_pct);
    QuotaShareMetric::Value { pct: share }
}

fn money_for(quota: Option<&ProviderCompareQuota>) -> MoneyMetric {
    match quota.map(|row| row.billing_mode) {
        Some(BillingMode::Subscription) => MoneyMetric::Empty {
            reason: MoneyEmptyReason::SubscriptionBilling,
        },
        Some(BillingMode::Unknown) | None => MoneyMetric::Empty {
            reason: MoneyEmptyReason::UnknownBilling,
        },
        Some(BillingMode::Api) => MoneyMetric::Empty {
            reason: MoneyEmptyReason::RatePathMissing,
        },
    }
}

fn summarize_cells(cards: &[TaskCard], quotas: &[ProviderCompareQuota]) -> Vec<CellSummary> {
    let mut samples: BTreeMap<CompareCellKey, CellSamples> = BTreeMap::new();
    for card in cards {
        for row in &card.rows {
            samples
                .entry(row.cell.clone())
                .or_default()
                .push(&row.metrics);
        }
    }
    let mut summaries: Vec<CellSummary> = samples
        .into_iter()
        .map(|(cell, sample)| {
            let n = sample.rounds.len();
            let ranked = n >= MIN_RANK_N;
            let quota = quotas.iter().find(|row| row.provider == cell.provider);
            CellSummary {
                cell,
                n,
                ranked,
                rank: None,
                rounds: stats_u64(&sample.rounds),
                tokens_in: stats_u64(&sample.tokens_in),
                tokens_out: stats_u64(&sample.tokens_out),
                minutes: stats_f64(&sample.minutes),
                quota_share: (sample.quota_complete && !sample.quota_values.is_empty())
                    .then(|| stats_f64(&sample.quota_values)),
                money: money_for(quota),
            }
        })
        .collect();
    summaries.sort_by(|a, b| match (a.ranked, b.ranked) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => b
            .rounds
            .median
            .partial_cmp(&a.rounds.median)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.cell.cmp(&b.cell)),
    });
    let mut rank = 1usize;
    for summary in &mut summaries {
        if summary.ranked {
            summary.rank = Some(rank);
            rank += 1;
        }
    }
    summaries
}

#[derive(Default)]
struct CellSamples {
    rounds: Vec<u64>,
    tokens_in: Vec<u64>,
    tokens_out: Vec<u64>,
    minutes: Vec<f64>,
    quota_values: Vec<f64>,
    quota_complete: bool,
}

impl CellSamples {
    fn push(&mut self, metrics: &TaskCellMetrics) {
        if self.rounds.is_empty() {
            self.quota_complete = true;
        }
        self.rounds.push(metrics.rounds);
        self.tokens_in.push(metrics.tokens_in);
        self.tokens_out.push(metrics.tokens_out);
        self.minutes.push(metrics.minutes);
        match &metrics.quota_share {
            QuotaShareMetric::Value { pct } => self.quota_values.push(*pct),
            QuotaShareMetric::Empty { .. } => self.quota_complete = false,
        }
    }
}

fn stats_u64(values: &[u64]) -> MetricStats {
    let mut sorted = values.to_vec();
    sorted.sort_unstable();
    MetricStats {
        median: nearest_rank_u64(&sorted, 50.0) as f64,
        p75: nearest_rank_u64(&sorted, 75.0) as f64,
        n: values.len(),
    }
}

fn stats_f64(values: &[f64]) -> MetricStats {
    let mut sorted = values.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    MetricStats {
        median: nearest_rank_f64(&sorted, 50.0),
        p75: nearest_rank_f64(&sorted, 75.0),
        n: values.len(),
    }
}

fn nearest_rank_u64(sorted_ascending: &[u64], p: f64) -> u64 {
    if sorted_ascending.is_empty() {
        return 0;
    }
    let n = sorted_ascending.len();
    let rank = ((p / 100.0) * n as f64).ceil() as usize;
    let idx = rank.saturating_sub(1).min(n - 1);
    sorted_ascending[idx]
}

fn nearest_rank_f64(sorted_ascending: &[f64], p: f64) -> f64 {
    if sorted_ascending.is_empty() {
        return 0.0;
    }
    let n = sorted_ascending.len();
    let rank = ((p / 100.0) * n as f64).ceil() as usize;
    let idx = rank.saturating_sub(1).min(n - 1);
    sorted_ascending[idx]
}

#[cfg(test)]
mod tests;
