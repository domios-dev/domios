use std::collections::{HashMap, HashSet};
use std::sync::{mpsc, Arc, LazyLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use super::utility_deadline_model::{
    decide_lost_command_restore, elapsed_seconds, format_lost_command_report, parse_timeout,
    restore_input_for_tab, DeadlineModel, DurableResumeEvidence, LoadedResumeEvidence,
    LostCommandReissueReport, LostCommandRestoreDecision, LostCommandSkipReason,
    OwnedDeadlineEvidence,
};
use super::ServiceContext;
use crate::multiplexer::types::{LostCommandResumeStatus, ShellActivity, ShellPurpose, Tab};

#[derive(Clone, Serialize, Deserialize)]
pub struct Deadline {
    tab_id: String,
    owner: String,
    #[serde(flatten)]
    model: DeadlineModel,
    command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    opt_in_attempt_id: Option<String>,
}

pub struct Armed {
    deadline: Deadline,
    cancel: Option<mpsc::Sender<()>>,
    generation: Arc<()>,
}

static ARMED: LazyLock<Mutex<HashMap<String, Armed>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Clone)]
struct RunningCommand {
    pty_id: String,
    command: Option<String>,
    started_ms: u64,
}

type RunningCommands = HashMap<String, RunningCommand>;
static COMMANDS: LazyLock<Mutex<RunningCommands>> = LazyLock::new(|| Mutex::new(HashMap::new()));

static EXPIRING: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

static OPT_IN_LAUNCHES: LazyLock<Mutex<HashMap<String, String>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(super) struct OptInLaunchGuard {
    tab_id: String,
    pty_id: String,
}

impl Drop for OptInLaunchGuard {
    fn drop(&mut self) {
        let mut launches = OPT_IN_LAUNCHES.lock();
        if launches.get(&self.tab_id).map(String::as_str) == Some(self.pty_id.as_str()) {
            launches.remove(&self.tab_id);
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn path(service: &ServiceContext, tab_id: &str) -> std::path::PathBuf {
    service
        .agent_pad_data_dir
        .join("utility-deadlines")
        .join(format!("{tab_id}.json"))
}

fn resume_evidence_path(service: &ServiceContext, tab_id: &str) -> std::path::PathBuf {
    service
        .agent_pad_data_dir
        .join("utility-resume")
        .join(format!("{tab_id}.json"))
}

fn persist_resume_status(
    service: &ServiceContext,
    tab_id: &str,
    attempt_id: &str,
    status: LostCommandResumeStatus,
    timeout_bound: bool,
) -> Result<(), String> {
    let evidence = DurableResumeEvidence {
        tab_id: tab_id.to_string(),
        attempt_id: attempt_id.to_string(),
        status,
        timeout_bound,
    };
    let path = resume_evidence_path(service, &evidence.tab_id);
    std::fs::create_dir_all(path.parent().ok_or("resume evidence directory missing")?)
        .map_err(|e| e.to_string())?;
    let bytes = serde_json::to_vec(&evidence).map_err(|e| e.to_string())?;
    codeterm_util::atomic_write::write_atomic(&path, &bytes).map_err(|e| e.to_string())
}

fn remove_resume_evidence_file(service: &ServiceContext, tab_id: &str) {
    match std::fs::remove_file(resume_evidence_path(service, tab_id)) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => log::warn!("[utility-restore] failed to remove resume evidence: {error}"),
    }
}

fn load_resume_evidence(service: &ServiceContext, tab_id: &str) -> LoadedResumeEvidence {
    let path = resume_evidence_path(service, tab_id);
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return LoadedResumeEvidence::Missing;
        }
        Err(_) => return LoadedResumeEvidence::Unreadable,
    };
    match serde_json::from_slice::<DurableResumeEvidence>(&bytes) {
        Ok(record) if record.tab_id == tab_id => LoadedResumeEvidence::Present(record),
        _ => LoadedResumeEvidence::Unreadable,
    }
}

impl ServiceContext {
    pub(crate) fn running_utility_command(&self, tab_id: &str) -> Option<String> {
        COMMANDS
            .lock()
            .get(tab_id)
            .and_then(|entry| entry.command.clone())
    }

    pub(super) fn running_command_on_pty(&self, tab_id: &str, pty_id: &str) -> Option<String> {
        COMMANDS
            .lock()
            .get(tab_id)
            .filter(|entry| entry.pty_id == pty_id)
            .and_then(|entry| entry.command.clone())
    }

    pub(super) fn has_running_command_on_pty(&self, tab_id: &str, pty_id: &str) -> bool {
        COMMANDS
            .lock()
            .get(tab_id)
            .is_some_and(|entry| entry.pty_id == pty_id)
    }

