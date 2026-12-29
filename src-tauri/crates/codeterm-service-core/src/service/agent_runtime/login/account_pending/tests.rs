use super::*;

mod start_wake;

fn pending(session: &Arc<Session>, id: &str) {
    *session.auth.lock() = RuntimeAuthState::SignedOut;
    session.login.lock().login = Some(serde_json::from_value(json!({"status":"pending","loginId":id,
        "method":"device","userCode":"opaque-device-code","url":"https://example.test/device","expiresAtMs":now_ms()+60_000})).unwrap());
}

fn sibling(svc: &ServiceContext, original: &str) -> String {
    let mut mux = svc.mux.write();
    let provider = mux.get_tab(original).unwrap().agent_type.clone();
    let id = mux.create_tab_record();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.agent_type = provider;
    tab.session_binding_nonce = Some(format!("nonce-{id}"));
    id
}

#[test]
fn runtime_device_challenge_is_account_wide_and_completed_or_replaced_state_wins() {
    let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let session = engine::for_tab(&tab).unwrap();
    pending(&session, "A");
    observe(&fixture.service, &session);
    let other = sibling(&fixture.service, &tab);
    let a = show(&fixture.service, &other).unwrap();
    assert_eq!(a["login"]["loginId"], "A");
    assert_eq!(a["login"]["userCode"], "opaque-device-code");
    assert_eq!(a["loginBinding"]["tabId"], other);
    assert_eq!(a["loginBinding"]["nonce"], format!("nonce-{other}"));
    assert!(a["login"]["codeInput"].is_null());
    session.login.lock().login.as_mut().unwrap().status = RuntimeLoginStatus::Completed;
    let completed = show(&fixture.service, &other).unwrap();
    assert!(completed["login"]["userCode"].is_null());
    assert!(
        completed["loginIdentity"]["revision"].as_u64().unwrap()
            > a["loginIdentity"]["revision"].as_u64().unwrap()
    );
    pending(&session, "B");
    let b = show(&fixture.service, &other).unwrap();
    assert_eq!(b["login"]["loginId"], "B");
    assert!(
        b["loginIdentity"]["revision"].as_u64().unwrap()
            > completed["loginIdentity"]["revision"].as_u64().unwrap()
    );
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&other)
        .unwrap()
        .restorable_launch
        .account_id = Some("other-account".into());
    assert!(show(&fixture.service, &other).unwrap()["login"].is_null());
}

#[tokio::test]
async fn same_runtime_method_joins_from_another_chat_and_stale_code_is_refused() {
    let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let session = engine::for_tab(&tab).unwrap();
    pending(&session, "current");
    observe(&fixture.service, &session);
    let other = sibling(&fixture.service, &tab);
    let reply = operate(
        &fixture.service,
        &other,
        serde_json::from_value(json!({"method":"device"})).unwrap(),
        false,
    )
    .await
    .unwrap();
    assert_eq!(reply["login"]["loginId"], "current");
    let refused = operate(
        &fixture.service,
        &other,
        serde_json::from_value(json!({"action":"code","loginId":"ended",
        "binding":reply["loginBinding"],"code":"opaque-late-code"}))
        .unwrap(),
        false,
    )
    .await
    .unwrap_err();
    assert!(refused.contains("ended"));
    let different = operate(
        &fixture.service,
        &other,
        serde_json::from_value(json!({"method":"browser"})).unwrap(),
        false,
    )
    .await
    .unwrap_err();
    assert!(different.contains("Replace"));
    assert!(!session.gate.is_closed());
}

#[tokio::test]
async fn native_start_again_never_retires_an_answer_or_a_signed_in_runtime() {
    let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let session = engine::for_tab(&tab).unwrap();
    pending(&session, "current");
    session.context.lock().active_turn_id = Some("answer".into());
    assert!(retire(&fixture.service, &session)
        .await
        .unwrap_err()
        .contains("answering"));
    assert!(!session.gate.is_closed());
    session.context.lock().active_turn_id = None;
    *session.auth.lock() = RuntimeAuthState::SignedIn;
    assert!(retire(&fixture.service, &session)
        .await
        .unwrap_err()
        .contains("already signed in"));
    assert!(!session.gate.is_closed());
}

