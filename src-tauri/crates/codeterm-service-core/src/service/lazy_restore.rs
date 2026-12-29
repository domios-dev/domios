use crate::multiplexer::types::{Tab, TabBacking};
use crate::service::MuxEmitCause;
use crate::service::ServiceContext;
use codeterm_pty::multiplexer::restore_policy::{restore_on_boot, RestoreDecision};
use codeterm_types::pty::BootStage;
use std::collections::HashSet;
use std::sync::LazyLock;

static WAKING: LazyLock<parking_lot::Mutex<HashSet<String>>> = LazyLock::new(Default::default);
static WAKE_CHANGED: parking_lot::Condvar = parking_lot::Condvar::new();
const WAKE_JOIN_BOUND: std::time::Duration = std::time::Duration::from_secs(120);

#[derive(Debug, PartialEq, Eq)]
enum WakeClaim {
    Own,
    Join,
    AlreadyAwake,
}

/// A request that meets an in-flight wake may only return once the tab stopped sleeping.
fn wake_claim(in_flight: bool, frozen: bool) -> WakeClaim {
    match (in_flight, frozen) {
        (false, _) => WakeClaim::Own,
        (true, true) => WakeClaim::Join,
        (true, false) => WakeClaim::AlreadyAwake,
    }
}

fn claim_wake(svc: &ServiceContext, id: &str) -> Result<Option<WakeRequest>, String> {
    let deadline = std::time::Instant::now() + WAKE_JOIN_BOUND;
    let mut waking = WAKING.lock();
    loop {
        let frozen = svc.mux.read().get_tab(id).is_some_and(|tab| tab.frozen);
        match wake_claim(waking.contains(id), frozen) {
            WakeClaim::Own => {
                waking.insert(id.to_owned());
                return Ok(Some(WakeRequest(id.to_owned())));
            }
            WakeClaim::AlreadyAwake => return Ok(None),
            WakeClaim::Join => {
                if WAKE_CHANGED.wait_until(&mut waking, deadline).timed_out() {
                    return Err(format!("Tab {id} did not finish waking in time"));
                }
            }
        }
    }
}

fn announce_wake_progress() {
    let _waking = WAKING.lock();
    WAKE_CHANGED.notify_all();
}

mod policy;
#[cfg(test)]
mod read_failure_tests;
mod user_send;

pub fn automatic_restore_refusal(tab: &Tab) -> Option<&'static str> {
    if tab.restored_from_snapshot
        && crate::service::role_policy::resolve(tab.role_profile.as_deref()).is_some()
    {
        return Some("restored_ephemeral_role_tab: round ended on restart");
    }
    let agent_launch = tab.role.is_some()
        || tab.agent_type.is_some()
        || tab.restorable_launch.failed_provider.is_some();
    if !agent_launch
        || !tab.restored_from_snapshot
        || tab.boot_stage != Some(BootStage::SpawnFailed)
        || matches!(tab.backing, TabBacking::ChatBackend { .. })
    {
        return None;
    }
    let passive = matches!(tab.backing, TabBacking::Pty)
        && tab.agent_runtime_state.is_none()
        && tab.agent_state.is_none()
        && tab.reported_session_binding_nonce.is_none()
        && tab.pty_id.is_none()
        && !tab.agent_booting;
    Some(if passive {
        "restored_failed_launch_preserved: explicit lifecycle recovery is required"
    } else {
        "restored_failed_launch_refused: contradictory launch evidence"
    })
}

#[cfg(any(test, feature = "test-support"))]
pub mod test_boundary;

struct WakeRequest(String);

#[derive(Clone, Copy, PartialEq, Eq)]
enum WakeIntent {
    Resume,
    Restart,
    Open,
}

impl Drop for WakeRequest {
    fn drop(&mut self) {
        WAKING.lock().remove(&self.0);
        WAKE_CHANGED.notify_all();
    }
}

/// Reloading a session the provider refused cannot succeed; only the owner's
/// Start new session or an explicit restart moves such a tab on.
fn provider_lost_session(tab: &Tab) -> bool {
    tab.agent_runtime_state.as_ref().is_some_and(|state| {
        state["state"] == "degraded" && state["failureCode"] == "session_load_refused"
    })
}

