use super::role_policy::CronSettlement;
use super::ServiceContext;
mod curator_owner;
mod terminal;
use crate::cron::store::{
    commit, CronCommitError, CronCommitted, CronCreateParams, CronJob, CronRunInfo, CronRunStatus,
    CronStore, CronUpdateParams,
};
use crate::multiplexer::types::TabCloseReason;
use crate::service::message_gateway::DeliveryClass;
use crate::service::messenger::MessageEnvelope;
use crate::CronState;
use crate::CronWake;
pub use curator_owner::CronOwnerGone;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;
pub(crate) use terminal::CronReportPlan;

pub(crate) fn cron_fired_payload(cron_id: &str, run_id: &str, tab_id: &str) -> serde_json::Value {
    serde_json::json!({"cron_id": cron_id, "run_id": run_id, "tab_id": tab_id})
}

pub fn emit_cron_fired(service: &ServiceContext, cron_id: &str, run_id: &str, tab_id: &str) {
    let payload = cron_fired_payload(cron_id, run_id, tab_id);
    service
        .events
        .publish_internal("cron-fired", payload.clone());
    service.ui.emit_native("cron-fired", payload);
}

fn cron_report_delivery_label(result: Result<(), String>) -> String {
    match result {
        Ok(()) => "delivered".to_string(),
        Err(error) if error.starts_with("submit_unconfirmed:") => {
            "delivered_unconfirmed".to_string()
        }
        Err(error) => format!("failed: {error}"),
    }
}

fn cron_status_slug(status: &CronRunStatus) -> &'static str {
    match status {
        CronRunStatus::Running => "running",
        CronRunStatus::AwaitingOwnerPrompt => "awaiting_owner_prompt",
        CronRunStatus::Success => "success",
        CronRunStatus::Failed => "failed",
        CronRunStatus::Cancelled => "cancelled",
    }
}

fn cron_end_context(job_name: &str, status: &CronRunStatus) -> String {
    format!("cron:{job_name}:{}", cron_status_slug(status))
}

/// A cron run that has ended, by any path, and still owes its report and oneshot retirement.
pub struct CronRunEnd<'a> {
    pub job_id: &'a str,
    pub run_id: &'a str,
    pub status: CronRunStatus,
    pub summary: &'a str,
}

pub struct CronCompleteAfterResponse {
    pub tab_id: String,
    pub job_id: String,
    pub run_id: String,
    pub summary: String,
    pub cron: CronState,
    pub wake: CronWake,
    release: crate::agent::run_watcher::ResponseRelease,
}

impl CronCompleteAfterResponse {
    pub fn finish(self) -> Result<(), String> {
        self.release.finish()
    }
}

/// Newest owner-prompt value per tab while a Storage commit of that tab is settling.
#[derive(Clone, Default)]
pub struct OwnerPromptRequests(Arc<Mutex<HashMap<String, OwnerPromptRequest>>>);

pub struct OwnerPromptRequest {
    awaiting: bool,
    requested: u64,
    admitted: u64,
}

impl OwnerPromptRequests {
    /// Never waits for COMMIT. One change per tab is admitted at a time and each settlement
    /// admits the tab's newest value, so the latest request always commits last.
    fn request<R>(&self, cron: &CronState, tab_id: &str, awaiting: bool, report: R)
    where
        R: Fn(&str, Result<CronCommitted<bool>, CronCommitError>) + Send + 'static,
    {
        {
            let mut tabs = self.0.lock();
            if let Some(request) = tabs.get_mut(tab_id) {
                request.awaiting = awaiting;
                request.requested += 1;
                return;
            }
            tabs.insert(
                tab_id.to_string(),
                OwnerPromptRequest {
                    awaiting,
                    requested: 1,
                    admitted: 0,
                },
            );
        }
        let Some(first) = self.admit_next(cron, tab_id, &report) else {
            return;
        };
        let (requests, cron, tab_id) = (self.clone(), cron.clone(), tab_id.to_string());
        crate::async_runtime::spawn(async move {
            let mut settling = Some(first);
            while let Some(commit) = settling.take() {
                let outcome = commit.await;
                report(&tab_id, outcome);
                settling = requests.admit_next(&cron, &tab_id, &report);
            }
        });
    }

    /// Admits the tab's newest unadmitted value; `None` retires the tab once none is left.
    fn admit_next(
        &self,
        cron: &CronState,
        tab_id: &str,
        report: &impl Fn(&str, Result<CronCommitted<bool>, CronCommitError>),
    ) -> Option<impl Future<Output = Result<CronCommitted<bool>, CronCommitError>> + Send + 'static>
    {
        loop {
            let awaiting = {
                let mut tabs = self.0.lock();
                let request = tabs.get_mut(tab_id)?;
                if request.admitted == request.requested {
                    tabs.remove(tab_id);
                    return None;
                }
                request.admitted = request.requested;
                request.awaiting
            };
            let tab = tab_id.to_string();
            match CronStore::stage(cron, move |store| {
                Ok(store.prepare_owner_prompt(&tab, awaiting))
            }) {
                Ok(Some(commit)) => return Some(commit),
                Ok(None) => {}
                Err(error) => report(tab_id, Err(error)),
            }
        }
    }
}

