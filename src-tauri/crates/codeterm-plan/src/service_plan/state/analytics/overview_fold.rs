//! Per-unit Overview figures, folded from the same `usage_fact` rows as the volumes.
//! A unit is a distinct `work_unit_id`; nothing here reads another volume source.

use std::collections::{BTreeMap, BTreeSet};

use super::super::measurement::{
    counted_bounce_role, owner_message_role, turns_per_task_or_defect, work_unit_key,
};
use super::super::{OwnerMessageUnit, TaskContinuity, TaskMetrics, TokenAggregateRow, UnitSplit};
use super::{TaskFoldInput, MIN_RANK_N};

const MS_PER_MINUTE: f64 = 60_000.0;

/// A gap between consecutive facts of a unit above this is owner/idle waiting, not work.
pub(super) const IDLE_GAP_CAP_MS: u64 = 10 * 60_000;

/// One unit's volumes inside one group node.
#[derive(Default)]
pub(in crate::service_plan::state::analytics) struct UnitAcc {
    fact_ts_ms: Vec<u64>,
    rounds: u64,
    tokens_in: u64,
    tokens_out: u64,
    duration_ms: u64,
    quota_share: f64,
    stamped_turns: u64,
}

/// Provider window volume (input + output) over every fact in range, so a unit's
/// share of the weekly quota does not shrink when a filter narrows the view.
pub(super) fn provider_window_tokens(rows: &[TokenAggregateRow]) -> BTreeMap<String, u64> {
    let mut window: BTreeMap<String, u64> = BTreeMap::new();
    for row in rows {
        let entry = window.entry(row.provider.clone()).or_insert(0);
        *entry = entry.saturating_add(row.input_tokens.saturating_add(row.output_tokens));
    }
    window
}

impl UnitAcc {
    /// Quota share counts stamped facts only. A fully stamped row with no token split
    /// still charges all of its tokens; a partial row without a split charges tokens
    /// in proportion to stamped turns.
    pub(in crate::service_plan::state::analytics) fn add_row(
        &mut self,
        row: &TokenAggregateRow,
        window: &BTreeMap<String, u64>,
    ) {
        let tokens = row.input_tokens.saturating_add(row.output_tokens);
        self.rounds = self.rounds.saturating_add(row.turns);
        self.stamped_turns = self.stamped_turns.saturating_add(row.quota_stamped_turns);
        self.tokens_in = self.tokens_in.saturating_add(row.input_tokens);
        self.tokens_out = self.tokens_out.saturating_add(row.output_tokens);
        self.duration_ms = self.duration_ms.saturating_add(row.duration_ms);
        self.fact_ts_ms.extend_from_slice(&row.fact_ts_ms);
        let window_tokens = window.get(&row.provider).copied().unwrap_or(0);
        let stamped_tokens = stamped_tokens(row, tokens);
        if stamped_tokens > 0 && window_tokens > 0 && row.quota_stamped_turns > 0 {
            let mean_pct = row.quota_pct_sum / row.quota_stamped_turns as f64;
            self.quota_share += stamped_tokens as f64 / window_tokens as f64 * mean_pct;
        }
    }
}

fn stamped_tokens(row: &TokenAggregateRow, tokens: u64) -> u64 {
    if row.quota_stamped_tokens > 0 {
        return row.quota_stamped_tokens;
    }
    if row.quota_stamped_turns == 0 || row.turns == 0 {
        return 0;
    }
    if row.quota_stamped_turns >= row.turns {
        return tokens;
    }
    tokens.saturating_mul(row.quota_stamped_turns) / row.turns
}

/// The unit a fact belongs to; a blank id never opens a unit.
pub(super) fn unit_id(row: &TokenAggregateRow) -> Option<&str> {
    row.work_unit_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
}

fn median_u64(values: &mut [u64]) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    values.sort_unstable();
    let mid = values.len() / 2;
    if values.len() % 2 == 1 {
        values[mid] as f64
    } else {
        (values[mid - 1] as f64 + values[mid] as f64) / 2.0
    }
}

fn median_f64(values: &mut [f64]) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    values.sort_by(|a, b| a.total_cmp(b));
    let mid = values.len() / 2;
    if values.len() % 2 == 1 {
        values[mid]
    } else {
        (values[mid - 1] + values[mid]) / 2.0
    }
}

fn stamped_units(units: &BTreeMap<String, UnitAcc>) -> Vec<&UnitAcc> {
    units
        .values()
        .filter(|unit| unit.stamped_turns > 0)
        .collect()
}