    pub(super) fn begin_opt_in_utility_launch(
        &self,
        tab_id: &str,
        pty_id: &str,
    ) -> OptInLaunchGuard {
        OPT_IN_LAUNCHES
            .lock()
            .insert(tab_id.to_string(), pty_id.to_string());
        OptInLaunchGuard {
            tab_id: tab_id.to_string(),
            pty_id: pty_id.to_string(),
        }
    }

    pub(super) fn remove_opt_in_resume_evidence(&self, tab_id: &str) {
        remove_resume_evidence_file(self, tab_id);
    }

    pub(super) fn confirm_opt_in_utility_launch_started(&self, tab_id: &str, pty_id: &str) {
        let (confirmed_resume, opt_in_command) = {
            let mut mux = self.mux.write();
            let Some(tab) = mux.get_tab_mut(tab_id) else {
                return;
            };
            if !tab.is_utility_shell()
                || tab.pty_id.as_deref() != Some(pty_id)
                || tab.shell_command_state.activity != ShellActivity::Running
            {
                return;
            }
            let Some(restore) = tab.close_restore.as_mut() else {
                return;
            };
            let Some(resume) = restore
                .lost_command_resume
                .as_mut()
                .filter(|resume| resume.status == LostCommandResumeStatus::PendingStart)
            else {
                return;
            };
            resume.status = LostCommandResumeStatus::Running;
            (
                Some((resume.attempt_id.clone(), resume.timeout_bound)),
                restore.command.clone(),
            )
        };
        if let Some((attempt_id, timeout_bound)) = confirmed_resume {
            if let Err(error) = persist_resume_status(
                self,
                tab_id,
                &attempt_id,
                LostCommandResumeStatus::Running,
                timeout_bound,
            ) {
                log::error!("[utility-restore] opt-in running evidence persist failed: {error}");
            }
            self.emit_state_changed(crate::service::MuxEmitCause::TabLifecycle);
            let mut armed = ARMED.lock();
            if let Some(entry) = armed.get_mut(tab_id) {
                if entry.deadline.model.started_ms.is_some()
                    && entry.deadline.opt_in_attempt_id.is_none()
                {
                    entry.deadline.opt_in_attempt_id = Some(attempt_id);
                    if let Some(command) = opt_in_command {
                        entry.deadline.command = Some(command);
                    }
                    if let Err(error) = persist(self, &entry.deadline) {
                        log::error!("[utility-timeout] opt-in attempt persist failed: {error}");
                    }
                }
            }
        }
    }

    pub(super) fn disarm_pending_opt_in_utility_launch(&self, tab_id: &str) {
        let disarmed = {
            let mut mux = self.mux.write();
            mux.get_tab_mut(tab_id)
                .and_then(|tab| tab.close_restore.as_mut())
                .and_then(|restore| restore.lost_command_resume.as_mut())
                .filter(|resume| resume.status == LostCommandResumeStatus::PendingStart)
                .map(|resume| {
                    resume.status = LostCommandResumeStatus::Completed;
                    (resume.attempt_id.clone(), resume.timeout_bound)
                })
        };
        if let Some((attempt_id, timeout_bound)) = disarmed {
            if let Err(error) = persist_resume_status(
                self,
                tab_id,
                &attempt_id,
                LostCommandResumeStatus::Completed,
                timeout_bound,
            ) {
                log::error!("[utility-restore] opt-in disarm evidence persist failed: {error}");
            }
            self.emit_state_changed(crate::service::MuxEmitCause::TabLifecycle);
        }
    }

    pub(crate) fn utility_deadline_snapshot(&self, tab_id: &str) -> Option<serde_json::Value> {
        ARMED
            .lock()
            .get(tab_id)
            .map(|entry| serde_json::to_value(&entry.deadline).unwrap_or_default())
    }

    pub fn set_utility_timeout(
        &self,
        tab_id: &str,
        owner: &str,
        value: &str,
    ) -> Result<(), String> {
        let duration = parse_timeout(value)?;
        let tab = self
            .mux
            .read()
            .get_tab(tab_id)
            .cloned()
            .ok_or("Shell not found")?;
        if !tab.is_utility_shell() {
            return Err("timeout requires a utility shell".into());
        }
        let mut armed = ARMED.lock();
        if EXPIRING.lock().contains(tab_id) {
            return Err("command timeout is stopping this shell's command".into());
        }
        let previous = armed.get(tab_id);
        let owned = previous.map(|entry| entry.deadline.owner.as_str()).or(tab
            .close_restore
            .as_ref()
            .and_then(|state| state.utility_owner_tab_id.as_deref()));
        if owned != Some(owner) {
            return Err("only the owning agent can set this shell's timeout".into());
        }
        if !self
            .mux
            .read()
            .get_tab(owner)
            .is_some_and(|tab| tab.agent_type.is_some())
        {
            return Err("timeout requires a live owning agent".into());
        }
        if tab.purpose == crate::multiplexer::types::ShellPurpose::Dev && duration.is_some() {
            return Err("dev servers do not support command timeouts".into());
        }
        if duration.is_none() {
            remove_deadline(self, tab_id, &mut armed)?;
            drop(armed);
            self.sync_opt_in_timeout_bound(tab_id, false);
            return Ok(());
        }
        let mut model = DeadlineModel::default();
        model.set_timeout(duration)?;
        let current = COMMANDS.lock().get(tab_id).cloned();
        if let Some(entry) = &current {
            model.command_started(entry.started_ms)?;
        }
        let opt_in_attempt_id = previous
            .and_then(|entry| entry.deadline.opt_in_attempt_id.clone())
            .or_else(|| {
                current.as_ref().and_then(|_| {
                    tab.close_restore
                        .as_ref()
                        .and_then(|state| state.lost_command_resume.as_ref())
                        .filter(|resume| resume.status == LostCommandResumeStatus::Running)
                        .map(|resume| resume.attempt_id.clone())
                })
            });
        let deadline = Deadline {
            tab_id: tab_id.into(),
            owner: owner.into(),
            model,
            command: current.and_then(|entry| entry.command),
            opt_in_attempt_id,
        };
        persist(self, &deadline)?;
        arm(self, deadline, &mut armed)?;
        drop(armed);
        self.sync_opt_in_timeout_bound(tab_id, true);
        Ok(())
    }

