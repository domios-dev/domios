//! Machine-wide KPI analytics: the provider-neutral query a plugin sends, the
//! snapshot it receives, and the pure fold from bounded ledger aggregates.

mod compare;
mod measurement;
mod project;

use std::collections::BTreeMap;
use std::sync::Arc;

use chrono::{Duration, NaiveDate};
use serde::{Deserialize, Serialize};

use super::mission_control::ProviderAllowance;

pub use compare::{
    project_compare, validate_compare_report, CellSummary, CompareAttemptRow, CompareCellKey,
    CompareFilters, CompareInput, CompareQuery, CompareRefusal, CompareRefusalKind,
    CompareReportRequest, CompareSnapshot, CompareTaskMeta, CompareTokenRow, FairnessMode,
    MetricStats, MoneyEmptyReason, MoneyMetric, ProviderCompareQuota, QuotaShareEmptyReason,
    QuotaShareMetric, TaskCard, TaskCellMetrics, TaskCellRow, TaskClassKey,
};
pub use measurement::{
    normalize_role, owner_message_role, role_label, roles_equal, turns_per_task_or_defect,
};
pub use project::{
    jev_unit_splits, project_snapshot, work_kind_from_tags, ProjectionInput, TaskFoldInput,
};

pub const MAX_RANGE_DAYS: i64 = 92;
pub const MAX_DAY_BUCKET_DAYS: i64 = 31;
pub const MAX_FILTER_KEYS: usize = 64;
pub const MAX_ID_CHARS: usize = 256;
pub const MACHINE_SCOPE: &str = "machine";
const WEEK_DAYS: i64 = 7;

#[derive(Debug, Clone, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[serde(deny_unknown_fields)]
pub struct AnalyticsQuery {
    pub range: AnalyticsRange,
    pub bucket: AnalyticsBucket,
    #[serde(default)]
    pub filters: AnalyticsFilters,
    pub group_by: AnalyticsGroupBy,
    #[serde(default)]
    pub scope: Option<AnalyticsScopeRequest>,
    /// The caller's opt-in: split signal units by Jev judgment and judge quality beside agent hints.
    #[serde(default)]
    #[ts(as = "Option<bool>", optional)]
    pub jev_split: bool,
}

/// Local calendar days, both ends inclusive, in the caller's IANA time zone.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[serde(deny_unknown_fields)]
pub struct AnalyticsRange {
    pub from: String,
    pub to: String,
    pub tz: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum AnalyticsBucket {
    Day,
    Week,
}

/// Choices inside one list widen the selection; lists narrow each other. An empty
/// list selects nothing extra and reads as no filter. `null` selects the null key.
#[derive(Debug, Clone, Default, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[serde(deny_unknown_fields)]
pub struct AnalyticsFilters {
    #[serde(default)]
    pub providers: Option<Vec<String>>,
    #[serde(default)]
    pub models: Option<Vec<ModelKey>>,
    #[serde(default)]
    pub workspaces: Option<Vec<Option<String>>>,
    #[serde(default)]
    pub teams: Option<Vec<Option<String>>>,
    #[serde(default)]
    pub plans: Option<Vec<Option<String>>>,
    #[serde(default)]
    pub roles: Option<Vec<Option<String>>>,
}

impl AnalyticsFilters {
    /// Tab creation carries only a workspace, so any other filter cannot apply to it.
    pub fn narrows_beyond_workspace(&self) -> bool {
        active(&self.providers)
            || active(&self.models)
            || active(&self.teams)
            || active(&self.plans)
            || active(&self.roles)
    }
}

fn active<T>(values: &Option<Vec<T>>) -> bool {
    values.as_ref().is_some_and(|values| !values.is_empty())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, ts_rs::TS)]
#[serde(deny_unknown_fields)]
pub struct ModelKey {
    pub provider: String,
    pub model: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum AnalyticsGroupBy {
    ProviderModel,
    Role,
    Workspace,
    Team,
    Plan,
    /// The task's `work:<value>` tag; units without one group under `unset`.
    TaskKind,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq, ts_rs::TS)]