/// Median share of units that have at least one stamped fact.
fn median_quota_per_task(units: &BTreeMap<String, UnitAcc>) -> Option<f64> {
    let stamped = stamped_units(units);
    if stamped.is_empty() {
        return None;
    }
    let mut shares: Vec<f64> = stamped.iter().map(|unit| unit.quota_share).collect();
    Some(median_f64(&mut shares))
}

/// Sum of stamped unit shares. Absent when the row has no stamped fact.
fn quota_total(units: &BTreeMap<String, UnitAcc>) -> Option<f64> {
    let stamped = stamped_units(units);
    if stamped.is_empty() {
        return None;
    }
    Some(stamped.iter().map(|unit| unit.quota_share).sum())
}

/// Stamped turns over every turn folded into the row.
fn quota_coverage(units: &BTreeMap<String, UnitAcc>) -> f64 {
    let turns: u64 = units.values().map(|unit| unit.rounds).sum();
    if turns == 0 {
        return 0.0;
    }
    let stamped: u64 = units.values().map(|unit| unit.stamped_turns).sum();
    stamped as f64 / turns as f64
}

impl UnitAcc {
    /// Sum of gaps between consecutive facts, each at most the idle cap; a unit with
    /// fewer than two facts has no known span (never zero).
    fn active_span_ms(&self) -> Option<u64> {
        if self.fact_ts_ms.len() < 2 {
            return None;
        }
        let mut times = self.fact_ts_ms.clone();
        times.sort_unstable();
        Some(
            times
                .windows(2)
                .map(|pair| pair[1] - pair[0])
                .filter(|gap| *gap <= IDLE_GAP_CAP_MS)
                .sum(),
        )
    }
}

fn median_wall_minutes_per_task(units: &BTreeMap<String, UnitAcc>) -> Option<f64> {
    let mut spans: Vec<u64> = units.values().filter_map(UnitAcc::active_span_ms).collect();
    if spans.is_empty() {
        return None;
    }
    Some(median_u64(&mut spans) / MS_PER_MINUTE)
}

pub(in crate::service_plan::state::analytics) fn metrics_from_units(
    units: &BTreeMap<String, UnitAcc>,
    turns: u64,
    inaccurate: &BTreeSet<String>,
) -> TaskMetrics {
    let tasks = units.len() as u64;
    let mut rounds: Vec<u64> = units.values().map(|unit| unit.rounds).collect();
    let mut tokens_in: Vec<u64> = units.values().map(|unit| unit.tokens_in).collect();
    let mut tokens_out: Vec<u64> = units.values().map(|unit| unit.tokens_out).collect();
    let missed = units.keys().filter(|id| inaccurate.contains(*id)).count() as u64;
    let duration_ms: u64 = units.values().map(|unit| unit.duration_ms).sum();
    TaskMetrics {
        tasks,
        ranked: tasks >= MIN_RANK_N,
        rounds_total: units.values().map(|unit| unit.rounds).sum(),
        median_rounds_per_task: median_u64(&mut rounds),
        median_tokens_in_per_task: median_u64(&mut tokens_in),
        median_tokens_out_per_task: median_u64(&mut tokens_out),
        quota_total: quota_total(units),
        median_quota_per_task: median_quota_per_task(units),
        quota_coverage: quota_coverage(units),
        minutes_total: duration_ms as f64 / MS_PER_MINUTE,
        mean_minutes_per_task: duration_ms as f64 / tasks.max(1) as f64 / MS_PER_MINUTE,
        median_wall_minutes_per_task: median_wall_minutes_per_task(units),
        mean_turns_per_task: turns_per_task_or_defect(turns, tasks),
        first_pass_ok: tasks - missed,
    }
}

pub const UNSET_TASK_KIND: &str = "unset";

/// The task's `work:<value>` facet value; only the closed validated set counts.
pub fn work_kind_from_tags(tags: &[String]) -> Option<String> {
    tags.iter()
        .filter_map(|tag| tag.strip_prefix("work:"))
        .map(str::trim)
        .find(|value| codeterm_types::plan::work_facet::WORK_VALUES.contains(value))
        .map(str::to_string)
}

/// Kind of a fact's unit: its task's work value, else `unset` (tab/owner units never match).
pub(super) fn unit_kind<'a>(
    kinds: Option<&'a BTreeMap<String, String>>,
    unit: Option<&str>,
) -> &'a str {
    unit.and_then(|id| kinds?.get(id))
        .map_or(UNSET_TASK_KIND, String::as_str)
}

