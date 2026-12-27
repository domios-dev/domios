use super::{
    engine::{self, Session},
    model::{RuntimeFailure, RuntimePhase},
    restart,
};
use crate::service::{MuxEmitCause, ServiceContext};
use codeterm_plugin::agent_runtime::AgentRuntimeCapability;
use std::sync::{atomic::Ordering, Arc};

struct UpdateTarget {
    version: String,
    expected_binary_version: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Decision {
    Wait,
    Restart,
    Observe,
    Stop,
}

fn decide(current: bool, busy: bool, failed: bool, restarted: bool, recovered: bool) -> Decision {
    if !current {
        return Decision::Stop;
    }
    if busy {
        return Decision::Wait;
    }
    if !restarted || (failed && !recovered) {
        return Decision::Restart;
    }
    if failed {
        Decision::Stop
    } else {
        Decision::Observe
    }
}

fn version_mismatch(actual: Option<&str>, expected: Option<&str>) -> bool {
    expected.is_some_and(|expected| actual.is_some_and(|actual| actual != expected))
}

/// Only a runtime whose process is the provider's own CLI binary reports that CLI's version.
fn runtime_reports_cli_version(capability: &AgentRuntimeCapability, cli_binaries: &[&str]) -> bool {
    capability.sdk_runtime.is_none()
        && capability.launch_profiles.is_none()
        && cli_binaries
            .iter()
            .any(|candidate| candidate.eq_ignore_ascii_case(capability.command.binary.as_str()))
}

fn expected_runtime_version(svc: &ServiceContext, provider: &str, version: &str) -> Option<String> {
    let verifies = svc
        .agent_registry
        .with_provider(provider, |provider| {
            let Some(capability) = provider.agent_runtime() else {
                return false;
            };
            let primary = provider
                .cli_binary()
                .unwrap_or_else(|| provider.binary_name());
            let candidates = provider.cli_binary_candidates(primary);
            runtime_reports_cli_version(&capability, &candidates)
        })
        .unwrap_or(false);
    verifies.then(|| version.to_string())
}

pub(super) fn mask_recoverable_failure(
    snapshot: &mut super::model::RuntimeSnapshot,
    recovering: bool,
) {
    if recovering && matches!(snapshot.state.as_str(), "degraded" | "unloaded") {
        snapshot.state = "loading".into();
        snapshot.reason = None;
    }
}

pub(super) fn busy(session: &Session) -> bool {
    let context = session.context.lock();
    context.active_turn_id.is_some() || !context.active_turns.is_empty()
}

fn degrade_update_failure(session: &Session, reason: &RuntimeFailure) {
    session.recovery.clear_failure();
    let mut state = session.state.lock();
    let epoch = state.epoch;
    state.degrade(epoch, reason);
}

pub(crate) fn schedule(svc: &ServiceContext, tab: &str, version: &str) {
    let Some(session) = engine::for_tab(tab) else {
        return;
    };
    let target = UpdateTarget {
        version: version.to_string(),
        expected_binary_version: expected_runtime_version(svc, &session.provider, version),
    };
    let generation = session.update_generation.fetch_add(1, Ordering::AcqRel) + 1;
    session
        .update_recovery_available
        .store(true, Ordering::Release);
    let changes = session.control_changes.subscribe();
    let owner = svc.clone();
    let tab = tab.to_string();
    crate::async_runtime::spawn(async move {
        monitor(owner, tab, target, session, generation, changes).await;
    });
}

async fn monitor(
    svc: ServiceContext,
    tab: String,
    target: UpdateTarget,
    session: Arc<Session>,
    generation: u64,
    mut changes: tokio::sync::watch::Receiver<()>,
) {
    let thread = session.context.lock().thread_id.clone();
    let mut restarted = false;
    let mut recovered = false;
    let mut failure = None;
    loop {
        changes.borrow_and_update();
        let current = session.update_generation.load(Ordering::Acquire) == generation
            && !engine::person_stopped(&tab)
            && engine::for_tab(&tab).is_some_and(|current| Arc::ptr_eq(&current, &session))
            && engine::validate_binding(&svc, &session).is_ok()
            && session.context.lock().thread_id == thread;
        let mismatch = version_mismatch(
            session.state.lock().binary_version.as_deref(),
            target.expected_binary_version.as_deref(),
        );
        let failed = failure.is_some()
            || (restarted && mismatch)
            || matches!(
                session.state.lock().phase,
                RuntimePhase::Degraded { .. } | RuntimePhase::Unloaded { .. }
            );
        match decide(current, busy(&session), failed, restarted, recovered) {
            Decision::Stop => {
                let cleared = session.update_generation.load(Ordering::Acquire) == generation;
                if cleared {
                    session
                        .update_recovery_available
                        .store(false, Ordering::Release);
                }
                if current && failed {
                    let reason = failure.unwrap_or_else(|| RuntimeFailure::SpawnFailed {
                        reason: format!(
                            "Runtime failed after provider update to {}; automatic recovery exhausted (reported version: {})",
                            target.version,
                            session
                                .state
                                .lock()
                                .binary_version
                                .as_deref()
                                .unwrap_or("unknown")
                        ),
                    });
                    degrade_update_failure(&session, &reason);
                    engine::publish_degraded(&svc, &tab, &session);
                } else if cleared && engine::person_stopped(&tab) {
                    engine::publish(&svc, &tab, &session);
                }
                return;
            }
            Decision::Restart => {
                let nonce = session.context.lock().binding_nonce.clone();
                match restart::restart_idle(&svc, &tab, &session.provider, &nonce).await {
                    Ok(None) => {}
                    Err(ref reason) if engine::is_person_stop(reason) => {
                        if session.update_generation.load(Ordering::Acquire) == generation {
                            session
                                .update_recovery_available
                                .store(false, Ordering::Release);
                            engine::publish(&svc, &tab, &session);
                            svc.emit_state_changed(MuxEmitCause::TabLifecycle);
                        }
                        return;
                    }
                    result => {
                        recovered |= restarted;
                        restarted = true;
                        failure = result.err();
                        if recovered
                            && failure.is_none()
                            && !version_mismatch(
                                session.state.lock().binary_version.as_deref(),
                                target.expected_binary_version.as_deref(),
                            )
                        {
                            session
                                .update_recovery_available
                                .store(false, Ordering::Release);
                            engine::publish(&svc, &tab, &session);
                        }
                        if failure.is_none() {
                            let owner = svc.clone();
                            let target_tab = tab.clone();
                            let thread = thread.clone();
                            match tokio::task::spawn_blocking(move || {
                                owner.restore_caller_binding(&target_tab, thread.as_deref())
                            }).await {
                                Ok(Ok(_)) => {}
                                result => log::warn!("[provider-runtime-update] tab={tab} caller restoration failed: {result:?}"),
                            }
                            svc.schedule_session_persist_debounced();
                        }
                        log::debug!("[provider-runtime-update] tab={tab} target={} recovery={recovered} failed={}", target.version, failure.is_some());
                        continue;
                    }
                }
            }
            Decision::Wait | Decision::Observe => {}
        }
        if changes.changed().await.is_err() {
            return;
        }
    }
}

#[cfg(test)]
mod tests;