#[serde(deny_unknown_fields)]
pub struct AnalyticsScopeRequest {
    pub kind: String,
    #[serde(default)]
    pub includes_mesh_peers: bool,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum AnalyticsRefusalKind {
    InvalidQuery,
    Internal,
    /// The query names a scope this machine does not hold: a mesh rollup, or a
    /// workspace, team or plan id it never saw.
    ForeignScope,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, ts_rs::TS)]
pub struct AnalyticsRefusal {
    pub error: AnalyticsRefusalKind,
    pub message: String,
}

impl AnalyticsRefusal {
    pub fn internal(message: impl Into<String>) -> Self {
        Self {
            error: AnalyticsRefusalKind::Internal,
            message: message.into(),
        }
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self {
            error: AnalyticsRefusalKind::InvalidQuery,
            message: message.into(),
        }
    }

    pub fn foreign(message: impl Into<String>) -> Self {
        Self {
            error: AnalyticsRefusalKind::ForeignScope,
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalDays {
    pub from: NaiveDate,
    pub to: NaiveDate,
}

/// The time zone is resolved by the host, which owns the zone database.
pub fn validate_query(query: &AnalyticsQuery) -> Result<LocalDays, AnalyticsRefusal> {
    if let Some(scope) = &query.scope {
        if scope.kind != MACHINE_SCOPE || scope.includes_mesh_peers {
            return Err(AnalyticsRefusal::foreign(
                "analytics reads this machine only; other machines' ledgers are not read",
            ));
        }
    }
    let from = parse_day(&query.range.from, "range.from")?;
    let to = parse_day(&query.range.to, "range.to")?;
    if to < from {
        return Err(AnalyticsRefusal::invalid(
            "range.to must not be earlier than range.from",
        ));
    }
    let days = to.signed_duration_since(from).num_days() + 1;
    if days > MAX_RANGE_DAYS {
        return Err(AnalyticsRefusal::invalid(format!(
            "range must not exceed {MAX_RANGE_DAYS} days"
        )));
    }
    if query.bucket == AnalyticsBucket::Day && days > MAX_DAY_BUCKET_DAYS {
        return Err(AnalyticsRefusal::invalid(format!(
            "day buckets cover at most {MAX_DAY_BUCKET_DAYS} days; use week"
        )));
    }
    if query.range.tz.trim().is_empty() {
        return Err(AnalyticsRefusal::invalid("range.tz is required"));
    }
    validate_filters(&query.filters)?;
    Ok(LocalDays { from, to })
}

fn parse_day(value: &str, field: &str) -> Result<NaiveDate, AnalyticsRefusal> {
    NaiveDate::parse_from_str(value, "%Y-%m-%d")
        .map_err(|_| AnalyticsRefusal::invalid(format!("{field} must use YYYY-MM-DD format")))
}

fn validate_filters(filters: &AnalyticsFilters) -> Result<(), AnalyticsRefusal> {
    if let Some(providers) = &filters.providers {
        check_len(providers.len(), "filters.providers")?;
        for provider in providers {
            check_id(provider, "filters.providers")?;
        }
    }
    if let Some(models) = &filters.models {
        check_len(models.len(), "filters.models")?;
        for key in models {
            check_id(&key.provider, "filters.models.provider")?;
            if let Some(model) = &key.model {
                check_id(model, "filters.models.model")?;
            }
        }
    }
    for (values, field) in [
        (&filters.workspaces, "filters.workspaces"),
        (&filters.teams, "filters.teams"),
        (&filters.plans, "filters.plans"),
        (&filters.roles, "filters.roles"),
    ] {
        if let Some(values) = values {
            check_len(values.len(), field)?;
            for id in values.iter().flatten() {
                check_id(id, field)?;
            }
        }
    }
    Ok(())
}

pub(super) fn check_len(len: usize, field: &str) -> Result<(), AnalyticsRefusal> {
    if len > MAX_FILTER_KEYS {
        return Err(AnalyticsRefusal::invalid(format!(
            "{field} must not list more than {MAX_FILTER_KEYS} keys"
        )));
    }
    Ok(())
}

pub(super) fn check_id(value: &str, field: &str) -> Result<(), AnalyticsRefusal> {
    if value.trim().is_empty() || value != value.trim() {
        return Err(AnalyticsRefusal::invalid(format!(
            "{field} ids must be non-empty without surrounding whitespace"
        )));
    }
    if value.chars().count() > MAX_ID_CHARS {
        return Err(AnalyticsRefusal::invalid(format!(
            "{field} ids must not exceed {MAX_ID_CHARS} characters"
        )));
    }
    Ok(())
}

/// `end_day` is exclusive, so consecutive buckets share a boundary and never overlap.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalBucket {
    pub first_day: NaiveDate,
    pub end_day: NaiveDate,
}

/// Weeks run in seven-day steps from `from`; the last one ends with the range.
pub fn local_buckets(days: LocalDays, bucket: AnalyticsBucket) -> Vec<LocalBucket> {
    let step = match bucket {
        AnalyticsBucket::Day => 1,
        AnalyticsBucket::Week => WEEK_DAYS,
    };
    let end = days.to + Duration::days(1);
    let mut out = Vec::new();
    let mut start = days.from;
    while start < end {
        let next = (start + Duration::days(step)).min(end);
        out.push(LocalBucket {
            first_day: start,
            end_day: next,
        });
        start = next;
    }
    out
}

/// One bucket in epoch seconds, `end` exclusive, labelled with its first local day.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct BucketBound {
    pub start: u64,
    pub end: u64,
    pub label: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "snake_case")]