/// Units charged with a bounce, an executor self-minus, or a Jev-judged owner bounce.
/// A unit hit by several of these counts once.
pub(in crate::service_plan::state::analytics) fn inaccurate_units(
    fold: &TaskFoldInput<'_>,
) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    for bounce in fold
        .bounces
        .iter()
        .filter(|row| counted_bounce_role(row.role.as_deref()))
    {
        out.insert(work_unit_key(
            bounce.work_unit_id.as_deref(),
            bounce.task_id.as_str(),
        ));
    }
    let splits = jev_unit_splits(fold.owner_units, fold.use_jev);
    for minus in fold.quality_minuses {
        let unit = minus.work_unit_id.as_deref().map(str::trim);
        if let Some(unit) = unit.filter(|unit| !unit.is_empty()) {
            let ts_ms = minus.ts.saturating_mul(1000);
            out.insert(split_unit_at(&splits, &minus.tab_id, unit, ts_ms));
        }
    }
    out.extend(owner_unit_bounces(fold.owner_units, fold.use_jev));
    out
}

/// One signal after Jev resolution: the unit it belongs to and the unit a Jev bounce charges.
struct ResolvedSignal<'a> {
    unit: &'a OwnerMessageUnit,
    bounce_key: String,
    split: Option<UnitSplit>,
}

/// Each signal opens at most one boundary: the agent's own `usage unit new` (the tab's
/// previous signal carries a different `work_unit_id`) or, with Jev, a `New` judgment on
/// the same agent unit, which derives `<unit>#jev:<signal>` from the signal's time on.
/// Agent-open always wins over Jev `Same`; a `Same` continues the previous unit.
fn resolve_signals(units: &[OwnerMessageUnit], use_jev: bool) -> Vec<ResolvedSignal<'_>> {
    let mut owners: Vec<_> = units
        .iter()
        .filter(|unit| owner_message_role(unit.role.as_deref()))
        .collect();
    owners.sort_by_key(|unit| (unit.ts, unit.unit_id.as_str()));
    // tab -> (agent unit, current unit key)
    let mut last_by_tab: BTreeMap<&str, (String, String)> = BTreeMap::new();
    let mut out = Vec::with_capacity(owners.len());
    for unit in owners {
        let judgment = use_jev.then_some(unit.jev_judgment).flatten();
        let parent = work_unit_key(unit.work_unit_id.as_deref(), unit.unit_id.as_str());
        let previous = last_by_tab.get(unit.tab_id.as_str());
        let same_agent_unit = previous.is_some_and(|(agent, _)| *agent == parent);
        let (key, split) = match (judgment.and_then(|j| j.continuity), previous) {
            (Some(TaskContinuity::Same), Some((_, current))) if same_agent_unit => {
                (current.clone(), None)
            }
            (Some(TaskContinuity::New), Some(_)) if same_agent_unit => {
                let key = format!("{parent}#jev:{}", unit.unit_id);
                let split = UnitSplit {
                    tab_id: unit.tab_id.clone(),
                    parent_unit: parent.clone(),
                    at_ms: unit.ts.saturating_mul(1000),
                    key: key.clone(),
                };
                (key, Some(split))
            }
            _ => (parent.clone(), None),
        };
        let continues = matches!(
            judgment.and_then(|j| j.continuity),
            Some(TaskContinuity::Same)
        );
        let bounce_key = match previous {
            Some((_, current)) if continues && same_agent_unit => current.clone(),
            _ => key.clone(),
        };
        last_by_tab.insert(unit.tab_id.as_str(), (parent, key));
        out.push(ResolvedSignal {
            unit,
            bounce_key,
            split,
        });
    }
    out
}

/// Read-time boundaries from Jev `New` judgments; nothing is written to the ledger.
pub fn jev_unit_splits(units: &[OwnerMessageUnit], use_jev: bool) -> Vec<UnitSplit> {
    resolve_signals(units, use_jev)
        .into_iter()
        .filter_map(|signal| signal.split)
        .collect()
}

/// The unit a tab's agent unit stood in at `ts_ms` once Jev splits apply.
pub(in crate::service_plan::state::analytics) fn split_unit_at(
    splits: &[UnitSplit],
    tab_id: &str,
    unit: &str,
    ts_ms: u64,
) -> String {
    splits
        .iter()
        .filter(|s| s.tab_id == tab_id && s.parent_unit == unit && s.at_ms <= ts_ms)
        .max_by_key(|s| s.at_ms)
        .map_or_else(|| unit.to_string(), |s| s.key.clone())
}

/// Units charged by Jev bounce on signal deliveries.
pub(in crate::service_plan::state::analytics) fn owner_unit_bounces(
    units: &[OwnerMessageUnit],
    use_jev: bool,
) -> BTreeSet<String> {
    resolve_signals(units, use_jev)
        .into_iter()
        .filter(|signal| {
            use_jev
                && signal
                    .unit
                    .jev_judgment
                    .is_some_and(|judgment| judgment.bounce == Some(true))
        })
        .map(|signal| signal.bounce_key)
        .collect()
}
