use super::*;

pub fn publish(svc: &ServiceContext, tab: &str, session: &Session) {
    publish_state(svc, tab, session, true);
}

/// Publishes a degrade no restart owns: tracked requests end and held sends get their outcome now.
pub(in crate::service::agent_runtime) fn publish_degraded(
    svc: &ServiceContext,
    tab: &str,
    session: &Arc<Session>,
) {
    publish(svc, tab, session);
    if !session.turn_requests.lock().is_empty() {
        let (owner, runtime) = (svc.clone(), session.clone());
        crate::async_runtime::spawn(async move {
            super::super::turn_requests::end_for_lifecycle(
                &owner,
                &runtime,
                "Runtime degraded before the turn completion reply",
            )
            .await;
        });
    }
    svc.wake_user_owner_on_state_change(tab);
}

pub(in crate::service::agent_runtime) fn publish_controls(
    svc: &ServiceContext,
    tab: &str,
    session: &Session,
) {
    publish_state(svc, tab, session, false);
}

/// Commits `agent_runtime_questions` under `publish_commit` and emits `agent-runtime-state`
/// carrying the last committed `agent_runtime_state` (never touching `publication_seq` or the
/// watermark, so it can neither restore an older state nor swallow a pending controls commit).
pub(in crate::service::agent_runtime) fn publish_questions(
    svc: &ServiceContext,
    tab: &str,
    session: &Session,
    questions: Value,
) -> Result<(), String> {
    validate_binding(svc, session).map_err(|reason| reason.to_string())?;
    let nonce = session.context.lock().binding_nonce.clone();
    #[cfg(any(test, feature = "test-support"))]
    publication_gate(tab);
    {
        let _committed = session.publish_commit.lock();
        let state = {
            let mut mux = svc.mux.write();
            let target = mux.get_tab_mut(tab).ok_or("Question tab unavailable")?;
            if target.session_binding_nonce.as_deref() != Some(&nonce) {
                return Err("Question binding changed".into());
            }
            target.agent_runtime_questions = Some(questions.clone());
            target.agent_runtime_state.clone()
        };
        let state = match state {
            Some(state) => state,
            None => serde_json::to_value(session.state.lock().snapshot()).unwrap_or(Value::Null),
        };
        svc.notify_event(
            "agent-runtime-state",
            serde_json::json!({"tab_id":tab,"session_binding_nonce":nonce,"state":state,"questions":questions}),
        );
    }
    svc.emit_state_changed(MuxEmitCause::Prompt);
    Ok(())
}

struct CapturedSnapshot {
    switch_launch: Option<Arc<crate::service::messenger::switch_handoff::SwitchLaunchAuthority>>,
    conversation_account: Option<Value>,
    context: RuntimeContext,
    account: String,
    value: Value,
}

#[inline(never)]
fn capture_snapshot(svc: &ServiceContext, tab: &str, session: &Session) -> Box<CapturedSnapshot> {
    super::stack_budget::record(tab, "publication.capture.construct");
    Box::new(capture_snapshot_inner(svc, tab, session))
}

