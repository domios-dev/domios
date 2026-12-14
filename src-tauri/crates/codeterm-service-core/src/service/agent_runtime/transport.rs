use super::{
    engine::{self, Session},
    model::RuntimeFailure,
};
use crate::service::MuxEmitCause;
use crate::service::{
    chat_send_transaction::SendLiveBinding, delivery_error::DeliveryError, ServiceContext,
};
use codeterm_plugin::agent_runtime::*;
use serde_json::Value;
use std::sync::Arc;

pub(in crate::service) mod image_input;
use image_input::prepare_image_input;

const REJECTED_BEFORE_WRITE: &str = "runtime_rejected_before_write";

/// The provider failed the turn before any frame reached the runtime, so holding the send would only repeat it.
pub(crate) fn rejected_before_write(error: &DeliveryError) -> bool {
    matches!(
        error,
        DeliveryError::TabBusyRefused { detail, .. }
            if detail.starts_with(REJECTED_BEFORE_WRITE)
                || detail.starts_with(super::login::AUTH_REFUSED_BEFORE_WRITE)
                || detail == super::capacity_retry::AUTH_AUTHORITY_BLOCKED_STOP_REASON
    )
}

pub(super) fn auth_refused_before_write(error: &DeliveryError) -> bool {
    matches!(error, DeliveryError::TabBusyRefused { detail, .. }
        if detail.starts_with(super::login::AUTH_REFUSED_BEFORE_WRITE))
}

pub(super) fn before_write(tab: &str, error: RuntimeFailure) -> DeliveryError {
    DeliveryError::TabBusyRefused {
        tab: tab.into(),
        detail: format!("runtime_preflight_before_write: {error}"),
    }
}

pub fn send(
    svc: &ServiceContext,
    tab: &str,
    input: &crate::service::messenger::AgentInput,
    send_id: Option<&str>,
) -> Result<(), DeliveryError> {
    send_inner(svc, tab, input, send_id, None)
}

pub(crate) fn await_switch_handoff_evidence(
    svc: &ServiceContext,
    tab: &str,
    send_id: &str,
    timeout: std::time::Duration,
) -> Result<(), String> {
    crate::async_runtime::block_on(super::turn_requests::await_handoff_evidence(
        svc, tab, send_id, timeout,
    ))
}

pub(super) fn send_selected(
    svc: &ServiceContext,
    tab: &str,
    input: &crate::service::messenger::AgentInput,
    send_id: &str,
    session: &Arc<Session>,
    context: &RuntimeContext,
    _permit: tokio::sync::SemaphorePermit<'_>,
) -> Result<(), DeliveryError> {
    send_inner(svc, tab, input, Some(send_id), Some((session, context)))
}

