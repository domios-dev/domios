//! The provider-neutral KPI analytics read behind `host.analytics`. Buckets follow
//! the caller's time zone, the ledger answers from its generation-cached aggregate,
//! and the plan crate folds that into the snapshot. No ledger handle or path leaves.

use std::collections::{BTreeMap, BTreeSet};

use chrono::{Duration, NaiveDate, TimeZone};
use chrono_tz::Tz;
use codeterm_plan::service_plan::state::analytics::{
    jev_unit_splits, local_buckets, project_compare, project_snapshot, validate_compare_report,
    validate_query, work_kind_from_tags, AnalyticsQuery, AnalyticsRefusal, AnalyticsSnapshot,
    BounceTaskRow, BucketBound, CompareAttemptRow, CompareInput, CompareReportRequest,
    CompareSnapshot, CompareTaskMeta, CompareTokenRow, DirectoryPlan, LedgerRead, OwnerMessageUnit,
    ProjectionInput, ProviderCompareQuota, QualityMinusRow, ScopeDirectory, TaskFoldInput,
    UnitSplit,
};
use codeterm_usage::contract::BillingMode;

use super::ServiceContext;

mod jev_judgment;

/// Units one judging pass may send to Jev; the next query's pass continues.
const JUDGING_PASS_UNITS: usize = 50;

impl ServiceContext {
    /// JSON in, JSON out: the snapshot, or `{error, message}` for a refused query.
    pub fn analytics_snapshot_json(&self, query_json: &str) -> String {
        let encoded = match self.analytics_snapshot(query_json) {
            Ok(snapshot) => serde_json::to_string(&snapshot),
            Err(refusal) => serde_json::to_string(&refusal),
        };
        encoded.unwrap_or_else(|e| {
            serde_json::json!({ "error": "internal", "message": e.to_string() }).to_string()
        })
    }

    /// JSON in, JSON out for the read-only cell-compare report.
    pub fn analytics_compare_json(&self, request_json: &str) -> String {
        let encoded = match self.analytics_compare(request_json) {
            Ok(snapshot) => serde_json::to_string(&snapshot),
            Err(refusal) => serde_json::to_string(&refusal),
        };
        encoded.unwrap_or_else(|e| {
            serde_json::json!({ "error": "internal", "message": e.to_string() }).to_string()
        })
    }

    pub(crate) fn analytics_snapshot(
        &self,
        query_json: &str,
    ) -> Result<AnalyticsSnapshot, AnalyticsRefusal> {
        let query: AnalyticsQuery = serde_json::from_str(query_json)
            .map_err(|e| AnalyticsRefusal::invalid(format!("malformed analytics query: {e}")))?;
        let days = validate_query(&query)?;
        let tz: Tz = query.range.tz.parse().map_err(|_| {
            AnalyticsRefusal::invalid(format!("unknown time zone: {}", query.range.tz))
        })?;
        let buckets = local_buckets(days, query.bucket)
            .iter()
            .map(|bucket| {
                Ok(BucketBound {
                    start: local_midnight(bucket.first_day, tz)?,
                    end: local_midnight(bucket.end_day, tz)?,
                    label: bucket.first_day.format("%Y-%m-%d").to_string(),
                })
            })
            .collect::<Result<Vec<_>, AnalyticsRefusal>>()?;
        let directory = self.analytics_directory()?;
        let allowance: Vec<_> = super::plan::mission_control_ext::provider_allowances(self)
            .into_iter()
            .collect();
        let range_start = buckets.first().map(|bucket| bucket.start).unwrap_or(0);
        let range_end = buckets.last().map(|bucket| bucket.end).unwrap_or(0);
        let bounces = self
            .bounce_task_rows(range_start, range_end)
            .unwrap_or_default();
        let quality_minuses = self
            .quality_minus_rows(range_start, range_end)
            .unwrap_or_default();
        let owner_units = self
            .owner_message_units(range_start, range_end)
            .unwrap_or_default();
        let use_jev = query.jev_split;
        if use_jev {
            self.schedule_unit_judging();
        }
        let splits = jev_unit_splits(&owner_units, use_jev);
        let ledger = self.analytics_ledger_read(&buckets, &splits);
        let task_kinds = self.task_work_kinds()?;
        let task_fold = Some(TaskFoldInput {
            bounces: &bounces,
            owner_units: &owner_units,
            quality_minuses: &quality_minuses,
            task_kinds: &task_kinds,
            use_jev,
        });
        project_snapshot(&ProjectionInput {
            query: &query,
            buckets: &buckets,
            directory: &directory,
            ledger: &ledger,
            allowance: &allowance,
            now: crate::agent::kpi::attribution::now_epoch_secs(),
            task_fold,
        })
    }

