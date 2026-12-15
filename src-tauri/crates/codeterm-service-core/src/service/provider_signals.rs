use super::ServiceContext;
use crate::agent::tab_state::{Surface, TabState, TabStateAction, TabStateClassification};
use crate::service::MuxEmitCause;
use codeterm_provider_signals::{ApiErrorKind, PermissionMode, SessionObservations};
use codeterm_types::agent::provider_signals::ProviderSignals;

mod billing;
pub(crate) mod incident;
mod update;
use incident::{deliver_turn, incident, incident_transition, IncidentTransition};

fn enabled(svc: &ServiceContext, provider: &str) -> bool {
    svc.try_ext::<crate::config::ConfigState>()
        .is_some_and(|config| {
            config.lock().agents.get(provider).is_some_and(|config| {
                ["structured_signals", "capability_probe_enabled"]
                    .iter()
                    .any(|key| config.extra.get(*key).and_then(toml::Value::as_bool) == Some(true))
            })
        })
}

pub(crate) fn classify_for(
    svc: &ServiceContext,
    snapshot: &crate::agent::tab_state::TabStateSnapshot,
    fallback: Option<TabStateClassification>,
) -> Option<TabStateClassification> {
    let (auth, api_error) = {
        let mux = svc.mux.read();
        mux.get_tab(&snapshot.tab_id)
            .filter(|tab| {
                tab.agent_type.as_deref() == Some(&snapshot.agent_type)
                    && tab.agent_session_id == snapshot.session_id
            })
            .map(|tab| {
                (
                    tab.provider_signals.auth.clone(),
                    tab.provider_signals.api_error,
                )
            })
            .unwrap_or((None, None))
    };
    classify_health(auth.as_ref(), api_error, fallback)
}

#[cfg(test)]
pub(crate) fn classify(
    signals: &ProviderSignals,
    fallback: Option<TabStateClassification>,
) -> Option<TabStateClassification> {
    classify_health(signals.auth.as_ref(), signals.api_error, fallback)
}

fn classify_health(
    auth: Option<&codeterm_provider_signals::AuthStatus>,
    api_error: Option<ApiErrorKind>,
    fallback: Option<TabStateClassification>,
) -> Option<TabStateClassification> {
    let sign_in_lost = api_error == Some(ApiErrorKind::Authentication);
    let access_lost = sign_in_lost || api_error == Some(ApiErrorKind::Billing);
    let state = if sign_in_lost {
        log::debug!("[provider-access] state=access_lost");
        Some(TabState::WaitingOnAuth)
    } else {
        match api_error {
            Some(ApiErrorKind::Authentication) => None,
            Some(ApiErrorKind::AuthExpiry) => {
                log::debug!("[provider-access] state=auth_expired");
                Some(TabState::WaitingOnAuth)
            }
            Some(ApiErrorKind::RateLimit | ApiErrorKind::UsageLimit) => {
                log::debug!("[provider-access] state=rate_limited");
                Some(TabState::RateLimited)
            }
            Some(ApiErrorKind::Billing | ApiErrorKind::ServerOverloaded | ApiErrorKind::Other) => {
                log::debug!("[provider-access] state=unknown");
                Some(TabState::Unknown)
            }
            None if auth.is_some_and(|auth| !auth.logged_in) => Some(TabState::WaitingOnAuth),
            None => None,
        }
    };
    if let Some(state) = state {
        return Some(TabStateClassification {
            state,
            confidence: 1.0,
            data: None,
            action: Some(TabStateAction {
                surface: Some(Surface {
                    kind: "provider_health".into(),
                    payload: serde_json::json!({"auth":auth,"api_error":api_error,"access_lost":access_lost}),
                }),
                ..Default::default()
            }),
        });
    }
    fallback
        .filter(|classification| classification.state != TabState::WaitingOnAuth || auth.is_none())
}