fn degraded_retryable_runtime(tab: &Tab) -> bool {
    !tab.frozen
        && !matches!(tab.backing, TabBacking::Surface(_))
        && !tab
            .close_restore
            .as_ref()
            .is_some_and(|closed| closed.stopped)
        && !provider_lost_session(tab)
        && tab.agent_runtime_state.as_ref().is_some_and(|state| {
            state["state"] == "degraded"
                && state["accessFailure"].as_str() != Some("neighbor_restore_grant_required")
                && matches!(
                    state["failureCode"].as_str(),
                    Some("process_unavailable" | "deadline" | "hook_failed" | "protocol_error")
                )
        })
}

pub(crate) fn wake_eligible(tab: &Tab, explicit: bool) -> bool {
    if matches!(tab.backing, TabBacking::Surface(_))
        || (tab.restored_from_snapshot
            && crate::service::role_policy::resolve(tab.role_profile.as_deref()).is_some())
        || tab
            .close_restore
            .as_ref()
            .is_some_and(|closed| closed.stopped)
    {
        return false;
    }

    tab.frozen
        || explicit
            && !tab.protected
            && !provider_lost_session(tab)
            && (tab.boot_stage == Some(BootStage::SpawnFailed)
                || tab.restored_from_snapshot
                    && matches!(tab.backing, TabBacking::ChatBackend { .. })
                || matches!(tab.backing, TabBacking::Pty) && tab.pty_id.is_none())
}

pub(crate) fn wake_on_open_eligible(tab: &Tab) -> bool {
    let repair = tab
        .boot_failure_reason
        .as_deref()
        .and_then(|reason| serde_json::from_str::<serde_json::Value>(reason).ok())
        .is_some_and(|reason| {
            reason["class"] == super::spawn_cwd::CwdRefusal::CLASS
                || reason["code"] == super::spawn_cwd::CwdRefusal::CODE
        });
    tab.boot_stage != Some(BootStage::SpawnFailed) && !repair && wake_eligible(tab, true)
}

fn wake_eligible_for_intent(tab: &Tab, allow_failed: bool, intent: WakeIntent) -> bool {
    if intent == WakeIntent::Open {
        wake_on_open_eligible(tab)
    } else {
        wake_eligible(tab, allow_failed)
    }
}

fn wake_needs_agent_restart(tab: &Tab) -> bool {
    !tab.frozen
        && tab.boot_stage == Some(BootStage::SpawnFailed)
        && !tab.restored_from_snapshot
        && tab.agent_type.is_some()
}

pub fn initialize(svc: &ServiceContext, active_window_hours: u64) {
    initialize_with_continuing(svc, active_window_hours, |tab| {
        svc.plan_store
            .continuing_restore_tab_projection(tab)
            .map_err(|error| error.to_string())
    });
}

pub(crate) fn clear_recovered_removed_chatbackend_for_tab(svc: &ServiceContext, tab_id: &str) {
    let plugin_id = {
        let mux = svc.mux.read();
        let Some(tab) = mux.get_tab(tab_id) else {
            return;
        };
        if tab.boot_stage != Some(BootStage::SpawnFailed) {
            return;
        }
        match &tab.backing {
            TabBacking::ChatBackend { plugin_id, .. }
                if super::tab_transport_chat::is_recoverable_chatbackend_error(
                    tab.boot_failure_reason.as_deref(),
                    plugin_id,
                ) =>
            {
                plugin_id.clone()
            }
            _ => return,
        }
    };
    if svc.chatbackend_registry.get(&plugin_id).is_none() {
        return;
    }
    let mut mux = svc.mux.write();
    if let Some(tab) = mux.get_tab_mut(tab_id) {
        if tab.boot_stage == Some(BootStage::SpawnFailed)
            && matches!(&tab.backing, TabBacking::ChatBackend { plugin_id: current, .. } if current == &plugin_id)
            && super::tab_transport_chat::is_recoverable_chatbackend_error(
                tab.boot_failure_reason.as_deref(),
                &plugin_id,
            )
        {
            tab.boot_stage = None;
            tab.boot_failure_reason = None;
        }
    }
}