fn send_inner(
    svc: &ServiceContext,
    tab: &str,
    input: &crate::service::messenger::AgentInput,
    send_id: Option<&str>,
    selected: Option<(&Arc<Session>, &RuntimeContext)>,
) -> Result<(), DeliveryError> {
    svc.require_admitted_input_allowed(tab, send_id)
        .map_err(|detail| DeliveryError::TabBusyRefused {
            tab: tab.into(),
            detail,
        })?;
    svc.require_managed_delivery_allowed(tab, None)
        .map_err(|detail| DeliveryError::TabBusyRefused {
            tab: tab.into(),
            detail,
        })?;
    if matches!(input, crate::service::messenger::AgentInput::Human(_)) {
        super::capacity_retry::cancel(svc, tab)
            .map_err(|reason| before_write(tab, RuntimeFailure::Refused(reason)))?;
    }
    svc.wake_frozen_tab(tab)
        .map_err(|detail| DeliveryError::TabBusyRefused {
            tab: tab.into(),
            detail,
        })?;
    let expected = svc
        .mux
        .read()
        .get_tab(tab)
        .and_then(|tab| tab.session_binding_nonce.clone())
        .ok_or_else(|| before_write(tab, RuntimeFailure::Superseded))?;
    if send_id.is_some_and(|id| svc.chat_send_ledger.has_rpc_handoff(id)) {
        return Err(DeliveryError::SubmitUnconfirmed {
            tab: tab.into(),
            detail: "Runtime handoff already claimed; replay refused".into(),
        });
    }
    let session = if let Some((session, _)) = selected {
        session.clone()
    } else if let Some(session) = super::user_delivery::ready_session(svc, tab) {
        session
    } else {
        crate::async_runtime::block_on(engine::ensure(svc, tab))
            .map_err(|error| before_write(tab, error))?
    };
    #[cfg(debug_assertions)]
    let gate_started = std::time::Instant::now();
    let _permit = if selected.is_some() {
        None
    } else {
        Some(
            super::blocking::deadline(std::time::Duration::from_secs(30), session.gate.acquire())
                .map_err(|_| before_write(tab, RuntimeFailure::Deadline))?
                .map_err(|_| before_write(tab, RuntimeFailure::Superseded))?,
        )
    };
    #[cfg(debug_assertions)]
    if let Some(send_id) = send_id {
        log::debug!(
            "[delivery-stage] tab={tab} send_id={send_id} stage=session_gate elapsed_us={}",
            gate_started.elapsed().as_micros()
        );
    }
    let context = session.context.lock().clone();
    if context.binding_nonce != expected
        || selected.is_some_and(|(_, selected)| {
            context.epoch != selected.epoch
                || context.binding_nonce != selected.binding_nonce
                || context.thread_id != selected.thread_id
        })
        || !engine::for_tab(tab).is_some_and(|current| Arc::ptr_eq(&current, &session))
    {
        return Err(before_write(tab, RuntimeFailure::Superseded));
    }
    let process = session
        .process
        .lock()
        .clone()
        .filter(|process| {
            process.ended.borrow().is_none() && process.client.ended().borrow().is_none()
        })
        .ok_or_else(|| before_write(tab, RuntimeFailure::PipeEof))?;
    let pending = match send_id {
        Some(id) => svc.chat_send_ledger.status(id).ok_or_else(|| {
            before_write(
                tab,
                RuntimeFailure::Refused("Ledger admission absent".into()),
            )
        })?,
        None => svc
            .chat_send_ledger
            .try_start_scoped_with_normalization(
                tab,
                input.text().as_ref(),
                None,
                None,
                Default::default(),
            )
            .map_err(|reason| before_write(tab, RuntimeFailure::Refused(reason)))?,
    };
    crate::async_runtime::block_on(svc.gateway.submit_runtime_loaded_turn(
        svc,
        &session,
        &process,
        &pending.send_id,
        input.clone(),
    ))
}

fn turn_input(text: &str) -> TurnInput {
    use codeterm_types::agent::chat_types::ChatAttachment;
    use codeterm_wire::envelope::{parse_envelope, MessageSegment};

    fn collect(segments: Vec<MessageSegment>, attachments: &mut Vec<ChatAttachment>) {
        for segment in segments {
            match segment {
                MessageSegment::Attachment { kind, path, .. }
                    if (kind == "image" || kind == "voice") && !path.is_empty() =>
                {
                    if attachments
                        .iter()
                        .any(|item| item.path.as_ref() == Some(&path))
                    {
                        continue;
                    }
                    let mime_type =
                        crate::service::tab_transport_chat::attachments::attachment_mime_type(
                            &kind, &path,
                        );
                    attachments.push(ChatAttachment {
                        id: format!("attachment:{path}"),
                        mime_type: mime_type.into(),
                        path: Some(path),
                        ..Default::default()
                    });
                }
                MessageSegment::Frame { segments, .. } => collect(segments, attachments),
                _ => {}
            }
        }
    }

    let mut attachments = Vec::new();
    collect(parse_envelope(text), &mut attachments);
    TurnInput {
        text: text.into(),
        attachments,
    }
}

pub(in crate::service) fn runtime_input(
    classified: &crate::service::messenger::AgentInput,
) -> Result<TurnInput, RuntimeFailure> {
    use crate::service::messenger::{AgentInput, InputProvenance};
    let rendered = classified.text();
    match classified {
        AgentInput::Launch(_) => Ok(TurnInput {
            text: rendered.into_owned(),
            attachments: Vec::new(),
        }),
        AgentInput::Framed(frame) if frame.provenance() == InputProvenance::Neighbor => {
            Ok(TurnInput {
                text: rendered.into_owned(),
                attachments: Vec::new(),
            })
        }
        AgentInput::Shell(_) => Err(RuntimeFailure::Refused(
            "shell input cannot target a runtime agent".into(),
        )),
        _ => Ok(turn_input(&rendered)),
    }
}