    fn sync_opt_in_timeout_bound(&self, tab_id: &str, timeout_bound: bool) {
        let updated = {
            let mut mux = self.mux.write();
            mux.get_tab_mut(tab_id)
                .and_then(|tab| tab.close_restore.as_mut())
                .and_then(|restore| restore.lost_command_resume.as_mut())
                .filter(|resume| {
                    matches!(
                        resume.status,
                        LostCommandResumeStatus::PendingStart | LostCommandResumeStatus::Running
                    )
                })
                .map(|resume| {
                    resume.timeout_bound = timeout_bound;
                    (resume.attempt_id.clone(), resume.status)
                })
        };
        if let Some((attempt_id, status)) = updated {
            if status == LostCommandResumeStatus::Running {
                if let Err(error) =
                    persist_resume_status(self, tab_id, &attempt_id, status, timeout_bound)
                {
                    log::error!("[utility-restore] timeout-bound sync persist failed: {error}");
                }
            }
            self.emit_state_changed(crate::service::MuxEmitCause::TabLifecycle);
        }
    }

    pub(crate) fn cancel_utility_timeout(&self, tab_id: &str) -> Result<(), String> {
        let mut armed = ARMED.lock();
        remove_resume_evidence_file(self, tab_id);
        remove_deadline(self, tab_id, &mut armed)
    }

    pub(crate) fn utility_command_started(
        &self,
        tab_id: &str,
        pty_id: &str,
        command: Option<&str>,
    ) {
        let (confirmed_resume, opt_in_command) = {
            let mut mux = self.mux.write();
            let Some(tab) = mux.get_tab_mut(tab_id) else {
                return;
            };
            if !tab.is_utility_shell() || tab.pty_id.as_deref() != Some(pty_id) {
                return;
            }
            let opt_in_match = {
                let mut launches = OPT_IN_LAUNCHES.lock();
                if launches.get(tab_id).map(String::as_str) == Some(pty_id) {
                    launches.remove(tab_id);
                    true
                } else {
                    false
                }
            };
            if !opt_in_match {
                (None, None)
            } else if let Some(restore) = tab.close_restore.as_mut() {
                if let Some(resume) = restore
                    .lost_command_resume
                    .as_mut()
                    .filter(|resume| resume.status == LostCommandResumeStatus::PendingStart)
                {
                    resume.status = LostCommandResumeStatus::Running;
                    (
                        Some((resume.attempt_id.clone(), resume.timeout_bound)),
                        restore.command.clone(),
                    )
                } else {
                    (None, None)
                }
            } else {
                (None, None)
            }
        };
        let confirmed_attempt_id = if let Some((attempt_id, timeout_bound)) = confirmed_resume {
            if let Err(error) = persist_resume_status(
                self,
                tab_id,
                &attempt_id,
                LostCommandResumeStatus::Running,
                timeout_bound,
            ) {
                log::error!("[utility-restore] opt-in running evidence persist failed: {error}");
            }
            self.emit_state_changed(crate::service::MuxEmitCause::TabLifecycle);
            Some(attempt_id)
        } else {
            None
        };
        let mut armed = ARMED.lock();
        if EXPIRING.lock().contains(tab_id) {
            return;
        }
        let started = now_ms();
        let effective_command = opt_in_command.or_else(|| command.map(str::to_string));
        COMMANDS.lock().insert(
            tab_id.into(),
            RunningCommand {
                pty_id: pty_id.into(),
                command: effective_command.clone(),
                started_ms: started,
            },
        );
        let Some(entry) = armed.get(tab_id) else {
            return;
        };
        let mut deadline = entry.deadline.clone();
        deadline.command = effective_command;
        deadline.opt_in_attempt_id = confirmed_attempt_id;
        let result = deadline
            .model
            .command_started(started)
            .and_then(|()| arm(self, deadline.clone(), &mut armed))
            .and_then(|()| persist(self, &deadline));
        if let Err(error) = result {
            log::error!("[utility-timeout] command deadline failed: {error}");
        }
    }