    pub(crate) fn analytics_compare(
        &self,
        request_json: &str,
    ) -> Result<CompareSnapshot, AnalyticsRefusal> {
        let request: CompareReportRequest = serde_json::from_str(request_json)
            .map_err(|e| AnalyticsRefusal::invalid(format!("malformed compare request: {e}")))?;
        let days = validate_compare_report(&request)?;
        let tz: Tz = request.range.tz.parse().map_err(|_| {
            AnalyticsRefusal::invalid(format!("unknown time zone: {}", request.range.tz))
        })?;
        let start = local_midnight(days.from, tz)?;
        let end = local_midnight(days.to + Duration::days(1), tz)?;
        let query = request.clone().into_query();
        let (tasks, attempts) = self.compare_task_rows(&request, start, end)?;
        let tokens = self.compare_token_rows(start, end)?;
        let quotas = self.compare_quotas();
        let mut window_provider_tokens: BTreeMap<String, u64> = BTreeMap::new();
        for row in &tokens {
            let entry = window_provider_tokens
                .entry(row.provider.clone())
                .or_insert(0);
            *entry = entry.saturating_add(row.input_tokens.saturating_add(row.output_tokens));
        }
        project_compare(&CompareInput {
            query: &query,
            tasks: &tasks,
            attempts: &attempts,
            tokens: &tokens,
            quotas: &quotas,
            window_provider_tokens: &window_provider_tokens,
        })
        .map_err(|refusal| AnalyticsRefusal::invalid(refusal.message))
    }

    /// Task id -> `work:<value>` for every held plan; tasks without the tag are absent.
    fn task_work_kinds(&self) -> Result<BTreeMap<String, String>, AnalyticsRefusal> {
        let plans = self.plan_store.list_index().map_err(|error| {
            AnalyticsRefusal::internal(format!("plan directory unavailable: {error}"))
        })?;
        let mut kinds = BTreeMap::new();
        for plan in plans {
            match self.plan_store.compare_plan_projection(&plan.plan_id) {
                Ok(tasks) => kinds.extend(tasks.into_iter().filter_map(|task| {
                    work_kind_from_tags(&task.tags).map(|kind| (task.task_id, kind))
                })),
                Err(codeterm_plan::service_plan::PlanError::NotFound) => {}
                Err(error) => {
                    return Err(AnalyticsRefusal::internal(format!(
                        "plan {} unavailable: {error}",
                        plan.plan_id
                    )));
                }
            }
        }
        Ok(kinds)
    }

    fn compare_task_rows(
        &self,
        request: &CompareReportRequest,
        start: u64,
        end: u64,
    ) -> Result<(Vec<CompareTaskMeta>, Vec<CompareAttemptRow>), AnalyticsRefusal> {
        let task_id_filter: Option<BTreeSet<&str>> = request
            .task_ids
            .as_ref()
            .map(|ids| ids.iter().map(String::as_str).collect());
        let plan_ids: Vec<String> = if let Some(plan_id) = &request.plan_id {
            match self.plan_store.compare_plan_projection(plan_id) {
                Ok(_) => vec![plan_id.clone()],
                Err(codeterm_plan::service_plan::PlanError::NotFound) => {
                    return Err(AnalyticsRefusal::foreign(format!(
                        "plan {plan_id} is not held by this machine"
                    )));
                }
                Err(error) => {
                    return Err(AnalyticsRefusal::internal(format!(
                        "plan {plan_id} unavailable: {error}"
                    )));
                }
            }
        } else {
            self.plan_store
                .list_index()
                .map_err(|error| {
                    AnalyticsRefusal::internal(format!("plan directory unavailable: {error}"))
                })?
                .into_iter()
                .map(|plan| plan.plan_id)
                .collect()
        };
        let mut tasks = Vec::new();
        let mut attempts = Vec::new();
        let mut seen_tasks = BTreeSet::new();
        for plan_id in plan_ids {
            let workspace_id = self
                .plan_store
                .plan_team_id(&plan_id)
                .flatten()
                .and_then(|team_id| self.mux.read().team_workspace(&team_id));
            let plan_tasks = match self.plan_store.compare_plan_projection(&plan_id) {
                Ok(plan_tasks) => plan_tasks,
                Err(codeterm_plan::service_plan::PlanError::NotFound) => continue,
                Err(error) => {
                    return Err(AnalyticsRefusal::internal(format!(
                        "plan {plan_id} unavailable: {error}"
                    )));
                }
            };
            for task in plan_tasks {
                if let Some(filter) = &task_id_filter {
                    if !filter.contains(task.task_id.as_str()) {
                        continue;
                    }
                }
                if seen_tasks.insert(task.task_id.clone()) {
                    tasks.push(CompareTaskMeta {
                        task_id: task.task_id.clone(),
                        tags: task.tags.clone(),
                        section_ids: task.section_ids.clone(),
                    });
                }
                for attempt in task.attempts {
                    let Some(assigned_at) = attempt.assigned_at else {
                        continue;
                    };
                    // assigned_at is epoch ms; range bounds are epoch seconds.
                    let assigned_secs = assigned_at / 1000;
                    if assigned_secs < start || assigned_secs >= end {
                        continue;
                    }
                    attempts.push(CompareAttemptRow {
                        task_id: task.task_id.clone(),
                        tab_id: attempt.executor_tab_id,
                        plan_id: Some(plan_id.clone()),
                        workspace_id: workspace_id.clone(),
                        provider: attempt.provider,
                        model: attempt.session_model.or(attempt.model),
                        reasoning_effort: attempt.reasoning_effort,
                        actual_reasoning_effort: attempt.actual_reasoning_effort,
                        role: attempt.role,
                        assigned_at: attempt.assigned_at,
                        closed_at: attempt.closed_at,
                        reported_at: attempt.reported_at,
                    });
                }
            }
        }
        Ok((tasks, attempts))
    }