pub fn apply(
    svc: &ServiceContext,
    tab_id: &str,
    session: &str,
    nonce: &str,
    records: &[crate::agent::chat_types::RichMessage],
) {
    let provider = svc
        .mux
        .read()
        .get_tab(tab_id)
        .and_then(|tab| tab.agent_type.clone());
    let structured = provider
        .as_deref()
        .is_some_and(|provider| enabled(svc, provider));
    let Some(update::ComputedSignals {
        changed,
        changed_error,
        refresh_needed,
        transition,
        fresh,
        ..
    }) = update::update(
        &svc.mux, tab_id, session, nonce, &provider, records, structured,
    )
    else {
        return;
    };
    for turn in &fresh {
        if turn.pauses_for_exhaustion {
            if let Err(error) = svc.lifecycle_port().signal_worker_interruption(
                &turn.worker,
                super::agent_lifecycle::WorkerInterruptionEvent::ProviderExhausted,
            ) {
                log::error!("[worker-interruption] signal failed: {error}");
                return;
            }
        }
        deliver_turn(svc, tab_id, session, nonce, turn);
    }
    if let Some(provider) = &provider {
        for record in records
            .iter()
            .filter(|record| record.provider_session_id.as_deref() == Some(session))
        {
            if let Some(model) = record
                .provider_observations
                .as_ref()
                .and_then(|observation| observation.unavailable_model.as_deref())
            {
                crate::agent::model_catalog::reject_model(provider, model);
            }
        }
    }
    if transition != IncidentTransition::Unchanged {
        let action_url = records.iter().rev().find_map(|record| {
            let observation = record.provider_observations.as_ref()?;
            observation.api_error?;
            observation.action_url.as_deref()
        });
        incident(svc, tab_id, session, nonce, transition, action_url);
    }
    if changed {
        svc.emit_state_changed(MuxEmitCause::ProviderSignal);
    }
    if refresh_needed {
        refresh_auth(svc, tab_id);
    }
    if let Some(error) = changed_error {
        if !matches!(error, ApiErrorKind::Authentication | ApiErrorKind::Billing) {
            let cause =
                crate::service::agent_runtime::capacity_retry::StopCause::of(Some(error), None);
            warn(svc, tab_id, format!("A turn failed: {}.", cause.reason()));
        }
        if error == ApiErrorKind::Authentication || error == ApiErrorKind::AuthExpiry {
            refresh_auth(svc, tab_id);
        }
    }
}

fn observe_records(
    signals: &mut ProviderSignals,
    session: &str,
    records: &[crate::agent::chat_types::RichMessage],
    structured: bool,
) {
    for record in records {
        if record
            .provider_session_id
            .as_deref()
            .is_some_and(|id| id != session)
        {
            log::debug!("[provider-access] ignored foreign record");
            continue;
        }
        if record.role == "user" && signals.api_error.is_some() {
            signals.input_since_error = true;
        }
        if let Some(observation) = &record.provider_observations {
            let mut observation = observation.clone();
            if !structured {
                observation.permission_mode = None;
            }
            signals.observe(&observation);
        }
    }
}

/// The bound session produced output in a turn after the refused one, before any transcript record of it.
pub(crate) fn observe_progress(svc: &ServiceContext, tab: &str, session: &str, nonce: &str) {
    let progress = SessionObservations {
        clears_api_error: true,
        ..Default::default()
    };
    observe_one(svc, tab, session, nonce, progress);
}

/// The live status line of the tab's own terminal, read while its agent works.
pub(crate) fn observe_status(
    svc: &ServiceContext,
    tab_id: &str,
    pty_id: &str,
    status: &crate::agent::offline_state_classifier::StatusLine,
) {
    if !status.received_output() {
        return;
    }
    let binding = svc
        .mux
        .read()
        .get_tab(tab_id)
        .filter(|tab| {
            tab.pty_id.as_deref() == Some(pty_id)
                && tab.provider_signals.api_error.is_some()
                && tab.provider_signals.input_since_error
        })
        .and_then(|tab| {
            tab.agent_session_id
                .clone()
                .zip(tab.session_binding_nonce.clone())
        });
    if let Some((session, nonce)) = binding {
        observe_progress(svc, tab_id, &session, &nonce);
    }
}

/// The bound session reported why a turn was refused, outside its transcript.
pub(crate) fn observe_refusal(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: &str,
    refusal: SessionObservations,
) {
    observe_one(svc, tab, session, nonce, refusal);
}

fn observe_one(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: &str,
    observation: SessionObservations,
) {
    let record = crate::agent::chat_types::RichMessage {
        provider_session_id: Some(session.into()),
        provider_observations: Some(observation),
        ..Default::default()
    };
    apply(svc, tab, session, nonce, &[record]);
}

pub fn apply_structured(
    svc: &ServiceContext,
    tab: &str,
    session: &str,
    nonce: &str,
    records: &[crate::agent::chat_types::RichMessage],
) {
    apply(svc, tab, session, nonce, records);
    let current = svc.mux.read().get_tab(tab).is_some_and(|tab| {
        tab.agent_session_id.as_deref() == Some(session)
            && tab.session_binding_nonce.as_deref() == Some(nonce)
    });
    if current
        && records
            .iter()
            .rev()
            .find(|record| {
                record.provider_session_id.as_deref() == Some(session)
                    && record.provider_observations.is_some()
            })
            .and_then(|record| record.provider_observations.as_ref())
            .is_some_and(|observation| observation.api_error.is_some())
    {
        svc.mark_agent_turn_error(tab);
    }
}