impl ServiceContext {
    /// Under Storage the change is staged and settles on its completion's wake; the legacy
    /// JSON backend still commits before returning.
    pub(crate) fn set_cron_owner_prompt_waiting(&self, tab_id: &str, awaiting: bool) {
        let Some(cron) = self.extensions.try_get::<CronState>() else {
            return;
        };
        let staged = cron.lock().commits_to_storage();
        if staged {
            let service = self.clone();
            self.owner_prompt_requests()
                .request(cron, tab_id, awaiting, move |tab_id, updated| {
                    service.report_owner_prompt(tab_id, updated)
                });
            return;
        }
        let updated = commit(cron, |store| {
            Ok(store.prepare_owner_prompt(tab_id, awaiting))
        });
        self.report_owner_prompt(tab_id, updated);
    }

    fn owner_prompt_requests(&self) -> OwnerPromptRequests {
        self.extensions
            .get_or_init(OwnerPromptRequests::default)
            .clone()
    }

    fn report_owner_prompt(
        &self,
        tab_id: &str,
        updated: Result<CronCommitted<bool>, CronCommitError>,
    ) {
        match updated {
            Ok(done) if done.value => self.emit_cron_changed(),
            Ok(_) => {}
            Err(error) => {
                log::error!("Failed to persist cron owner-prompt state for tab {tab_id}: {error}");
                if error.applied() {
                    self.emit_cron_changed();
                }
            }
        }
    }

    pub(crate) fn sync_cron_owner_prompt_state(&self, tab_id: &str) {
        let awaiting = self
            .mux
            .read()
            .get_tab(tab_id)
            .is_some_and(|tab| tab.pending_prompt.is_some());
        self.set_cron_owner_prompt_waiting(tab_id, awaiting);
    }

    pub fn cron_create(
        &self,
        cron: &CronState,
        wake: &CronWake,
        mut params: CronCreateParams,
    ) -> Result<CronJob, String> {
        params.creator_tab_id = params
            .creator_tab_id
            .take()
            .filter(|tab_id| !tab_id.trim().is_empty());
        if let Some(tab_id) = params.creator_tab_id.as_deref() {
            if self.mux.read().get_tab(tab_id).is_none() {
                return Err(format!("creator_tab_id: Cron Tab {tab_id} not found"));
            }
        }
        let inherited_attachment =
            crate::service::team_membership::resolve_inherited_team_attachment(
                &self.mux.read(),
                params.team_id.as_deref(),
                params.creator_tab_id.as_deref(),
                &params.workspace_id,
                params.detach_from_team,
            )
            .map_err(|error| format!("team_id/creator_tab_id: {error}"))?;
        params.team_id = inherited_attachment.map(|attachment| attachment.team_id);
        self.validate_cron_ownership(&params)?;
        let provider = params
            .agent
            .as_deref()
            .filter(|agent| !agent.trim().is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| self.configuration().general_agent.agent_provider);
        params.agent = Some(provider.clone());
        params.model = params.model.take().filter(|model| !model.trim().is_empty());
        self.validate_cron_spawn_fields(&provider, params.model.as_deref(), params.cwd.as_deref())?;
        self.validate_cron_reasoning_effort(
            &provider,
            params.model.as_deref(),
            params.reasoning_effort.as_deref(),
        )?;
        let job = commit(cron, |store| store.prepare_create(params.clone()))?.value;
        wake.notify_all();
        self.emit_cron_changed();
        self.record_product_feature(codeterm_analytics::Feature::CronCreated);
        Ok(job)
    }

    fn validate_cron_ownership(&self, params: &CronCreateParams) -> Result<(), String> {
        if let Some(target_tab_id) = params.report_target_tab_id.as_deref() {
            self.validate_cron_report_target(target_tab_id)?;
        }
        let mux = self.mux.read();
        match (params.team_id.as_deref(), params.creator_tab_id.as_deref()) {
            (None, _) => Ok(()),
            (Some(team_id), Some(creator_tab_id)) => {
                let creator = mux.get_tab(creator_tab_id).ok_or_else(|| {
                    format!("creator_tab_id: Cron Tab {creator_tab_id} not found")
                })?;
                if creator.team_id.as_deref() != Some(team_id) {
                    return Err(format!(
                        "creator_tab_id: Cron Tab {creator_tab_id} does not belong to Team {team_id}"
                    ));
                }
                let team_workspace = mux
                    .team_workspace(team_id)
                    .ok_or_else(|| format!("team_id: Team {team_id} not found"))?;
                if team_workspace != params.workspace_id {
                    return Err(format!(
                        "team_id: Team {team_id} belongs to workspace {}, not {}",
                        team_workspace, params.workspace_id
                    ));
                }
                Ok(())
            }
            (Some(team_id), None) => Err(format!(
                "creator_tab_id: Team cron {team_id} requires a live Team member Tab"
            )),
        }
    }