#[test]
fn deleting_the_native_owner_clears_the_account_challenge_and_old_events_stay_void() {
    let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let session = engine::for_tab(&tab).unwrap();
    pending(&session, "ending");
    let other = sibling(&fixture.service, &tab);
    observe(&fixture.service, &session);
    let before = show(&fixture.service, &other).unwrap();
    let epoch = session.context.lock().epoch;
    session.gate.close();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .session_binding_nonce = Some("retired".into());
    tab_closed(&fixture.service, &tab);
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&other)
        .unwrap()
        .agent_runtime_state
        .as_ref()
        .unwrap()["login"]
        .is_null());
    let after = show(&fixture.service, &other).unwrap();
    assert!(after["login"].is_null());
    assert!(
        after["loginIdentity"]["revision"].as_u64().unwrap()
            > before["loginIdentity"]["revision"].as_u64().unwrap()
    );
    let old = session.login.lock().login.clone().unwrap();
    apply(
        &fixture.service,
        &session,
        epoch,
        RuntimeLoginState {
            status: RuntimeLoginStatus::Completed,
            ..old
        },
    );
    assert_eq!(
        session.login.lock().login.as_ref().unwrap().status,
        RuntimeLoginStatus::Pending
    );
    assert!(accounts(&fixture.service).gates.lock().is_empty());
}

#[test]
fn shared_account_claim_replacement_does_not_wait_for_the_old_attempt_or_release_another_account() {
    let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let session = engine::for_tab(&tab).unwrap();
    let old = account_gate(&fixture.service, &session.provider, "default", false);
    let held = old.try_acquire().unwrap();
    let unrelated = account_gate(&fixture.service, &session.provider, "other", false);
    let current = account_gate(&fixture.service, &session.provider, "default", true);
    let _ready = current.try_acquire().unwrap();
    assert!(!gate_is_current(
        &fixture.service,
        &session.provider,
        "default",
        &old
    ));
    assert!(gate_is_current(
        &fixture.service,
        &session.provider,
        "other",
        &unrelated
    ));
    drop(held);
    assert!(gate_is_current(
        &fixture.service,
        &session.provider,
        "default",
        &current
    ));
}

#[tokio::test]
async fn retirement_never_rearms_a_changed_account_or_binding() {
    use super::super::super::{model::RuntimeFailure, process::test_ports};
    for changed_account in [false, true] {
        let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
        let session = engine::for_tab(&tab).unwrap();
        pending(&session, "owned-attempt");
        let (process, _wire, mut stopping, ended) = test_ports::controlled();
        let process = Arc::new(process);
        *session.process.lock() = Some(process.clone());
        let retirement = retire(&fixture.service, &session);
        tokio::pin!(retirement);
        tokio::select! {
            result = &mut retirement => panic!("retirement must wait for process exit: {result:?}"),
            result = stopping.changed() => result.unwrap(),
        }
        {
            let mut mux = fixture.service.mux.write();
            let target = mux.get_tab_mut(&tab).unwrap();
            if changed_account {
                target.restorable_launch.account_id = Some("other-account".into());
            } else {
                target.session_binding_nonce = Some("other-launch".into());
            }
        }
        let reason = RuntimeFailure::ProcessExited {
            code: Some(0),
            signal: None,
            stderr: String::new(),
            requested: true,
        };
        process.client.close(reason.clone());
        ended.send_replace(Some(reason));
        assert!(retirement.await.unwrap_err().contains("binding changed"));
        let target = fixture.service.mux.read().get_tab(&tab).unwrap().clone();
        assert!(!super::super::super::authority::verifies(
            &fixture.service,
            &tab,
            &session.provider,
            target.session_binding_nonce.as_deref().unwrap()
        ));
    }
}

#[test]
fn publishing_a_login_view_drops_its_login_guard_before_retirement_takes_auth() {
    let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let session = engine::for_tab(&tab).unwrap();
    pending(&session, "retiring");
    let (entered, boundary) = std::sync::mpsc::sync_channel(0);
    let (release, released) = std::sync::mpsc::sync_channel(0);
    assert!(fixture
        .service
        .set_ext(engine::ExpectedLaunchCommit {
            stage: "login_view_after_login",
            callback: Mutex::new(Some(Box::new(move |_| {
                entered.send(()).unwrap();
                released.recv_timeout(Duration::from_secs(2)).unwrap();
            }))),
        })
        .is_ok());
    std::thread::scope(|scope| {
        let publishing = scope.spawn(|| publish_views(&fixture.service, &tab));
        boundary.recv_timeout(Duration::from_secs(2)).unwrap();
        let (finished, retirement) = std::sync::mpsc::sync_channel(0);
        let svc = &fixture.service;
        let retiring = &session;
        scope.spawn(move || {
            finished.send(prepare_retirement(svc, retiring)).unwrap();
        });
        let result = retirement.recv_timeout(Duration::from_secs(2));
        release.send(()).unwrap();
        assert_eq!(result.unwrap().unwrap().id, tab);
        publishing.join().unwrap();
    });
    assert!(session.gate.is_closed());
    assert_eq!(
        session.login.lock().login.as_ref().unwrap().status,
        RuntimeLoginStatus::Canceled
    );
}