pub(crate) fn plan_drift(signals: &ProviderSignals) -> bool {
    signals.permission_mode == Some(PermissionMode::Plan)
}

pub(crate) fn warn(svc: &ServiceContext, tab: &str, body: String) {
    svc.log_system_notice(
        format!("Provider state for {tab}"),
        Some(body),
        Some("warning"),
    );
}

pub(crate) fn warn_dispatch(svc: &ServiceContext, from_tab: &str, target_tab: &str) {
    let drift = {
        let mux = svc.mux.read();
        mux.get_tab(from_tab).is_some_and(|tab| {
            tab.role == Some(crate::multiplexer::types::AgentRole::Manager)
                && tab.role_kind_id()
                    == Some(codeterm_types::agent::role_kind::builtins::ORCHESTRATOR)
        }) && mux
            .get_tab(target_tab)
            .is_some_and(|tab| plan_drift(&tab.provider_signals))
    };
    if drift {
        warn(svc, from_tab, format!("Target tab {target_tab} is in plan mode; dispatched work may require a mode change."));
    }
}

pub(crate) fn refresh_auth(svc: &ServiceContext, tab_id: &str) {
    super::background_work_watch::ensure(svc, tab_id);
    super::capability_probe::refresh_tab(svc, tab_id);
    let launch = {
        let mux = svc.mux.read();
        mux.get_tab(tab_id).and_then(|tab| {
            Some((
                tab.agent_type.clone()?,
                tab.session_binding_nonce.clone()?,
                super::provider_accounts::selected_account(tab).to_owned(),
            ))
        })
    };
    let Some((provider_id, nonce, account)) = launch else {
        return;
    };
    if !enabled(svc, &provider_id) {
        return;
    }
    let request = svc
        .agent_registry
        .with_provider(&provider_id, |provider| {
            Some((
                provider.binary_name().to_string(),
                provider.auth_status_probe()?,
            ))
        })
        .flatten();
    let Some((binary, probe)) = request else {
        return;
    };
    {
        let mut mux = svc.mux.write();
        let Some(tab) = mux.get_tab_mut(tab_id) else {
            return;
        };
        if tab.session_binding_nonce.as_deref() != Some(&nonce)
            || tab.provider_signals.auth_probe_pending
        {
            return;
        }
        tab.provider_signals.auth_probe_pending = true;
    }
    let svc = svc.clone();
    let tab_id = tab_id.to_string();
    let failed_svc = svc.clone();
    let failed_tab = tab_id.clone();
    let failed_nonce = nonce.clone();
    if let Err(error) = std::thread::Builder::new()
        .name("provider-auth-probe".into())
        .spawn(move || {
            let auth = super::provider_accounts::invocation(&svc, &provider_id, Some(&account))
                .ok()
                .and_then(|invocation| {
                    codeterm_plugin::provider_account::with_context(invocation, || {
                        let install_dirs = svc
                            .agent_registry
                            .with_provider(&provider_id, |provider| {
                                provider.cli_install_dirs(
                                    crate::agent::provider::current_platform_tag(),
                                )
                            })
                            .unwrap_or_default();
                        let result = super::provider_signals_probe::capture_in(
                            &binary,
                            &install_dirs,
                            &probe,
                        );
                        result.as_ref().and_then(|record| {
                            svc.agent_registry
                                .with_provider(&provider_id, |provider| {
                                    provider.parse_auth_status(record)
                                })
                                .flatten()
                        })
                    })
                });
            let enabled = enabled(&svc, &provider_id);
            let mut mux = svc.mux.write();
            let Some(tab) = mux.get_tab_mut(&tab_id) else {
                return;
            };
            if super::provider_accounts::selected_account(tab) != account
                || tab.agent_type.as_deref() != Some(&provider_id)
                || tab.session_binding_nonce.as_deref() != Some(&nonce)
            {
                return;
            }
            let next_auth = enabled.then_some(auth).flatten();
            let login_changed = tab.provider_signals.auth != next_auth;
            tab.provider_signals.auth = next_auth;
            tab.provider_signals.auth_probe_pending = false;
            drop(mux);
            svc.emit_state_changed(MuxEmitCause::ProviderSignal);
            if login_changed {
                super::capability_probe::invalidate_and_rebuild(&provider_id);
            }
        })
    {
        if let Some(tab) = failed_svc.mux.write().get_tab_mut(&failed_tab) {
            if tab.session_binding_nonce.as_deref() == Some(&failed_nonce) {
                tab.provider_signals.auth_probe_pending = false;
            }
        }
        log::warn!("[provider-auth] probe could not start: {error}");
    }
}

#[cfg(test)]
mod tests;