    fn validate_cron_report_target(&self, target_tab_id: &str) -> Result<(), String> {
        self.mux
            .read()
            .get_tab(target_tab_id)
            .ok_or_else(|| format!("report_target_tab_id: Cron Tab {target_tab_id} not found"))?;
        Ok(())
    }

    fn validate_cron_spawn_fields(
        &self,
        provider: &str,
        model: Option<&str>,
        cwd: Option<&str>,
    ) -> Result<(), String> {
        self.require_agent_provider_ready(provider)
            .map_err(|error| format!("agent: {error}"))?;
        crate::service::spawn::validate_agent_model(&self.agent_registry, provider, model)
            .map_err(|error| format!("model: {error}"))?;
        crate::service::spawn_cwd::validate_spawn_cwd(cwd).map_err(|error| format!("cwd: {error}"))
    }

    fn validate_cron_reasoning_effort(
        &self,
        provider: &str,
        model: Option<&str>,
        effort: Option<&str>,
    ) -> Result<(), String> {
        if effort
            .map(str::trim)
            .filter(|effort| !effort.is_empty())
            .is_none()
        {
            return Ok(());
        }
        self.require_agent_provider_ready(provider)
            .map_err(|error| format!("agent: {error}"))?;
        let model =
            model.map(|model| crate::agent::model_catalog::resolve_model(provider, Some(model)).id);
        crate::service::spawn::validate_agent_reasoning_effort(
            &self.agent_registry,
            provider,
            model.as_deref(),
            effort,
        )
        .map_err(|error| format!("reasoning_effort: {error}"))
    }

    pub fn cron_list(
        &self,
        cron: &CronState,
        workspace_id: Option<&str>,
    ) -> Result<Vec<CronJob>, String> {
        let store = cron.lock();
        if let Some(reason) = store.unavailable_reason() {
            return Err(format!("cron storage unavailable: {reason}"));
        }
        let mut jobs: Vec<CronJob> = match workspace_id {
            Some(ws) => store.list_for_workspace(ws).into_iter().cloned().collect(),
            None => store.list().to_vec(),
        };
        drop(store);
        for job in &mut jobs {
            if job.protected && self.curator_cron_orphan(job).unwrap_or(false) {
                job.protected = false;
            }
        }
        Ok(jobs)
    }

    pub fn cron_get(&self, cron: &CronState, id: &str) -> Result<CronJob, String> {
        let store = cron.lock();
        if let Some(reason) = store.unavailable_reason() {
            return Err(format!("cron storage unavailable: {reason}"));
        }
        store
            .get(id)
            .cloned()
            .ok_or_else(|| format!("Cron job not found: {}", id))
    }

    pub fn cron_update(
        &self,
        cron: &CronState,
        wake: &CronWake,
        id: &str,
        mut patch: CronUpdateParams,
    ) -> Result<CronJob, String> {
        let id = {
            let store = cron.lock();
            resolve_cron_id_or_name(&store, id)?.to_string()
        };
        if let Some(target) = patch
            .report_target_tab_id
            .as_deref()
            .filter(|target| !target.trim().is_empty())
        {
            self.validate_cron_report_target(target)?;
        }
        if patch
            .agent
            .as_deref()
            .is_some_and(|agent| agent.trim().is_empty())
        {
            patch.agent = Some(self.configuration().general_agent.agent_provider);
        }
        let (provider, model, cwd, effort) = {
            let store = cron.lock();
            let job = store
                .get(&id)
                .ok_or_else(|| format!("Cron job not found: {}", id))?;
            let provider = patch
                .agent
                .as_deref()
                .filter(|agent| !agent.trim().is_empty())
                .unwrap_or(job.agent.as_str())
                .to_string();
            let effort = patch
                .reasoning_effort
                .clone()
                .or_else(|| job.reasoning_effort.clone());
            let model = patch.model.clone().or_else(|| job.model.clone());
            let cwd = patch.cwd.clone().or_else(|| job.cwd.clone());
            (provider, model, cwd, effort)
        };
        self.validate_cron_spawn_fields(
            &provider,
            model.as_deref().filter(|model| !model.trim().is_empty()),
            cwd.as_deref(),
        )?;
        self.validate_cron_reasoning_effort(
            &provider,
            model.as_deref().filter(|model| !model.trim().is_empty()),
            effort.as_deref(),
        )?;
        let job = commit(cron, |store| store.prepare_update(&id, patch.clone()))?.value;
        wake.notify_all();
        self.emit_cron_changed();
        Ok(job)
    }