pub enum TabCreatedKind {
    Agent,
    Terminal,
}

impl TabCreatedKind {
    pub fn label(self) -> &'static str {
        match self {
            TabCreatedKind::Agent => "agent",
            TabCreatedKind::Terminal => "terminal",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "agent" => Some(TabCreatedKind::Agent),
            "terminal" => Some(TabCreatedKind::Terminal),
            _ => None,
        }
    }
}

/// One grouped `usage_fact` sum: a response is a turn and every identity column is the
/// fact's own. `quota_stamped_turns` counts facts carrying a weekly stamp and
/// `quota_pct_sum` adds those stamps; an unstamped fact is never read as zero.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TokenAggregateRow {
    pub bucket: usize,
    pub provider: String,
    pub model: Option<String>,
    pub workspace_id: Option<String>,
    pub team_id: Option<String>,
    pub plan_id: Option<String>,
    pub role: Option<String>,
    pub effort: Option<String>,
    pub work_unit_id: Option<String>,
    pub quota_stamped_turns: u64,
    pub quota_pct_sum: f64,
    /// Input + output tokens on facts that carried a weekly stamp.
    pub quota_stamped_tokens: u64,
    pub duration_ms: u64,
    pub turns: u64,
    pub input_tokens: u64,
    pub uncached_input_tokens: u64,
    pub output_tokens: u64,
    /// End time (ms) of each fact in the group, for wall-clock spans per unit.
    pub fact_ts_ms: Vec<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TabCreatedAggregateRow {
    pub bucket: usize,
    pub tab_kind: TabCreatedKind,
    pub workspace_id: Option<String>,
    pub count: u64,
}