#[inline(never)]
fn capture_snapshot_inner(svc: &ServiceContext, tab: &str, session: &Session) -> CapturedSnapshot {
    super::stack_budget::record(tab, "publication.capture");
    let switch_launch = crate::service::messenger::switch_handoff::launch_authority(svc, tab);
    let conversation_account = super::super::login::account::remembered(&session.login.lock());
    let context = session.context.lock().clone();
    let account = session.account.lock().clone();
    let mut value = serde_json::to_value(snapshot(session)).unwrap_or(Value::Null);
    if let Some(snapshot) = value.as_object_mut() {
        snapshot.insert(
            "compaction".into(),
            session.compaction.lock().live_snapshot(context.epoch),
        );
        super::super::declared_controls::project(session, snapshot);
        if let Some(note) = super::super::host_runtime::note(tab) {
            snapshot.insert("state".into(), "loading".into());
            snapshot.insert("startupNote".into(), note.into());
        }
        if let Some(marker) = svc.auto_restart_attempt(tab) {
            snapshot.insert("autoRestart".into(), marker);
        }
        snapshot.insert(
            "loginBinding".into(),
            serde_json::to_value(super::super::login::session_login_binding(
                svc, tab, session,
            ))
            .unwrap_or_else(
                |_| serde_json::json!({"nonce":context.binding_nonce,"epoch":context.epoch}),
            ),
        );
        if let Some(submission) = session.login.lock().code_submission.clone() {
            snapshot.insert(
                "codeSubmission".into(),
                serde_json::to_value(submission).unwrap_or(Value::Null),
            );
        }
        if let Some(auth_authority) = session.login.lock().auth_authority.clone() {
            snapshot.insert("authAuthority".into(), auth_authority);
        }
        snapshot.insert(
            "accountInUse".into(),
            super::super::login::account::project(&session.login.lock()),
        );
        snapshot.insert(
            "auth".into(),
            serde_json::to_value(session.auth.lock().clone()).unwrap_or(Value::Null),
        );
        snapshot.insert(
            "login".into(),
            serde_json::to_value(super::super::login::project(
                session.login.lock().login.as_ref(),
                super::super::login::now_ms(),
            ))
            .unwrap_or(Value::Null),
        );
        let (history, pages) = {
            let cache = session.cache.lock();
            (cache.backfill(), cache.history_pages())
        };
        snapshot.insert(
            "history".into(),
            serde_json::to_value(history).unwrap_or(Value::Null),
        );
        snapshot.insert("historyPages".into(), Value::from(pages));
        if let Some(detail) = session.state.lock().pending_prompt_detail.clone() {
            snapshot.insert("pendingPromptDetail".into(), detail);
        }
        let adapter = session.adapter.lock().clone();
        if let Some(adapter) = adapter {
            if matches!(session.state.lock().phase, RuntimePhase::LoginPending)
                && !session
                    .process
                    .lock()
                    .as_ref()
                    .is_some_and(|process| process.ended.borrow().is_none())
            {
                let profile = svc.mux.read().get_tab(tab).and_then(|target| {
                    target
                        .agent_runtime_config
                        .as_ref()?
                        .get("launchProfile")?
                        .as_str()
                        .map(str::to_owned)
                });
                if let Some(profile) = adapter
                    .agent_runtime()
                    .and_then(|runtime| runtime.launch_profiles?.get(profile.as_deref()?).cloned())
                    .filter(|profile| !profile.secret_env.is_empty())
                {
                    snapshot.insert(
                        "requiredSecrets".into(),
                        serde_json::json!(profile
                            .secret_env
                            .values()
                            .collect::<std::collections::BTreeSet<_>>()),
                    );
                    snapshot.insert(
                        "loginProviderName".into(),
                        Value::String(adapter.display_name().into()),
                    );
                }
            }
            if let Some(login) = adapter.agent_runtime().and_then(|runtime| runtime.login) {
                snapshot.insert(
                    "loginMethods".into(),
                    serde_json::to_value(login.methods).unwrap_or(Value::Null),
                );
                snapshot.insert(
                    "loginProviderName".into(),
                    Value::String(adapter.display_name().into()),
                );
                snapshot.insert(
                    "loginTerminal".into(),
                    Value::Bool(login.terminal_command.is_some()),
                );
            }
            if let Some(cli_login) = adapter.cli_login() {
                snapshot
                    .entry("loginProviderName".to_owned())
                    .or_insert_with(|| Value::String(adapter.display_name().into()));
                snapshot.insert(
                    "loginChoices".into(),
                    serde_json::json!(cli_login
                        .methods
                        .iter()
                        .map(|method| serde_json::json!({"id": method.id, "label": method.label}))
                        .collect::<Vec<_>>()),
                );
            }
            if let Some(methods) = super::super::auth_env::selected_profile(svc, tab, session)
                .map(|profile| super::super::auth_env::api_key_methods(&profile))
                .filter(|methods| !methods.is_empty())
            {
                snapshot.insert("apiKeyMethods".into(), serde_json::json!(methods));
            }
        }
    }
    super::super::login::project_account_login(svc, tab, &mut value);
    super::super::login::public_login_state(&mut value);
    CapturedSnapshot {
        switch_launch,
        conversation_account,
        context,
        account,
        value,
    }
}