fn bound_turn_input(
    classified: &mut crate::service::messenger::AgentInput,
    context: &RuntimeContext,
) -> Result<TurnInput, RuntimeFailure> {
    if let crate::service::messenger::AgentInput::Framed(frame) = classified {
        if let Some(server) = context
            .host_mcp
            .as_ref()
            .filter(|server| server.is_neighbor_reply())
        {
            if let Some(friendship) = server.env.get(NEIGHBOR_REPLY_FRIENDSHIP_ENV) {
                frame.set_neighbor_reply_tool(&server.name, friendship);
            }
        } else {
            let executable = context
                .restricted_cli
                .as_ref()
                .filter(|policy| super::cli_exception::binding_matches(policy, context))
                .map_or("domios", |policy| policy.executable.as_str());
            frame.set_neighbor_direct_reply(executable);
        }
    }
    runtime_input(classified)
}

fn submit_operation(
    context: &RuntimeContext,
    thread: &str,
    send_id: &str,
    input: TurnInput,
) -> RuntimeOperation {
    RuntimeOperation::SubmitTurn {
        thread_id: thread.into(),
        active_turn_id: context.active_turn_id.clone(),
        send_id: send_id.into(),
        input,
        settings: context.settings.clone(),
    }
}

pub(crate) async fn submit_loaded(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<super::process::Process>,
    send_id: &str,
    mut classified: crate::service::messenger::AgentInput,
) -> Result<(), DeliveryError> {
    super::turn_requests::late::prepare_admission(session);
    let context = session.context.lock().clone();
    let tab = context.tab_id.as_str();
    let input =
        bound_turn_input(&mut classified, &context).map_err(|reason| before_write(tab, reason))?;
    if matches!(&classified, crate::service::messenger::AgentInput::Human(_))
        && input.attachments.is_empty()
        && super::compact::matches_command(svc, tab, &input.text)
    {
        return Err(DeliveryError::TabBusyRefused {
            tab: tab.into(),
            detail: format!(
                "{REJECTED_BEFORE_WRITE}: Context compaction must use the runtime compact control action"
            ),
        });
    }
    let _update_input =
        svc.admit_update_input(tab)
            .map_err(|detail| DeliveryError::TabBusyRefused {
                tab: tab.into(),
                detail,
            })?;
    if session.compaction.lock().held(context.epoch) {
        return Err(before_write(
            tab,
            RuntimeFailure::Refused("Context restoration pending or failed; sends held".into()),
        ));
    }
    // Every submit holds the session gate, so this check cannot race another host submit.
    let joins_turn = super::turn_requests::joins_running_turn(session, &input.text);
    if !joins_turn && super::turn_requests::holds_new_submit(session) {
        return Err(before_write(
            tab,
            RuntimeFailure::Refused(format!(
                "{}: the agent's current turn is still running",
                super::turn_requests::ACTIVE_TURN_HOLD
            )),
        ));
    }
    let thread = context
        .thread_id
        .clone()
        .ok_or_else(|| before_write(tab, RuntimeFailure::Superseded))?;
    let pending = svc.chat_send_ledger.status(send_id).ok_or_else(|| {
        before_write(
            tab,
            RuntimeFailure::Refused("Ledger admission absent".into()),
        )
    })?;
    if pending.tab_id != tab {
        return Err(before_write(tab, RuntimeFailure::Superseded));
    }
    super::capture::validate_if_present(svc, tab, send_id)
        .map_err(|reason| before_write(tab, reason))?;
    engine::validate_binding(svc, &session).map_err(|error| before_write(tab, error))?;
    let input = if input.attachments.is_empty() {
        input
    } else {
        let local_paths = session
            .adapter
            .lock()
            .as_ref()
            .and_then(|adapter| adapter.agent_runtime())
            .is_some_and(|capability| capability.local_image_paths);
        let svc_clone = svc.clone();
        let tab_id = tab.to_string();
        let submit_context = context.clone();
        let thread = thread.clone();
        let send_id = pending.send_id.clone();
        crate::async_runtime::spawn_blocking(move || {
            let pad_inbox = svc_clone
                .ensure_agent_pad(&tab_id)
                .ok()
                .and_then(|pad| pad.inbox_directory().ok());
            prepare_image_input(
                input,
                local_paths,
                submit_context,
                &thread,
                &send_id,
                pad_inbox.as_deref(),
            )
        })
        .await
        .map_err(|reason| RuntimeFailure::HookFailed(reason.to_string()))
        .and_then(|result| result)
        .map_err(|reason| DeliveryError::TabBusyRefused {
            tab: tab.into(),
            detail: format!("{REJECTED_BEFORE_WRITE}: {reason}"),
        })?
    };
    engine::validate_binding(svc, &session).map_err(|error| before_write(tab, error))?;
    super::capture::validate_if_present(svc, tab, send_id)
        .map_err(|reason| before_write(tab, reason))?;
    {
        let current = session.context.lock();
        if current.epoch != context.epoch
            || current.binding_nonce != context.binding_nonce
            || current.thread_id != context.thread_id
        {
            return Err(before_write(tab, RuntimeFailure::Superseded));
        }
    }
    if context.claimed_sends.len() >= MAX_RUNTIME_BATCH
        || serde_json::to_vec(&input).map_or(true, |value| value.len() > MAX_RUNTIME_VALUE_BYTES)
    {
        return Err(before_write(
            tab,
            RuntimeFailure::Refused("Runtime input or outstanding claim limit".into()),
        ));
    }
    if let crate::service::messenger::AgentInput::Framed(frame) = &classified {
        let mut maps = session.maps.lock();
        maps.sync_active_turn(&context);
        // A digest head already recorded its own row, which is not the digest it travels in.
        if maps.routed_input(&pending.send_id, &thread).is_none() {
            maps.remember_routed_input(&pending.send_id, &thread, frame)
                .map_err(|reason| before_write(tab, RuntimeFailure::Refused(reason)))?;
        }
    }
    let origin = classified.work_origin();
    let auth_guard = super::login::verify_send_auth_authority(
        svc,
        session,
        process,
        &context,
        origin.is_owner(),
    )
    .await
    .map_err(|reason| match reason {
        RuntimeFailure::PrewriteRefused(detail) => DeliveryError::TabBusyRefused {
            tab: tab.into(),
            detail,
        },
        other => before_write(tab, other),
    })?;
    if !svc.chat_send_ledger.bind_rpc_send(
        &pending.send_id,
        SendLiveBinding {
            session_id: Some(thread.clone()),
            binding_nonce: Some(context.binding_nonce.clone()),
        },
    ) {
        return Err(DeliveryError::SubmitUnconfirmed {
            tab: tab.into(),
            detail: "Runtime send already claimed".into(),
        });
    }
    session.context.lock().claimed_sends.push(ClaimedSend {
        send_id: pending.send_id.clone(),
        thread_id: thread.clone(),
        input: input.clone(),
    });
    let before_completion = session.completions.lock().sequence();
    let submitted_turn = context.active_turn_id.clone();
    let operation = submit_operation(&context, &thread, &pending.send_id, input);
    let starts = svc.runtime_turn_starts(tab, &context.binding_nonce, context.epoch);
    let before_start = starts.sequence();
    let (result, handed_off) =
        engine::run_submit_with_guard(svc, session, process, operation, origin, auth_guard).await;
    let result = match result {
        Err(reason) if !handed_off => Err(RuntimeFailure::PrewriteRefused(match reason {
            RuntimeFailure::PrewriteRefused(reason) => reason,
            reason => format!("{REJECTED_BEFORE_WRITE}: {reason}"),
        })),
        other => other,
    };
    match &result {
        // Not a failure: the outcome is logged once when own-session evidence confirms it.
        Err(RuntimeFailure::WrittenAwaitingEvidence) => log::info!(
            "[runtime-send] tab={tab} send_id={} written; awaiting own-session delivery evidence",
            pending.send_id
        ),
        Err(failure) => log::warn!(
            "[runtime-send] tab={tab} send_id={} handed_off={handed_off} failed: {failure}",
            pending.send_id
        ),
        Ok(_) => {}
    }
    match result {
        Ok(RuntimeResult::TurnAccepted {
            thread_id,
            send_id,
            turn_id,
        }) if thread_id == thread && send_id == pending.send_id => {
            use codeterm_plugin::agent_runtime::RuntimeMidTurnReply;
            let reply_meaning = super::turn_requests::joined::reply_meaning(session);
            let open_until_evidence = joins_turn && !reply_meaning.is_delivered();
            let queued_by_agent = joins_turn && reply_meaning == RuntimeMidTurnReply::Queued;
            let asynchronous_input = open_until_evidence
                || joins_turn && super::turn_requests::completes_with_events(session);
            let joined_turn = turn_id
                .clone()
                .filter(|_| joins_turn && !asynchronous_input);
            if !asynchronous_input
                && (turn_id.is_none() || turn_id.as_ref() != submitted_turn.as_ref())
            {
                svc.arm_runtime_turn_start(
                    session,
                    context.clone(),
                    starts,
                    before_start,
                    turn_id.clone(),
                );
            }
            if let Some(turn) = turn_id.filter(|_| !asynchronous_input) {
                let mut current = session.context.lock();
                if current.epoch == context.epoch
                    && session.completions.lock().permits_receipt(
                        &thread,
                        &turn,
                        current.active_turn_id.as_deref(),
                        submitted_turn.as_deref(),
                        before_completion,
                    )
                {
                    current.active_turn_id = Some(turn);
                }
            }
            let status = if open_until_evidence {
                svc.chat_send_ledger
                    .mark_rpc_queued_by_agent(&pending.send_id)
            } else {
                svc.chat_send_ledger.mark_rpc_accepted(&pending.send_id)
            };
            if let Some(status) = status {
                svc.ui.emit(
                    "chat-send-status",
                    serde_json::to_value(status).unwrap_or_default(),
                );
            }
            if let Some(turn) = submitted_turn.filter(|_| queued_by_agent) {
                super::turn_requests::joined::await_evidence(
                    svc,
                    session,
                    process,
                    &context,
                    &pending.send_id,
                    turn,
                );
            }
            if let Some(turn) = joined_turn {
                // The agent's reply to this exact request is the evidence: it took the input in.
                super::inbound::publish_delivered(
                    svc,
                    session,
                    context.epoch,
                    &thread,
                    &turn,
                    &pending.send_id,
                )
                .await;
            }
            Ok(())
        }
        Err(RuntimeFailure::PrewriteRefused(reason)) => {
            if svc.chat_send_ledger.clear_rpc_send_after_definite_refusal(
                &pending.send_id,
                &SendLiveBinding {
                    session_id: Some(thread),
                    binding_nonce: Some(context.binding_nonce),
                },
            ) {
                session
                    .context
                    .lock()
                    .claimed_sends
                    .retain(|claim| claim.send_id != pending.send_id);
                return Err(DeliveryError::TabBusyRefused {
                    tab: tab.into(),
                    detail: reason,
                });
            }
            Err(DeliveryError::SubmitUnconfirmed {
                tab: tab.into(),
                detail: reason,
            })
        }
        Err(RuntimeFailure::WrittenAwaitingEvidence)
            if svc
                .chat_send_ledger
                .status(&pending.send_id)
                .is_some_and(|status| {
                    use crate::service::chat_send_transaction::ChatSendState;
                    matches!(status.state, ChatSendState::Written | ChatSendState::Sent)
                }) =>
        {
            Ok(())
        }
        other => {
            if let Some(status) = svc.chat_send_ledger.mark_rpc_uncertain(&pending.send_id) {
                svc.ui.emit(
                    "chat-send-status",
                    serde_json::to_value(status).unwrap_or_default(),
                );
            }
            Err(DeliveryError::SubmitUnconfirmed {
                tab: tab.into(),
                detail: match other {
                    Err(RuntimeFailure::WrittenAwaitingEvidence) => {
                        "Input was written; waiting for the agent to confirm receipt".into()
                    }
                    Err(failure) => format!("The agent may not have received the input: {failure}"),
                    Ok(_) => "The agent did not confirm that it received the input".into(),
                },
            })
        }
    }
}