    pub(crate) fn utility_command_finished(&self, tab_id: &str) -> Result<(), String> {
        let disarmed = {
            let mut mux = self.mux.write();
            mux.get_tab_mut(tab_id)
                .and_then(|tab| tab.close_restore.as_mut())
                .and_then(|restore| restore.lost_command_resume.as_mut())
                .filter(|resume| {
                    matches!(
                        resume.status,
                        LostCommandResumeStatus::PendingStart | LostCommandResumeStatus::Running
                    )
                })
                .map(|resume| {
                    resume.status = LostCommandResumeStatus::Completed;
                    (resume.attempt_id.clone(), resume.timeout_bound)
                })
        };
        let resume_result = if let Some((attempt_id, timeout_bound)) = disarmed {
            let result = persist_resume_status(
                self,
                tab_id,
                &attempt_id,
                LostCommandResumeStatus::Completed,
                timeout_bound,
            );
            self.emit_state_changed(crate::service::MuxEmitCause::TabLifecycle);
            result
        } else {
            Ok(())
        };
        let mut armed = ARMED.lock();
        COMMANDS.lock().remove(tab_id);
        let deadline_result = match armed.get(tab_id) {
            Some(entry) => {
                let mut deadline = entry.deadline.clone();
                deadline.model.command_finished();
                deadline.command = None;
                deadline.opt_in_attempt_id = None;
                arm(self, deadline.clone(), &mut armed).and_then(|()| persist(self, &deadline))
            }
            None => Ok(()),
        };
        resume_result.and(deadline_result)
    }

    pub(crate) fn forget_utility_command(&self, tab_id: &str) {
        COMMANDS.lock().remove(tab_id);
    }

    fn expire_utility_timeout(&self, deadline: Deadline) {
        let tab = self.mux.read().get_tab(&deadline.tab_id).cloned();
        let Some(tab) = tab else {
            let _ = self.cancel_utility_timeout(&deadline.tab_id);
            self.forget_utility_command(&deadline.tab_id);
            return;
        };
        let elapsed = deadline
            .model
            .started_ms
            .map(|started| elapsed_seconds(started, now_ms()));
        let result = self.restart_shell_tab(&deadline.tab_id, None, None);
        let message = format!(
            "Shell {} ({}) timed out; purpose: {}; running command: {}; command elapsed: {:.1}s; deadline_ms: {}; {}",
            tab.title, tab.id, tab.purpose.as_str(),
            deadline.command.as_deref().unwrap_or("unknown"),
            elapsed.unwrap_or_default(), deadline.model.deadline_ms.unwrap_or_default(),
            result.err().map(|error| format!("stop failed: {error}"))
                .unwrap_or_else(|| "command stopped; tab remains open".into())
        );
        self.utility_timeout_notice(&deadline.owner, &message);
    }

    fn utility_timeout_notice(&self, owner: &str, message: &str) {
        if let Err(error) = self.gateway_deliver(
            owner,
            super::messenger::MessageEnvelope::from_codeterm(),
            message,
            super::message_gateway::DeliveryClass::SystemNotice,
        ) {
            self.log_system_notice(
                "Utility shell timeout delivery failed".into(),
                Some(format!("{message}; {error}")),
                Some("warning"),
            );
        }
    }
}

fn persist(service: &ServiceContext, deadline: &Deadline) -> Result<(), String> {
    let path = path(service, &deadline.tab_id);
    std::fs::create_dir_all(path.parent().ok_or("deadline directory missing")?)
        .map_err(|e| e.to_string())?;
    let bytes = serde_json::to_vec(deadline).map_err(|e| e.to_string())?;
    codeterm_util::atomic_write::write_atomic(&path, &bytes).map_err(|e| e.to_string())
}

fn remove_deadline(
    service: &ServiceContext,
    tab_id: &str,
    armed: &mut HashMap<String, Armed>,
) -> Result<(), String> {
    match std::fs::remove_file(path(service, tab_id)) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.to_string()),
    }
    if let Some(cancel) = armed.remove(tab_id).and_then(|entry| entry.cancel) {
        let _ = cancel.send(());
    }
    Ok(())
}

