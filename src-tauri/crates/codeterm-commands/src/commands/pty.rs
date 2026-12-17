mod timing;

use codeterm_service_core::service::MuxEmitCause;
use codeterm_service_core::service::{boot_stage::BootStage, ServiceState};
use codeterm_service_core::service::{
    restored_fresh_launch_input, restored_resume_session_id, RestoredFreshLaunchInput,
};
use codeterm_service_core::{PtyState, ScreenStateHandle};

/// Shared by the Tauri command and the web mirror's POST /api/pty/spawn.
pub async fn spawn_pty_core(
    svc: &ServiceState,
    command: Option<String>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    predicted_id: Option<String>,
    tab_id: Option<String>,
) -> Result<String, String> {
    let mut timing = timing::Route::new();
    let owner = svc.clone();
    let requested_tab = tab_id.clone();
    timing::blocking("capability", move || {
        let svc = &owner;
        let tab_id = requested_tab;
        if let Some(id) = tab_id.as_deref() {
            if let Some(refusal) = svc.tab_write_lock(id) {
                return Err(refusal.to_string());
            }
            if codeterm_service_core::service::agent_runtime::requested_for_tab(svc, id) {
                codeterm_service_core::service::agent_runtime::restore_tab(svc, id)?;
                return Err("This agent uses Chat; terminal launch is unavailable".to_string());
            }
        }
        Ok::<_, String>(())
    })
    .await
    .map_err(|error| format!("spawn preflight task failed: {error}"))??;
    let ownership_started = std::time::Instant::now();
    let mut pty_claim = match tab_id.clone() {
        Some(id) => Some(svc.pty_ownership.acquire_async(id).await?),
        None => None,
    };
    let owner = svc.clone();
    let requested_tab = tab_id.clone();
    log::debug!(
        "[pty.ownership] elapsed_us={}",
        ownership_started.elapsed().as_micros()
    );
    let preflight = timing::blocking("live_preflight", move || {
        let Some(pid) = requested_tab.as_deref() else {
            return Ok((false, None));
        };
        if owner.mux.read().get_tab(pid).is_some_and(|tab| {
            tab.close_restore
                .as_ref()
                .is_some_and(|state| state.stopped)
        }) {
            return Err("Restored shell is stopped; use Rerun command or Start shell".to_string());
        }
        let (protected, existing) = {
            let mux = owner.mux.read();
            let tab = mux.get_tab(pid);
            (
                tab.is_some_and(|tab| tab.protected),
                tab.and_then(|tab| tab.pty_id.clone()),
            )
        };
        let live = existing
            .filter(|existing| owner.pty.lock().get_session(existing).is_some())
            .map(|existing| {
                let restored = owner
                    .mux
                    .read()
                    .get_tab(pid)
                    .is_some_and(|tab| tab.restored_from_snapshot && !tab.protected);
                (existing, restored)
            });
        Ok((protected, live))
    })
    .await
    .map_err(|error| format!("spawn preflight task failed: {error}"))??;
    if let Some(ref pid) = tab_id {
        if let Some((existing, restored)) = preflight.1 {
            timing.branch = "reuse";
            let link_service = svc.clone();
            let link_tab = pid.clone();
            let restore_service = svc.clone();
            return reuse_live_pty_with_claim(
                pty_claim.take().expect("Tab claim"),
                existing,
                restored,
                move |claim, existing| {
                    link_service.link_pty_with_claim(claim, &link_tab, existing, false)
                },
                move |claim| restore_service.materialize_restored_agent_with_claim(claim),
            )
            .await;
        }
        if preflight.0 {
            timing.branch = "protected_relink";
            drop(pty_claim.take());
            let owner = svc.clone();
            let target = pid.clone();
            return codeterm_service_core::service::await_relink_async(move || {
                let owner = owner.clone();
                let target = target.clone();
                async move {
                    timing::blocking("protected_relink", move || {
                        let existing = {
                            let mux = owner.mux.read();
                            let Some(tab) = mux.get_tab(&target) else {
                                return Some(Err(format!("Tab {target} closed before PTY link")));
                            };
                            tab.pty_id.clone()
                        }?;
                        owner
                            .pty
                            .lock()
                            .get_session(&existing)
                            .is_some()
                            .then_some(Ok(existing))
                    })
                    .await
                    .unwrap_or_else(|error| Some(Err(format!("PTY relink task failed: {error}"))))
                }
            })
            .await;
        }
    }
    // One stamper for every launch path: a restored tab must not come back
    // identity-poorer than the same record launched by the daemon.
    timing.branch = "create";
    let env_svc = svc.clone();
    let env_tab_id = tab_id.clone();
    let env_vars = timing::blocking("environment", move || {
        env_svc.frontend_pty_env(env_tab_id.as_deref())
    })
    .await
    .map_err(|error| format!("spawn_pty env join error: {error}"))??;

    let owner = svc.clone();
    let requested_tab = tab_id.clone();
    let (profile, spawn_gate, priority) = timing::blocking("profile", move || {
        let (profile, agent_started) = requested_tab.as_deref().map_or((None, false), |id| {
            let mux = owner.mux.read();
            mux.get_tab(id).map_or((None, false), |tab| {
                let profile = tab
                    .agent_type
                    .is_none()
                    .then(|| tab.shell_profile.clone())
                    .flatten();
                let agent_started = tab.agent_type.is_some() || tab.spawned_by_tab_id.is_some();
                (profile, agent_started)
            })
        });
        let priority = if agent_started {
            codeterm_service_core::pty::manager::PtyPriorityPolicy::agent(
                owner.configuration().agent.lower_agent_child_priority,
            )
        } else {
            codeterm_service_core::pty::manager::PtyPriorityPolicy::user()
        };
        let gate = owner.pty.lock().spawn_gate();
        (profile, gate, priority)
    })
    .await
    .map_err(|error| format!("spawn profile task failed: {error}"))?;
    let t0 = std::time::Instant::now();
    let built = timing::blocking("build", move || {
        codeterm_service_core::pty::manager::build_session_with_profile_and_priority(
            spawn_gate,
            command,
            cwd,
            cols,
            rows,
            env_vars,
            profile.as_ref(),
            priority,
        )
    })
    .await
    .map_err(|e| format!("spawn_pty join error: {}", e))??;
    let build_ms = t0.elapsed().as_millis();

    let owner = svc.clone();
    let requested_tab = tab_id.clone();
    let (pty_id, mut pty_claim) = timing::blocking("registration_link", move || {
        let svc = &owner;
        let tab_id = requested_tab;
        let (mut pty_id, _session) = svc.pty.lock().register_session(predicted_id, built);
        codeterm_service_core::service::pty_resize_resize(
            &svc.pty,
            &svc.screen_state,
            &pty_id,
            None,
        )?;
        log::info!("PTY {} spawned (build={}ms)", pty_id, build_ms);

        let reader_pty_id = if let Some(ref pid) = tab_id {
            let selected =
                svc.link_pty_with_claim(pty_claim.as_ref().expect("Tab claim"), pid, pty_id, false);
            if !selected.linked {
                return Err(format!("Tab {} closed before PTY link", pid));
            }
            let reader_pty_id = selected.reader_pty_id().map(str::to_string);
            pty_id = selected.pty_id;
            reader_pty_id
        } else {
            Some(pty_id.clone())
        };
        if let Some(reader_pty_id) = reader_pty_id {
            if let Err(e) = codeterm_service_core::service::pty_lifecycle::start_backend_reader(
                &svc,
                &reader_pty_id,
                false,
            ) {
                log::warn!(
                    "[spawn_pty] failed to start backend reader for {}: {}",
                    &reader_pty_id[..reader_pty_id.len().min(8)],
                    e
                );
            }
        }
        Ok::<_, String>((pty_id, pty_claim))
    })
    .await
    .map_err(|error| format!("spawn registration task failed: {error}"))??;
    // Auto-resume tab session after shell is ready.
    if let Some(ref pid) = tab_id {
        let recovery_service = svc.clone();
        let recovery_tab = pid.clone();
        let recovery = timing::blocking("provider_recovery", move || {
            recovery_service.recover_missing_restored_provider(&recovery_tab)
        })
        .await
        .map_err(|error| format!("restore provider recovery failed: {error}"))?;
        if let Err(error) = recovery {
            if error.starts_with("restored_provider_unresolved:") {
                log::warn!("[restore] {error}");
                return Ok(pty_id);
            }
            return Err(error);
        }
        let owner = svc.clone();
        let target = pid.clone();
        let exact_restore = timing::blocking("restore_snapshot", move || {
            let exact_restore = owner.mux.read().get_tab(&target).is_some_and(|tab| {
                tab.restored_from_snapshot
                    && tab
                        .close_restore
                        .as_ref()
                        .is_some_and(|state| state.exact_session)
            });
            exact_restore
        })
        .await
        .map_err(|error| format!("restore snapshot task failed: {error}"))?;
        if exact_restore {
            let restore_service = svc.clone();
            let claim = pty_claim.take().expect("Tab claim");
            materialize_restored_pty_with_claim(claim, move |claim| {
                restore_service.materialize_restored_agent_with_claim(claim)
            })
            .await?;
            return Ok(pty_id);
        }
        let owner = svc.clone();
        let pid = pid.clone();
        return timing::blocking("restore_launch", move || {
            let svc = &owner;
            let mux_state = &svc.mux;
            let pid = &pid;
        let Some(restore) =
            codeterm_service_core::service::pty_io::claim_restored_pty_boot(mux_state, pid)?
        else {
            return Ok(pty_id);
        };
        codeterm_service_core::service::mark_tab_agent_launch_started(mux_state, pid);
        let stored_agent_type = restore.provider_id;
        let restored_session_id = restore.session_id;
        let resume_enabled = codeterm_service_core::config::provider_config_from(
            &svc.configuration(),
            &stored_agent_type,
        )
        .resume_sessions
        .unwrap_or(true);
        log::debug!(
            "[restore-resume-target] tab={} provider={} saved_session={:?} resume_enabled={} cwd={:?}",
            pid, stored_agent_type, restored_session_id, resume_enabled, restore.cwd
        );
        let session_id = restored_resume_session_id(resume_enabled, restored_session_id.as_deref())
            .map(str::to_owned);
        if !resume_enabled && restored_session_id.is_some() {
            svc.set_agent_session_id(pid, None);
        }
        let tab_cwd = restore.cwd;
        let tab_model = restore.model;
        let launch_parameters = restore.launch_parameters;
        let tab_role = restore.role;
        let tab_role_profile = restore.role_profile;
        let agent_type = stored_agent_type;
        let mut should_fresh_launch = true;
        let agent_type_for_fresh = agent_type.clone();
        svc.emit_boot_stage(pid, BootStage::PtySpawned, None);
        svc.set_and_lock_tab_agent_type_from(
            pid,
            agent_type.clone(),
            codeterm_service_core::session::lifecycle::AgentTypeWriteOrigin::Restore,
            None,
        );
        svc.emit_state_changed(MuxEmitCause::TabLifecycle);

        // Resume only restored snapshots; direct spawn uses backend start.
        if let Some(session_id) = session_id {
            let provider_id = agent_type;

            // Clear stale id if session is gone to avoid resume loop.
            let presence = svc
                .agent_registry
                .with_provider(&provider_id, |provider| {
                    provider.session_exists(tab_cwd.as_deref().unwrap_or_default(), &session_id)
                })
                .flatten();
            let session_valid =
                codeterm_service_core::service::restored_session_resumable(presence);
            log::debug!(
                "[restore-session-probe] tab={} provider={} session={} cwd={:?} presence={:?}",
                pid,
                provider_id,
                session_id,
                tab_cwd,
                presence
            );
            if !session_valid {
                log::info!(
                    "[resume] session {} for Tab {} is confirmed absent under {:?} — clearing, will try fresh launch",
                    session_id, pid, tab_cwd
                );
                svc.set_agent_session_id(pid, None);
                svc.emit_state_changed(MuxEmitCause::TabLifecycle);
            } else {
                // Build the resume command from the persisted launch inputs.
                let permission_bypass_authorization =
                    codeterm_service_core::service::restore_permission_bypass_authorization(&svc, &svc.agent_registry, pid, &provider_id, &launch_parameters, )?;
                let skip_perms = permission_bypass_authorization.is_some();
                // Reuse the restored-launch seam so identity, model, and effort arguments cannot diverge between launch paths.
                let input = restored_fresh_launch_input(
                    &svc.agent_registry,
                    codeterm_service_core::service::SpawnAgentParams {
                        agent: Some(provider_id.clone()),
                        cwd: tab_cwd.clone(),
                        resume_session_id: Some(session_id.clone()),
                        skip_permissions: Some(skip_perms),
                        permission_bypass_authorization,
                        model: launch_parameters.model.clone().or(tab_model.clone()),
                        role: tab_role.clone(),
                        role_profile: tab_role_profile.clone(),
                        ..Default::default()
                    },
                    launch_parameters.clone(),
                );
                let resume_cmd = match input.command(svc.as_ref(), pid) {
                    Ok(command) => command,
                    Err(reason) => {
                        refuse_restored_snapshot_launch(svc.as_ref(), pid, &reason);
                        return Ok(pty_id);
                    }
                };
                if let Some(cmd) = resume_cmd {
                    dispatch_restored_snapshot_launch(svc.as_ref(), pid, &provider_id, &input, cmd);
                    should_fresh_launch = false;
                } else {
                    log::warn!(
                        "[resume] provider {} has no resume command for Tab {}; starting fresh",
                        provider_id,
                        pid
                    );
                    svc.set_agent_session_id(pid, None);
                    svc.emit_state_changed(MuxEmitCause::TabLifecycle);
                }
            }
        }
        if should_fresh_launch {
            let provider_id = agent_type_for_fresh;
            let permission_bypass_authorization =
                codeterm_service_core::service::restore_permission_bypass_authorization(&svc, &svc.agent_registry, pid, &provider_id, &launch_parameters, )?;
            let skip_perms = permission_bypass_authorization.is_some();
            let input = restored_fresh_launch_input(
                &svc.agent_registry,
                codeterm_service_core::service::SpawnAgentParams {
                    agent: Some(provider_id.clone()),
                    cwd: tab_cwd.clone(),
                    skip_permissions: Some(skip_perms),
                    permission_bypass_authorization,
                    model: launch_parameters.model.clone().or(tab_model.clone()),
                    role: tab_role.clone(),
                    role_profile: tab_role_profile.clone(),
                    ..Default::default()
                },
                launch_parameters.clone(),
            );
            let launch_cmd = match input.command(svc.as_ref(), pid) {
                Ok(command) => command,
                Err(reason) => {
                    refuse_restored_snapshot_launch(svc.as_ref(), pid, &reason);
                    return Ok(pty_id);
                }
            };
            if let Some(cmd) = launch_cmd {
                dispatch_restored_snapshot_launch(svc.as_ref(), pid, &provider_id, &input, cmd);
            } else {
                log::error!(
                    "[restore-fresh] provider {} has no launch command for Tab {}",
                    provider_id,
                    pid
                );
                refuse_restored_snapshot_launch(
                    svc.as_ref(),
                    pid,
                    "provider did not produce a restored launch command",
                );
            }
        }

            Ok(pty_id)
        }).await.map_err(|error| format!("restore launch task failed: {error}"))?;
    }

    Ok(pty_id)
}