pub(crate) fn send_envelope(
    svc: &ServiceContext,
    tab: &str,
    input: &crate::service::messenger::FramedDelivery,
    token: &str,
    observer: Option<crate::service::messenger::DeliveryWriteObserver>,
) -> Result<crate::service::messenger::Delivery, String> {
    super::envelope_delivery::send(svc, tab, input, token, observer)
}

#[cfg(test)]
pub(crate) fn control(
    svc: &ServiceContext,
    tab: &str,
    operation: RuntimeOperation,
) -> Result<RuntimeResult, String> {
    let session = crate::async_runtime::block_on(engine::ensure(svc, tab))
        .map_err(|error| error.to_string())?;
    let _permit =
        super::blocking::deadline(std::time::Duration::from_secs(30), session.gate.acquire())
            .map_err(|_| "Runtime permit deadline")?
            .map_err(|_| "Runtime stopped")?;
    let process = session
        .process
        .lock()
        .clone()
        .ok_or("Runtime process unavailable")?;
    let provider = svc
        .mux
        .read()
        .get_tab(tab)
        .and_then(|tab| tab.agent_type.clone())
        .ok_or("Runtime provider absent")?;
    crate::async_runtime::block_on(engine::run(svc, &provider, &session, &process, operation))
        .map_err(|error| error.to_string())
}

