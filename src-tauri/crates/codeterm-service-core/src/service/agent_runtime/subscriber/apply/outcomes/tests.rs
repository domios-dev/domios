use super::*;
use crate::service::agent_runtime::engine::test_support::runtime_fixture;
use crate::service::chat_send_transaction::SendLiveBinding;
use codeterm_plugin::agent_runtime::{AgentRuntimeEvent, ClaimedSend, TurnInput};
use std::sync::atomic::Ordering;

#[tokio::test]
async fn failed_outcome_save_keeps_the_turn_open_until_the_same_outcome_is_durable() {
    let (fixture, tab, _peer, _cleanup) = runtime_fixture();
    let svc = &fixture.service;
    let session = engine::for_tab(&tab).unwrap();
    let context = session.context.lock().clone();
    let thread = context.thread_id.clone().unwrap();
    let store = &svc.pending_delivery_payloads.user_sends;
    store.tab(&tab).running.store(true, Ordering::Release);
    let reservation = store
        .reserve(svc.user_send_authority(&tab).unwrap(), None, || {
            svc.chat_send_ledger.reserve_identity()
        })
        .unwrap();
    let record = store
        .admit(&reservation, "opaque payload", "opaque payload", None)
        .unwrap();
    drop(reservation);
    let ledger = &svc.chat_send_ledger;
    ledger.admit_user(&record);
    assert!(store.claim(&record, Some(&thread)).unwrap());
    assert!(ledger.begin_user_handoff(&record, "opaque payload", svc.chat_send_anchor(&tab)));
    assert!(ledger.bind_rpc_send(
        &record.send_id,
        SendLiveBinding {
            session_id: Some(thread.clone()),
            binding_nonce: Some(context.binding_nonce.clone())
        }
    ));
    assert!(ledger.mark_owned_rpc_written(&record.send_id).is_some());
    store.settle_cycle(&record, false).unwrap();
    session.context.lock().claimed_sends.push(ClaimedSend {
        send_id: record.send_id.clone(),
        thread_id: thread.clone(),
        input: TurnInput {
            text: "opaque payload".into(),
            attachments: vec![],
        },
    });
    session.context.lock().active_turn_id = Some("busy".into());
    session.state.lock().working(false, 1, None);
    store.set_persistence_boundary(Some(Arc::new(|stage| {
        if stage == "index" {
            Err("opaque outcome save refusal".into())
        } else {
            Ok(())
        }
    })));
    let end = || AgentRuntimeEvent::TurnState {
        thread_id: thread.clone(),
        turn_id: Some("busy".into()),
        state: RuntimeTurnState::Idle,
        detail: Some(RuntimeTurnDetail::Interrupted),
        status_line: None,
        started_at: None,
        completed_at: None,
        parent_thread_id: None,
    };
    let result =
        super::super::super::publish_events(svc, &session, context.epoch, vec![end()], 2).await;
    assert!(
        matches!(result, Err(RuntimeFailure::HookFailed(reason)) if reason.contains("opaque outcome save refusal"))
    );
    assert_eq!(
        session.context.lock().active_turn_id.as_deref(),
        Some("busy")
    );
    assert!(!session.completions.lock().contains(&thread, "busy"));
    assert!(session
        .context
        .lock()
        .claimed_sends
        .iter()
        .any(|claim| claim.send_id == record.send_id));
    assert_eq!(
        ledger.status(&record.send_id).unwrap().state,
        ChatSendState::Unknown
    );
    store.set_persistence_boundary(None);
    super::super::super::publish_events(svc, &session, context.epoch, vec![end()], 3)
        .await
        .unwrap();
    assert!(session.context.lock().active_turn_id.is_none());
    assert!(session.completions.lock().contains(&thread, "busy"));
    assert!(store.queued(&tab).unwrap().is_empty());
    assert!(ledger.user_payload_may_have_been_written(&record.send_id));
    assert!(store
        .receipts(&tab)
        .unwrap()
        .iter()
        .any(|receipt| receipt.send_id == record.send_id));
}