async fn reuse_live_pty_with_claim(
    claim: codeterm_service_core::service::TabPtyClaim,
    existing: String,
    restored: bool,
    link: impl FnOnce(
            &codeterm_service_core::service::TabPtyClaim,
            String,
        ) -> codeterm_service_core::service::PtySelection
        + Send
        + 'static,
    materialize: impl FnOnce(&codeterm_service_core::service::TabPtyClaim) -> Result<(), String>
        + Send
        + 'static,
) -> Result<String, String> {
    let tab_id = claim.tab_id().to_string();
    let (claim, selected) = timing::blocking("reuse_link", move || {
        let selected = link(&claim, existing);
        (claim, selected)
    })
    .await
    .map_err(|error| format!("PTY reuse task failed: {error}"))?;
    if !selected.linked {
        return Err(format!("Tab {tab_id} closed before PTY link"));
    }
    log::info!(
        "[spawn_pty] Tab {tab_id} already has live pty {} — reusing",
        selected.pty_id,
    );
    if restored {
        if let Err(error) = materialize_restored_pty_with_claim(claim, materialize).await {
            log::error!(
                "[spawn_pty] restored launch materialization failed for Tab {tab_id}: {error}"
            );
        }
    }
    Ok(selected.pty_id)
}

async fn materialize_restored_pty_with_claim(
    claim: codeterm_service_core::service::TabPtyClaim,
    materialize: impl FnOnce(&codeterm_service_core::service::TabPtyClaim) -> Result<(), String>
        + Send
        + 'static,
) -> Result<(), String> {
    timing::blocking("restore_materialize", move || materialize(&claim))
        .await
        .map_err(|error| format!("restore materialization task failed: {error}"))?
}