pub fn launch(
    svc: &ServiceContext,
    provider: &str,
    tab: &str,
    config: Value,
) -> Result<(), String> {
    launch_with_context(svc, provider, tab, config, LaunchContext::default())
}

#[derive(Default)]
pub(crate) struct LaunchContext<'a> {
    pub(crate) fork: Option<(&'a str, &'a str)>,
    pub(crate) boundary: Option<&'a std::sync::atomic::AtomicBool>,
    pub(crate) cron_owner: Option<&'a crate::agent::run_watcher::runtime_runs::CronRunAuthority>,
    pub(crate) require_signed_in: bool,
    pub(crate) regenerable_runtime_prompt: bool,
    pub(crate) native_system_prompt: Option<&'a str>,
}

pub fn is_sign_in_required_launch_error(error: &str) -> bool {
    error.contains(&RuntimeFailure::SignInRequired.to_string())
}

pub(crate) fn launch_with_context(
    svc: &ServiceContext,
    provider: &str,
    tab: &str,
    config: Value,
    LaunchContext {
        fork,
        boundary,
        cron_owner,
        require_signed_in,
        regenerable_runtime_prompt,
        native_system_prompt,
    }: LaunchContext<'_>,
) -> Result<(), String> {
    use crate::multiplexer::types::RuntimePromptSource;

    let mut config = config;
    if let Some(prompt) = native_system_prompt {
        config["systemPrompt"] = Value::String(prompt.into());
    }
    if let Some(config) = config.as_object_mut() {
        for field in ["hostSystemPrompt", "customPrompt", "promptMode"] {
            config.remove(field);
        }
    }
    let prompt_source = config["systemPrompt"]
        .as_str()
        .filter(|_| regenerable_runtime_prompt)
        .map(|prompt| RuntimePromptSource::Regenerable(RuntimePromptSource::fingerprint(prompt)));
    let nonce = if let Some(owner) = cron_owner {
        svc.capture_cron_pad(owner)?;
        owner
            .nonce()
            .ok_or("Original cron runtime nonce is absent")?
            .to_string()
    } else {
        svc.ensure_agent_pad(tab)?;
        svc.ensure_session_binding_nonce(tab)
    };
    let original = {
        let mut mux = svc.mux.write();
        if let Some(owner) = cron_owner {
            if owner.tab_id() != tab
                || !owner.matches(&mux)
                || !mux
                    .get_tab(tab)
                    .is_some_and(|target| target.agent_type.as_deref() == Some(provider))
            {
                return Err("Original cron runtime configuration authority changed".into());
            }
            let cron = svc
                .try_ext::<crate::CronState>()
                .ok_or("Cron runtime state absent")?;
            if !cron.lock().run_is_active(owner.job_id(), owner.run_id()) {
                return Err("Original cron run ended before runtime configuration".into());
            }
        }
        let target = mux.get_tab_mut(tab).ok_or("Runtime tab absent")?;
        target.agent_type = Some(provider.into());
        target.agent_runtime_config = Some(config);
        target.restorable_launch.runtime_prompt_source = prompt_source;
        target.session_binding_nonce = Some(nonce.clone());
        target.chat_view = true;
        target.clone()
    };
    super::authority::record_spawn(svc, tab, provider, &nonce)?;
    let run_owner = svc.run_watcher.runtime_start_owner(tab, &nonce);
    let retained_cron = cron_owner.and_then(|owner| {
        svc.run_watcher
            .capture_cron_runtime_start(svc, owner, &original)
    });
    if let Some(boundary) = boundary {
        boundary.store(true, std::sync::atomic::Ordering::Release);
    }
    let result = if cron_owner.is_some() {
        let outcome = crate::async_runtime::block_on(engine::ensure_expected_observed(
            svc, tab, &nonce, fork,
        ));
        match retained_cron {
            Some(retained) => svc
                .run_watcher
                .runtime_rejected_before_acquisition(svc, retained, &original, fork, outcome),
            None => outcome.into_result(),
        }
    } else {
        crate::async_runtime::block_on(async {
            match fork {
                Some((source_thread_id, turn_id)) => {
                    engine::ensure_fork(svc, tab, source_thread_id, turn_id).await
                }
                None => engine::ensure(svc, tab).await,
            }
        })
    }
    .or_else(|error| {
        if !require_signed_in
            && fork.is_none()
            && cron_owner.is_none_or(|owner| owner.matches(&svc.mux.read()))
        {
            engine::login_pending_session(svc, tab, error)
        } else {
            Err(error)
        }
    })
    .and_then(|session| {
        if cron_owner.is_some() && session.context.lock().binding_nonce != nonce {
            return Err(RuntimeFailure::Superseded);
        }
        Ok(session)
    })
    .map(|_| ())
    .map_err(|error| {
        if let Some(owner) = cron_owner {
            let _ = svc
                .run_watcher
                .runtime_ended_start_result(svc, owner, &original, &error);
        } else if let Some(kind) = run_owner.as_ref() {
            let _ = svc
                .run_watcher
                .runtime_start_result(svc, tab, &nonce, kind, &error);
        }
        format!("Runtime tab {tab} degraded: {error}")
    });
    if fork.is_none() {
        svc.emit_state_changed(MuxEmitCause::TabLifecycle);
    }
    result
}