fn clear_recovered_removed_chatbackend_failures(svc: &ServiceContext) {
    let candidates: Vec<(String, String)> = {
        let mux = svc.mux.read();
        mux.snapshot()
            .tabs
            .values()
            .filter_map(|tab| {
                if !tab.restored_from_snapshot || tab.boot_stage != Some(BootStage::SpawnFailed) {
                    return None;
                }
                match &tab.backing {
                    TabBacking::ChatBackend { plugin_id, .. }
                        if super::tab_transport_chat::is_recoverable_chatbackend_error(
                            tab.boot_failure_reason.as_deref(),
                            plugin_id,
                        ) =>
                    {
                        Some((tab.id.clone(), plugin_id.clone()))
                    }
                    _ => None,
                }
            })
            .collect()
    };
    for (tab_id, plugin_id) in candidates {
        if svc.chatbackend_registry.get(&plugin_id).is_some() {
            clear_recovered_removed_chatbackend_for_tab(svc, &tab_id);
        }
    }
}

fn mark_asleep(tab: &mut Tab) {
    tab.frozen = true;
    tab.agent_booting = false;
    if tab.boot_stage != Some(BootStage::SpawnFailed) {
        tab.boot_stage = None;
    }
}

fn initialize_with_continuing(
    svc: &ServiceContext,
    active_window_hours: u64,
    read: impl Fn(&str) -> Result<bool, String>,
) {
    clear_recovered_removed_chatbackend_failures(svc);
    let snapshot = svc.mux.read().snapshot();
    let continuing = snapshot
        .tabs
        .values()
        .map(|tab| {
            let read = if automatic_restore_refusal(tab).is_some()
                || tab.agent_type.is_none() && tab.role.is_none() && tab.task_binding.is_none()
            {
                Ok(false)
            } else {
                read(&tab.id)
            };
            (tab.id.clone(), read)
        })
        .collect::<std::collections::HashMap<_, _>>();
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64;
    let window_ms = active_window_hours.saturating_mul(3_600_000);
    let mut mux = svc.mux.write();
    let general_workspace = super::general_agent::general_workspace_id(&mux);
    let snapshot = mux.snapshot();
    for workspace in &snapshot.workspaces {
        for id in &workspace.tabs {
            if let Some(tab) = mux.get_tab_mut(id) {
                if matches!(tab.backing, TabBacking::Surface(_)) {
                    // The surface runtime owns activation and reports its own failures.
                    tab.frozen = false;
                    tab.boot_stage = None;
                    tab.boot_failure_reason = None;
                    continue;
                }
                if automatic_restore_refusal(tab).is_some() {
                    mark_asleep(tab);
                    continue;
                }
                let is_continuing = match continuing.get(id) {
                    Some(Ok(continuing)) => *continuing,
                    Some(Err(_)) => {
                        tab.frozen = tab.restored_from_snapshot && !tab.protected;
                        if tab.frozen {
                            mark_asleep(tab);
                        }
                        continue;
                    }
                    None => false,
                };
                tab.frozen = tab.restored_from_snapshot
                    && !tab.protected
                    && policy::decision(
                        tab,
                        is_continuing,
                        restore_on_boot(
                            tab.agent_type.is_none()
                                && general_workspace.as_deref() == Some(workspace.id.as_str()),
                            tab.protected,
                            tab.last_active_at_ms,
                            now_ms,
                            window_ms,
                        ),
                    ) == RestoreDecision::Freeze;
                if tab.frozen {
                    mark_asleep(tab);
                }
            }
        }
    }
    drop(mux);
    for (tab, error) in continuing {
        if let Err(error) = error {
            svc.warn_plan_environment_read(&tab,format!("Automatic restore for this tab was deferred because plan state could not be read: {error}"));
        }
    }
}