/// `workspace_recorded_since` and `tabs_counted_since` date the ledger upgrade that
/// began recording each figure; nothing earlier is back-filled.
#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq, Eq)]
pub struct LedgerCoverage {
    pub first_recorded_at: Option<u64>,
    pub last_recorded_at: Option<u64>,
    pub workspace_recorded_since: Option<u64>,
    pub tabs_counted_since: Option<u64>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct LedgerAggregates {
    pub coverage: LedgerCoverage,
    pub tokens: Vec<TokenAggregateRow>,
    pub tabs: Vec<TabCreatedAggregateRow>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum LedgerRead {
    /// The owner opted out with `kpi.enabled`; no ledger is open.
    Disabled,
    /// Recording is on but the ledger could not be opened or read.
    Unavailable {
        reason: String,
    },
    Recorded(Arc<LedgerAggregates>),
}

/// Names the host already knows, keyed by the ids the ledger stores.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ScopeDirectory {
    pub providers: BTreeMap<String, String>,
    pub workspaces: BTreeMap<String, String>,
    pub teams: BTreeMap<String, Option<String>>,
    pub plans: BTreeMap<String, DirectoryPlan>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirectoryPlan {
    pub title: String,
    pub team_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, ts_rs::TS)]
pub struct AnalyticsSnapshot {
    pub scope: AnalyticsScope,
    pub as_of: u64,
    pub range: AnalyticsRange,
    pub bucket: AnalyticsBucket,
    pub group_by: AnalyticsGroupBy,
    pub recording: RecordingBlock,
    pub tokens: TokenBlock,
    pub tabs_created: TabsCreatedBlock,
    pub allowance: Vec<AllowanceEntry>,
    pub money: MoneyBlock,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, ts_rs::TS)]
pub struct AnalyticsScope {
    pub kind: &'static str,
    pub includes_mesh_peers: bool,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum RecordingState {
    Recording,
    Disabled,
    Unavailable,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, ts_rs::TS)]
pub struct RecordingBlock {
    pub state: RecordingState,
    /// Verbatim host text, present only when the ledger is unavailable.
    pub reason: Option<String>,
    /// `Some` exactly when recording is off because of the opt-out.
    pub enable_setting: Option<&'static str>,
    pub first_recorded_at: Option<u64>,
    pub last_recorded_at: Option<u64>,
    pub workspace_recorded_since: Option<u64>,
}

#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq, Eq, ts_rs::TS)]
pub struct Totals {
    pub new_input: u64,
    pub generated: u64,
    pub read_from_cache: u64,
    pub turns: u64,
}

/// Per-task volume means for the normalized Overview tree (fractional, never truncated).
#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq, ts_rs::TS)]
pub struct FractionalTotals {
    pub new_input: f64,
    pub generated: f64,
    pub read_from_cache: f64,
    pub turns: f64,
}

impl Totals {
    fn add_row(&mut self, row: &TokenAggregateRow) {
        self.new_input = self.new_input.saturating_add(row.uncached_input_tokens);
        self.generated = self.generated.saturating_add(row.output_tokens);
        self.read_from_cache = self
            .read_from_cache
            .saturating_add(row.input_tokens.saturating_sub(row.uncached_input_tokens));
        self.turns = self.turns.saturating_add(row.turns);
    }