pub fn snapshot(
    svc: &ServiceContext,
    tab: &str,
) -> Result<(Arc<Session>, Vec<crate::agent::chat_types::ChatMsg>), String> {
    let started = std::time::Instant::now();
    let cached = engine::for_tab(tab).filter(|session| {
        (session
            .thread_loaded
            .load(std::sync::atomic::Ordering::Acquire)
            || engine::session_load_refused(svc, session))
            && engine::validate_binding(svc, session).is_ok()
    });
    let ensured = match cached {
        Some(session) => Ok(session),
        None => crate::async_runtime::block_on(engine::ensure(svc, tab)),
    };
    log::debug!(
        "[chat-attach] tab={tab} phase=ensure elapsed_ms={} ok={}",
        started.elapsed().as_millis(),
        ensured.is_ok()
    );
    let session = ensured
        .or_else(|error| engine::login_pending_session(svc, tab, error))
        .map_err(|error| error.to_string())?;
    let reading = std::time::Instant::now();
    let items = session.cache.lock().snapshot();
    log::debug!(
        "[chat-attach] tab={tab} phase=cache_read elapsed_ms={} rows={}",
        reading.elapsed().as_millis(),
        items.len()
    );
    Ok((session, items))
}

/// What a tab's chat shows on attach, and the binding those rows belong to.
pub struct AttachedTranscript {
    pub messages: Vec<crate::agent::chat_types::ChatMsg>,
    pub thread_id: Option<String>,
    pub binding_nonce: Option<String>,
}

