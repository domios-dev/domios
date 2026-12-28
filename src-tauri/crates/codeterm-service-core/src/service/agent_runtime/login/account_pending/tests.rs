use super::*;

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
    )
    .await
    .unwrap_err();
    assert!(refused.contains("ended"));
    let different = operate(
        &fixture.service,
        &other,
        serde_json::from_value(json!({"method":"browser"})).unwrap(),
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