/// Keeps the saved session, so the tab can be started again in place.
fn refuse_restored_snapshot_launch(
    svc: &codeterm_service_core::service::ServiceContext,
    tab_id: &str,
    reason: &str,
) {
    log::warn!("[resume] Tab {tab_id} was not started: {reason}");
    if let Some(tab) = svc.mux.write().get_tab_mut(tab_id) {
        tab.agent_booting = false;
    }
    svc.emit_boot_stage(tab_id, BootStage::SpawnFailed, Some(reason));
    svc.emit_state_changed(MuxEmitCause::TabLifecycle);
}

fn dispatch_restored_snapshot_launch(
    svc: &codeterm_service_core::service::ServiceContext,
    tab_id: &str,
    provider_id: &str,
    input: &RestoredFreshLaunchInput,
    launch_cmd: String,
) {
    dispatch_restored_snapshot_launch_with(svc, tab_id, provider_id, input, |origin| {
        codeterm_service_core::service::launch_agent_in_background_with_env(
            svc.clone(),
            tab_id.to_string(),
            launch_cmd,
            provider_id.to_string(),
            origin,
            false,
            None,
            input.launch_task.clone(),
            None,
            Default::default(),
            None,
            None,
            input.params.resume_session_id.clone(),
        );
    });
}

fn dispatch_restored_snapshot_launch_with<R>(
    svc: &codeterm_service_core::service::ServiceContext,
    tab_id: &str,
    provider_id: &str,
    input: &RestoredFreshLaunchInput,
    dispatch: impl FnOnce(codeterm_service_core::service::AgentLaunchOrigin) -> R,
) -> R {
    codeterm_service_core::service::persist_restored_launch_identity(
        &svc.mux,
        tab_id,
        provider_id,
        &input.params,
        &input.launch_parameters,
    );
    dispatch(codeterm_service_core::service::AgentLaunchOrigin::RestoredSnapshot)
}