    /// Cache reads would swamp every ordering, so rank by what was freshly processed.
    fn weight(&self) -> u64 {
        self.new_input.saturating_add(self.generated)
    }
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum Coverage {
    Recorded,
    Partial,
    NotRecorded,
}

#[derive(Debug, Clone, Serialize, PartialEq, ts_rs::TS)]
pub struct TokenBlock {
    /// `None` when no bucket in range was recorded; a missing figure is never zero.
    pub totals: Option<Totals>,
    pub series: Vec<TokenBucket>,
    pub groups: Vec<GroupRow>,
    /// Same Provider→Model→Effort hierarchy as `groups`, with each volume divided by
    /// that row's task count as a fractional mean. Empty when no task units were folded.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub normalized_groups: Vec<NormalizedGroupRow>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, ts_rs::TS)]
pub struct TokenBucket {
    pub start: u64,
    pub end: u64,
    pub label: String,
    pub coverage: Coverage,
    pub totals: Option<Totals>,
    pub groups: Vec<GroupTotals>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, ts_rs::TS)]
pub struct GroupTotals {
    pub key: GroupKey,
    pub totals: Totals,
}

/// Overview Breakdown per-task medians and first-pass counts (v4).
#[derive(Debug, Clone, Serialize, PartialEq, ts_rs::TS)]
pub struct TaskMetrics {
    pub tasks: u64,
    /// False when tasks is below 3; the row stays visible.
    pub ranked: bool,
    /// Sum of unit rounds for the row.
    pub rounds_total: u64,
    pub median_rounds_per_task: f64,
    /// Median full input tokens per task (cached included).
    pub median_tokens_in_per_task: f64,
    pub median_tokens_out_per_task: f64,
    /// Sum of stamped unit quota shares. Absent when no fact in the row is stamped.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub quota_total: Option<f64>,
    /// Median quota-share percent over units that have a stamp. Absent when none do.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub median_quota_per_task: Option<f64>,
    /// Stamped turns divided by turns in the row. Zero means the quota cells are unknown.
    pub quota_coverage: f64,
    /// Sum of unit wall minutes for the row.
    pub minutes_total: f64,
    /// Mean model-response minutes per task (sum of response durations).
    pub mean_minutes_per_task: f64,
    /// Median active wall-clock minutes per task: first to last fact of a unit, gaps
    /// above the idle cap not counted. Units with a single fact have no span and are
    /// skipped; absent when no unit has one.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub median_wall_minutes_per_task: Option<f64>,
    /// Token turns divided by task units. Absent when below 1 or turns are missing.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mean_turns_per_task: Option<f64>,
    /// Units with no review bounce and no executor self-minus; a unit with both counts
    /// once as a miss. Consumers derive any percent from this and `tasks`.
    pub first_pass_ok: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, ts_rs::TS)]
pub struct NormalizedGroupRow {
    pub key: GroupKey,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub label: Option<String>,
    pub totals: FractionalTotals,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<NormalizedGroupRow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub task_metrics: Option<TaskMetrics>,
}

/// One KPI bounce event charged to a task, used for Overview bounce rate.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct BounceTaskRow {
    pub task_id: String,
    pub role: Option<String>,
    pub provider: String,
    pub model: Option<String>,
    pub workspace_id: Option<String>,
    pub team_id: Option<String>,
    pub plan_id: Option<String>,
    pub effort: Option<String>,
    pub work_unit_id: Option<String>,
    pub quota_weekly_pct: Option<f64>,
    pub duration_ms: Option<u64>,
}

/// One executor self-minus KPI event for Overview quality (never carries message text).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct QualityMinusRow {
    /// Event time in epoch seconds; places the minus before or after a Jev split.
    pub ts: u64,
    pub tab_id: String,
    pub role: Option<String>,
    pub provider: String,
    pub model: Option<String>,
    pub workspace_id: Option<String>,
    pub team_id: Option<String>,
    pub plan_id: Option<String>,
    pub effort: Option<String>,
    pub work_unit_id: Option<String>,
    pub quota_weekly_pct: Option<f64>,
    pub duration_ms: Option<u64>,
    pub reason: String,
}

/// Read-time unit boundary from a Jev `New` judgment: facts of `tab_id` in agent unit
/// `parent_unit` from `at_ms` on belong to the derived unit `key`. Never stored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnitSplit {
    pub tab_id: String,
    pub parent_unit: String,
    pub at_ms: u64,
    pub key: String,
}
/// New task vs continuation of the prior owner-message unit on the same tab.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskContinuity {
    New,
    Same,
}

/// Optional Jev answers for a non-Worker Overview unit. Absent when Use Jev is off
/// or the adapter did not answer; never invent a value. Each part is judged on its own:
/// `None` means Jev was not confident about that part.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct JevUnitJudgment {
    pub bounce: Option<bool>,
    pub continuity: Option<TaskContinuity>,
}