/// Item offset of the first loaded row when older ones lie in this host's session log. Log rows
/// count down from here, newest first, so neither a rotated log nor a new row moves an offset.
const LOGGED_ROWS_END: u64 = 1 << 40;

impl AttachedTranscript {
    pub fn first_offset(&self, svc: &ServiceContext, tab: &str) -> u64 {
        let agent_kept = engine::for_tab(tab)
            .zip(self.messages.first())
            .and_then(|(session, row)| session.older_history.offset_of(&session, &row.id));
        if let Some(offset) = agent_kept {
            return offset;
        }
        let host_kept = || {
            let provider = svc.mux.read().get_tab(tab)?.agent_type.clone()?;
            svc.agent_registry
                .with_provider(&provider, |adapter| adapter.agent_runtime())
                .flatten()
        };
        // Rows are numbered from zero, so a higher first number means older ones existed.
        if self.messages.first().is_some_and(|row| row.seq > 0)
            && host_kept().is_some_and(|capability| super::transcript::enabled(&capability))
        {
            LOGGED_ROWS_END
        } else {
            0
        }
    }
}

/// Brings rows above `before` into memory when only the agent can read them back. Answers whether
/// it still holds older ones, or `None` when this chat is paged another way.
pub fn load_older(svc: &ServiceContext, tab: &str, before: u64) -> Result<Option<bool>, String> {
    let Some(session) = engine::for_tab(tab) else {
        return Ok(None);
    };
    if session.older_history.front(&session).is_none() {
        // This offset was given out before a restart, and the new replay has not counted its rows yet.
        let start = engine::backfill::older::STARTUP_ROWS_START;
        let counted_before = (start / 2..=start).contains(&before);
        let loading = session.cache.lock().backfill() == super::model::HistoryBackfill::Loading;
        return if counted_before && loading {
            Err("Older messages are still loading".into())
        } else {
            Ok(None)
        };
    }
    crate::async_runtime::block_on(engine::backfill::older::load(svc, tab, &session, before))
        .map_err(|reason| match reason {
            RuntimeFailure::Superseded => {
                "Older messages can be loaded once the agent is running again".to_string()
            }
            reason => format!("Older messages could not be loaded: {reason}"),
        })?;
    Ok(session.older_history.front(&session).map(|(_, more)| more))
}