/// Shared by the Tauri command and the web mirror's POST /api/pty/{id}/write.
pub fn write_pty_string_core(
    svc: &ServiceState,
    pty_id: String,
    input: codeterm_service_core::service::messenger::HumanKeys,
) -> Result<(), String> {
    let data = input.into_bytes();
    svc.require_managed_terminal_input_allowed(&pty_id, &data)?;
    let session = {
        let manager = svc.pty.lock();
        manager
            .get_session(&pty_id)
            .ok_or_else(|| format!("PTY not found: {}", pty_id))?
    };
    let bytes = svc.screen_state.filter_terminal_reports(&pty_id, &data);
    if bytes.is_empty() {
        return Ok(());
    }
    parse_pty_input(svc, &svc.mux, &pty_id, &bytes);
    mark_user_activity(svc, &svc.mux, &pty_id);
    if codeterm_service_core::service::launch_input_mark::carries_keyboard_input(&bytes) {
        codeterm_service_core::service::launch_input_mark::mark_pty_input(&svc.mux, &pty_id);
    }
    codeterm_service_core::pty::capture::CaptureRegistry::global().tap_input(
        &pty_id,
        "write_pty_string_core",
        &bytes,
    );
    mark_manual_agent_interrupt(svc, &pty_id, &bytes);
    let encoded = svc.encode_provider_control_key(&pty_id, &bytes);
    session
        .write_queue
        .send(encoded.map(Vec::from).unwrap_or(bytes))
}