impl ServiceContext {
    fn clear_runtime_person_stop(&self, tab_id: &str) {
        let resolved = self
            .mux
            .read()
            .resolve_tab_id(tab_id)
            .unwrap_or_else(|| tab_id.to_owned());
        super::agent_runtime::engine::clear_person_stop(&resolved);
    }

    pub fn record_wake_failure(&self, tab_id: &str, reason: &str) {
        record_wake_failure(self, tab_id, reason);
    }

    pub fn thaw_tab_for_restart(&self, tab_id: &str) -> Result<(), String> {
        self.clear_runtime_person_stop(tab_id);
        wake_with_intent(self, tab_id, false, WakeIntent::Restart, |_, _| Ok(()))
    }

    pub fn wake_frozen_tab(&self, tab_id: &str) -> Result<(), String> {
        self.wake_tab(tab_id, false, WakeIntent::Resume)
    }

    pub fn wake_tab_on_request(&self, tab_id: &str) -> Result<(), String> {
        let resolved = self
            .mux
            .read()
            .resolve_tab_id(tab_id)
            .unwrap_or_else(|| tab_id.to_owned());
        let runtime_requested = super::agent_runtime::requested_for_tab(self, &resolved);
        let stopped_runtime =
            runtime_requested && super::agent_runtime::engine::person_stopped(&resolved);
        let degraded_runtime = runtime_requested
            && self
                .mux
                .read()
                .get_tab(&resolved)
                .is_some_and(degraded_retryable_runtime);
        self.clear_runtime_person_stop(&resolved);
        if (stopped_runtime || degraded_runtime)
            && !self
                .mux
                .read()
                .get_tab(&resolved)
                .is_some_and(|tab| wake_eligible(tab, true))
        {
            return match crate::async_runtime::block_on(super::agent_runtime::engine::ensure(
                self, &resolved,
            )) {
                Ok(_) => Ok(()),
                Err(error) if super::agent_runtime::engine::is_person_stop(&error) => Ok(()),
                Err(error) => Err(super::agent_runtime::lost_session::wake_failure(
                    self, &resolved, &error,
                )),
            };
        }
        self.wake_tab(tab_id, true, WakeIntent::Resume)
    }

    pub(super) fn wake_tab_on_open(&self, tab_id: &str) -> Result<(), String> {
        let resolved = self
            .mux
            .read()
            .resolve_tab_id(tab_id)
            .unwrap_or_else(|| tab_id.to_owned());
        if super::agent_runtime::engine::person_stopped(&resolved) {
            return Ok(());
        }
        self.wake_tab(tab_id, false, WakeIntent::Open)
    }

    /// Wakes a sleeping tab someone is opening or addressing; a preserved failed
    /// launch stays asleep and reports its own reason.
    pub(super) fn wake_addressed_tab(&self, tab_id: &str) -> Result<(), String> {
        let sleeping = |svc: &Self| {
            let mux = svc.mux.read();
            mux.get_tab(tab_id)
                .filter(|tab| tab.frozen)
                .map(|tab| tab.boot_failure_reason.clone())
        };
        if sleeping(self).is_none() {
            return Ok(());
        }
        self.wake_tab_on_open(tab_id)?;
        match sleeping(self) {
            Some(reason) => Err(reason.unwrap_or_else(|| {
                "This session could not be restored; restart the agent to recover it".into()
            })),
            None => Ok(()),
        }
    }