    pub fn cron_delete(&self, cron: &CronState, wake: &CronWake, id: &str) -> Result<(), String> {
        let id = {
            let store = cron.lock();
            resolve_cron_id_or_name(&store, id)?.to_string()
        };
        let job = cron.lock().get(&id).cloned();
        if let Some(job) = job {
            if job.protected && self.curator_cron_orphan(&job)? {
                let plan = job.name.strip_prefix("curator:").unwrap().to_string();
                return self.delete_owned_cron(cron, wake, &id, CronOwnerGone::Plan(plan));
            }
        }
        self.cron_delete_inner(cron, wake, &id, false, None)
    }

    /// Tabs close and logs go only after the deletion committed; a refused or failed
    /// deletion leaves runs, tabs and logs untouched.
    fn cron_delete_inner(
        &self,
        cron: &CronState,
        wake: &CronWake,
        id: &str,
        preserve_history: bool,
        owner_gone: Option<&CronOwnerGone>,
    ) -> Result<(), String> {
        let (all_tabs, logs_dir) = {
            let store = cron.lock();
            let tabs: std::collections::HashSet<String> = store
                .tab_owners_for_job(id)
                .into_iter()
                .chain(
                    store
                        .get_history(id)
                        .iter()
                        .filter_map(|r| r.tab_id.clone()),
                )
                .collect();
            (tabs, store.job_logs_dir(id))
        };
        let committed = if let Some(owner) = owner_gone {
            self.plan_store.with_owner_lifecycle_guard(|| {
                self.validate_cron_owner(cron, id, owner)?;
                Ok::<_, String>(commit(cron, |store| {
                    if store.get(id).is_none() {
                        return Err(format!("Cron job not found: {id}"));
                    }
                    Ok(crate::cron::store::Prepared::new(
                        crate::cron::store::CronChange::Remove {
                            id: id.to_string(),
                            keep_history: preserve_history,
                        },
                        (),
                    ))
                }))
            })?
        } else {
            commit(cron, |store| store.prepare_delete(id, preserve_history))
        };
        if let Err(error) = &committed {
            if !error.applied() {
                return Err(error.to_string());
            }
        }
        {
            let mut store = cron.lock();
            for tab_id in &all_tabs {
                store.unregister_tab(tab_id);
            }
        }
        for tab_id in &all_tabs {
            let _ = self.close_tab_with_reason(tab_id, TabCloseReason::Cancelled);
        }
        if !preserve_history {
            if let Some(logs_dir) = logs_dir {
                let _ = std::fs::remove_dir_all(&logs_dir);
            }
        }
        committed?;
        wake.notify_all();
        self.emit_cron_changed();
        Ok(())
    }

    pub(crate) fn cron_delete_workspace(
        &self,
        cron: &CronState,
        wake: Option<&CronWake>,
        workspace_id: &str,
    ) -> Result<(), String> {
        let jobs = cron
            .lock()
            .list()
            .iter()
            .filter(|job| job.workspace_id == workspace_id && job.team_id.is_none())
            .map(|job| job.id.clone())
            .collect::<Vec<_>>();
        let mut removed = Vec::new();
        for id in jobs {
            removed.extend(
                commit(cron, |_| {
                    Ok(crate::cron::store::Prepared::new(
                        crate::cron::store::CronChange::Remove {
                            id: id.clone(),
                            keep_history: false,
                        },
                        (),
                    ))
                })?
                .removed,
            );
        }
        if removed.is_empty() {
            return Ok(());
        }
        let logs: Vec<_> = {
            let store = cron.lock();
            removed
                .iter()
                .filter_map(|job_id| store.job_logs_dir(job_id))
                .collect()
        };
        for logs_dir in logs {
            let _ = std::fs::remove_dir_all(logs_dir);
        }
        if let Some(wake) = wake {
            wake.notify_all();
        }
        self.emit_cron_changed();
        Ok(())
    }

    pub fn cron_settle_run_end(
        &self,
        cron: &CronState,
        wake: Option<&CronWake>,
        end: CronRunEnd<'_>,
    ) {
        self.cron_settle_run_end_with(cron, wake, end, |tab_id, envelope, text| {
            self.deliver_cron_report(tab_id, envelope, text)
        });
    }

    /// Agents get a framed system notice; plain shells keep the bare text.
    pub fn deliver_cron_report(
        &self,
        target: &str,
        envelope: MessageEnvelope,
        body: &str,
    ) -> Result<(), String> {
        if !self.tab_has_agent_identity(target) {
            return self.send_text(target, &self.programmatic_input(target, body));
        }
        self.gateway_deliver(target, envelope, body, DeliveryClass::SystemNotice)
            .map(|_| ())
    }

