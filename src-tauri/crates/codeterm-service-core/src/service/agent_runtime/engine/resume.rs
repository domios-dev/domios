use super::*;
use crate::service::pending_delivery_payloads::user_sends::UserSendState;

pub(super) fn load_operation(
    context: &RuntimeContext,
    config: &Value,
    neighbor_reply: Option<super::super::host_mcp::NeighborReply>,
    fork: Option<&(String, String)>,
) -> Result<RuntimeOperation, RuntimeFailure> {
    let instructions = match neighbor_reply {
        Some(reply)
            if context
                .host_mcp
                .as_ref()
                .is_some_and(RuntimeHostMcp::is_neighbor_reply) =>
        {
            reply.instructions
        }
        Some(_) => return Err(RuntimeFailure::Superseded),
        None => config["systemPrompt"].as_str().unwrap_or_default().into(),
    };
    Ok(match fork {
        Some((source_thread_id, turn_id)) => RuntimeOperation::ForkThread {
            source_thread_id: source_thread_id.clone(),
            turn_id: turn_id.clone(),
        },
        None => match context.thread_id.clone() {
            Some(thread_id) => RuntimeOperation::ResumeThread {
                thread_id,
                instructions,
                settings: context.settings.clone(),
            },
            None => RuntimeOperation::OpenThread {
                instructions,
                settings: context.settings.clone(),
            },
        },
    })
}

fn unused(config: &Value, thread: &str) -> bool {
    config["unusedThreadId"].as_str() == Some(thread)
}

pub(super) fn prepare_startup_credential(svc: &ServiceContext, context: &RuntimeContext) {
    let Some(thread) = context.thread_id.as_deref() else {
        return;
    };
    let mux = svc.mux.read();
    if mux.get_tab(&context.tab_id).is_some_and(|tab| {
        tab.session_binding_nonce.as_deref() == Some(&context.binding_nonce)
            && tab.agent_session_id.as_deref() == Some(thread)
            && tab
                .agent_runtime_config
                .as_ref()
                .is_some_and(|config| unused(config, thread))
    }) {
        svc.start_unused_runtime_thread_credential(
            crate::service::tab_credentials::TabCaller {
                tab_id: context.tab_id.clone(),
                binding_nonce: context.binding_nonce.clone(),
            },
            thread,
        );
    }
}

pub(super) async fn before_turn(
    svc: &ServiceContext,
    session: &Session,
) -> Result<(), RuntimeFailure> {
    let context = session.context.lock().clone();
    let changed = {
        let mut mux = svc.mux.write();
        let tab = mux
            .get_tab_mut(&context.tab_id)
            .ok_or(RuntimeFailure::Superseded)?;
        if tab.session_binding_nonce.as_deref() != Some(&context.binding_nonce)
            || tab.agent_session_id != context.thread_id
        {
            return Err(RuntimeFailure::Superseded);
        }
        if let Some(config) = tab
            .agent_runtime_config
            .as_mut()
            .and_then(Value::as_object_mut)
        {
            if let Some(thread) = config.remove("unusedThreadId") {
                config.insert("usedThreadId".into(), thread);
            }
            config.contains_key("usedThreadId")
        } else {
            false
        }
    };
    if changed {
        let owner = svc.clone();
        tokio::task::spawn_blocking(move || {
            let outcome =
                crate::service::session_persist::write_session_snapshot(&owner, &owner.mux)?;
            if !matches!(outcome, crate::session::store::SaveOutcome::Saved) {
                return Err("Conversation usage persistence refused".to_string());
            }
            Ok(())
        })
        .await
        .map_err(|error| RuntimeFailure::HookFailed(error.to_string()))?
        .map_err(RuntimeFailure::HookFailed)?;
        let mut mux = svc.mux.write();
        if let Some(tab) = mux.get_tab_mut(&context.tab_id) {
            if tab.session_binding_nonce.as_deref() == Some(&context.binding_nonce) {
                if let Some(config) = tab
                    .agent_runtime_config
                    .as_mut()
                    .and_then(Value::as_object_mut)
                {
                    config.remove("usedThreadId");
                }
            }
        }
    }
    Ok(())
}