    fn wake_tab(&self, tab_id: &str, allow_failed: bool, intent: WakeIntent) -> Result<(), String> {
        wake_with_intent(
            self,
            tab_id,
            allow_failed,
            intent,
            |id, retry_started_agent| {
                #[cfg(any(test, feature = "test-support"))]
                if let Some(result) = test_boundary::materialize(id) {
                    return result;
                }
                if retry_started_agent {
                    return self
                        .lifecycle_port()
                        .agent_restart(id, false, super::agent_lifecycle::DEFAULT_GRACE_SECS)
                        .map(|_| ())
                        .map_err(|error| error.to_string());
                }
                if self.tab_chat_backing(id).is_some() {
                    if super::agent_runtime::requested_for_tab(self, id) {
                        let ensured = if matches!(intent, WakeIntent::Open) {
                            crate::async_runtime::block_on(
                                super::agent_runtime::engine::ensure_if_not_stopped(self, id),
                            )
                        } else {
                            crate::async_runtime::block_on(super::agent_runtime::engine::ensure(
                                self, id,
                            ))
                        };
                        return match ensured {
                            Ok(_) => Ok(()),
                            Err(error) if super::agent_runtime::engine::is_person_stop(&error) => {
                                if let Some(tab) = self.mux.write().get_tab_mut(id) {
                                    if tab
                                        .agent_runtime_state
                                        .as_ref()
                                        .is_none_or(|state| state["state"] == "unloaded")
                                    {
                                        tab.agent_booting = false;
                                        if tab.boot_stage.is_some_and(|stage| {
                                            !matches!(
                                                stage,
                                                BootStage::AgentReady | BootStage::PtyReattached
                                            )
                                        }) {
                                            tab.set_boot_stage(None, None);
                                        }
                                    }
                                }
                                Ok(())
                            }
                            Err(error) => Err(super::agent_runtime::lost_session::wake_failure(
                                self, id, &error,
                            )),
                        };
                    }
                    self.chatbackend_reopen_if_restored(id).map(|_| ())
                } else {
                    let cwd = self.mux.read().get_tab(id).and_then(|tab| tab.cwd.clone());
                    self.validate_request_cwd(None, Some(id), cwd.as_deref())
                        .map_err(|error| error.data().to_string())?;
                    self.ensure_tab_pty_for_send(id)
                }
            },
        )
    }
}

pub(super) fn wake_with(
    svc: &ServiceContext,
    tab_id: &str,
    allow_failed: bool,
    materialize: impl FnOnce(&str, bool) -> Result<(), String>,
) -> Result<(), String> {
    wake_with_intent(svc, tab_id, allow_failed, WakeIntent::Resume, materialize)
}

fn wake_automatic_refusal(
    tab: &Tab,
    allow_failed: bool,
    intent: WakeIntent,
) -> Option<Result<(), String>> {
    if intent == WakeIntent::Restart
        || allow_failed
        || !wake_eligible_for_intent(tab, allow_failed, intent)
    {
        return None;
    }
    let reason = automatic_restore_refusal(tab)?;
    Some(if intent == WakeIntent::Open {
        Ok(())
    } else {
        Err(reason.into())
    })
}

fn record_wake_failure(svc: &ServiceContext, tab_id: &str, reason: &str) {
    if let Some(tab) = svc.mux.write().get_tab_mut(tab_id) {
        tab.agent_booting = false;
        super::boot_stage::apply_boot_stage(tab, BootStage::SpawnFailed, Some(reason));
    }
    svc.wake_agent_deliveries_on_state_change(tab_id);
    svc.emit_state_changed(MuxEmitCause::TabLifecycle);
}