fn arm(
    service: &ServiceContext,
    deadline: Deadline,
    armed: &mut HashMap<String, Armed>,
) -> Result<(), String> {
    let generation = Arc::new(());
    let cancel = if let Some(deadline_ms) = deadline.model.deadline_ms {
        let (cancel, cancelled) = mpsc::channel();
        let service = service.clone();
        let waiting = deadline.clone();
        let generation = generation.clone();
        std::thread::Builder::new()
            .name("utility-deadline".into())
            .spawn(move || {
                let remaining = Duration::from_millis(deadline_ms.saturating_sub(now_ms()));
                if cancelled.recv_timeout(remaining) != Err(mpsc::RecvTimeoutError::Timeout) {
                    return;
                }
                let armed = ARMED.lock();
                let Some(entry) = armed.get(&waiting.tab_id) else {
                    return;
                };
                if !Arc::ptr_eq(&entry.generation, &generation)
                    || !entry.deadline.model.expired(now_ms().max(deadline_ms))
                {
                    return;
                }
                EXPIRING.lock().insert(waiting.tab_id.clone());
                drop(armed);
                service.expire_utility_timeout(waiting.clone());
                EXPIRING.lock().remove(&waiting.tab_id);
            })
            .map_err(|e| e.to_string())?;
        Some(cancel)
    } else {
        None
    };
    if let Some(cancel) = armed
        .insert(
            deadline.tab_id.clone(),
            Armed {
                deadline,
                cancel,
                generation,
            },
        )
        .and_then(|entry| entry.cancel)
    {
        let _ = cancel.send(());
    }
    Ok(())
}

struct PendingLostCommandReissue {
    tab_id: String,
    owner: Option<String>,
    command: String,
    attempt_id: String,
    deadline_evidence: OwnedDeadlineEvidence,
}

fn decide_for_tab(
    service: &ServiceContext,
    tab: &Tab,
    deadline_evidence: &OwnedDeadlineEvidence,
    durable_resume: &LoadedResumeEvidence,
) -> LostCommandRestoreDecision {
    let write_locked = service.tab_write_lock(&tab.id).is_some();
    let cwd_valid = service
        .validate_request_cwd(None, Some(&tab.id), tab.cwd.as_deref())
        .is_ok();
    let input = restore_input_for_tab(
        tab,
        write_locked,
        cwd_valid,
        deadline_evidence.as_ref(),
        durable_resume.as_state(),
    );
    decide_lost_command_restore(&input)
}

fn reconcile_stale_completed_status(service: &ServiceContext, tab_id: &str) {
    let reconciled = {
        let mut mux = service.mux.write();
        mux.get_tab_mut(tab_id)
            .and_then(|tab| tab.close_restore.as_mut())
            .and_then(|restore| restore.lost_command_resume.as_mut())
            .filter(|resume| {
                matches!(
                    resume.status,
                    LostCommandResumeStatus::PendingStart | LostCommandResumeStatus::Running
                )
            })
            .map(|resume| {
                resume.status = LostCommandResumeStatus::Completed;
                (resume.attempt_id.clone(), resume.timeout_bound)
            })
    };
    if let Some((attempt_id, timeout_bound)) = reconciled {
        let _ = persist_resume_status(
            service,
            tab_id,
            &attempt_id,
            LostCommandResumeStatus::Completed,
            timeout_bound,
        );
        service.emit_state_changed(crate::service::MuxEmitCause::TabLifecycle);
    }
}

fn report_lost_command(
    service: &ServiceContext,
    owner: Option<&str>,
    tab_id: &str,
    command: Option<&str>,
    reissue: LostCommandReissueReport<'_>,
) {
    let severity = match reissue {
        LostCommandReissueReport::Reissued { .. } => "info",
        _ => "warning",
    };
    let message = format_lost_command_report(tab_id, command, reissue);
    if let Some(owner) = owner {
        service.utility_timeout_notice(owner, &message);
    } else {
        service.log_system_notice(
            "Utility shell lost command".into(),
            Some(message),
            Some(severity),
        );
    }
}

fn persist_claimed_restore(service: &ServiceContext) -> Result<(), String> {
    match crate::service::session_persist::write_session_snapshot(service, &service.mux)? {
        crate::session::store::SaveOutcome::Saved => Ok(()),
        crate::session::store::SaveOutcome::RefusedReduction(_) => {
            Err("restored desk claim was not persisted".into())
        }
    }
}

fn bootstrap_and_submit_lost_command(
    service: &ServiceContext,
    pty_claim: crate::service::pty_ownership::TabPtyClaim,
    tab_id: &str,
    command: &str,
) -> Result<crate::service::ShellCommandSubmission, String> {
    service.ensure_tab_pty_linked_with_claim(&pty_claim, None)?;
    let pty_id = service.resolve_pty_id(tab_id)?;
    drop(pty_claim);
    service.submit_shell_command_with_receipt(tab_id, &pty_id, command)
}