pub(crate) async fn load(
    svc: &ServiceContext,
    provider: &str,
    session: &Arc<Session>,
    process: &Arc<Process>,
    operation: RuntimeOperation,
    exact: bool,
) -> Result<RuntimeResult, RuntimeFailure> {
    if matches!(operation, RuntimeOperation::ForkThread { .. }) {
        validate_binding(svc, session)?;
    }
    let result = run(svc, provider, session, process, operation.clone()).await;
    if let RuntimeOperation::ForkThread {
        source_thread_id,
        turn_id,
    } = &operation
    {
        validate_binding(svc, session)?;
        return match result? {
            RuntimeResult::ThreadForked {
                source_thread_id: resp_source,
                thread_id,
                turn_id: resp_turn,
            } if resp_source == *source_thread_id
                && resp_turn == *turn_id
                && !thread_id.is_empty()
                && thread_id != *source_thread_id =>
            {
                Ok(RuntimeResult::ThreadForked {
                    source_thread_id: resp_source,
                    thread_id,
                    turn_id: resp_turn,
                })
            }
            _ => Err(RuntimeFailure::HookFailed(
                "Fork load response failed exact source/cursor/child verification".into(),
            )),
        };
    }
    let RuntimeOperation::ResumeThread {
        thread_id,
        instructions,
        settings,
    } = operation
    else {
        return result;
    };
    if exact || !matches!(result, Err(RuntimeFailure::ConversationMissing)) {
        return result.map_err(|reason| super::super::restore::refusal(svc, session, None, reason));
    }
    validate_binding(svc, session)?;
    let context = session.context.lock().clone();
    if context.active_turn_id.is_some()
        || !context.active_turns.is_empty()
        || !context.claimed_sends.is_empty()
        || context.pending_request.is_some()
        || !session.turn_requests.lock().is_empty()
        || !session.prompts.lock().is_empty()
        || !session.cache.lock().tail(1).is_empty()
        || svc.chat_send_ledger.may_have_written_to_conversation(
            &context.tab_id,
            provider,
            &thread_id,
        )
    {
        return result;
    }
    let input_revision = svc.chat_send_ledger.input_revision_for_tab(&context.tab_id);
    let owner = svc.clone();
    let tab_id = context.tab_id.clone();
    let current_provider = provider.to_string();
    let user_queue_empty = tokio::task::spawn_blocking(move || {
        owner
            .pending_delivery_payloads
            .user_sends
            .records(&tab_id)
            .is_ok_and(|records| {
                // A body kept for a message the previous provider received is no input here.
                records.iter().all(|record| {
                    record.state == UserSendState::BodyLease
                        && record.authority.provider_id != current_provider
                })
            })
    })
    .await
    .unwrap_or(false);
    if !user_queue_empty {
        return result;
    }
    {
        let mut mux = svc.mux.write();
        let tab = mux
            .get_tab_mut(&context.tab_id)
            .ok_or(RuntimeFailure::Superseded)?;
        if tab.session_binding_nonce.as_deref() != Some(&context.binding_nonce)
            || tab.agent_session_id.as_deref() != Some(&thread_id)
        {
            return Err(RuntimeFailure::Superseded);
        }
        if tab.fork_source_session_id.is_some()
            || tab
                .close_restore
                .as_ref()
                .is_some_and(|restore| restore.exact_session)
            || tab
                .pending_delivery
                .as_ref()
                .is_some_and(|pending| !super::super::bootstrap::claimable(pending))
            || tab
                .context_epoch_archives
                .iter()
                .any(|archive| archive.provider == provider && archive.session_id == thread_id)
            || svc.chat_send_ledger.input_revision_for_tab(&context.tab_id) != input_revision
            || svc.chat_send_ledger.may_have_written_to_conversation(
                &context.tab_id,
                provider,
                &thread_id,
            )
            || !tab.agent_runtime_config.as_ref().is_some_and(|config| {
                unused(config, &thread_id) && config.get("usedThreadId").is_none()
            })
        {
            return result;
        }
        svc.settle_unused_runtime_thread_credential(tab, None);
        tab.agent_session_id = None;
        tab.agent_session_name = None;
        tab.restored_from_snapshot = false;
        if let crate::multiplexer::types::TabBacking::ChatBackend { session_id, .. } =
            &mut tab.backing
        {
            session_id.clear();
        }
        {
            let mut context = session.context.lock();
            context.thread_id = None;
            context.restored_row_ordinal = None;
        }
        session.state.lock().thread_id = None;
    }
    run(
        svc,
        provider,
        session,
        process,
        RuntimeOperation::OpenThread {
            instructions,
            settings,
        },
    )
    .await
}

#[cfg(test)]
mod tests;