#[tokio::test]
async fn a_login_exit_after_the_stop_deadline_keeps_its_proof_and_the_next_signin_starts() {
    retained_login_exit(false).await;
}

#[tokio::test]
async fn an_unconfirmed_owned_child_keeps_the_login_fenced_until_its_exit_then_signin_starts() {
    retained_login_exit(true).await;
}

async fn retained_login_exit(retained_child: bool) {
    use super::super::super::{model::RuntimeFailure, process::test_ports};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    const SOURCE: &str = r#"module.exports = {
      runtimePlan(ctx,op) {const method={initialize:'fixture/initialize',control:'fixture/control',openThread:'fixture/open',resumeThread:'fixture/resume',readHistory:'fixture/history'}[op.kind]; return {action:{kind:'request',call:{method,params:op}},state:null};},
      runtimeResponse(ctx,op) {
        if(op.kind==='initialize') return {kind:'complete',result:{kind:'initialized'},events:[{kind:'auth',state:'signedOut'}]};
        if(op.kind==='control' && op.action==='auth') return {kind:'complete',result:{kind:'done'},events:[{kind:'auth',state:'signedOut'}]};
        if(op.kind==='control') return {kind:'complete',result:{kind:'done'},events:[{kind:'authLogin',login:{status:'pending',method:'device',loginId:'new-provider-attempt'}}]};
        return {kind:'complete',result:{kind:'historyPage',threadId:op.threadId,items:[],openItems:[],order:op.order}};
      }, runtimeReduce(){return {state:null,events:[]};}
    };"#;
    let (fixture, tab, _peer, _cleanup) =
        engine::test_support::runtime_fixture_for_login(SOURCE, false);
    fixture.install_seeded_storage_desk();
    let session = engine::for_tab(&tab).unwrap();
    pending(&session, "old-provider-attempt");
    if !retained_child {
        fixture
            .service
            .ext_or_init(|| engine::LoginStopDeadline(Mutex::new(Some(Duration::ZERO))));
    }
    let (process, _wire, mut stopping, ended) = test_ports::controlled();
    let process = Arc::new(process);
    let child = retained_child.then(|| test_ports::retain_child(&process));
    *session.process.lock() = Some(process.clone());
    let owner = fixture.service.clone();
    let old = session.clone();
    let closing = tokio::spawn(async move { retire(&owner, &old).await });
    stopping.changed().await.unwrap();
    let reason = RuntimeFailure::ProcessExited {
        code: Some(0),
        signal: None,
        stderr: String::new(),
        requested: true,
    };
    if retained_child {
        process.client.close(reason.clone());
        ended.send_replace(Some(reason.clone()));
        assert!(closing
            .await
            .unwrap()
            .unwrap_err()
            .contains("Restart this tab"));
        assert!(Arc::ptr_eq(&session, &engine::for_tab(&tab).unwrap()));
        assert!(session.gate.is_closed());
        assert!(!super::super::super::authority::verifies(
            &fixture.service,
            &tab,
            &session.provider,
            &session.context.lock().binding_nonce
        ));
        let empty = super::super::show(&fixture.service, &tab).unwrap();
        let refused = super::super::operate(
            &fixture.service,
            &tab,
            serde_json::from_value(json!({"method":"device","binding":empty["loginBinding"]}))
                .unwrap(),
        )
        .await
        .unwrap_err();
        assert!(refused.contains("Restart this tab"));
        assert_eq!(
            super::super::show(&fixture.service, &tab).unwrap()["failure"]["kind"],
            "cleanup"
        );
    } else {
        tokio::time::pause();
        tokio::time::advance(super::super::super::process::STOP_TIMEOUT + Duration::from_secs(1))
            .await;
        assert!(closing
            .await
            .unwrap()
            .unwrap_err()
            .contains("still closing"));
        tokio::time::resume();
    }
    let mut completed = accounts(&fixture.service)
        .retirements
        .lock()
        .get(&(Arc::as_ptr(&session) as usize))
        .unwrap()
        .clone();
    if let Some((_, child_ended)) = child.as_ref() {
        assert!(completed.borrow().as_ref().unwrap().is_err());
        child_ended.send_replace(true);
    } else {
        assert!(completed.borrow().is_none());
        process.client.close(reason.clone());
        ended.send_replace(Some(reason));
    }
    tokio::time::timeout(Duration::from_secs(5), async {
        while completed
            .borrow_and_update()
            .as_ref()
            .is_none_or(|result| result.is_err())
        {
            completed.changed().await.unwrap();
        }
    })
    .await
    .unwrap();
    assert_eq!(completed.borrow().as_ref().unwrap(), &Ok(()));
    assert!(engine::for_tab(&tab).is_none());
    assert!(super::super::super::authority::verifies(
        &fixture.service,
        &tab,
        &session.provider,
        &session.context.lock().binding_nonce
    ));
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let observed = calls.clone();
    let wire = Arc::new(Mutex::new(Vec::new()));
    let captured = wire.clone();
    let _ports = test_ports::register(&tab, move || {
        let (process, peer) = test_ports::connected();
        let observed = observed.clone();
        let captured = captured.clone();
        crate::async_runtime::spawn(async move {
            let mut peer = BufReader::new(peer);
            loop {
                let mut line = String::new();
                if peer.read_line(&mut line).await.unwrap_or_default() == 0 {
                    break;
                }
                let request: Value = serde_json::from_str(&line).unwrap();
                captured.lock().push(format!(
                    "{}:{}",
                    request["method"], request["params"]["action"]
                ));
                if request["params"]["action"] == "login" {
                    observed.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                }
                let reply = json!({"id":request["id"],"result":{}});
                if peer
                    .get_mut()
                    .write_all(format!("{reply}\n").as_bytes())
                    .await
                    .is_err()
                {
                    break;
                }
            }
        });
        process
    });
    let empty = super::super::show(&fixture.service, &tab).unwrap();
    let next = super::super::operate(
        &fixture.service,
        &tab,
        serde_json::from_value(json!({"method":"device","binding":empty["loginBinding"]})).unwrap(),
    )
    .await;
    assert!(
        next.is_ok(),
        "{next:?}; wire={:?}; runtime={:?}",
        wire.lock(),
        engine::for_tab(&tab).map(|session| (
            engine::snapshot(&session),
            session.gate.is_closed(),
            session
                .process
                .lock()
                .as_ref()
                .map(|process| process.ended.borrow().clone())
        ))
    );
    let next = next.unwrap();
    assert_eq!(next["login"]["loginId"], "new-provider-attempt");
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    super::super::operate(
        &fixture.service,
        &tab,
        serde_json::from_value(json!({"action":"cancel",
        "startId":next["startId"],"loginId":next["login"]["loginId"]}))
        .unwrap(),
    )
    .await
    .unwrap();
}