/// Owner message to Orchestrator or Main counted as one Overview task unit.
/// Identity fields mirror the `kpi_events` row; Main with no team carries
/// `team_id = Some("no_team")` rather than omitting the field.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OwnerMessageUnit {
    pub unit_id: String,
    pub tab_id: String,
    pub provider: String,
    pub model: Option<String>,
    pub role: Option<String>,
    pub ts: u64,
    pub workspace_id: Option<String>,
    pub team_id: Option<String>,
    pub plan_id: Option<String>,
    pub effort: Option<String>,
    pub work_unit_id: Option<String>,
    pub jev_judgment: Option<JevUnitJudgment>,
    /// `None` = not judged yet; `Some` = a judgment row exists (`judged`, or why there is no answer).
    pub judgment_state: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, ts_rs::TS)]
pub struct GroupRow {
    pub key: GroupKey,
    /// The name the host holds for this id; `None` when it holds none.
    pub label: Option<String>,
    pub totals: Totals,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    #[ts(as = "Option<Vec<GroupRow>>", optional)]
    pub children: Vec<GroupRow>,
    /// Overview v4 per-task fold; omitted when the host has no task-grain rows.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub task_metrics: Option<TaskMetrics>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, PartialOrd, Ord, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum Dimension {
    Provider,
    Model,
    Effort,
    Role,
    Workspace,
    Team,
    Plan,
    TaskKind,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, PartialOrd, Ord, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum KeyReason {
    ProviderNotReported,
    ModelNotReported,
    EffortNotReported,
    NoRole,
    WorkspaceNotRecorded,
    WorkspaceDeleted,
    NoPlan,
    PlanDeleted,
    NoTeam,
    TeamDeleted,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, PartialOrd, Ord, ts_rs::TS)]
pub struct GroupKey {
    pub dimension: Dimension,
    pub id: Option<String>,
    /// Set on model and effort keys: scoped to the provider that reported them.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub provider: Option<String>,
    /// Set on effort keys only: an effort id is scoped to the model under that provider.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
    /// Why the id is null, or why a present id has no record behind it.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reason: Option<KeyReason>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum TabsCreatedState {
    Counted,
    NotCounted,
    /// A filter other than workspace is active, and tab creation carries no such key.
    NotAttributed,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, ts_rs::TS)]
pub struct TabsCreatedBlock {
    pub state: TabsCreatedState,
    pub counted_since: Option<u64>,
    pub total: Option<u64>,
    pub by_kind: Option<TabKindCounts>,
    pub series: Vec<TabBucket>,
}

#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq, Eq, ts_rs::TS)]
pub struct TabKindCounts {
    pub agent: u64,
    pub terminal: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, ts_rs::TS)]
pub struct TabBucket {
    pub start: u64,
    pub end: u64,
    pub label: String,
    pub coverage: Coverage,
    pub total: Option<u64>,
}

/// Allowance is reported per provider account and is never split across models,
/// efforts, workspaces, teams or plans.
#[derive(Debug, Clone, Serialize, ts_rs::TS)]
pub struct AllowanceEntry {
    pub provider: String,
    pub allowance: ProviderAllowance,
    pub attribution: AllowanceAttribution,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, ts_rs::TS)]
pub struct AllowanceAttribution {
    pub model: &'static str,
    pub effort: &'static str,
    pub workspace: &'static str,
    pub team: &'static str,
    pub plan: &'static str,
}

impl AllowanceAttribution {
    pub const UNAVAILABLE: Self = Self {
        model: "unavailable",
        effort: "unavailable",
        workspace: "unavailable",
        team: "unavailable",
        plan: "unavailable",
    };
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, ts_rs::TS)]
pub struct MoneyBlock {
    pub state: &'static str,
}

impl MoneyBlock {
    pub const NOT_RECORDED: Self = Self {
        state: "not_recorded",
    };
}

#[cfg(test)]
mod tests;
