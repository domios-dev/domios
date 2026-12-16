use super::{RuntimeFailure, RuntimeFailureCode, RuntimeSettings, ServiceContext};

pub(super) fn validate_restored_arguments(
    provider: &str,
    launch: Option<&crate::multiplexer::types::RestorableLaunchParameters>,
) -> Result<(), RuntimeFailure> {
    let args = launch
        .and_then(|launch| launch.args.as_deref())
        .unwrap_or_default();
    crate::service::spawn_capability::validate_runtime_launch_arguments(provider, args)
        .map_err(|reason| RuntimeFailure::Refused(reason.to_string()))
}

pub(in crate::service::agent_runtime) fn refused_start(
    tab: &str,
    thread: Option<&str>,
    state: Option<&serde_json::Value>,
) -> Result<(), RuntimeFailure> {
    if let Some(state) = state.filter(|state| {
        state["state"] == "degraded"
            && state["failureCode"] == serde_json::json!(RuntimeFailureCode::ModelUnavailable)
    }) {
        let message = state["reason"].as_str().unwrap_or_default();
        log::debug!(
            "[runtime-launch] tab={tab} short-circuited retained refusal failure_code=model_unavailable reason={message}"
        );
        return Err(RuntimeFailure::ModelUnavailable {
            model: state["controls"]["model"]
                .as_str()
                .unwrap_or_default()
                .into(),
            message: message.into(),
        });
    }
    // Account access is checked again on every start; an earlier refusal never outlives its cause.
    if state.is_some_and(super::super::restore::refused_for_account) {
        return Ok(());
    }
    if let Some(state) = state.filter(|state| {
        state["state"] == "degraded"
            && (state["failureCode"] == "provider_refused"
                || (thread.is_none()
                    && super::super::start_failure::is_failed_unbound_state(state)))
    }) {
        let reason = state["reason"]
            .as_str()
            .unwrap_or("Runtime start was refused; start a new session");
        log::debug!(
            "[runtime-launch] tab={tab} short-circuited retained refusal failure_code={} reason={reason}",
            state["failureCode"].as_str().unwrap_or("unknown"),
        );
        return Err(RuntimeFailure::retained_refusal(reason));
    }
    Ok(())
}

pub(in crate::service::agent_runtime) fn is_unused_thread(
    tab: &crate::multiplexer::types::Tab,
    thread: &str,
) -> bool {
    tab.agent_runtime_config.as_ref().is_some_and(|config| {
        config["unusedThreadId"].as_str() == Some(thread) && config.get("usedThreadId").is_none()
    })
}

pub(in crate::service::agent_runtime) fn verify_restarted_thread(
    svc: &ServiceContext,
    tab: &str,
    nonce: &str,
    fresh: bool,
    old_thread: Option<&str>,
    old_thread_unused: bool,
    loaded: &super::Session,
) -> Result<(), RuntimeFailure> {
    let (loaded_nonce, loaded_thread) = {
        let context = loaded.context.lock();
        (context.binding_nonce.clone(), context.thread_id.clone())
    };
    if loaded_nonce != nonce {
        return Err(RuntimeFailure::Superseded);
    }
    if fresh && old_thread.is_some() && loaded_thread.as_deref() == old_thread {
        return Err(RuntimeFailure::Refused(
            "Fresh runtime returned the previous thread".into(),
        ));
    }
    if !fresh && old_thread.is_some() && loaded_thread.as_deref() != old_thread {
        let replaced_unused = old_thread_unused
            && loaded_thread.as_deref().is_some_and(|thread| {
                svc.mux.read().get_tab(tab).is_some_and(|target| {
                    target.session_binding_nonce.as_deref() == Some(nonce)
                        && target.agent_session_id.as_deref() == Some(thread)
                        && is_unused_thread(target, thread)
                })
            });
        if !replaced_unused {
            return Err(RuntimeFailure::Superseded);
        }
    }
    Ok(())
}

pub(super) async fn retire_refused_start(
    svc: &ServiceContext,
    session: &std::sync::Arc<super::Session>,
    reason: &RuntimeFailure,
) {
    if !matches!(reason, RuntimeFailure::Refused(_)) || session.context.lock().thread_id.is_some() {
        return;
    }
    retire(svc, session).await;
}

/// Ends the agent of a start that was given up, so that it never works on unseen.
pub(super) async fn retire(svc: &ServiceContext, session: &std::sync::Arc<super::Session>) {
    let process = session.process.lock().clone();
    if let Some(process) = process {
        if let Err(error) =
            super::super::client_bridge::cancel_all(svc, session, &process, true).await
        {
            log::debug!("Given up runtime bridge cleanup: {error}");
        }
        let finished = process.finish().await;
        if let Err(error) = &finished {
            log::debug!("Given up runtime process cleanup: {error}");
        }
        // The next start checks tool processes that outlived this agent through its slot.
        if !matches!(finished, Err(RuntimeFailure::OwnedCleanupPending(_))) {
            session.process.lock().take();
        }
        let (tab, thread, nonce) = {
            let context = session.context.lock();
            (
                context.tab_id.clone(),
                context.thread_id.clone(),
                context.binding_nonce.clone(),
            )
        };
        svc.chat_send_ledger
            .mark_rpc_launch_ended(&tab, Some(&nonce));
        crate::service::background_work::invalidate_runtime_session(
            svc,
            &tab,
            thread.as_deref(),
            &nonce,
        );
    }
    *session.hook_state.lock() = serde_json::Value::Null;
    session.initialization.reset();
}

pub(super) fn require_launch_authority(
    svc: &ServiceContext,
    tab: &str,
) -> Result<(), RuntimeFailure> {
    let (provider, nonce) = svc
        .mux
        .read()
        .get_tab(tab)
        .and_then(|target| {
            Some((
                target.agent_type.clone()?,
                target.session_binding_nonce.clone()?,
            ))
        })
        .ok_or(RuntimeFailure::Superseded)?;
    if !super::super::authority::verifies(svc, tab, &provider, &nonce) {
        return Err(RuntimeFailure::Refused(
            "Runtime launch configuration is not committed".into(),
        ));
    }
    Ok(())
}

pub(super) fn validate_loaded_settings(
    requested: &RuntimeSettings,
    reported: &RuntimeSettings,
    model_matches: impl Fn(&str, &str) -> bool,
) -> Result<Option<String>, RuntimeFailure> {
    let mut notice = None;
    for (name, requested_value, reported_value) in [
        ("model", &requested.model, &reported.model),
        ("effort", &requested.effort, &reported.effort),
    ] {
        if name == "model"
            && reported.config_options.as_ref().is_some_and(|options| {
                options.iter().any(|option| {
                    option.category.as_deref() == Some("model")
                        && reported.model.as_deref() == Some(option.current_value.as_str())
                })
            })
        {
            if let (Some(requested), Some(reported)) = (requested_value, reported_value) {
                if requested != reported {
                    notice = Some(format!(
                        "The agent started with the model {reported}, not with the selected {requested}. You can change the model under the message box."
                    ));
                }
            }
            continue;
        }
        if let (Some(requested), Some(reported)) = (requested_value, reported_value) {
            let matches = if name == "model" {
                model_matches(requested, reported)
            } else {
                requested == reported
            };
            if !matches {
                return Err(RuntimeFailure::Refused(format!(
                    "Provider substituted {name}: requested {requested}, reported {reported}; no substitution reason supplied"
                )));
            }
        }
    }
    Ok(notice)
}

#[cfg(test)]
#[path = "launch/tests.rs"]
mod tests;