    pub(crate) fn cron_settle_run_end_with(
        &self,
        cron: &CronState,
        wake: Option<&CronWake>,
        end: CronRunEnd<'_>,
        deliver: impl FnOnce(&str, MessageEnvelope, &str) -> Result<(), String>,
    ) {
        let CronRunEnd {
            job_id,
            run_id,
            status,
            summary,
        } = end;
        let plan = self.cron_report_plan(cron, job_id);
        let is_oneshot = plan.retire_oneshot;
        let delivery = self.deliver_cron_terminal_report(
            &plan,
            CronRunEnd {
                job_id,
                run_id,
                status,
                summary,
            },
            deliver,
        );
        if let Err(error) = commit(cron, |store| {
            Ok(store.prepare_set_run_report(job_id, run_id, summary, &delivery))
        }) {
            log::error!("Failed to record cron run report: job={job_id} run={run_id}: {error}");
        }
        if !is_oneshot {
            return;
        }
        let Some(wake) = wake else {
            log::error!("Failed to auto-delete oneshot cron: CronWake unavailable");
            return;
        };
        log::info!("Oneshot cron auto-deleting: job={}", job_id);
        if let Err(error) = commit(cron, |store| store.prepare_delete(job_id, true)) {
            log::error!("Failed to auto-delete oneshot cron: {}", error);
        } else {
            wake.notify_all();
            self.emit_cron_changed();
        }
    }

    /// Tabs close only once the cancellation is recorded; legacy JSON keeps its
    /// in-memory cancellation even when the file save fails. The count includes
    /// retained owners from earlier runs that this exact cancellation released.
    pub fn cron_cancel_running(
        &self,
        cron: &CronState,
        id: &str,
        reason: crate::cron::store::CronCancelReason,
    ) -> Result<usize, String> {
        self.run_watcher.ensure_cron_recovery(self, cron)?;
        let _cancelling = self.run_watcher.begin_cron_cancellation(id)?;
        let recovery = self.run_watcher.cron_cancellation_snapshot(id);
        let (now_ms, requested, mappings, owned) = {
            let store = cron.lock();
            let requested: Vec<_> = store
                .active_runs()
                .into_iter()
                .filter(|(job, _)| job == id)
                .map(|(_, run)| run.run_id)
                .collect();
            self.run_watcher.retain_cancellation_finalizers(id);
            let mappings: Vec<_> = store
                .tab_owners_for_job(id)
                .into_iter()
                .filter_map(|tab| {
                    let (job, run) = store.get_tab_owner(&tab)?;
                    requested
                        .contains(run)
                        .then(|| (tab.clone(), job.clone(), run.clone()))
                })
                .collect();
            for (tab, job, run) in &mappings {
                if let Some(owner) = self.run_watcher.cron_binding(tab, job, run) {
                    self.run_watcher.retain_cron_cleanup(&owner, None);
                }
            }
            (
                store.now_ms(),
                requested,
                mappings,
                self.run_watcher.cron_cleanup_owners(id),
            )
        };
        let missing_retained = cron.lock().get(id).is_none() && !recovery.is_empty();
        let cancelled = if missing_retained {
            Vec::new()
        } else {
            match commit(cron, |store| {
                store.prepare_cancel_runs(id, &requested, now_ms, reason)
            }) {
                Ok(done) => {
                    for (run_id, elapsed_ms) in &done.value {
                        log::info!(
                            "Cron run completed: job={}, run={}, status=Cancelled, elapsed_ms={}",
                            id,
                            run_id,
                            elapsed_ms
                        );
                    }
                    done.value
                        .into_iter()
                        .map(|(run, _)| run)
                        .collect::<Vec<_>>()
                }
                Err(error) if error.applied() => {
                    log::error!("Failed to persist cron cancellation: job={id}: {error}");
                    let store = cron.lock();
                    requested
                        .iter()
                        .filter(|run| store.run_is_cancelled(id, run))
                        .cloned()
                        .collect()
                }
                Err(error) => return Err(error.to_string()),
            }
        };
        let count = mappings
            .iter()
            .filter(|(_, _, run)| cancelled.contains(run))
            .count();
        {
            let mut store = cron.lock();
            for (tab, job, run) in &mappings {
                if cancelled.contains(run)
                    && store.get_tab_owner(tab) == Some(&(job.clone(), run.clone()))
                {
                    store.unregister_tab(tab);
                }
            }
        }
        for owner in &owned {
            let cancelled = cron.lock().run_is_cancelled(id, owner.run_id());
            if cancelled {
                self.run_watcher.cancel_cron_finalizer(owner);
            }
        }
        let released = self
            .run_watcher
            .adjudicate_cron_cancellation(self, cron, recovery, &owned, &requested)?
            .into_iter()
            .filter(|run| {
                !mappings
                    .iter()
                    .any(|(_, _, mapped)| mapped == run && cancelled.contains(run))
            })
            .count();
        if let Some(wake) = self.try_ext::<crate::CronWake>() {
            wake.notify_all();
        }
        self.emit_cron_changed();
        Ok(count + released)
    }