    fn compare_token_rows(
        &self,
        start: u64,
        end: u64,
    ) -> Result<Vec<CompareTokenRow>, AnalyticsRefusal> {
        let Some(ledger) = self.kpi.ledger() else {
            return match self.kpi.open_error() {
                Some(reason) => Err(AnalyticsRefusal::internal(format!(
                    "kpi ledger unavailable: {reason}"
                ))),
                None => Ok(Vec::new()),
            };
        };
        ledger
            .compare_token_rows(start, end)
            .map_err(AnalyticsRefusal::internal)
    }

    /// Queries only read stored judgments; this starts the bounded off-path pass that
    /// writes them. One pass at a time, never on the caller's thread.
    fn schedule_unit_judging(&self) {
        let service = self.clone();
        crate::async_runtime::spawn_blocking(move || service.run_unit_judging_pass());
    }

    fn run_unit_judging_pass(&self) {
        let Some(ledger) = self.kpi.ledger() else {
            return;
        };
        let Some(_pass) = ledger.begin_judging_pass() else {
            return;
        };
        let config = self.configuration().supporter;
        let tokens = crate::service::supporter::read_token_snapshot(
            &crate::service::supporter::runtime_with_notifications(self),
            &crate::service::supporter::registry::token_store(),
            config.active_id().unwrap_or(""),
        );
        if !crate::service::supporter::supporter_connected(&config, &self.supporter_models, &tokens)
        {
            return;
        }
        let Some(adapter) =
            crate::service::supporter::configured_model(&config, &self.supporter_models)
        else {
            return;
        };
        // Units with no transcript context stay unjudged, so they must not fill the batch.
        let Ok(units) = ledger.unjudged_owner_units(usize::MAX) else {
            return;
        };
        let mut judged = 0;
        for unit in units {
            if judged >= JUDGING_PASS_UNITS {
                return;
            }
            // A transport failure stores nothing and ends the pass; a later query retries.
            let Ok(outcome) = jev_judgment::judge_unit(
                adapter.as_ref(),
                config.deadline_ms,
                &unit,
                &|tab_id, unit_ts| jev_judgment::tab_transcripts(self, &ledger, tab_id, unit_ts),
            ) else {
                return;
            };
            let outcome = match &outcome {
                jev_judgment::UnitOutcome::Judged(judgment) => Ok(*judgment),
                jev_judgment::UnitOutcome::NoAnswer(reason) => Err(*reason),
                jev_judgment::UnitOutcome::NoContext => continue,
            };
            judged += 1;
            if ledger.record_unit_judgment(&unit.unit_id, outcome).is_err() {
                return;
            }
        }
    }

    fn bounce_task_rows(
        &self,
        start: u64,
        end: u64,
    ) -> Result<Vec<BounceTaskRow>, AnalyticsRefusal> {
        let Some(ledger) = self.kpi.ledger() else {
            return match self.kpi.open_error() {
                Some(reason) => Err(AnalyticsRefusal::internal(format!(
                    "kpi ledger unavailable: {reason}"
                ))),
                None => Ok(Vec::new()),
            };
        };
        ledger
            .bounce_task_rows(start, end)
            .map_err(AnalyticsRefusal::internal)
    }

