use super::*;
use crate::service::{
    agent_runtime::subscriber,
    chat_send_transaction::ChatSendState,
    parked_user_delivery::{test_support::await_owner_idle, UserWake},
};
use codeterm_plugin::agent_runtime::{
    AgentRuntimeEvent, RpcCall, RuntimeAuthState, RuntimeTurnDetail,
};
use codeterm_types::agent::chat_types::ChatMsg;
use serde_json::{json, Value};
use std::{
    pin::Pin,
    sync::atomic::Ordering,
    task::{Context, Poll, Waker},
    time::Duration,
};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream};

const SOURCE: &str = r#"module.exports = {
  runtimePlan(ctx,op) {
    const method={initialize:'fixture/initialize',control:'fixture/control',resumeThread:'fixture/resume',readHistory:'fixture/history',submitTurn:'fixture/submit'}[op.kind];
    return {action:{kind:'request',call:{method,params:op}},state:null};
  },
  runtimeResponse(ctx,op,state,reply) {
    if(op.kind==='control') return {kind:'complete',result:{kind:'done'},events:reply.value.events};
    return {kind:'complete',result:{kind:'turnAccepted',threadId:op.threadId,sendId:op.sendId,turnId:reply.value.turnId},
      events:[{kind:'turnState',threadId:op.threadId,turnId:reply.value.turnId,state:'working'}]};
  }, runtimeReduce(){return {state:null,events:[]};}
};"#;

async fn read(peer: &mut BufReader<DuplexStream>) -> Value {
    let mut line = String::new();
    tokio::time::timeout(Duration::from_secs(2), peer.read_line(&mut line))
        .await
        .unwrap()
        .unwrap();
    serde_json::from_str(&line).unwrap()
}

async fn reply(peer: &mut BufReader<DuplexStream>, request: &Value, result: Value) {
    let response = json!({"id":request["id"],"result":result});
    peer.get_mut()
        .write_all(format!("{response}\n").as_bytes())
        .await
        .unwrap();
}

#[test]
fn waiting_owner_work_preempts_an_unanswered_auth_recheck_and_its_late_reply() {
    for already_queued in [true, false] {
        let (fixture, tab, peer, _cleanup) = engine::sync_fixture::runtime_fixture_with(SOURCE);
        let svc = &fixture.service;
        svc.bind_user_send_owner();
        let session = engine::for_tab(&tab).unwrap();
        let process = session.process.lock().clone().unwrap();
        let epoch = session.context.lock().epoch;
        let owner = svc.pending_delivery_payloads.user_sends.tab(&tab);
        owner.running.store(true, Ordering::Release);
        let admit = || {
            let store = &svc.pending_delivery_payloads.user_sends;
            let reservation = store
                .reserve(svc.user_send_authority(&tab).unwrap(), None, || {
                    svc.chat_send_ledger.reserve_identity()
                })
                .unwrap();
            let record = store
                .admit(&reservation, "opaque next input", "opaque next input", None)
                .unwrap();
            svc.chat_send_ledger.admit_user(&record);
            drop(reservation);
            record
        };
        let mut queued = already_queued.then(|| admit());
        let mut peer = BufReader::new(peer);
        let turn = |state, detail| AgentRuntimeEvent::TurnState {
            thread_id: "own-thread".into(),
            turn_id: Some("failed-turn".into()),
            state,
            detail,
            status_line: None,
            started_at: None,
            completed_at: None,
            parent_thread_id: None,
        };
        let (send_id, mut peer) = crate::async_runtime::block_on(async {
            subscriber::publish_events(
                svc,
                &session,
                epoch,
                vec![turn(RuntimeTurnState::Working, None)],
                10,
            )
            .await
            .unwrap();
            subscriber::publish_events(
                svc,
                &session,
                epoch,
                vec![
                    AgentRuntimeEvent::ChatItem {
                        thread_id: "own-thread".into(),
                        item: ChatMsg {
                            id: "typed-auth-error".into(),
                            kind: "system".into(),
                            content: "opaque refusal".into(),
                            system_subtype: Some("api_error".into()),
                            tool_flow_id: Some("failed-turn".into()),
                            tool_input: Some(json!({"apiError":"authentication"})),
                            ..Default::default()
                        },
                    },
                    turn(RuntimeTurnState::Idle, Some(RuntimeTurnDetail::Failed)),
                ],
                20,
            )
            .await
            .unwrap();
            let pending_probe = if already_queued {
                None
            } else {
                let request = read(&mut peer).await;
                assert_eq!(request["params"]["action"], "auth");
                Some(request)
            };
            let record = queued.take().unwrap_or_else(|| admit());
            owner.running.store(false, Ordering::Release);
            svc.wake_user_owner(&tab, UserWake::Admission);
            let sent = read(&mut peer).await;
            assert_eq!(
                sent["method"], "fixture/submit",
                "owner input must not wait for an account reply"
            );
            assert_eq!(sent["params"]["sendId"], record.send_id);
            assert_eq!(sent["params"]["input"]["text"], "opaque next input");
            let mut changes = session.control_changes.subscribe();
            reply(&mut peer, &sent, json!({"turnId":"next-turn"})).await;
            tokio::time::timeout(Duration::from_secs(2), async {
                while session.context.lock().active_turn_id.as_deref() != Some("next-turn") {
                    changes.changed().await.unwrap();
                }
            })
            .await
            .unwrap();
            if let Some(request) = pending_probe {
                // A later transport reply proves the reader has consumed the abandoned answer.
                let barrier = RpcCall {
                    method: "fixture/barrier".into(),
                    params: json!({}),
                    target: None,
                };
                let (answered, ()) =
                    tokio::join!(process.client.request_guarded(&barrier, None), async {
                        let next = read(&mut peer).await;
                        assert_eq!(next["method"], "fixture/barrier");
                        reply(
                            &mut peer,
                            &request,
                            json!({"events":[{"kind":"auth","state":"signedOut"}]}),
                        )
                        .await;
                        reply(&mut peer, &next, json!({})).await;
                    });
                answered.unwrap().unwrap();
            }
            assert_eq!(*session.auth.lock(), RuntimeAuthState::SignedIn);
            (record.send_id, peer)
        });
        await_owner_idle(&fixture, &tab);
        assert_eq!(
            svc.chat_send_ledger.status(&send_id).unwrap().state,
            ChatSendState::Written
        );
        assert!(svc
            .pending_delivery_payloads
            .user_sends
            .queued(&tab)
            .unwrap()
            .is_empty());
        assert!(matches!(
            Pin::new(&mut peer).poll_fill_buf(&mut Context::from_waker(Waker::noop())),
            Poll::Pending
        ));
    }
}