    pub fn cron_enable(
        &self,
        cron: &CronState,
        wake: &CronWake,
        id: &str,
        enabled: bool,
    ) -> Result<CronJob, String> {
        let job = commit(cron, |store| store.prepare_set_enabled(id, enabled))?.value;
        wake.notify_all();
        self.emit_cron_changed();
        Ok(job)
    }

    pub fn cron_trigger(&self, cron: &CronState, id: &str) -> Result<CronRunInfo, String> {
        self.cron_trigger_with_spawn(cron, id, |spec| {
            self.spawn_tab(spec)
                .map_err(super::provider_accounts::refusal::readable)
        })
    }

    pub(crate) fn cron_trigger_with_spawn(
        &self,
        cron: &CronState,
        id: &str,
        spawn: impl FnOnce(
            crate::service::spawn::SpawnTabSpec,
        ) -> Result<crate::service::spawn::TabHandle, String>,
    ) -> Result<CronRunInfo, String> {
        let (
            agent,
            model,
            reasoning_effort,
            task,
            cwd,
            role,
            skill,
            workspace_id,
            team_id,
            creator_tab_id,
            report_target_tab_id,
            job_name,
            job_timeout,
        ) = {
            let store = cron.lock();
            let job = store
                .get(id)
                .ok_or_else(|| format!("Cron job not found: {}", id))?;
            if store.job_has_active_run(job) {
                return Err(format!("Cron job '{}' is already running", job.name));
            }
            if super::role_policy::resolve(job.role.as_deref())
                .is_some_and(|policy| !policy.allow_manual_fire())
            {
                return Err("system-owned jobs are fired only by the daemon".into());
            }
            (
                job.agent.clone(),
                job.model.clone(),
                job.reasoning_effort.clone(),
                job.task.clone(),
                job.cwd.clone(),
                job.role.clone(),
                job.skill.clone(),
                job.workspace_id.clone(),
                job.team_id.clone(),
                job.creator_tab_id.clone(),
                job.report_target_tab_id.clone(),
                job.name.clone(),
                job.timeout_seconds,
            )
        };

        let run_id = uuid::Uuid::new_v4().to_string();
        let run_info = CronRunInfo {
            scheduled_occurrence_at: None,
            fired_at: None,
            late_by_ms: None,
            provider: Some(agent.clone()),
            owner_instance_id: Some(crate::paths::codeterm_instance_id().to_string()),
            cancel_reason: None,
            run_id: run_id.clone(),
            started_at: 0,
            finished_at: None,
            status: CronRunStatus::Running,
            tab_id: None,
            session_id: None,
            cwd: None,
            summary: None,
            report_delivery: None,
        };

        let skill_block = skill
            .as_deref()
            .map(crate::cron::skill_block::cron_skill_block);
        let task_text = crate::cron::task_text::build_cron_task_text(
            &task,
            skill_block.as_deref(),
            report_target_tab_id.as_deref(),
            &run_id,
        );
        let resume_system_prompt = crate::service::orchestrator::provider_launch_task(
            &self.agent_registry,
            &agent,
            Some(&task_text),
            role.as_deref(),
            None,
            None,
        );

        let model = model.or_else(|| {
            let mem_cfg = self.configuration().memory;
            let (resolved, _fell_back) = codeterm_mem::worker_agent::resolve_worker_model(
                &mem_cfg.dreaming_model,
                &mem_cfg.worker_model,
                &agent,
                &crate::service::spawn::CatalogBackgroundModelPort,
            );
            (!resolved.is_empty()).then_some(resolved)
        });

        // Same builder as the scheduler's automatic fire: one routing decision, so a
        // triggered run and a scheduled run cannot disagree about the runtime.
        let runtime_owner_prebound = super::agent_runtime::engine::requested(self, &agent);
        let spec = crate::cron::spawn_spec::build_cron_spawn_spec(
            self.chatbackend_registry.as_ref(),
            crate::cron::spawn_spec::CronSpawnInputs {
                job_id: id.to_string(),
                run_id: run_id.clone(),
                job_name,
                agent,
                launch_profile: None,
                model,
                reasoning_effort,
                task_text,
                role,
                cwd,
                workspace_id: crate::cron::recovery::restored_spawn_workspace(
                    &self.mux.read(),
                    &workspace_id,
                ),
                team_id,
                creator_tab_id,
                report_target_tab_id,
            },
        );

        self.run_watcher
            .reserve_cron_slot(self, cron, id, &run_id)?;
        let mut run_info = record_trigger_run_with_admission(cron, id, &run_info, || {
            !self.run_watcher.cron_job_finalizing(id)
        })?;
        let spawn = spawn(spec);
        match spawn {
            Ok(handle) => {
                run_info.tab_id = Some(handle.tab_id.clone());
                let prebound = runtime_owner_prebound
                    || cron
                        .lock()
                        .get_tab_owner(&handle.tab_id)
                        .is_some_and(|(own_job, own_run)| own_job == id && own_run == &run_id);
                let launch_owner = if !prebound {
                    match self.admit_cron_handle(cron, &handle, id, &run_id) {
                        Ok(owner) => Some(owner),
                        Err(error) => {
                            return Err(error);
                        }
                    }
                } else {
                    None
                };
                if let Some(owner) = launch_owner.filter(|owner| owner.pty_id().is_some()) {
                    let global_timeout = self.configuration().memory.worker_timeout_seconds;
                    let timeout = job_timeout.unwrap_or(global_timeout);
                    if job_timeout.is_some() {
                        log::info!(
                            "[cron] manual trigger {} run={} timeout={}s (per-job override)",
                            id,
                            run_id,
                            timeout
                        );
                    }
                    if let Err(error) = self.run_watcher.register_cron(
                        self.clone(),
                        &owner,
                        timeout,
                        resume_system_prompt.clone(),
                    ) {
                        self.close_owned_cron_launch(&owner, TabCloseReason::Cancelled);
                        return Err(error);
                    }
                }
            }
            Err(e) => {
                self.run_watcher
                    .settle_cron_spawn_refusal(self, cron, id, &run_id, &e)?;
                return Err(e);
            }
        }

        if let Some(tab_id) = run_info.tab_id.as_deref() {
            self.sync_cron_owner_prompt_state(tab_id);
            emit_cron_fired(self, id, &run_id, tab_id);
        }
        self.emit_cron_changed();
        Ok(run_info)
    }