fn mark_manual_agent_interrupt(svc: &ServiceState, pty_id: &str, bytes: &[u8]) {
    if bytes == b"\x1b" {
        svc.mark_agent_interrupted(pty_id);
    }
}

fn mark_user_activity(
    svc: &ServiceState,
    mux: &codeterm_service_core::multiplexer::commands::MuxState,
    pty_id: &str,
) {
    svc.ext::<std::sync::Arc<codeterm_service_core::user_last_activity::UserLastActivity>>()
        .mark();
    let tab_id = mux.read().tab_id_for_pty(pty_id);
    if let Some(pid) = tab_id {
        svc.ext::<codeterm_service_core::usage::TabActivity>()
            .mark(&pid);
    }
}

/// Feed bytes to the input parser when the destination tab is not locked.
/// A match may claim a bare shell, but cannot contradict a claimed session.
fn parse_pty_input(
    svc: &ServiceState,
    mux: &codeterm_service_core::multiplexer::commands::MuxState,
    pty_id: &str,
    bytes: &[u8],
) {
    let (tab_id, locked) = {
        let m = mux.read();
        let pid = m.tab_id_for_pty(pty_id);
        let locked = pid
            .as_ref()
            .and_then(|id| m.get_tab(id))
            .map(|p| p.agent_type_locked)
            .unwrap_or(false);
        (pid, locked)
    };
    let Some(tab_id) = tab_id else { return };
    if locked {
        svc.ext::<std::sync::Arc<codeterm_service_core::service::input_parser::InputParser>>()
            .clear(&tab_id);
        return;
    }
    if let Some(provider_id) = svc
        .ext::<std::sync::Arc<codeterm_service_core::service::input_parser::InputParser>>()
        .process(&tab_id, bytes)
    {
        log::info!(
            "[input-parser] detected '{}' launch in Tab {} — locking agent_type",
            provider_id,
            tab_id,
        );
        svc.set_and_lock_tab_agent_type(&tab_id, provider_id);
        svc.emit_state_changed(MuxEmitCause::AgentIdentity);
    }
}

/// Shared by the Tauri command and the web mirror's POST /api/pty/{id}/resize.
pub fn resize_pty_core(
    state: &PtyState,
    screen_state: &ScreenStateHandle,
    pty_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    codeterm_service_core::service::pty_resize_resize(
        state,
        screen_state,
        &pty_id,
        Some((cols, rows)),
    )
}

#[cfg(test)]
#[path = "pty/tests.rs"]
mod tests;
