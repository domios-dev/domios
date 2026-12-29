use super::super::engine::{self, Session};
use super::super::events::{self, RuntimeEvent};
use super::super::model::{RuntimeFailure, RuntimePhase};
use crate::service::tab_chat::runtime_stored::bootstrap_origin;
use crate::service::MuxEmitCause;
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::*;
use std::sync::Arc;

#[path = "apply/origin.rs"]
mod origin;
#[path = "apply/withdrawal.rs"]
mod withdrawal;
use origin::{project_reply_item, PublishOrigin};
pub(in crate::service::agent_runtime) use origin::{
    publish_events, publish_guarded_events, publish_host_rows, publish_live_events,
    publish_turn_reply,
};
use withdrawal::settle_withdrawn;

async fn publish_with_origin(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    events: Vec<AgentRuntimeEvent>,
    at: u64,
    origin: PublishOrigin<'_>,
) -> Result<(), RuntimeFailure> {
    let live = matches!(origin, PublishOrigin::RuntimeNotification);
    let context = session.context.lock().clone();
    if context.epoch != epoch {
        return Err(RuntimeFailure::Superseded);
    }
    engine::validate_binding(svc, session)?;
    origin.check()?;
    // Reported after the loop: one unsaved event must not drop the turn end behind it.
    let mut incomplete =
        super::super::turn_requests::publish_written_inputs(svc, session, epoch).await;
    {
        let current = session.context.lock();
        session.maps.lock().sync_active_turn(&current);
    }
    let evidence = super::super::model::validated_evidence(&context.claimed_sends, &events);
    bootstrap_origin::observe(&context, &session.provider, &events).await;
    let reply_claim = origin.reply_claim(&context, &session.provider);
    let enriched = events
        .into_iter()
        .map(|event| HostAgentRuntimeEvent { at, event })
        .collect::<Vec<_>>();
    validate_host_runtime_events(&context, &enriched)
        .map_err(|reason| RuntimeFailure::Refused(reason.to_string()))?;
    if !enriched.is_empty() {
        svc.ext::<crate::usage::TabActivity>().mark(&context.tab_id);
    }
    let mut run_completed = false;
    let mut completed_suggestion_turn: Option<(String, String)> = None;
    let mut run_chat_item = false;
    for event in enriched {
        if session.context.lock().epoch != epoch {
            return Err(RuntimeFailure::Superseded);
        }
        engine::validate_binding(svc, session)?;
        origin.check()?;
        if let AgentRuntimeEvent::SendWithdrawn {
            thread_id,
            send_id,
            turn_id,
        } = &event.event
        {
            settle_withdrawn(svc, session, &context, thread_id, send_id, turn_id).await;
            continue;
        }
        if matches!(&event.event, AgentRuntimeEvent::SendEvidence { send_id, item_id, .. } if !evidence.contains(&(send_id.clone(), item_id.clone())))
        {
            continue;
        }
        if let AgentRuntimeEvent::SendEvidence {
            send_id,
            thread_id,
            turn_id,
            ..
        } = &event.event
        {
            if !super::super::turn_requests::evidence_with_reply(
                session,
                send_id,
                thread_id,
                turn_id,
                origin.settling_request(),
            ) {
                continue;
            }
        }
        let append = matches!(
            &event.event,
            AgentRuntimeEvent::ChatItemAppend { .. } | AgentRuntimeEvent::ChatItemPatch { .. }
        );
        let loading = matches!(
            session.state.lock().phase,
            super::super::model::RuntimePhase::Loading
        );
        let mut runtime = if append {
            let mut maps = session.maps.lock();
            maps.ensure_epoch(epoch);
            let Some(mut runtime) = events::translate_with_items(&event.event, &mut maps, loading)
            else {
                continue;
            };
            // Streaming content appends or patches mutate the row, so any prior fork_cursor is stale.
            if let RuntimeEvent::ItemUpdated { item, .. } = &mut runtime {
                item.fork_cursor = None;
            }
            events::fold(&mut maps, epoch, &runtime);
            runtime
        } else {
            events::translate(&event.event)
        };
        if let RuntimeEvent::ItemUpdated { item, .. } = &mut runtime {
            item.runtime_source_item_id = None;
            crate::service::tab_chat::fork_history::sanitize_row_fork_cursor(item);
            bootstrap_origin::clear(item);
            super::super::model::omit_user_image_data(item);
        }
        let project_bootstrap = match &runtime {
            RuntimeEvent::ItemUpdated { item, .. } => {
                bootstrap_origin::allows_projection(&context, &session.provider, item, &evidence)
            }
            _ => true,
        };
        let written = project_bootstrap
            .then(|| {
                let mut maps = session.maps.lock();
                maps.project_written_item(&runtime, &evidence)
                    .or_else(|| project_reply_item(&maps, reply_claim?, &event.event, &runtime))
            })
            .flatten();
        if matches!(origin, PublishOrigin::TurnReply { settles: false, .. })
            && matches!(
                &runtime,
                RuntimeEvent::TurnUpdated {
                    thread_id,
                    state: RuntimeTurnState::Idle,
                    ..
                } if context.thread_id.as_ref() == Some(thread_id)
            )
        {
            // A non-settling submit reply cannot end the running turn or consume its completion.
            continue;
        }
        if !super::turn_lifecycle::prepare(svc, session, at, &mut runtime) {
            continue;
        }
        if let Some(written) = written {
            runtime = written;
            events::fold(&mut session.maps.lock(), epoch, &runtime);
        } else {
            if !append {
                events::fold(&mut session.maps.lock(), epoch, &runtime);
            }
            if project_bootstrap {
                session
                    .maps
                    .lock()
                    .project_routed_item(&mut runtime, &evidence);
            }
        }
        if let RuntimeEvent::ItemUpdated { item, .. } = &mut runtime {
            if project_bootstrap {
                bootstrap_origin::mark(&context, &session.provider, item);
            } else {
                bootstrap_origin::clear(item);
            }
        }
        if let RuntimeEvent::RequestUpdated {
            thread_id,
            item_id: Some(item_id),
            questions: Some(questions),
            response: Some(response),
            ..
        } = &runtime
        {
            let record = super::super::questions::QuestionRecord {
                thread_id: thread_id.clone(),
                item_id: item_id.clone(),
                questions: questions.clone(),
                response: response.clone(),
                created_at: at,
                resolved: None,
            };
            let owner = svc.clone();
            let tab = context.tab_id.clone();
            let saved = tokio::task::spawn_blocking(move || {
                owner
                    .pending_delivery_payloads
                    .user_sends
                    .persist_runtime_question(&tab, record)
            })
            .await
            .map_err(|reason| reason.to_string())
            .and_then(|questions| questions)
            .and_then(|questions| {
                super::super::question_delivery::publish(svc, &context.tab_id, session, questions)
            })
            .map_err(RuntimeFailure::HookFailed);
            incomplete = incomplete.and(saved);
        }
        if let RuntimeEvent::RateLimitsUpdated {
            rate_limits,
            source,
            resets,
            account_credits,
            ..
        } = &runtime
        {
            let projected = super::super::projections::rate_limits(
                svc,
                session,
                rate_limits.clone(),
                *source,
                resets.clone(),
                account_credits.clone(),
                at,
            )
            .await;
            incomplete = incomplete.and(projected);
        }
        if let (
            Some(request),
            RuntimeEvent::TurnUpdated {
                thread_id,
                turn_id: Some(turn),
                state: RuntimeTurnState::Idle,
                detail: Some(detail @ (RuntimeTurnDetail::Interrupted | RuntimeTurnDetail::Failed)),
                ..
            },
        ) = (origin.settling_request(), &runtime)
        {
            if !evidence.iter().any(|(send, _)| send == request.send_id()) {
                incomplete = incomplete.and(
                    super::super::turn_requests::settle_stopped_reply(
                        svc,
                        session,
                        request,
                        thread_id,
                        turn,
                        *detail == RuntimeTurnDetail::Interrupted,
                    )
                    .await,
                );
            }
        }
        events::observe(&mut session.context.lock(), &runtime);
        super::super::projections::observe_rate_limit_reset(svc, session, &runtime, at);
        // Reads the turn before anything below records its completion.
        let stall = super::super::parent_push::candidate(svc, session, &runtime);
        let retry = super::super::capacity_retry::observe(svc, session, &runtime, at).await;
        super::super::controls::observe_event(session, &runtime);
        let send_id = match &runtime {
            RuntimeEvent::EvidenceUpdated { send_id, .. } => Some(send_id.clone()),
            _ => None,
        };
        let evidence_for_continuation = match &runtime {
            RuntimeEvent::EvidenceUpdated {
                thread_id,
                send_id,
                turn_id,
                ..
            } if Some(thread_id) == context.thread_id.as_ref() => {
                Some((thread_id.clone(), send_id.clone(), turn_id.clone()))
            }
            _ => None,
        };
        let completed_turn = match &runtime {
            RuntimeEvent::TurnUpdated {
                thread_id,
                turn_id: Some(turn),
                state: RuntimeTurnState::Idle,
                detail,
                ..
            } if Some(thread_id) == context.thread_id.as_ref()
                && super::super::model::accepts_turn_transition(
                    session.context.lock().active_turn_id.as_deref(),
                    Some(turn),
                    &RuntimeTurnState::Idle,
                ) =>
            {
                let suggestable = live
                    && !matches!(
                        detail,
                        Some(RuntimeTurnDetail::Failed | RuntimeTurnDetail::Interrupted)
                    );
                Some((thread_id.clone(), turn.clone(), suggestable))
            }
            _ => None,
        };
        let idle_turn_for_continuation = match &runtime {
            RuntimeEvent::TurnUpdated {
                thread_id,
                turn_id,
                state: RuntimeTurnState::Idle,
                detail,
                ..
            } if Some(thread_id) == context.thread_id.as_ref()
                && super::super::model::accepts_turn_transition(
                    session.context.lock().active_turn_id.as_deref(),
                    turn_id.as_deref(),
                    &RuntimeTurnState::Idle,
                ) =>
            {
                Some((thread_id.clone(), turn_id.clone(), *detail))
            }
            _ => None,
        };
        let chat_item = matches!(runtime, RuntimeEvent::ItemUpdated { .. });
        incomplete = incomplete.and(retry);
        let handling = match &runtime {
            RuntimeEvent::EvidenceUpdated {
                thread_id,
                turn_id,
                send_id,
                ..
            } if Some(thread_id) == context.thread_id.as_ref() => svc
                .chat_send_ledger
                .neighbor_message_for_send(send_id)
                .map(|message| {
                    (
                        thread_id.clone(),
                        turn_id.clone(),
                        Some(message),
                        session.context.lock().active_turn_id.as_ref() == Some(turn_id),
                        session.completions.lock().contains(thread_id, turn_id),
                    )
                }),
            RuntimeEvent::TurnUpdated {
                thread_id,
                turn_id: Some(turn),
                state,
                ..
            } if Some(thread_id) == context.thread_id.as_ref() => Some((
                thread_id.clone(),
                turn.clone(),
                None,
                matches!(
                    state,
                    RuntimeTurnState::Working | RuntimeTurnState::NeedsInput
                ),
                matches!(state, RuntimeTurnState::Idle),
            )),
            _ => None,
        };
        if let Some((thread, turn, message, working, finished)) = handling {
            use codeterm_wire::api_contracts::State;
            let failed = matches!(
                &runtime,
                RuntimeEvent::TurnUpdated {
                    detail: Some(RuntimeTurnDetail::Failed),
                    ..
                }
            );
            let state = if failed {
                State::Failed
            } else if finished {
                State::NoReply
            } else if working {
                State::Working
            } else {
                State::DeliveredToConcierge
            };
            if let Err(error) = svc
                .neighbors()
                .neighbor_runtime_handling_event(
                    &context.tab_id,
                    &context.binding_nonce,
                    &thread,
                    &turn,
                    message.as_deref(),
                    state,
                )
                .await
            {
                log::debug!("[neighbors] incoming runtime handling: {error}");
            }
        }
        apply(svc, session, epoch, at, runtime, origin, &evidence);
        if let Some((thread, send, turn)) = evidence_for_continuation {
            let owner = svc.clone();
            let tab = context.tab_id.clone();
            let _ = tokio::task::spawn_blocking(move || {
                super::super::user_delivery::bind_turn_from_evidence(
                    &owner, &tab, &thread, &send, &turn,
                );
            })
            .await;
        }
        if let Some((thread, turn, detail)) = idle_turn_for_continuation {
            let owner = svc.clone();
            let tab = context.tab_id.clone();
            let _ = tokio::task::spawn_blocking(move || {
                super::super::user_delivery::on_turn_ended(
                    &owner,
                    &tab,
                    &thread,
                    turn.as_deref(),
                    detail,
                );
            })
            .await;
        }
        if let Some(stall) = stall {
            super::super::parent_push::dispatch(svc, session, stall);
        }
        if let Some((thread, turn, suggestable)) = completed_turn {
            if session.completions.lock().contains(&thread, &turn) {
                run_completed = true;
                if suggestable {
                    super::super::idle_compaction::arm(svc, session);
                    if crate::service::prompt_suggestions::provider_supports_native_prompt_suggestions(
                        session,
                    ) {
                        crate::service::prompt_suggestions::prepare_native_turn_completed(
                            svc,
                            &context.tab_id,
                            session,
                            &context.binding_nonce,
                            context.epoch,
                            &thread,
                            &turn,
                        );
                    } else {
                        completed_suggestion_turn = Some((thread, turn));
                    }
                } else {
                    svc.clear_prompt_suggestion(&context.tab_id);
                }
            }
        }
        run_chat_item |= chat_item;
        if let Some(status) = send_id
            .as_ref()
            .and_then(|id| svc.chat_send_ledger.status(id))
        {
            let owner = svc.clone();
            let saved = tokio::task::spawn_blocking(move || {
                owner
                    .pending_delivery_payloads
                    .user_sends
                    .persist_runtime_status(&status)?;
                super::super::envelope_delivery::record_write(&owner, &status)
            })
            .await
            .map_err(|reason| reason.to_string())
            .and_then(|saved| saved)
            .map_err(RuntimeFailure::HookFailed);
            if saved.is_err() {
                incomplete = incomplete.and(saved);
                continue;
            }
        }
        if let Some(head) = &send_id {
            super::super::inbound::confirm_digest_members(svc, session, &context, head).await;
        }
    }
    if run_completed {
        super::super::transcript::persist(session).await;
        if let Some((thread_id, turn_id)) = completed_suggestion_turn {
            crate::service::prompt_suggestions::on_runtime_turn_completed(
                svc,
                &context.tab_id,
                session,
                &thread_id,
                &turn_id,
            );
        }
        let owner = svc.clone();
        let session = Arc::clone(session);
        let tab_id = context.tab_id.clone();
        let ingested = tokio::task::spawn_blocking(move || {
            let current_epoch = session.context.lock().epoch;
            if current_epoch == epoch && engine::validate_binding(&owner, &session).is_ok() {
                owner.request_kpi_usage_ingest(&tab_id);
            }
        })
        .await
        .map_err(|reason| RuntimeFailure::HookFailed(reason.to_string()));
        incomplete = incomplete.and(ingested);
    } else if run_chat_item {
        super::super::transcript::archive_tick(session);
    }
    if (run_completed || run_chat_item) && svc.run_watcher.has_runtime_run(&context.tab_id) {
        let owner = svc.clone();
        let binding = session.context.lock().clone();
        let _ = tokio::task::spawn_blocking(move || {
            if run_completed {
                owner.run_watcher.runtime_turn_completed(&owner, &binding);
            } else {
                owner.run_watcher.check_runtime_completion(&owner, &binding);
            }
        })
        .await;
    }
    incomplete
}