    pub fn cron_complete(
        &self,
        cron: &CronState,
        wake: &CronWake,
        run_id: &str,
        outcome: CronSettlement,
        caller_tab_id: Option<&str>,
        binding_nonce: Option<&str>,
        human_confirmed: bool,
    ) -> Result<Option<CronCompleteAfterResponse>, String> {
        let caller_tab_id = caller_tab_id.filter(|caller| !caller.trim().is_empty());
        if caller_tab_id.is_none() && !human_confirmed {
            return Err("completing a cron run without tab identity requires --yes".into());
        }
        self.run_watcher.ensure_cron_recovery(self, cron)?;
        if self.run_watcher.unknown_cron_outcome(run_id) {
            return Err("Cron terminal outcome is unknown; use cron.cancel on the exact job to acknowledge retained effects without replay".into());
        }
        if let Some(status) = self.run_watcher.resume_cron_finalizer_for_run(
            self,
            run_id,
            caller_tab_id,
            binding_nonce,
            human_confirmed,
        ) {
            outcome.confirm_recorded(&status)?;
            return Ok(None);
        }
        if self.run_watcher.resume_cron_cleanup_for_run(
            self,
            cron,
            run_id,
            caller_tab_id,
            binding_nonce,
            human_confirmed,
        ) {
            if let Some((_, run)) = cron.lock().find_run_by_id(run_id) {
                outcome.confirm_recorded(&run.status)?;
            }
            return Ok(None);
        }
        let owner = cron
            .lock()
            .get_tab_owner_by_run(run_id)
            .map(|(j, p)| (j.to_string(), p.to_string()));
        if let Some((job_id, tab_id)) = owner {
            let mux = self.mux.read();
            let authority = self.run_watcher.cron_binding(&tab_id, &job_id, run_id);
            let current_authority = authority.as_ref().filter(|owner| owner.matches(&mux));
            if caller_tab_id.is_some_and(|caller| {
                caller != tab_id
                    || !binding_nonce.is_some_and(|nonce| {
                        current_authority.is_some_and(|owner| owner.nonce() == Some(nonce))
                    })
            }) {
                return Err(format!(
                    "Only the owning Tab or a human caller may complete cron run {run_id}"
                ));
            }
            let authority =
                current_authority.ok_or("Cron completion has no current launch witness")?;
            let tab = mux.get_tab(&tab_id).ok_or("Cron completion tab absent")?;
            let session_id = tab.agent_session_id.clone();
            let run_cwd = tab.cwd.clone();
            // A provider transcript can witness the final answer only after session binding.
            let await_final_answer =
                tab.is_chat_backend() || (tab.agent_type.is_some() && session_id.is_some());
            drop(mux);
            if await_final_answer {
                self.run_watcher
                    .request_cron_completion(self, &tab_id, run_id, &outcome)?;
                return Ok(None);
            }
            let raw = authority
                .pty_id()
                .and_then(|pty| self.output_buf.lock().get_full_text(pty))
                .unwrap_or_default();
            let raw_clean = crate::pty::ansi::clean_terminal_output(&raw);
            let release = self.run_watcher.finish_cron_after_response(
                self,
                authority,
                &outcome,
                &raw_clean,
                session_id.as_deref(),
                run_cwd.as_deref(),
            )?;
            if release.is_none()
                && !outcome.success
                && !cron
                    .lock()
                    .run_receipt(&job_id, run_id)
                    .is_some_and(|run| run.status == CronRunStatus::Failed)
            {
                return Err(format!(
                    "Failure completion did not claim cron run {run_id}"
                ));
            }
            Ok(release.map(|release| CronCompleteAfterResponse {
                tab_id,
                job_id,
                run_id: run_id.into(),
                summary: outcome.summary,
                cron: cron.clone(),
                wake: wake.clone(),
                release,
            }))
        } else if let Some((job_id, run)) = cron.lock().find_run_by_id(run_id) {
            outcome.confirm_recorded(&run.status)?;
            // The terminal status already recorded stands (first terminal wins); log it so the race stays observable instead of surfacing as an opaque "not found".
            log::warn!(
                "[cron] cron.complete for run={} (job={}) arrived after the run was already finalized as {:?} — treating as idempotent no-op",
                run_id,
                job_id,
                run.status
            );
            Ok(None)
        } else {
            Err(format!("No cron run found for run_id: {}", run_id))
        }
    }