/// The page of logged rows ending `skip` rows above what `attached` holds.
pub fn older_transcript(
    svc: &ServiceContext,
    tab: &str,
    attached: &AttachedTranscript,
    skip: usize,
) -> Result<super::transcript::OlderRows, String> {
    let target = || {
        let mux = svc.mux.read();
        let target = mux.get_tab(tab)?;
        Some((
            target.agent_type.clone()?,
            target.agent_session_id.clone()?,
            target.session_binding_nonce.clone(),
            target.cwd.clone().unwrap_or_default(),
        ))
    };
    let bound = target().ok_or("Tab has no transcript")?;
    let (provider, thread, nonce, cwd) = &bound;
    if attached.thread_id.as_ref() != Some(thread) || &attached.binding_nonce != nonce {
        return Err("Transcript binding changed during history read".into());
    }
    let mut page = super::transcript::older_thread_rows(provider, thread, &attached.messages, skip)
        .map_err(|error| format!("Session log unreadable: {error}"))?;
    crate::service::tab_chat::runtime_stored::bootstrap_origin::restore(
        tab,
        provider,
        thread,
        cwd,
        &mut page.messages,
    );
    if target().as_ref() != Some(&bound) {
        return Err("Transcript binding changed during history read".into());
    }
    Ok(page)
}

/// Reading history never needs a live runtime: when this tab's runtime cannot
/// load, the rows come from what this host kept for the tab's bound session.
pub fn attach_transcript(svc: &ServiceContext, tab: &str) -> Result<AttachedTranscript, String> {
    match snapshot(svc, tab) {
        Ok((session, messages)) => {
            let context = session.context.lock().clone();
            Ok(AttachedTranscript {
                messages,
                thread_id: context.thread_id,
                binding_nonce: Some(context.binding_nonce),
            })
        }
        Err(error) => kept_transcript(svc, tab).ok_or(error),
    }
}

fn kept_transcript(svc: &ServiceContext, tab: &str) -> Option<AttachedTranscript> {
    let (provider, thread, nonce) = {
        let mux = svc.mux.read();
        let target = mux.get_tab(tab)?;
        (
            target.agent_type.clone()?,
            target
                .agent_session_id
                .clone()
                .filter(|thread| !thread.is_empty())?,
            target.session_binding_nonce.clone(),
        )
    };
    let cached = engine::for_tab(tab)
        .filter(|session| {
            session.provider == provider
                && session.context.lock().thread_id.as_deref() == Some(thread.as_str())
        })
        .map(|session| session.cache.lock().snapshot())
        .filter(|rows| !rows.is_empty());
    let messages = match cached {
        Some(rows) => rows,
        None => {
            let capability = svc
                .agent_registry
                .with_provider(&provider, |adapter| adapter.agent_runtime())
                .flatten()?;
            match super::transcript::kept_rows(&provider, &thread, &capability) {
                Ok(Some(rows)) => rows,
                Ok(None) => match super::transcript::fallback_rows(&provider, &thread) {
                    Ok(Some(rows)) => rows,
                    Ok(None) => return None,
                    Err(error) => {
                        log::warn!(
                            "[chat-attach] tab={tab} fallback transcript unreadable: {error}"
                        );
                        return None;
                    }
                },
                Err(error) => {
                    log::warn!("[chat-attach] tab={tab} kept transcript unreadable: {error}");
                    return None;
                }
            }
        }
    };
    let current = svc.mux.read().get_tab(tab).is_some_and(|target| {
        target.agent_type.as_deref() == Some(provider.as_str())
            && target.agent_session_id.as_deref() == Some(thread.as_str())
            && target.session_binding_nonce == nonce
    });
    current.then_some(AttachedTranscript {
        messages,
        thread_id: Some(thread),
        binding_nonce: nonce,
    })
}

#[cfg(test)]
mod tests;

pub fn interrupt(svc: &ServiceContext, tab: &str) -> Result<(), String> {
    super::controls::interrupt(svc, tab).map(|_| ())
}