#[test]
fn a_native_process_exit_clears_the_challenge_but_keeps_its_owner_only_failure() {
    let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let session = engine::for_tab(&tab).unwrap();
    pending(&session, "owned-provider-attempt");
    let other = sibling(&fixture.service, &tab);
    observe(&fixture.service, &session);
    let (process, _wire, _stopping, ended) = super::super::super::process::test_ports::controlled();
    *session.process.lock() = Some(Arc::new(process));
    ended.send_replace(Some(
        super::super::super::model::RuntimeFailure::ProcessExited {
            code: Some(1),
            signal: None,
            stderr: String::new(),
            requested: false,
        },
    ));
    super::super::record_login_exit(&fixture.service, &session);
    super::super::forget(&session);
    session.login.lock().login = None;
    engine::publish(&fixture.service, &tab, &session);
    let owner = show(&fixture.service, &tab).unwrap();
    assert!(owner["login"].is_null());
    assert_eq!(owner["failure"]["loginId"], "owned-provider-attempt");
    assert_eq!(
        owner["failure"]["error"],
        "The sign-in ended before it finished. Start again."
    );
    assert_eq!(
        show(&fixture.service, &tab).unwrap()["failure"],
        owner["failure"]
    );
    assert!(show(&fixture.service, &other).unwrap()["failure"].is_null());
    let public = fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .agent_runtime_state
        .clone()
        .unwrap();
    assert!(public.get("failure").is_none());
    assert!(!public.to_string().contains("sign-in ended"));
}