fn wake_with_intent(
    svc: &ServiceContext,
    tab_id: &str,
    allow_failed: bool,
    intent: WakeIntent,
    materialize: impl FnOnce(&str, bool) -> Result<(), String>,
) -> Result<(), String> {
    let retirement = {
        let mut mux = svc.mux.write();
        let resolved = mux
            .resolve_tab_id(tab_id)
            .ok_or_else(|| format!("Tab {tab_id} not found"))?;
        if let Some(outcome) = mux
            .get_tab(&resolved)
            .and_then(|tab| wake_automatic_refusal(tab, allow_failed, intent))
        {
            return outcome;
        }
        let retirement = super::agent_lifecycle::sleep_transition::request_wake(
            svc.ext::<super::agent_lifecycle::RestartTracker>(),
            &resolved,
        );
        if retirement.is_none()
            && intent == WakeIntent::Open
            && !mux
                .get_tab(&resolved)
                .is_some_and(|tab| wake_eligible_for_intent(tab, allow_failed, intent))
        {
            return Ok(());
        }
        if let Some(tab) = mux.get_tab_mut(&resolved) {
            tab.record_activity();
        }
        retirement
    };
    super::agent_lifecycle::sleep_transition::wait_for_retirement(
        retirement,
        super::agent_lifecycle::sleep_transition::wake_deadline(),
    )?;
    let id = {
        let mux = svc.mux.read();
        let id = mux
            .resolve_tab_id(tab_id)
            .ok_or_else(|| format!("Tab {tab_id} not found"))?;
        let Some(tab) = mux.get_tab(&id) else {
            return Ok(());
        };
        if let Some(outcome) = wake_automatic_refusal(tab, allow_failed, intent) {
            return outcome;
        }
        if !wake_eligible_for_intent(tab, allow_failed, intent) {
            return Ok(());
        }
        id
    };
    let Some(_request) = claim_wake(svc, &id)? else {
        return Ok(());
    };
    let bypass = svc
        .mux
        .read()
        .get_tab(&id)
        .is_some_and(|tab| tab.restorable_launch.permission_bypass_requested);
    match svc.neighbors().admit_neighbor_restore_wake(&id, bypass) {
        Ok(crate::ports::neighbors::NeighborWakeAdmission::Ready) => {}
        Ok(crate::ports::neighbors::NeighborWakeAdmission::WaitingForNeighbors(reason)) => {
            return Err(reason);
        }
        Err(reason) => {
            record_wake_failure(svc, &id, &reason);
            return Err(reason);
        }
    }
    {
        let cwd = {
            let mux = svc.mux.read();
            mux.get_tab(&id)
                .filter(|tab| {
                    tab.pty_id.is_none()
                        || intent == WakeIntent::Restart
                        || wake_needs_agent_restart(tab)
                })
                .map(|tab| tab.cwd.clone())
        };
        if let Some(cwd) = cwd {
            if let Err(error) = svc.validate_request_cwd(None, Some(&id), cwd.as_deref()) {
                let reason = error.data().to_string();
                record_wake_failure(svc, &id, &reason);
                return Err(reason);
            }
        }
    }
    let (retry_started_agent, retained_pty_progress) = {
        let mut mux = svc.mux.write();
        let tab = mux.get_tab_mut(&id).ok_or("Sleeping tab closed")?;
        if let Some(outcome) = wake_automatic_refusal(tab, allow_failed, intent) {
            return outcome;
        }
        if !wake_eligible_for_intent(tab, allow_failed, intent) {
            return Ok(());
        }
        let retry_started_agent = wake_needs_agent_restart(tab);
        tab.frozen = false;
        tab.record_activity();
        let chat_backend = matches!(
            tab.backing,
            crate::multiplexer::types::TabBacking::ChatBackend { .. }
        );
        let retained_pty_progress = intent != WakeIntent::Restart
            && !retry_started_agent
            && !chat_backend
            && tab.pty_id.is_some()
            && tab.boot_stage != Some(BootStage::SpawnFailed);
        if !retained_pty_progress {
            let stage = if chat_backend {
                BootStage::AgentLaunching
            } else {
                BootStage::PtyStarting
            };
            super::boot_stage::apply_boot_stage(tab, stage, None);
        }
        (retry_started_agent, retained_pty_progress)
    };
    announce_wake_progress();
    svc.emit_state_changed(MuxEmitCause::TabLifecycle);
    let result = materialize(&id, retry_started_agent);
    if let Err(reason) = &result {
        if let Some(tab) = svc.mux.write().get_tab_mut(&id) {
            tab.agent_booting = false;
            super::boot_stage::apply_boot_stage(tab, BootStage::SpawnFailed, Some(reason));
        }
    }
    if result.is_err() || retained_pty_progress {
        svc.wake_agent_deliveries_on_state_change(&id);
    }
    if result.is_ok() && retained_pty_progress {
        svc.wake_user_owner_on_state_change(&id);
    }
    svc.emit_state_changed(MuxEmitCause::TabLifecycle);
    result
}

#[cfg(test)]
pub mod tests;

#[cfg(test)]
mod wake_readiness_tests;