/// Commits `agent_runtime_state` and its `agent-runtime-state` event in snapshot order.
/// Lock order: `publish_commit` (rank 5) is taken after the test gate, strictly before `svc.mux`
/// (rank 10) and any `session.*` lock taken during a final lifecycle refresh, dropped before
/// `release_lost_turn`, and never held across `.await`.
fn publish_state(svc: &ServiceContext, tab: &str, session: &Session, lifecycle: bool) {
    super::stack_budget::record(tab, "publication.enter");
    let mut seq = session
        .publication_seq
        .fetch_add(1, std::sync::atomic::Ordering::AcqRel)
        + 1;
    let mut captured = capture_snapshot(svc, tab, session);
    let became_ready;
    #[cfg(any(test, feature = "test-support"))]
    publication_gate(tab);
    {
        let mut committed = session.publish_commit.lock();
        let (latest, latest_lifecycle) = *committed;
        if seq < latest {
            if !lifecycle || seq <= latest_lifecycle {
                return;
            }
            // Final lifecycle retry under `publish_commit` so no further controls
            // publication can overtake it before `agent_booting`/`boot_stage` commit.
            seq = session
                .publication_seq
                .fetch_add(1, std::sync::atomic::Ordering::AcqRel)
                + 1;
            captured = capture_snapshot(svc, tab, session);
        }
        {
            let mut mux = svc.mux.write();
            let Some(target) = mux.get_tab_mut(tab) else {
                return;
            };
            if captured
                .switch_launch
                .as_ref()
                .is_some_and(|authority| !authority.matches(target))
            {
                return;
            }
            if crate::service::provider_accounts::selected_account(target) != captured.account
                || target.agent_type.as_deref() != Some(session.provider.as_str())
                || target.session_binding_nonce.as_deref()
                    != Some(captured.context.binding_nonce.as_str())
            {
                return;
            }
            if session.gate.is_closed()
                && target
                    .agent_runtime_state
                    .as_ref()
                    .and_then(|state| state["epoch"].as_u64())
                    .is_some_and(|epoch| epoch > captured.context.epoch)
            {
                return;
            }
            crate::multiplexer::types::retain_runtime_signin_requirement(
                target.agent_runtime_state.as_ref(),
                &mut captured.value,
                &session.provider,
                &captured.account,
                target.restorable_launch.account_namespace.as_deref(),
                true,
            );
            super::super::login::merge_public_login(target, &mut captured.value);
            if ["active_turn_started_at_ms", "last_turn_duration_ms"]
                .iter()
                .any(|field| {
                    target
                        .agent_runtime_state
                        .as_ref()
                        .and_then(|saved| saved.get(*field))
                        != captured.value.get(*field)
                })
            {
                target.record_activity();
            }
            if lifecycle
                && captured.value["state"] == "loaded"
                && captured.context.thread_id.is_some()
                && target.agent_session_id == captured.context.thread_id
                && target.reported_session_binding_nonce.as_deref()
                    == Some(captured.context.binding_nonce.as_str())
                && session
                    .thread_loaded
                    .load(std::sync::atomic::Ordering::Acquire)
                && session
                    .process
                    .lock()
                    .as_ref()
                    .is_some_and(|process| process.ended.borrow().is_none())
            {
                crate::service::boot_stage::apply_boot_stage(
                    target,
                    codeterm_types::pty::BootStage::AgentReady,
                    None,
                );
                if target
                    .neighbor_authority
                    .as_ref()
                    .is_some_and(|authority| svc.neighbor_friend_paused(&authority.friendship_id))
                {
                    target.frozen = true;
                }
            } else if lifecycle
                && captured.value["state"] == "unloaded"
                && captured.value["reason"].is_null()
            {
                if target.boot_stage.is_some_and(|stage| {
                    !matches!(
                        stage,
                        codeterm_types::pty::BootStage::AgentReady
                            | codeterm_types::pty::BootStage::PtyReattached
                    )
                }) {
                    target.set_boot_stage(None, None);
                }
            } else if lifecycle && captured.value["state"] == "degraded" {
                if target.boot_stage.is_none_or(|stage| {
                    !matches!(
                        stage,
                        codeterm_types::pty::BootStage::AgentReady
                            | codeterm_types::pty::BootStage::PtyReattached
                            | codeterm_types::pty::BootStage::SpawnFailed
                    )
                }) {
                    crate::service::boot_stage::apply_boot_stage(
                        target,
                        codeterm_types::pty::BootStage::SpawnFailed,
                        captured.value["reason"].as_str(),
                    );
                }
            }
            became_ready = captured.value["state"] == "loaded"
                && target
                    .agent_runtime_state
                    .as_ref()
                    .is_none_or(|previous| previous["state"] != "loaded");
            if let Some(previous) = &target.agent_runtime_state {
                super::super::background::preserve_projection(
                    previous,
                    &mut captured.value,
                    &captured.context,
                );
                crate::service::kpi_hooks::preserve_kpi_work_unit(
                    Some(previous),
                    &mut captured.value,
                );
            }
            target.agent_runtime_state = Some(captured.value.clone());
            if captured.conversation_account.is_some() {
                target.restorable_launch.conversation_account =
                    captured.conversation_account.take();
            }
            if lifecycle {
                target.agent_booting = captured.value["state"] == "loading";
            }
        }
        committed.0 = seq;
        if lifecycle {
            committed.1 = seq;
        }
        svc.notify_event(
            "agent-runtime-state",
            serde_json::json!({"tab_id":tab,"session_binding_nonce":captured.context.binding_nonce,"state":captured.value}),
        );
    }
    if lifecycle {
        super::super::host_transcript::announce_binding(svc, session);
    }
    if became_ready {
        svc.pending_delivery_payloads
            .user_sends
            .notify_ready_stop_continuation(tab);
    }
    let degradation = session
        .state
        .lock()
        .take_degradation(captured.context.epoch);
    if let Some(degradation) = degradation {
        log::warn!(
            "[agent-runtime] degraded tab={tab} provider={} thread={:?} epoch={} recovery_attempts={} exhausted={} reason={}",
            session.provider,
            captured.context.thread_id,
            captured.context.epoch,
            degradation.attempts,
            degradation.exhausted,
            degradation.reason,
        );
    }
    if lifecycle && matches!(session.state.lock().phase, RuntimePhase::Degraded { .. }) {
        super::super::subscriber::release_lost_turn(svc, session);
    }
    session.control_changes.send_replace(());
    if lifecycle
        && matches!(
            captured.value["state"].as_str(),
            Some("loaded" | "unloaded" | "degraded")
        )
    {
        svc.request_curator_reconcile_for_tab(tab);
    }
    crate::service::provider_accounts::login_changed(svc, tab);
    super::super::login::publish_account_views(svc, tab);
}

#[cfg(any(test, feature = "test-support"))]
type PublicationGate = (std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>);
#[cfg(any(test, feature = "test-support"))]
static PUBLICATION_GATES: std::sync::LazyLock<
    parking_lot::Mutex<std::collections::HashMap<String, PublicationGate>>,
> = std::sync::LazyLock::new(Default::default);
#[cfg(any(test, feature = "test-support"))]
pub fn hold_publication_for_test(
    tab: &str,
) -> (std::sync::mpsc::Receiver<()>, std::sync::mpsc::Sender<()>) {
    let (entered, observed) = std::sync::mpsc::channel();
    let (release, resume) = std::sync::mpsc::channel();
    assert!(PUBLICATION_GATES
        .lock()
        .insert(tab.into(), (entered, resume))
        .is_none());
    (observed, release)
}
#[cfg(any(test, feature = "test-support"))]
fn publication_gate(tab: &str) {
    let gate = PUBLICATION_GATES.lock().remove(tab);
    if let Some((entered, resume)) = gate {
        entered.send(()).expect("publication observer remains live");
        resume
            .recv_timeout(std::time::Duration::from_secs(30))
            .expect("publication is released before the failure deadline");
    }
}

#[cfg(test)]
mod tests;