    fn quality_minus_rows(
        &self,
        start: u64,
        end: u64,
    ) -> Result<Vec<QualityMinusRow>, AnalyticsRefusal> {
        let Some(ledger) = self.kpi.ledger() else {
            return match self.kpi.open_error() {
                Some(reason) => Err(AnalyticsRefusal::internal(format!(
                    "kpi ledger unavailable: {reason}"
                ))),
                None => Ok(Vec::new()),
            };
        };
        ledger
            .quality_minus_rows(start, end)
            .map_err(AnalyticsRefusal::internal)
    }

    fn owner_message_units(
        &self,
        start: u64,
        end: u64,
    ) -> Result<Vec<OwnerMessageUnit>, AnalyticsRefusal> {
        let Some(ledger) = self.kpi.ledger() else {
            return match self.kpi.open_error() {
                Some(reason) => Err(AnalyticsRefusal::internal(format!(
                    "kpi ledger unavailable: {reason}"
                ))),
                None => Ok(Vec::new()),
            };
        };
        ledger
            .owner_message_units(start, end)
            .map_err(AnalyticsRefusal::internal)
    }

    fn compare_quotas(&self) -> Vec<ProviderCompareQuota> {
        let mut out = Vec::new();
        for provider in self.agent_registry.provider_ids() {
            let reports_usage = self
                .agent_registry
                .with_provider(&provider, |p| p.usage_parser().is_some())
                .unwrap_or(false);
            if !reports_usage
                || !crate::config::usage_tracking_enabled_from(&self.configuration(), &provider)
            {
                continue;
            }
            let Ok(Some(row)) = self
                .usage_store
                .get_latest_with_stale_reason(&provider, None)
            else {
                out.push(ProviderCompareQuota {
                    provider,
                    weekly_pct: None,
                    billing_mode: BillingMode::Unknown,
                });
                continue;
            };
            out.push(ProviderCompareQuota {
                provider,
                weekly_pct: row.weekly_pct,
                billing_mode: row.billing_mode,
            });
        }
        out
    }

    fn analytics_directory(&self) -> Result<ScopeDirectory, AnalyticsRefusal> {
        let mut directory = ScopeDirectory::default();
        {
            let mux = self.mux.read();
            for workspace in mux.list_workspaces() {
                directory.workspaces.insert(workspace.id, workspace.name);
            }
            for team in mux.list_teams() {
                directory.teams.insert(team.id, team.name);
            }
        }
        for plan in self.plan_store.list_index().map_err(|error| {
            AnalyticsRefusal::internal(format!("plan directory unavailable: {error}"))
        })? {
            directory.plans.insert(
                plan.plan_id,
                DirectoryPlan {
                    title: plan.title,
                    team_id: plan.team_id,
                },
            );
        }
        for provider in self.agent_registry.provider_ids() {
            let name = self.agent_registry.with_provider(&provider, |registered| {
                registered.display_name().to_string()
            });
            if let Some(name) = name {
                directory.providers.insert(provider, name);
            }
        }
        for provider in self.chatbackend_registry.active() {
            directory
                .providers
                .entry(provider.id().to_owned())
                .or_insert_with(|| provider.display_name().to_owned());
        }
        Ok(directory)
    }

    fn analytics_ledger_read(&self, buckets: &[BucketBound], splits: &[UnitSplit]) -> LedgerRead {
        let Some(ledger) = self.kpi.ledger() else {
            return match self.kpi.open_error() {
                Some(reason) => LedgerRead::Unavailable {
                    reason: reason.to_string(),
                },
                None => LedgerRead::Disabled,
            };
        };
        match ledger.analytics_aggregates_split(buckets, splits) {
            Ok(aggregates) => LedgerRead::Recorded(aggregates),
            Err(reason) => LedgerRead::Unavailable { reason },
        }
    }
}

/// A zone whose clocks skip midnight starts that day at the first hour that exists.
fn local_midnight(day: NaiveDate, tz: Tz) -> Result<u64, AnalyticsRefusal> {
    let midnight = day
        .and_hms_opt(0, 0, 0)
        .expect("midnight is valid for a date");
    let instant = tz
        .from_local_datetime(&midnight)
        .earliest()
        .or_else(|| {
            tz.from_local_datetime(&(midnight + Duration::hours(1)))
                .earliest()
        })
        .ok_or_else(|| {
            AnalyticsRefusal::invalid(format!("{day} has no local midnight in {}", tz.name()))
        })?;
    u64::try_from(instant.timestamp())
        .map_err(|_| AnalyticsRefusal::invalid("range must not precede 1970-01-01"))
}

#[cfg(test)]
mod tests;