    pub fn cron_history(&self, cron: &CronState, id: &str) -> Result<Vec<CronRunInfo>, String> {
        let store = cron.lock();
        if let Some(reason) = store.unavailable_reason() {
            return Err(format!("cron storage unavailable: {reason}"));
        }
        let job_id = resolve_cron_id_or_name(&store, id)?;
        let history = store.get_history(job_id);
        if history.is_empty() && store.get(job_id).is_none() {
            return Err(format!("Cron job not found: {id}"));
        }
        Ok(history.into_iter().cloned().collect())
    }

    pub fn emit_cron_changed(&self) {
        let ui = self.ui.clone();
        std::thread::spawn(move || {
            ui.emit("cron-run-finished", serde_json::Value::Null);
        });
    }
}

fn resolve_cron_id_or_name<'a>(
    store: &'a CronStore,
    id_or_name: &'a str,
) -> Result<&'a str, String> {
    if let Some(job) = store.get(id_or_name) {
        return Ok(&job.id);
    }
    if !store.get_history(id_or_name).is_empty() {
        return Ok(id_or_name);
    }
    let mut matches = store.list().iter().filter(|job| job.name == id_or_name);
    let Some(job) = matches.next() else {
        return Err(format!("Cron job not found: {id_or_name}"));
    };
    if matches.next().is_some() {
        return Err(format!("Cron job name is ambiguous: {id_or_name}"));
    }
    Ok(&job.id)
}

fn runtime_cron_owner_needs_registration(
    store: &CronStore,
    tab_id: &str,
    job_id: &str,
    run_id: &str,
) -> Result<bool, String> {
    let run = store
        .run_receipt(job_id, run_id)
        .ok_or("Runtime cron run unavailable")?;
    if run
        .tab_id
        .as_deref()
        .is_some_and(|existing| existing != tab_id)
    {
        return Err("Runtime cron run belongs to another tab".into());
    }
    if !store.run_is_active(job_id, run_id) {
        return Err("Runtime cron run already ended".into());
    }
    if let Some((owner_job, owner_run)) = store.get_tab_owner(tab_id) {
        if owner_job != job_id || owner_run != run_id {
            return Err("Runtime cron owner changed".into());
        }
        return Ok(false);
    }
    Ok(true)
}

#[cfg(test)]
fn dispatch_after_trigger_record<T>(
    cron: &CronState,
    id: &str,
    run: &CronRunInfo,
    dispatch: impl FnOnce() -> T,
) -> Result<(CronRunInfo, T), String> {
    let admitted = record_trigger_run(cron, id, run)?;
    Ok((admitted, dispatch()))
}

#[cfg(test)]
fn record_trigger_run(
    cron: &CronState,
    id: &str,
    run: &CronRunInfo,
) -> Result<CronRunInfo, String> {
    record_trigger_run_with_admission(cron, id, run, || true)
}

fn record_trigger_run_with_admission(
    cron: &CronState,
    id: &str,
    run: &CronRunInfo,
    admit: impl Fn() -> bool,
) -> Result<CronRunInfo, String> {
    match commit(cron, |store| {
        if !admit() {
            return Err("Cron terminal effects require settlement before another launch".into());
        }
        store.prepare_manual_run(id, run)
    }) {
        Ok(committed) => Ok(committed.value),
        Err(error) => {
            log::error!("Failed to record triggered cron run: job={id}: {error}");
            if error.applied() {
                cron.lock()
                    .get(id)
                    .and_then(|job| job.last_run.as_ref())
                    .filter(|last| last.run_id == run.run_id)
                    .cloned()
                    .ok_or_else(|| error.to_string())
            } else {
                Err(error.to_string())
            }
        }
    }
}

#[cfg(test)]
#[path = "cron/tests.rs"]
mod tests;

#[cfg(test)]
#[path = "cron/owner_prompt_tests.rs"]
mod owner_prompt_tests;
