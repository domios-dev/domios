use super::*;

const DECLARED: &str = r#"module.exports={
  runtimePlan(ctx,op){return {action:{kind:'request',call:{method:op.kind==='control'?'fixture/control':'fixture/submit',params:op,
    ...(op.kind==='submitTurn'?{target:{threadId:op.threadId,turnId:op.sendId}}:{})}},state:null};},
  runtimeResponse(ctx,op,state,reply){
    if(op.kind==='control')return {kind:'complete',result:{kind:'done'},events:[{kind:'authentication',authentication:{state:'needs_auth',methods:[{id:'opaque-method',name:'Method',available:true}]}}]};
    return {kind:'refused',reason:{code:reply.error.code===-32000?'authentication_required':'provider_refused',message:reply.error.message},beforeAcceptance:false};
  },runtimeReduce(){return {state:null,events:[]};}
};"#;

async fn declared_frame(
    peer: &mut BufReader<DuplexStream>,
    session: &Arc<engine::Session>,
    case: (&str, bool),
    stage: &str,
) -> Value {
    let mut line = String::new();
    let outcome = tokio::time::timeout(Duration::from_secs(2), peer.read_line(&mut line)).await;
    assert!(
        matches!(outcome, Ok(Ok(bytes)) if bytes > 0),
        "case={case:?} frame={stage} read={outcome:?} partial={line:?} active={:?} turns={:?} check={:?}",
        session.context.lock().active_turn_id,
        session.turn_requests.lock().keys().cloned().collect::<Vec<_>>(),
        {
            let retry = session.capacity_retry.lock();
            (retry.authentication_check_running, retry.authentication_check_requested,
                retry.authentication_failure_turn.as_ref().map(|pending| pending.ready.load(Ordering::Acquire)))
        }
    );
    serde_json::from_str(&line).unwrap()
}

#[test]
fn a_typed_declared_submit_auth_refusal_rechecks_once_without_replaying() {
    for (code, rpc_code, queue_successor) in [
        ("authentication_required", -32000, false),
        ("authentication_required", -32000, true),
        ("provider_refused", -32001, false),
    ] {
        let (fixture, tab, peer, _cleanup) =
            engine::test_support::runtime_fixture_turn_scoped(DECLARED);
        let svc = &fixture.service;
        svc.bind_user_send_owner();
        let session = engine::for_tab(&tab).unwrap();
        let process = session.process.lock().clone().unwrap();
        let epoch = session.context.lock().epoch;
        crate::async_runtime::block_on(subscriber::publish_events(
            svc,
            &session,
            epoch,
            vec![AgentRuntimeEvent::Authentication {
                authentication: serde_json::from_value(json!({"state":"authenticated",
                    "methods":[{"id":"opaque-method","name":"Method","available":true}]}))
                .unwrap(),
            }],
            1,
        ))
        .unwrap();
        let sent = svc
            .start_human_chat_send(
                &tab,
                crate::service::messenger::HumanInput::composer("opaque refused draft"),
                None,
                Some(format!("original-{code}")),
            )
            .unwrap();
        let mut peer = BufReader::new(peer);
        crate::async_runtime::block_on(async {
            let case = (code, queue_successor);
            let prompt = declared_frame(&mut peer, &session, case, "original submit").await;
            assert_eq!(prompt["method"], "fixture/submit");
            assert_eq!(prompt["params"]["sendId"], sent.send_id);
            let queued = queue_successor.then(|| {
                svc.start_human_chat_send(
                    &tab,
                    crate::service::messenger::HumanInput::composer("opaque queued successor"),
                    None,
                    Some("successor".into()),
                )
                .unwrap()
            });
            let mut changes = session.control_changes.subscribe();
            let error = json!({"jsonrpc":"2.0","id":prompt["id"],"error":{"code":rpc_code,
                "message":"Authentication required"}});
            peer.get_mut()
                .write_all(format!("{error}\n").as_bytes())
                .await
                .unwrap();
            if let Some(queued) = queued.as_ref() {
                let successor = declared_frame(&mut peer, &session, case, "queued submit").await;
                assert_eq!(
                    successor["method"], "fixture/submit",
                    "queued input goes before the optional check"
                );
                assert_eq!(successor["params"]["sendId"], queued.send_id);
                assert_eq!(
                    successor["params"]["input"]["text"],
                    "opaque queued successor"
                );
                let error = json!({"jsonrpc":"2.0","id":successor["id"],"error":{"code":rpc_code,
                    "message":"Authentication required"}});
                peer.get_mut()
                    .write_all(format!("{error}\n").as_bytes())
                    .await
                    .unwrap();
            }
            if code == "authentication_required" {
                let check = declared_frame(&mut peer, &session, case, "optional auth check").await;
                assert_eq!(check["method"], "fixture/control");
                assert_eq!(check["params"]["action"], "auth");
                reply(&mut peer, &check, json!({})).await;
            }
            tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    changes.borrow_and_update();
                    let retry = session.capacity_retry.lock();
                    let checked = !retry.authentication_check_running
                        && retry.authentication_failure_turn.is_none();
                    drop(retry);
                    if checked
                        && session.turn_requests.lock().is_empty()
                        && session.context.lock().active_turn_id.is_none()
                    {
                        break;
                    }
                    changes.changed().await.unwrap();
                }
            })
            .await
            .unwrap();
            assert_eq!(
                svc.chat_send_ledger.status(&sent.send_id).unwrap().state,
                ChatSendState::Unknown
            );
            if let Some(queued) = queued.as_ref() {
                assert_eq!(
                    svc.chat_send_ledger.status(&queued.send_id).unwrap().state,
                    ChatSendState::Unknown
                );
            }
            let shown = crate::service::agent_runtime::login::show(svc, &tab).unwrap();
            if code == "authentication_required" {
                assert_eq!(*session.auth.lock(), RuntimeAuthState::SignedOut);
                assert_eq!(shown["state"]["authentication"]["state"], "needs_auth");
                assert_eq!(
                    shown["state"]["authentication"]["methods"][0]["id"],
                    "opaque-method"
                );
                assert!(shown["state"].get("signInRequirement").is_some());
            } else {
                assert_eq!(*session.auth.lock(), RuntimeAuthState::SignedIn);
                assert_eq!(shown["state"]["authentication"]["state"], "authenticated");
            }
            let barrier = RpcCall {
                method: "fixture/barrier".into(),
                params: json!({}),
                target: None,
            };
            let (answered, ()) =
                tokio::join!(process.client.request_guarded(&barrier, None), async {
                    let next = declared_frame(&mut peer, &session, case, "barrier").await;
                    assert_eq!(
                        next["method"], "fixture/barrier",
                        "no second check or prompt replay"
                    );
                    reply(&mut peer, &next, json!({})).await;
                });
            answered.unwrap().unwrap();
        });
        await_owner_idle(&fixture, &tab);
    }
}