fn apply(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    at: u64,
    event: RuntimeEvent,
    origin: PublishOrigin<'_>,
    evidence: &std::collections::HashSet<(String, Option<String>)>,
) {
    let live = matches!(origin, PublishOrigin::RuntimeNotification);
    let context = session.context.lock().clone();
    if context.epoch != epoch
        || engine::validate_binding(svc, session).is_err()
        || origin.check_event(session, &event).is_err()
    {
        return;
    }
    let owned = |thread: &str| context.thread_id.as_deref() == Some(thread);
    let mut mux_changed = false;
    match event {
        RuntimeEvent::AuthenticationDeclared { authentication } => {
            use codeterm_plugin::agent_runtime::RuntimeAuthenticationState;
            *session.auth.lock() = match authentication.state {
                RuntimeAuthenticationState::Authenticated => RuntimeAuthState::SignedIn,
                RuntimeAuthenticationState::NeedsAuth => RuntimeAuthState::SignedOut,
                _ => RuntimeAuthState::Unknown,
            };
            engine::publish(svc, &context.tab_id, session);
            mux_changed = true;
        }
        RuntimeEvent::Notice { thread_id, message } if owned(&thread_id) => {
            super::super::declared_controls::notice(svc, session, message);
            mux_changed = true;
        }
        RuntimeEvent::SessionUpdated {
            login: Some(login), ..
        } => {
            super::super::login::apply(svc, session, epoch, login);
            mux_changed = true;
        }
        RuntimeEvent::SessionUpdated {
            auth: Some(state),
            billing_mode,
            detail,
            ..
        } => {
            super::super::projections::billing(svc, session, billing_mode.unwrap_or_default(), at);
            let authority = super::super::login::parse_runtime_auth_authority(
                svc,
                session,
                &state,
                billing_mode,
                detail.as_deref(),
            );
            let authority_changed = {
                let mut login = session.login.lock();
                let changed = login.auth_authority != authority;
                if let Some(authority) = authority.as_ref() {
                    super::super::login::account::observe(&mut login, authority);
                    login.auth_authority_seq = login.auth_authority_seq.saturating_add(1);
                }
                if authority.is_some() {
                    if let Some(check) = super::super::login::shareable_check(detail.as_deref()) {
                        login.shared_check = Some(check);
                    }
                }
                login.auth_authority = authority;
                changed
            };
            let previous = std::mem::replace(&mut *session.auth.lock(), state.clone());
            let loaded = session
                .thread_loaded
                .load(std::sync::atomic::Ordering::Acquire);
            if super::super::provider_commands::models_may_differ(
                &previous,
                &state,
                authority_changed,
                loaded,
            ) {
                super::super::provider_commands::refresh_models(svc, session);
            }
            if matches!(state, RuntimeAuthState::SignedIn)
                && matches!(previous, RuntimeAuthState::SignedOut)
            {
                if session
                    .thread_loaded
                    .load(std::sync::atomic::Ordering::Acquire)
                {
                    if let Some(thread) = &context.thread_id {
                        session.state.lock().load(epoch, thread);
                    }
                } else {
                    session.state.lock().phase = RuntimePhase::Loading;
                }
                engine::publish(svc, &context.tab_id, session);
                mux_changed = true;
            } else if authority_changed && !matches!(state, RuntimeAuthState::SignedOut) {
                engine::publish(svc, &context.tab_id, session);
                mux_changed = true;
            }
            if matches!(state, RuntimeAuthState::SignedOut) {
                log::debug!(
                    "[runtime-auth] tab={} sign-in pending (authority_present={})",
                    context.tab_id,
                    session.login.lock().auth_authority.is_some()
                );
                session
                    .state
                    .lock()
                    .degrade(epoch, &RuntimeFailure::SignInRequired);
                engine::publish(svc, &context.tab_id, session);
                mux_changed = true;
            }
        }
        RuntimeEvent::ItemUpdated {
            thread_id,
            mut item,
        } if owned(&thread_id) => {
            if !matches!(origin, PublishOrigin::HostRows) {
                super::super::turn_requests::observe_item(svc, session, &context, &item);
                if !matches!(session.state.lock().phase, RuntimePhase::Loading) {
                    super::compaction::observe_error_item(svc, session, epoch, &item);
                }
            }
            if item.tool_name.as_deref() == Some("update_plan") {
                let owner = svc.clone();
                let tab = context.tab_id.clone();
                let plan_item = item.clone();
                crate::async_runtime::spawn_blocking(move || {
                    owner.update_runtime_plan_checklist(&tab, &plan_item);
                });
            }
            if live {
                if crate::service::background_work::observe_runtime_item(svc, &context, &item) {
                    session.control_changes.send_replace(());
                }
                if let Some(outcome) =
                    crate::service::worker_ack::ack_failure::ack_tool_outcome(&item)
                {
                    let owner = svc.clone();
                    let tab = context.tab_id.clone();
                    crate::async_runtime::spawn_blocking(move || {
                        owner.record_worker_ack_tool_outcome(&tab, &outcome);
                    });
                }
            }
            let public = svc.require_public_transcript_tab(&context.tab_id).is_ok();
            let origin = if public
                && live
                && cfg!(debug_assertions)
                && crate::paths::is_dev_instance()
            {
                let started = std::time::Instant::now();
                super::super::model::responsiveness::binding(
                    &context.tab_id, Some(&thread_id), Some(&context.binding_nonce),
                ).and_then(|trace| {
                    let origin = crate::service::tab_chat::structured_sink::live_runtime_origin(
                        live, &context, &session.context.lock(), &thread_id, &item,
                    );
                    trace.mark("live_origin", Some(&item.id), serde_json::json!({
                        "eligible":origin.is_some(), "observer_ns":started.elapsed().as_nanos().min(u64::MAX as u128) as u64,
                    }));
                    origin
                })
            } else {
                None
            };
            let terminal_maps = (item.kind == "tool_call"
                && item.tool_background_task_id.is_some())
            .then(|| session.maps.lock());
            if let Some(maps) = &terminal_maps {
                maps.project_terminal_output(&thread_id, &mut item);
            }
            let (shown, cursor) = {
                let mut cache = session.cache.lock();
                let shown = cache.show_live(item, at);
                let cursor = shown.as_ref().map(|item| cache.items_cursor_for(item));
                (shown, cursor)
            };
            let Some(item) = shown.filter(|_| public) else {
                return;
            };
            crate::flow_trace::SourceCursor::rpc(
                &context.tab_id,
                &session.provider,
                &thread_id,
                Some(&context.binding_nonce),
                &item,
            );
            crate::service::tab_chat::structured_sink::emit_live_runtime_chat_msg(
                svc.ui.as_ref(),
                &context.tab_id,
                &item,
                cursor.as_deref(),
                Some(&thread_id),
                Some(&context.binding_nonce),
                origin.as_ref(),
            );
            drop(terminal_maps);
        }
        RuntimeEvent::EvidenceUpdated {
            item_id,
            thread_id,
            send_id,
            turn_id,
        } if owned(&thread_id) => {
            if !context
                .claimed_sends
                .iter()
                .any(|claim| claim.send_id == send_id && claim.thread_id == thread_id)
            {
                return;
            }
            svc.chat_send_ledger.trace_rpc_turn(
                &context.tab_id,
                &thread_id,
                &context.binding_nonce,
                &send_id,
                &turn_id,
                &session.provider,
            );
            let row = item_id.or_else(|| {
                super::super::turn_requests::joined::written_row(session, &thread_id, &send_id)
            });
            if let Some(status) = svc.chat_send_ledger.confirm_rpc_send(
                &context.tab_id,
                &thread_id,
                &context.binding_nonce,
                &send_id,
                row.as_deref(),
            ) {
                session
                    .context
                    .lock()
                    .claimed_sends
                    .retain(|claim| claim.send_id != send_id);
                session.maps.lock().take_evidence(&send_id);
                svc.ui.emit(
                    "chat-send-status",
                    serde_json::to_value(status).unwrap_or_default(),
                );
                let consumed = {
                    let mut mux = svc.mux.write();
                    let pending = mux
                        .get_tab_mut(&context.tab_id)
                        .and_then(|tab| tab.pending_delivery.as_mut());
                    pending
                        .filter(|pending| pending.send_id() == Some(send_id.as_str()))
                        .is_some_and(|pending| {
                            pending.state().is_accepted() || pending.confirm_strong().is_ok()
                        })
                };
                if consumed {
                    let _ = svc.cleanup_confirmed_pending_delivery(&context.tab_id);
                    mux_changed = true;
                }
                log::info!(
                    "[runtime-send] tab={} send_id={send_id} turn={turn_id} delivered: own-session evidence confirmed",
                    context.tab_id
                );
                let (owner, delivered_send) = (svc.clone(), send_id.clone());
                drop(crate::async_runtime::spawn_blocking(move || {
                    super::super::inbound::persist_outcome(&owner, &delivered_send);
                }));
                session.control_changes.send_replace(());
            }
        }
        RuntimeEvent::TurnUpdated {
            thread_id,
            turn_id,
            state,
            detail,
            status_line,
            started_at,
            completed_at,
            ..
        } if owned(&thread_id) => {
            if !super::super::model::accepts_turn_transition(
                context.active_turn_id.as_deref(),
                turn_id.as_deref(),
                &state,
            ) {
                return;
            }
            // Read compaction before observe_turn_update clears it on Idle.
            let was_compacting = session.compaction.lock().is_compacting(epoch);
            let approval = detail == Some(RuntimeTurnDetail::AwaitingApproval);
            let chat_backend = (approval || matches!(state, RuntimeTurnState::Idle))
                && svc
                    .mux
                    .read()
                    .get_tab(&context.tab_id)
                    .is_some_and(|tab| tab.is_chat_backend());
            super::super::turn_requests::boundary::observe_turn_update(
                svc,
                session,
                &context,
                &state,
                detail,
                turn_id.as_deref(),
            );
            let mut completed_live_turn = false;
            match state {
                RuntimeTurnState::Working => {
                    if super::super::turn_requests::opens_own_turn(
                        session,
                        &context,
                        turn_id.as_deref(),
                    ) {
                        session
                            .prompts_cancelled
                            .store(false, std::sync::atomic::Ordering::Release);
                        super::super::client_bridge::begin_turn(&context);
                    }
                    if let Some(turn) = turn_id.as_deref() {
                        svc.runtime_turn_starts(
                            &context.tab_id,
                            &context.binding_nonce,
                            context.epoch,
                        )
                        .observe(turn);
                    }
                    let request_start = super::super::turn_requests::started_at(
                        session,
                        &context,
                        turn_id.as_deref(),
                    );
                    // Keep a begin_turn wall stamp until this turn id binds.
                    let same_turn = context.active_turn_id == turn_id
                        || (context.active_turn_id.is_none()
                            && session.state.lock().active_turn_started_at_ms.is_some());
                    session
                        .state
                        .lock()
                        .working(same_turn, at, request_start.or(started_at))
                }
                RuntimeTurnState::Idle => {
                    if chat_backend {
                        super::super::prompt_answers::expire(svc, session, &context);
                    }
                    super::super::turn_requests::retire_refused_claims(
                        session,
                        &context,
                        turn_id.as_deref(),
                    );
                    if context.active_turn_id.is_some()
                        && !super::super::turn_requests::submit_owns_turn(session)
                    {
                        let interrupted = matches!(detail, Some(RuntimeTurnDetail::Interrupted));
                        let thread_claims: Vec<String> = session
                            .context
                            .lock()
                            .claimed_sends
                            .iter()
                            .filter(|claim| claim.thread_id == thread_id)
                            .map(|claim| claim.send_id.clone())
                            .collect();
                        let unproven: Vec<String> = thread_claims
                            .into_iter()
                            .filter(|send_id| {
                                !evidence.iter().any(|(id, _)| id == send_id)
                                    && svc.chat_send_ledger.status(send_id).is_some_and(|status| {
                                        status.state
                                            == crate::service::chat_send_transaction::ChatSendState::Written
                                    })
                            })
                            .collect();
                        if !unproven.is_empty() {
                            session
                                .context
                                .lock()
                                .claimed_sends
                                .retain(|claim| !unproven.contains(&claim.send_id));
                            for send_id in unproven {
                                if let Some(status) = svc
                                    .chat_send_ledger
                                    .note_rpc_turn_ended_unproven(&send_id, interrupted)
                                {
                                    svc.ui.emit(
                                        "chat-send-status",
                                        serde_json::to_value(status).unwrap_or_default(),
                                    );
                                    let (owner, runtime, ctx, send) = (
                                        svc.clone(),
                                        Arc::clone(session),
                                        context.clone(),
                                        send_id,
                                    );
                                    drop(crate::async_runtime::spawn(async move {
                                        super::super::inbound::sync_digest_members(
                                            &owner, &runtime, &ctx, &send,
                                        )
                                        .await;
                                        let _ = tokio::task::spawn_blocking(move || {
                                            super::super::inbound::persist_outcome(&owner, &send);
                                        })
                                        .await;
                                    }));
                                }
                            }
                        }
                    }
                    let first_turn_completion = turn_id.as_deref().map(|turn| {
                        let first = session.completions.lock().claim_applied_completion(
                            &thread_id,
                            turn,
                            detail.is_none(),
                        );
                        session.control_changes.send_replace(());
                        first
                    });
                    let (ended_live_turn, ready_phase) = {
                        let mut runtime_state = session.state.lock();
                        let ready = matches!(runtime_state.phase, RuntimePhase::Ready);
                        // A duplicate named completion must not steal the active clock from the winner.
                        let ended = if first_turn_completion == Some(false) {
                            false
                        } else {
                            runtime_state.completed(at, completed_at)
                        };
                        (ended, ready)
                    };
                    let won_completion = match first_turn_completion {
                        Some(first) => {
                            first && (ended_live_turn || context.active_turn_id.is_some())
                        }
                        None => ended_live_turn,
                    };
                    completed_live_turn = ready_phase
                        && won_completion
                        && !was_compacting
                        && !matches!(
                            detail,
                            Some(RuntimeTurnDetail::Interrupted | RuntimeTurnDetail::Failed)
                        )
                        && !matches!(
                            origin,
                            PublishOrigin::HostRows
                                | PublishOrigin::TurnReply { settles: false, .. }
                        );
                }
                RuntimeTurnState::NeedsInput => {}
            }
            let live = if chat_backend && approval {
                let running =
                    turn_id.is_some() || session.state.lock().active_turn_started_at_ms.is_some();
                crate::agent::state_verdict::live_state_for_runtime(
                    &if running {
                        RuntimeTurnState::Working
                    } else {
                        RuntimeTurnState::Idle
                    },
                    None,
                    None,
                )
            } else {
                crate::agent::state_verdict::live_state_for_runtime(
                    &state,
                    detail,
                    status_line
                        .as_deref()
                        .filter(|_| !matches!(state, RuntimeTurnState::Idle)),
                )
            };
            crate::agent::state_verdict::apply_live(&svc.mux, &context.tab_id, &thread_id, live);
            svc.record_turn_resume_edge(&context.tab_id);
            let working_turn_id = matches!(state, RuntimeTurnState::Working)
                .then(|| turn_id.clone())
                .flatten();
            session.context.lock().active_turn_id = match state {
                RuntimeTurnState::Idle => None,
                _ => turn_id.clone().or(context.active_turn_id.clone()),
            };
            match state {
                RuntimeTurnState::Working => {
                    crate::service::prompt_suggestions::on_runtime_turn_working(
                        svc,
                        &context.tab_id,
                        &context.binding_nonce,
                        context.epoch,
                        working_turn_id.as_deref(),
                    );
                    svc.mark_agent_turn_started(&context.tab_id);
                }
                RuntimeTurnState::Idle => {
                    svc.mark_agent_turn_complete(&context.tab_id);
                    if completed_live_turn {
                        svc.count_unit_round(&context.tab_id);
                    }
                }
                RuntimeTurnState::NeedsInput => {
                    svc.clear_prompt_suggestion(&context.tab_id);
                    svc.mark_agent_waiting(&context.tab_id);
                }
            };
            engine::publish(svc, &context.tab_id, session);
            mux_changed = true;
            if matches!(state, RuntimeTurnState::Idle) {
                super::super::capacity_retry::recheck_after_failed_turn(
                    svc,
                    session,
                    turn_id.as_deref().or(context.active_turn_id.as_deref()),
                    detail,
                );
                if let Some(process) = session.process.lock().clone() {
                    process.note_turn_idle();
                }
                svc.staged_model_turn_completed(
                    &context.tab_id,
                    &thread_id,
                    &context.binding_nonce,
                );
                // Sends held behind this turn are submitted once, in order, now that it settled.
                svc.wake_user_owner_on_state_change(&context.tab_id);
            }
        }
        RuntimeEvent::RequestUpdated {
            thread_id,
            request_id: Some(request_id),
            prompt: Some(prompt),
            permission,
            file_diffs,
            elicitation,
            outlives_turn,
            resolved: false,
            ..
        } if owned(&thread_id) => {
            let accepted = {
                let mut prompts = session.prompts.lock();
                if let Some(pending) = prompts.get_mut(&request_id) {
                    pending.prompt = Some(prompt.clone());
                    pending.permission = permission.clone();
                    pending.outlives_turn = outlives_turn;
                    true
                } else {
                    false
                }
            };
            if accepted
                && !super::super::permission_policy::answer(
                    svc,
                    session,
                    &request_id,
                    &prompt,
                    permission.as_ref(),
                )
            {
                let kind = if permission.is_some() {
                    codeterm_types::pty::PromptKind::Permission
                } else {
                    codeterm_types::pty::PromptKind::Structured
                };
                super::super::prompt_answers::publish_with_detail(
                    svc,
                    session,
                    request_id,
                    prompt,
                    kind,
                    file_diffs,
                    elicitation,
                );
                mux_changed = true;
            }
        }
        RuntimeEvent::RequestUpdated {
            thread_id,
            request_id: Some(request_id),
            resolved: true,
            prompt: None,
            questions: None,
            ..
        } if owned(&thread_id) => {
            session.prompts.lock().remove(&request_id);
            super::super::prompt_answers::resolve(svc, session, &request_id);
            mux_changed = true;
        }
        RuntimeEvent::ContextUpdated {
            thread_id,
            used_tokens,
            window_tokens,
            compaction_threshold_tokens,
            cost_micros,
        } if owned(&thread_id) => {
            super::super::projections::context(
                svc,
                session,
                used_tokens,
                window_tokens,
                compaction_threshold_tokens,
                cost_micros,
            );
        }
        RuntimeEvent::UsageUpdated { thread_id, usage } if owned(&thread_id) => {
            super::super::projections::usage(svc, session, usage, at);
        }
        RuntimeEvent::ThreadUpdated {
            thread_id,
            settings: Some(settings),
            ..
        } if owned(&thread_id) => {
            super::super::projections::controls(svc, session, settings);
            mux_changed = true;
        }
        RuntimeEvent::CompactionUpdated { thread_id, item_id } if owned(&thread_id) => {
            svc.clear_prompt_suggestion(&context.tab_id);
            super::super::idle_compaction::reset(session);
            if session.compaction.lock().is_untyped_request(epoch) {
                let provider = session.provider.clone();
                let thread = thread_id.clone();
                let item = item_id.clone();
                tokio::task::spawn_blocking(move || {
                    crate::service::tab_chat::runtime_stored::compact_origin::record(
                        &provider, &thread, &item,
                    );
                });
            }
            super::compaction::on_completed(svc, session, epoch, &thread_id, &item_id);
        }
        RuntimeEvent::PromptCacheUpdated {
            thread_id,
            context_tokens,
            age_ms,
            ttl_ms,
        } if owned(&thread_id) => {
            super::super::idle_compaction::observe_request(
                session,
                at,
                age_ms,
                ttl_ms,
                context_tokens,
            );
        }
        RuntimeEvent::ThreadReverted { thread_id } if owned(&thread_id) => {
            svc.clear_prompt_suggestion(&context.tab_id);
            super::super::idle_compaction::reset(session);
        }
        RuntimeEvent::CommandsChanged { thread_id } if owned(&thread_id) => {
            super::super::provider_commands::refresh(svc, session);
        }
        RuntimeEvent::SessionTitleUpdated { thread_id, title } if owned(&thread_id) => {
            apply_session_description(svc, &context.tab_id, &title);
        }
        RuntimeEvent::PromptSuggestionOffered {
            thread_id,
            turn_id,
            suggestion,
        } if owned(&thread_id) => {
            crate::service::prompt_suggestions::on_native_runtime_suggestion(
                svc,
                &context.tab_id,
                session,
                &context.binding_nonce,
                context.epoch,
                &thread_id,
                &turn_id,
                &suggestion,
                live,
            );
        }
        _ => {}
    }
    if mux_changed && !matches!(session.state.lock().phase, RuntimePhase::Loading) {
        svc.emit_state_changed(MuxEmitCause::RuntimeSignal);
    }
}

#[cfg(test)]
#[path = "apply/neighbor_tests.rs"]
mod neighbor_tests;

// Precedence: explicit (`--description` / `tab describe`) > task-derived > provider `SessionTitle`.
fn apply_session_description(svc: &ServiceContext, tab_id: &str, raw_title: &str) {
    let Some(description) = crate::service::tab::sanitize_auto_tab_description(raw_title) else {
        return;
    };
    let updated = svc
        .mux
        .write()
        .set_session_tab_description(tab_id, description)
        .unwrap_or(false);
    if updated {
        svc.emit_state_changed(MuxEmitCause::TabMetadata);
        let _ = crate::service::session_persist::persist_session_after_mutation(
            svc,
            crate::service::session_persist::SessionPersistUrgency::Prompt,
        );
    }
}

#[cfg(test)]
#[path = "apply/kpi_tests.rs"]
mod kpi_tests;

#[cfg(test)]
#[path = "apply/title_tests.rs"]
mod title_tests;