fn collect_restore_work(service: &ServiceContext) -> Vec<PendingLostCommandReissue> {
    let mut handled_tabs = HashSet::new();
    let mut corrupt_deadline_tabs = HashSet::new();
    let mut deadlines_dir_unreadable = false;
    let mut pending = Vec::new();
    let directory = service.agent_pad_data_dir.join("utility-deadlines");
    match std::fs::read_dir(directory) {
        Ok(entries) => {
            for entry in entries {
                let mut stem_tab_id: Option<String> = None;
                let result = entry.map_err(|e| e.to_string()).and_then(|entry| {
                    let entry_path = entry.path();
                    if entry_path
                        .extension()
                        .is_none_or(|extension| extension != "json")
                    {
                        return Ok(());
                    }
                    stem_tab_id = entry_path
                        .file_stem()
                        .and_then(|stem| stem.to_str())
                        .map(str::to_string);
                    let bytes = std::fs::read(&entry_path).map_err(|e| e.to_string())?;
                    let mut deadline: Deadline =
                        serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
                    if stem_tab_id.as_deref() != Some(deadline.tab_id.as_str()) {
                        return Err("deadline filename does not match tab_id".into());
                    }
                    let tab = service.mux.read().get_tab(&deadline.tab_id).cloned();
                    let Some(tab) = tab else {
                        service.utility_timeout_notice(
                            &deadline.owner,
                            &format!(
                                "Shell {} timeout lost during daemon restart; running command: {}",
                                deadline.tab_id,
                                deadline.command.as_deref().unwrap_or("unknown")
                            ),
                        );
                        remove_resume_evidence_file(service, &deadline.tab_id);
                        return remove_deadline(service, &deadline.tab_id, &mut ARMED.lock());
                    };
                    if !tab.is_utility_shell() || tab.purpose == ShellPurpose::Dev {
                        return remove_deadline(service, &deadline.tab_id, &mut ARMED.lock());
                    }
                    let lost_by_deadline = deadline.model.started_ms.is_some();
                    let lost_command = deadline.command.clone();
                    let deadline_opt_in_attempt_id = deadline.opt_in_attempt_id.clone();
                    let owner = deadline.owner.clone();
                    let tab_id = deadline.tab_id.clone();
                    let deadline_evidence = if lost_by_deadline {
                        OwnedDeadlineEvidence::Running {
                            attempt_id: deadline_opt_in_attempt_id.clone(),
                            has_timeout_bound: deadline.model.duration_ms.is_some(),
                        }
                    } else {
                        OwnedDeadlineEvidence::Idle
                    };

                    // Re-arm the timeout bound before any opt-in bootstrap starts the replacement command.
                    deadline.command = None;
                    deadline.opt_in_attempt_id = None;
                    deadline.model.command_finished();
                    persist(service, &deadline)?;
                    arm(service, deadline, &mut ARMED.lock())?;
                    handled_tabs.insert(tab_id.clone());

                    let opt_in = tab
                        .close_restore
                        .as_ref()
                        .and_then(|state| state.lost_command_resume.as_ref());
                    let saved_command = tab
                        .close_restore
                        .as_ref()
                        .and_then(|state| state.command.as_deref());
                    let durable_resume = load_resume_evidence(service, &tab_id);
                    match decide_for_tab(service, &tab, &deadline_evidence, &durable_resume) {
                        LostCommandRestoreDecision::Reissue {
                            command,
                            attempt_id,
                        } => {
                            pending.push(PendingLostCommandReissue {
                                tab_id,
                                owner: Some(owner),
                                command,
                                attempt_id,
                                deadline_evidence,
                            });
                        }
                        LostCommandRestoreDecision::Skip(LostCommandSkipReason::NotOptedIn) => {
                            if lost_by_deadline {
                                report_lost_command(
                                    service,
                                    Some(&owner),
                                    &tab_id,
                                    lost_command.as_deref(),
                                    LostCommandReissueReport::NotOptedIn,
                                );
                            }
                        }
                        LostCommandRestoreDecision::Skip(reason) => {
                            if reason == LostCommandSkipReason::AlreadyCompleted {
                                reconcile_stale_completed_status(service, &tab_id);
                            }
                            let opt_in_was_running = opt_in.is_some_and(|resume| {
                                resume.status == LostCommandResumeStatus::Running
                                    || durable_resume.is_running_attempt(&resume.attempt_id)
                            });
                            if lost_by_deadline
                                || (opt_in_was_running
                                    && reason != LostCommandSkipReason::AlreadyCompleted)
                            {
                                let attempt_id = opt_in
                                    .map(|resume| resume.attempt_id.as_str())
                                    .or(deadline_opt_in_attempt_id.as_deref());
                                match attempt_id {
                                    Some(attempt_id) => report_lost_command(
                                        service,
                                        Some(&owner),
                                        &tab_id,
                                        lost_command.as_deref().or(saved_command),
                                        LostCommandReissueReport::Skipped { attempt_id, reason },
                                    ),
                                    None => report_lost_command(
                                        service,
                                        Some(&owner),
                                        &tab_id,
                                        lost_command.as_deref().or(saved_command),
                                        LostCommandReissueReport::NotOptedIn,
                                    ),
                                }
                            }
                        }
                    }
                    Ok(())
                });
                if let Err(error) = result {
                    if let Some(tab_id) = stem_tab_id {
                        corrupt_deadline_tabs.insert(tab_id);
                    }
                    service.log_system_notice(
                        "Utility deadline restore failed".into(),
                        Some(error),
                        Some("warning"),
                    );
                }
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            deadlines_dir_unreadable = true;
            service.log_system_notice(
                "Utility deadlines lost".into(),
                Some(error.to_string()),
                Some("warning"),
            );
        }
    }

    let opt_in_tabs: Vec<Tab> = {
        let mux = service.mux.read();
        mux.all_tabs()
            .filter(|tab| {
                !handled_tabs.contains(&tab.id)
                    && tab
                        .close_restore
                        .as_ref()
                        .and_then(|state| state.lost_command_resume.as_ref())
                        .is_some()
            })
            .cloned()
            .collect()
    };
    for tab in opt_in_tabs {
        let owner = tab
            .close_restore
            .as_ref()
            .and_then(|state| state.utility_owner_tab_id.clone());
        let deadline_evidence = if deadlines_dir_unreadable {
            OwnedDeadlineEvidence::Unreadable
        } else if corrupt_deadline_tabs.contains(&tab.id) {
            OwnedDeadlineEvidence::Corrupt
        } else {
            OwnedDeadlineEvidence::Missing
        };
        let durable_resume = load_resume_evidence(service, &tab.id);
        match decide_for_tab(service, &tab, &deadline_evidence, &durable_resume) {
            LostCommandRestoreDecision::Reissue {
                command,
                attempt_id,
            } => {
                pending.push(PendingLostCommandReissue {
                    tab_id: tab.id,
                    owner,
                    command,
                    attempt_id,
                    deadline_evidence,
                });
            }
            LostCommandRestoreDecision::Skip(reason) => {
                if reason == LostCommandSkipReason::AlreadyCompleted {
                    reconcile_stale_completed_status(service, &tab.id);
                    continue;
                }
                let saved_command = tab
                    .close_restore
                    .as_ref()
                    .and_then(|state| state.command.as_deref());
                let opt_in = tab
                    .close_restore
                    .as_ref()
                    .and_then(|state| state.lost_command_resume.as_ref());
                if let Some(resume) = opt_in.filter(|resume| {
                    resume.status == LostCommandResumeStatus::Running
                        || durable_resume.is_running_attempt(&resume.attempt_id)
                }) {
                    report_lost_command(
                        service,
                        owner.as_deref(),
                        &tab.id,
                        saved_command,
                        LostCommandReissueReport::Skipped {
                            attempt_id: &resume.attempt_id,
                            reason,
                        },
                    );
                }
            }
        }
    }
    pending
}

fn report_reissue_failed(
    service: &ServiceContext,
    owner: Option<&str>,
    tab_id: &str,
    command: &str,
    attempt_id: &str,
    reason: &str,
) {
    report_lost_command(
        service,
        owner,
        tab_id,
        Some(command),
        LostCommandReissueReport::Failed { attempt_id, reason },
    );
}

fn reissue_lost_command(
    service: &ServiceContext,
    item: PendingLostCommandReissue,
    persist_claim: &impl Fn(&ServiceContext) -> Result<(), String>,
    bootstrap_submit: &impl Fn(
        &ServiceContext,
        crate::service::pty_ownership::TabPtyClaim,
        &str,
        &str,
    ) -> Result<crate::service::ShellCommandSubmission, String>,
) {
    let pty_claim = match service.pty_ownership.acquire(&item.tab_id) {
        Ok(claim) => claim,
        Err(error) => {
            report_reissue_failed(
                service,
                item.owner.as_deref(),
                &item.tab_id,
                &item.command,
                &item.attempt_id,
                &error,
            );
            return;
        }
    };
    let cwd = service.mux.read().get_tab(&item.tab_id).and_then(|tab| tab.cwd.clone());
    let write_locked = service.tab_write_lock(&item.tab_id).is_some();
    let cwd_valid = service.validate_request_cwd(None, Some(&item.tab_id), cwd.as_deref()).is_ok();
    let live_timeout_armed = ARMED
        .lock()
        .get(&item.tab_id)
        .is_some_and(|entry| entry.deadline.model.duration_ms.is_some());
    let durable_resume = load_resume_evidence(service, &item.tab_id);
    let durable_timeout_bound = durable_resume.requires_timeout();
    let claimed = {
        let mut mux = service.mux.write();
        match mux.get_tab_mut(&item.tab_id) {
            None => Err("tab closed before restore".to_string()),
            Some(tab) if tab.cwd != cwd => Err("tab cwd changed during restore".to_string()),
            Some(tab) => {
                let requires_timeout = durable_timeout_bound
                    || tab
                        .close_restore
                        .as_ref()
                        .and_then(|state| state.lost_command_resume.as_ref())
                        .is_some_and(|resume| resume.timeout_bound);
                let input = restore_input_for_tab(
                    tab,
                    write_locked,
                    cwd_valid,
                    item.deadline_evidence.as_ref(),
                    durable_resume.as_state(),
                );
                match decide_lost_command_restore(&input) {
                    LostCommandRestoreDecision::Reissue { .. }
                        if requires_timeout && !live_timeout_armed =>
                    {
                        Ok(Err(LostCommandSkipReason::DeadlineMissing))
                    }
                    LostCommandRestoreDecision::Reissue { command, attempt_id }
                        if attempt_id == item.attempt_id =>
                    {
                        if let Some(restore) = tab.close_restore.as_mut() {
                            if let Some(resume) = restore.lost_command_resume.as_mut() {
                                resume.status = LostCommandResumeStatus::Reissued;
                            }
                            restore.stopped = false;
                        }
                        tab.restored_from_snapshot = false;
                        Ok(Ok((command, attempt_id, requires_timeout)))
                    }
                    LostCommandRestoreDecision::Reissue { .. } => {
                        Err("opt-in attempt identity changed during restore".to_string())
                    }
                    LostCommandRestoreDecision::Skip(reason) => Ok(Err(reason)),
                }
            }
        }
    };
    let (command, attempt_id, requires_timeout) = match claimed {
        Ok(Ok(claimed)) => claimed,
        Ok(Err(reason)) => {
            drop(pty_claim);
            report_lost_command(
                service,
                item.owner.as_deref(),
                &item.tab_id,
                Some(&item.command),
                LostCommandReissueReport::Skipped { attempt_id: &item.attempt_id, reason },
            );
            return;
        }
        Err(reason) => {
            drop(pty_claim);
            report_reissue_failed(
                service,
                item.owner.as_deref(),
                &item.tab_id,
                &item.command,
                &item.attempt_id,
                &reason,
            );
            return;
        }
    };

    // Persist the consumed one-shot claim in both durable evidence and desk snapshot before writing.
    if let Err(error) = persist_resume_status(
        service,
        &item.tab_id,
        &attempt_id,
        LostCommandResumeStatus::Reissued,
        requires_timeout,
    )
    .and_then(|()| persist_claim(service))
    {
        drop(pty_claim);
        service.emit_state_changed(crate::service::MuxEmitCause::TabLifecycle);
        report_reissue_failed(
            service,
            item.owner.as_deref(),
            &item.tab_id,
            &command,
            &attempt_id,
            &error,
        );
        return;
    }

    match bootstrap_submit(service, pty_claim, &item.tab_id, &command) {
        Ok(submission) if submission.submitted() => {
            service.emit_state_changed(crate::service::MuxEmitCause::TabLifecycle);
            report_lost_command(
                service,
                item.owner.as_deref(),
                &item.tab_id,
                Some(&command),
                LostCommandReissueReport::Reissued {
                    attempt_id: &attempt_id,
                    pty_id: &submission.pty_id,
                },
            );
        }
        Ok(submission) => {
            service.emit_state_changed(crate::service::MuxEmitCause::TabLifecycle);
            report_lost_command(
                service,
                item.owner.as_deref(),
                &item.tab_id,
                Some(&command),
                LostCommandReissueReport::SubmitUnconfirmed {
                    attempt_id: &attempt_id,
                    pty_id: &submission.pty_id,
                    detail: submission.detail.as_deref(),
                },
            );
        }
        Err(error) => {
            if let Some(tab) = service.mux.write().get_tab_mut(&item.tab_id) {
                tab.utility_command_pending = false;
            }
            service.emit_state_changed(crate::service::MuxEmitCause::TabLifecycle);
            report_reissue_failed(
                service,
                item.owner.as_deref(),
                &item.tab_id,
                &command,
                &attempt_id,
                &error,
            );
        }
    }
}

pub fn restore(service: &ServiceContext) {
    let pending = collect_restore_work(service);
    if pending.is_empty() {
        return;
    }
    let service = service.clone();
    if let Err(error) = std::thread::Builder::new()
        .name("utility-command-restore".into())
        .spawn(move || {
            for item in pending {
                reissue_lost_command(
                    &service,
                    item,
                    &persist_claimed_restore,
                    &bootstrap_and_submit_lost_command,
                );
            }
        })
    {
        log::error!("[utility-restore] failed to spawn restore worker: {error}");
    }
}

#[cfg(test)]
fn restore_with(
    service: &ServiceContext,
    persist_claim: &impl Fn(&ServiceContext) -> Result<(), String>,
    bootstrap_submit: &impl Fn(
        &ServiceContext,
        crate::service::pty_ownership::TabPtyClaim,
        &str,
        &str,
    ) -> Result<crate::service::ShellCommandSubmission, String>,
) {
    let pending = collect_restore_work(service);
    for item in pending {
        reissue_lost_command(service, item, persist_claim, bootstrap_submit);
    }
}

#[cfg(test)]
mod tests;
