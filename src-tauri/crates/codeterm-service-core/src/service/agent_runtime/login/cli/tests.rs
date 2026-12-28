use super::*;
use crate::{
    multiplexer::{state::MultiplexerState, types::TabType},
    service::test_fixture::ServiceFixture,
};

pub(in crate::service::agent_runtime::login) fn pending(
) -> (ServiceFixture, String, watch::Receiver<bool>) {
    let (mut mux, tab) = MultiplexerState::new();
    let target = mux.get_tab_mut(&tab).unwrap();
    target.tab_type = TabType::Choice;
    target.agent_type = Some("fixture".into());
    target.session_binding_nonce = Some("own-nonce".into());
    let fixture = ServiceFixture::new(mux);
    register_cli_login_provider(&fixture);
    let (stop, stopping) = watch::channel(false);
    JOBS.lock().insert(tab.clone(), Job {
        service: controls(&fixture.service).active.clone(),
        job_id: NEXT_JOB_ID.fetch_add(1, Ordering::Relaxed),
        installation_id: None,
        provider: "fixture".into(),
        account: "default".into(),
        profile: None,
        owner_profile: None,
        attempt_generation: 0,
        session_id: None,
        nonce: Some("own-nonce".into()),
        epoch: 1,
        expires_at_ms: Some(now_ms().saturating_add(60_000)),
        code_submission: None,
        state: json!({
            "state": "loginPending",
            "epoch": 1,
            "auth": "signedOut",
            "loginCodeInput": true,
            "loginBinding": {"tabId": tab, "providerId": "fixture", "nonce": "own-nonce", "epoch": 1},
            "login": {"status": "pending", "loginId": "own-login", "url": "https://example.test/start"}
        }),
        stop: Some(stop),
        notification: None,
        input: None,
        credential_recovery: None,
    });
    (fixture, tab, stopping)
}

#[test]
fn generic_actions_on_a_credential_recovery_job_remain_local_only() {
    let (fixture, tab, _stopping) = pending();
    let code = serde_json::from_value(json!({"action": "code", "code": "opaque"})).unwrap();
    let requires_local =
        || super::super::requires_local_credential_recovery(&fixture.service, &tab, &code);
    assert!(!requires_local());
    {
        let mut jobs = JOBS.lock();
        let job = jobs.get_mut(&tab).unwrap();
        job.credential_recovery = Some(job_binding(job, &tab));
    }
    assert!(requires_local());
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .session_binding_nonce = Some("replacement".into());
    assert!(requires_local());
    JOBS.lock().remove(&tab);
}

pub(super) fn signed_in_observation() -> CliAuthObservation {
    CliAuthObservation {
        logged_in: true,
        account_label: Some("owner@example.test".into()),
        auth_method: Some("oauth".into()),
        subscription_type: Some("pro".into()),
        config_directory: Some("/home/owner/.provider".into()),
    }
}

fn signed_out_observation() -> CliAuthObservation {
    CliAuthObservation::default()
}

#[tokio::test]
async fn account_cleanup_waits_for_the_owned_cli_process_receipt() {
    let (_fixture, tab, mut stopping) = pending();
    let (completed, finished) = watch::channel(false);
    let stop = JOBS.lock().get(&tab).unwrap().stop.clone().unwrap();
    RUNS.lock().insert(
        tab.clone(),
        Arc::new(Run {
            active: Arc::new(Mutex::new(HashMap::new())),
            job_id: NEXT_JOB_ID.fetch_add(1, Ordering::Relaxed),
            id: "own-login".into(),
            provider: "fixture".into(),
            account: "default".into(),
            nonce: Some("own-nonce".into()),
            stop,
            finished,
        }),
    );
    let closing = close_and_wait(&tab, "fixture", "default", Some("own-nonce"));
    tokio::pin!(closing);
    tokio::select! {
        biased;
        result = &mut closing => panic!("cleanup finished without a process receipt: {result:?}"),
        _ = std::future::ready(()) => {}
    }
    stopping.changed().await.unwrap();
    assert!(*stopping.borrow());
    assert!(JOBS.lock().contains_key(&tab));
    completed.send_replace(true);
    closing.await.unwrap();
    assert!(!JOBS.lock().contains_key(&tab));
    assert!(!RUNS.lock().contains_key(&tab));
}

#[tokio::test]
async fn account_cleanup_does_not_treat_a_dropped_worker_as_completion() {
    let (_fixture, tab, _stopping) = pending();
    let (completed, finished) = watch::channel(false);
    let stop = JOBS.lock().get(&tab).unwrap().stop.clone().unwrap();
    RUNS.lock().insert(
        tab.clone(),
        Arc::new(Run {
            active: Arc::new(Mutex::new(HashMap::new())),
            job_id: NEXT_JOB_ID.fetch_add(1, Ordering::Relaxed),
            id: "own-login".into(),
            provider: "fixture".into(),
            account: "default".into(),
            nonce: Some("own-nonce".into()),
            stop,
            finished,
        }),
    );
    drop(completed);
    close(&tab);
    assert!(!JOBS.lock().contains_key(&tab));
    assert!(
        close_and_wait(&tab, "fixture", "default", Some("own-nonce"))
            .await
            .is_err()
    );
    assert!(RUNS.lock().contains_key(&tab));
    RUNS.lock().remove(&tab);
}

#[tokio::test]
async fn account_cleanup_retains_process_ownership_after_ui_job_removal() {
    let (_fixture, tab, _stopping) = pending();
    let (completed, finished) = watch::channel(false);
    let stop = JOBS.lock().get(&tab).unwrap().stop.clone().unwrap();
    RUNS.lock().insert(
        tab.clone(),
        Arc::new(Run {
            active: Arc::new(Mutex::new(HashMap::new())),
            job_id: NEXT_JOB_ID.fetch_add(1, Ordering::Relaxed),
            id: "own-login".into(),
            provider: "fixture".into(),
            account: "default".into(),
            nonce: Some("own-nonce".into()),
            stop,
            finished,
        }),
    );
    close(&tab);
    let closing = close_and_wait(&tab, "fixture", "default", Some("own-nonce"));
    tokio::pin!(closing);
    tokio::select! { biased;
        result=&mut closing=>panic!("UI removal was mistaken for process cleanup: {result:?}"),
        _=std::future::ready(())=>{}
    }
    completed.send_replace(true);
    closing.await.unwrap();
    assert!(!RUNS.lock().contains_key(&tab));
}

#[test]
fn cli_login_pending_publication_reaches_the_runtime_event_bus() {
    let (fixture, tab, _stopping) = pending();
    let mut events = fixture.service.events.subscribe();
    publish(&fixture.service, &tab);
    let data = std::iter::from_fn(|| events.try_recv().ok())
        .find_map(|event| match event.event {
            codeterm_events::SystemEvent::Generic { event_type, data }
                if event_type == "agent-runtime-state" && data["tab_id"] == tab =>
            {
                Some(data)
            }
            _ => None,
        })
        .expect("runtime state reaches the bus synchronously");
    assert_eq!(data["tab_id"], tab);
    assert_eq!(data["session_binding_nonce"], "own-nonce");
    assert_eq!(data["state"]["state"], "loginPending");
    assert_eq!(data["state"]["auth"], "signedOut");
    close(&tab);
}

#[tokio::test]
async fn cli_login_requires_own_completion_and_verified_authentication() {
    let (fixture, tab, _stopping) = pending();
    finish(
        &fixture.service,
        &tab,
        "foreign-login",
        Ok(signed_in_observation()),
    )
    .await;
    assert_eq!(
        show(&fixture.service, &tab).unwrap()["state"]["auth"],
        "signedOut"
    );
    finish(
        &fixture.service,
        &tab,
        "own-login",
        Ok(signed_out_observation()),
    )
    .await;
    let failure = show(&fixture.service, &tab).unwrap();
    assert_eq!(failure["state"]["auth"], "signedOut");
    assert!(failure["login"].is_null());
    assert_eq!(failure["failure"]["loginId"], "own-login");
    assert_eq!(
        failure["failure"]["error"],
        "The provider is still signed out. Try again."
    );
    assert_eq!(
        show(&fixture.service, &tab).unwrap()["failure"],
        failure["failure"]
    );
    assert_eq!(JOBS.lock()[&tab].state["login"]["status"], "failed");
    assert!(failure["login"].get("url").is_none());
    assert_eq!(failure["state"]["authAuthority"]["cliAuth"], "signed_out");
    close(&tab);
}

#[test]
fn cli_login_survives_runtime_rebind_but_rejects_the_old_binding_and_close_cancels_owner() {
    let (fixture, tab, mut stopping) = pending();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .session_binding_nonce = Some("new-nonce".into());
    observe(
        &fixture.service,
        &tab,
        "own-login",
        "https://example.test/stale".into(),
    );
    let restored = show(&fixture.service, &tab).unwrap();
    assert_eq!(restored["login"]["loginId"], "own-login");
    assert_eq!(restored["loginBinding"]["nonce"], "new-nonce");
    assert!(pending_login_binding(
        &fixture.service,
        &tab,
        None,
        None,
        Some("own-login"),
        Some("own-nonce"),
        None
    )
    .is_none());
    close(&tab);
    crate::async_runtime::block_on(async {
        assert!(stopping.changed().await.is_err());
    });
}

#[tokio::test]
async fn cli_login_canceled_attempt_cannot_become_signed_in() {
    let (fixture, tab, _stopping) = pending();
    JOBS.lock().get_mut(&tab).unwrap().state["login"] =
        json!({"status":"canceled","loginId":"own-login"});
    finish(
        &fixture.service,
        &tab,
        "own-login",
        Ok(signed_in_observation()),
    )
    .await;
    let shown = show(&fixture.service, &tab).unwrap();
    assert_eq!(shown["state"]["auth"], "signedOut");
    assert!(shown["login"].is_null());
    assert_eq!(JOBS.lock()[&tab].state["login"]["status"], "canceled");
    close(&tab);
}

#[tokio::test]
async fn cli_login_verified_completion_clears_link_and_code() {
    let (fixture, tab, _stopping) = pending();
    finish(
        &fixture.service,
        &tab,
        "own-login",
        Ok(signed_in_observation()),
    )
    .await;
    let ready = show(&fixture.service, &tab).unwrap();
    assert_eq!(ready["state"]["auth"], "signedIn");
    assert!(ready["login"].is_null());
    assert!(ready["failure"].is_null());
    assert_eq!(JOBS.lock()[&tab].state["login"]["status"], "completed");
    assert!(ready["login"].get("url").is_none());
    assert_eq!(ready["state"]["authAuthority"]["cliAuth"], "authenticated");
    assert_eq!(
        ready["state"]["authAuthority"]["accountLabel"],
        "owner@example.test"
    );
    assert_eq!(
        ready["state"]["authAuthority"]["billingMode"],
        "subscription"
    );
    close(&tab);
}

#[tokio::test]
async fn cli_login_old_account_cannot_publish_or_complete_under_the_same_nonce() {
    let (fixture, tab, mut stopping) = pending();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .restorable_launch
        .account_id = Some("account-b".into());
    finish(
        &fixture.service,
        &tab,
        "own-login",
        Ok(signed_in_observation()),
    )
    .await;
    observe(
        &fixture.service,
        &tab,
        "own-login",
        "https://example.test/late".into(),
    );
    let current = show(&fixture.service, &tab).unwrap();
    assert!(current["login"].is_null());
    assert!(current["startId"].is_null());
    assert_eq!(current["loginBinding"]["account"], "account-b");
    assert!(!JOBS.lock().contains_key(&tab));
    assert!(*stopping.borrow());
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .unwrap()
        .agent_runtime_state
        .is_none());
    cleanup(&fixture.service);
    assert!(!has(&tab));
    stopping.changed().await.unwrap();
    assert!(*stopping.borrow_and_update());
}

#[test]
fn cli_follow_up_requires_the_current_challenge_id() {
    let (fixture, tab, _stopping) = pending();
    for login_id in [None, Some("foreign-login"), Some("own-login")] {
        let request: LoginRequest =
            serde_json::from_value(json!({"action":"cancel","loginId":login_id})).unwrap();
        let jobs = JOBS.lock();
        assert_eq!(
            require_challenge(&fixture.service, &tab, &jobs[&tab], &request).is_ok(),
            login_id == Some("own-login")
        );
    }
    close(&tab);
}

pub(in crate::service::agent_runtime::login) fn register_cli_login_provider(
    fixture: &ServiceFixture,
) {
    register_cli_login_provider_for(fixture, "fixture");
}

pub(in crate::service::agent_runtime::login) fn register_cli_login_provider_for(
    fixture: &ServiceFixture,
    id: &str,
) {
    let manifest = json!({
        "id": id,
        "version": "1.0.0",
        "displayName": "Fixture CLI",
        "cliLogin": {
            "methods": [
                {"id": "subscription", "label": "Subscription", "args": ["auth", "login"]}
            ],
            "urlPattern": "(https://example\\.test/[^\\s]+)\\s",
            "timeoutMs": 60000,
            "codeInput": true
        },
        "capabilities": {
            "agentProvider": true
        }
    });
    let provider = codeterm_plugin::js_runtime::JsProvider::new(
        codeterm_plugin::js_runtime::PluginManifest::from_json_str(&manifest.to_string()).unwrap(),
        Arc::new(
            codeterm_plugin::js_runtime::PluginVm::from_source(id, "module.exports={};".into())
                .unwrap(),
        ),
    );
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(provider));
}

pub(super) fn pending_with_code_channel(
    epoch: u64,
    expires_at_ms: u64,
) -> (ServiceFixture, String, mpsc::Receiver<CodeSubmission>) {
    let (mut mux, tab) = MultiplexerState::new();
    {
        let target = mux.get_tab_mut(&tab).unwrap();
        target.agent_type = Some("fixture".into());
        target.agent_session_id = Some("own-session".into());
        target.session_binding_nonce = Some("own-nonce".into());
    }
    let fixture = ServiceFixture::new(mux);
    register_cli_login_provider(&fixture);
    fixture
        .service
        .ext::<crate::MeshStateHandle>()
        .lock()
        .ident
        .identity
        .instance_id = "inst-target".into();
    let (stop, _stopping) = watch::channel(false);
    let (input, codes) = mpsc::channel(1);
    JOBS.lock().insert(
        tab.clone(),
        Job {
            service: controls(&fixture.service).active.clone(),
            job_id: NEXT_JOB_ID.fetch_add(1, Ordering::Relaxed),
            installation_id: Some("inst-target".into()),
            provider: "fixture".into(),
            account: "default".into(),
            profile: None,
            owner_profile: None,
            attempt_generation: 0,
            session_id: Some("own-session".into()),
            nonce: Some("own-nonce".into()),
            epoch,
            expires_at_ms: Some(expires_at_ms),
            code_submission: None,
            state: json!({
                "state": "loginPending",
                "epoch": epoch,
                "auth": "signedOut",
                "loginCodeInput": true,
                "loginBinding": {
                    "installationId": "inst-target",
                    "tabId": tab,
                    "providerId": "fixture",
                    "sessionId": "own-session",
                    "nonce": "own-nonce",
                    "epoch": epoch,
                },
                "login": {
                    "status": "pending",
                    "loginId": "flow-current",
                    "method": "browser",
                    "url": "https://example.test/oauth/authorize?state=current",
                    "expiresAtMs": expires_at_ms,
                }
            }),
            stop: Some(stop),
            notification: None,
            input: Some(input),
            credential_recovery: None,
        },
    );
    (fixture, tab, codes)
}

#[tokio::test]
async fn cli_code_submission_rejects_binding_mismatch_stale_epoch_expired_and_different_flow() {
    let (fixture, tab, mut codes) = pending_with_code_channel(7, now_ms().saturating_add(60_000));

    let mismatched_cases = [
        (
            "wrong installation",
            json!({
                "action": "code", "code": "one-time-pkce-code", "loginId": "flow-current", "providerId": "fixture",
                "binding": {"installationId": "inst-other", "tabId": tab, "providerId": "fixture", "sessionId": "own-session", "nonce": "own-nonce", "epoch": 0}
            }),
        ),
        (
            "missing installation",
            json!({
                "action": "code", "code": "one-time-pkce-code", "loginId": "flow-current", "providerId": "fixture",
                "binding": {"tabId": tab, "providerId": "fixture", "sessionId": "own-session", "nonce": "own-nonce", "epoch": 0}
            }),
        ),
        (
            "wrong tab",
            json!({
                "action": "code", "code": "one-time-pkce-code", "loginId": "flow-current", "providerId": "fixture",
                "binding": {"installationId": "inst-target", "tabId": "foreign-tab", "providerId": "fixture", "sessionId": "own-session", "nonce": "own-nonce", "epoch": 0}
            }),
        ),
        (
            "wrong provider",
            json!({
                "action": "code", "code": "one-time-pkce-code", "loginId": "flow-current", "providerId": "fixture",
                "binding": {"installationId": "inst-target", "tabId": tab, "providerId": "other-provider", "sessionId": "own-session", "nonce": "own-nonce", "epoch": 0}
            }),
        ),
        (
            "wrong session",
            json!({
                "action": "code", "code": "one-time-pkce-code", "loginId": "flow-current", "providerId": "fixture",
                "binding": {"installationId": "inst-target", "tabId": tab, "providerId": "fixture", "sessionId": "foreign-session", "nonce": "own-nonce", "epoch": 0}
            }),
        ),
        (
            "wrong nonce",
            json!({
                "action": "code", "code": "one-time-pkce-code", "loginId": "flow-current", "providerId": "fixture",
                "binding": {"installationId": "inst-target", "tabId": tab, "providerId": "fixture", "sessionId": "own-session", "nonce": "foreign-nonce", "epoch": 0}
            }),
        ),
        (
            "stale epoch",
            json!({
                "action": "code", "code": "one-time-pkce-code", "loginId": "flow-current", "providerId": "fixture",
                "binding": {"installationId": "inst-target", "tabId": tab, "providerId": "fixture", "sessionId": "own-session", "nonce": "own-nonce", "epoch": 6}
            }),
        ),
        (
            "different login flow id (URL correlation hazard)",
            json!({
                "action": "code", "code": "one-time-pkce-code", "loginId": "flow-other-pty-url", "providerId": "fixture",
                "binding": {"installationId": "inst-target", "tabId": tab, "providerId": "fixture", "sessionId": "own-session", "nonce": "own-nonce", "epoch": 0}
            }),
        ),
        (
            "missing binding",
            json!({"action": "code", "code": "one-time-pkce-code", "loginId": "flow-current", "providerId": "fixture"}),
        ),
    ];

    for (label, body) in mismatched_cases {
        let request: LoginRequest = serde_json::from_value(body).unwrap();
        let err = operate(&fixture.service, &tab, request)
            .await
            .expect_err(label);
        assert!(
            !err.contains("one-time-pkce-code"),
            "{label}: error must not echo code"
        );
        assert!(
            codes.try_recv().is_err(),
            "{label}: mismatched request must never reach provider stdin"
        );
    }
    close(&tab);

    // Expired flow must also be rejected before touching stdin.
    let (expired_fixture, expired_tab, mut expired_codes) =
        pending_with_code_channel(8, now_ms().saturating_sub(1));
    let request: LoginRequest = serde_json::from_value(json!({
        "action": "code", "code": "one-time-pkce-code", "loginId": "flow-current", "providerId": "fixture",
        "binding": {"installationId": "inst-target", "tabId": expired_tab, "providerId": "fixture", "sessionId": "own-session", "nonce": "own-nonce", "epoch": 8}
    }))
    .unwrap();
    assert!(operate(&expired_fixture.service, &expired_tab, request)
        .await
        .is_err());
    assert!(expired_codes.try_recv().is_err());
    close(&expired_tab);
}

#[tokio::test]
async fn cli_code_submission_writes_once_and_refuses_replay_after_uncertainty() {
    // 1. Accepted submission writes once and blocks replay.
    let (fixture, tab, mut codes) = pending_with_code_channel(10, now_ms().saturating_add(60_000));
    let make_req = || -> LoginRequest {
        serde_json::from_value(json!({
            "action": "code", "code": "secret-accepted-code", "loginId": "flow-current", "providerId": "fixture",
            "binding": show(&fixture.service, &tab).unwrap()["loginBinding"]
        }))
        .unwrap()
    };
    let receiver = tokio::spawn(async move {
        let (code, receipt) = codes.recv().await.expect("receives code once");
        assert_eq!(code.as_str(), "secret-accepted-code");
        receipt.send(process::CodeWriteOutcome::Written).unwrap();
        assert!(
            codes.recv().await.is_none(),
            "channel closes after one send"
        );
    });
    let accepted = operate(&fixture.service, &tab, make_req()).await.unwrap();
    assert_eq!(accepted["outcome"], "accepted");
    assert_eq!(accepted["codeSubmission"]["status"], "accepted");
    receiver.await.unwrap();
    let replay = operate(&fixture.service, &tab, make_req()).await;
    assert!(replay.is_err(), "replay after accepted must be refused");
    close(&tab);

    // 2. Uncertain delivery returns typed uncertain outcome and refuses replay.
    let (fixture, tab, mut codes) = pending_with_code_channel(11, now_ms().saturating_add(60_000));
    let make_req = || -> LoginRequest {
        serde_json::from_value(json!({
            "action": "code", "code": "secret-uncertain-code", "loginId": "flow-current", "providerId": "fixture",
            "binding": show(&fixture.service, &tab).unwrap()["loginBinding"]
        }))
        .unwrap()
    };
    let receiver = tokio::spawn(async move {
        let (code, receipt) = codes.recv().await.expect("receives code once");
        assert_eq!(code.as_str(), "secret-uncertain-code");
        receipt
            .send(process::CodeWriteOutcome::Uncertain(
                "flush unconfirmed".into(),
            ))
            .unwrap();
        assert!(codes.recv().await.is_none(), "no replay reaches stdin");
    });
    let uncertain = operate(&fixture.service, &tab, make_req()).await.unwrap();
    assert_eq!(uncertain["outcome"], "uncertain");
    assert_eq!(uncertain["codeSubmission"]["status"], "uncertain");
    receiver.await.unwrap();
    let replay = operate(&fixture.service, &tab, make_req())
        .await
        .expect_err("replay after uncertainty must be refused");
    assert!(replay.contains("uncertain"), "{replay}");
    close(&tab);
}

#[tokio::test]
async fn cli_code_submission_never_leaks_secret_to_logs_events_or_state() {
    struct CaptureLogs(Mutex<Vec<String>>);
    impl log::Log for CaptureLogs {
        fn enabled(&self, _metadata: &log::Metadata<'_>) -> bool {
            true
        }
        fn log(&self, record: &log::Record<'_>) {
            self.0.lock().push(format!("{}", record.args()));
        }
        fn flush(&self) {}
    }
    static CAPTURE_LOGS: LazyLock<CaptureLogs> =
        LazyLock::new(|| CaptureLogs(Mutex::new(Vec::new())));

    let _ = log::set_logger(&*CAPTURE_LOGS);
    log::set_max_level(log::LevelFilter::Trace);
    CAPTURE_LOGS.0.lock().clear();

    let sentinel = "pkce-sentinel-secret-9f4e2a1b";
    let (fixture, tab, mut codes) = pending_with_code_channel(12, now_ms().saturating_add(60_000));
    let mut bus_events = fixture.service.events.subscribe();

    // 1. Trigger logged refusal through top-level operate() (wrong epoch -> log::warn!).
    let bad_req: LoginRequest = serde_json::from_value(json!({
        "action": "code", "code": sentinel, "loginId": "flow-current", "providerId": "fixture",
        "binding": {"installationId": "inst-target", "tabId": tab, "providerId": "fixture", "sessionId": "own-session", "nonce": "own-nonce", "epoch": 1}
    }))
    .unwrap();
    let refused = super::super::operate(&fixture.service, &tab, bad_req)
        .await
        .unwrap_err();
    assert!(!refused.contains(sentinel));

    // 2. Trigger accepted submission through top-level operate().
    let good_req: LoginRequest = serde_json::from_value(json!({
        "action": "code", "code": sentinel, "loginId": "flow-current", "providerId": "fixture",
        "binding": show(&fixture.service, &tab).unwrap()["loginBinding"]
    }))
    .unwrap();
    let receiver = tokio::spawn(async move {
        let (code, receipt) = codes.recv().await.unwrap();
        assert_eq!(code.as_str(), sentinel);
        receipt.send(process::CodeWriteOutcome::Written).unwrap();
    });
    let response = super::super::operate(&fixture.service, &tab, good_req)
        .await
        .unwrap();
    receiver.await.unwrap();

    // Scan captured logs, HTTP response, show(), mux state, UI events, and event bus.
    let logs = CAPTURE_LOGS.0.lock().join("\n");
    assert!(!logs.contains(sentinel), "secret leaked into logs: {logs}");
    assert!(
        !response.to_string().contains(sentinel),
        "secret leaked into response"
    );
    let shown = show(&fixture.service, &tab).unwrap();
    assert!(
        !shown.to_string().contains(sentinel),
        "secret leaked into show()"
    );
    let mux_state = serde_json::to_string(
        &fixture
            .service
            .mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .agent_runtime_state,
    )
    .unwrap();
    assert!(
        !mux_state.contains(sentinel),
        "secret leaked into mux agent_runtime_state"
    );
    let ui_events = serde_json::to_string(&*fixture.ui.0.lock()).unwrap();
    assert!(
        !ui_events.contains(sentinel),
        "secret leaked into UI events"
    );
    while let Ok(event) = bus_events.try_recv() {
        let serialized = format!("{event:?}");
        assert!(
            !serialized.contains(sentinel),
            "secret leaked into system event bus"
        );
    }
    close(&tab);
}

#[test]
fn classify_auth_authority_skips_login_independently_of_sdk_and_blocks_unverified_subscriber() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let mut manager = codeterm_plugin::PluginManager::new();
    manager.set_registrar(fixture.service.agent_registry.clone());
    manager
        .activate_builtin_native_plugins()
        .expect("activate built-in native plugins");
    let native = fixture
        .service
        .agent_registry
        .all_provider_arcs()
        .into_iter()
        .find(|p| p.cli_login().is_some())
        .expect("registered native cli-login provider");
    let subscription_aliases = native
        .cli_login()
        .expect("native cli_login")
        .methods
        .into_iter()
        .find(|m| m.id == "subscription")
        .expect("native subscription method")
        .aliases;
    assert!(subscription_aliases.len() >= 2);
    for alias in &subscription_aliases {
        let mapped = authority::normalize_observed_auth_method(native.as_ref(), alias.clone());
        assert_eq!(mapped, "subscription");
        let alias_only_obs = CliAuthObservation {
            logged_in: true,
            account_label: None,
            auth_method: Some(mapped),
            subscription_type: None,
            config_directory: None,
        };
        assert_eq!(classify_billing_mode(&alias_only_obs), "subscription");
    }

    // Explicit API and SSO auth methods always take precedence over subscription_type hints.
    for (method, expected) in [
        ("console", "api"),
        ("api_key", "api"),
        ("sso", "sso"),
        ("enterprise_sso", "sso"),
    ] {
        let explicit_obs = CliAuthObservation {
            logged_in: true,
            account_label: None,
            auth_method: Some(method.into()),
            subscription_type: Some("pro".into()),
            config_directory: None,
        };
        assert_eq!(classify_billing_mode(&explicit_obs), expected);
    }

    let normalized_primary =
        authority::normalize_observed_auth_method(native.as_ref(), subscription_aliases[0].clone());
    let obs = CliAuthObservation {
        logged_in: true,
        account_label: Some("owner@example.test".into()),
        auth_method: Some(normalized_primary),
        subscription_type: Some("pro".into()),
        config_directory: Some("/home/owner/.provider".into()),
    };
    let authority =
        classify_auth_authority(&obs, Some("inst-a"), "work", Some("subscription"), false);
    assert_eq!(authority["targetInstallationId"], "inst-a");
    assert_eq!(authority["targetAccount"], "work");
    assert_eq!(authority["accountLabel"], "owner@example.test");
    assert_eq!(authority["billingMode"], "subscription");
    assert_eq!(authority["confirmedBillingMethod"], "subscription");
    assert_eq!(authority["billingConfirmationRequired"], false);
    assert_eq!(authority["cliAuth"], "authenticated");
    assert_eq!(authority["sdkAuth"], "missing");
    assert_eq!(authority["entitlement"], "blocked_unverified");
    assert_eq!(authority["skipLogin"], true);
    assert!(authority["recoveryAction"]
        .as_str()
        .is_some_and(|s| s.contains("Neighbor")));

    let api_obs = CliAuthObservation {
        logged_in: true,
        account_label: None,
        auth_method: Some("console".into()),
        subscription_type: None,
        config_directory: None,
    };
    // A paid key nobody confirmed never serves a tab that works for someone else.
    let unconfirmed_api = classify_auth_authority(&api_obs, Some("inst-a"), "default", None, false);
    assert_eq!(unconfirmed_api["skipLogin"], true);
    assert_eq!(unconfirmed_api["billingConfirmationRequired"], false);
    assert_eq!(unconfirmed_api["entitlement"], "blocked_unverified");
    assert_eq!(unconfirmed_api["allowedForInference"], false);

    // Confirmed Console/API selection authorizes paid API usage cleanly.
    let api_auth = classify_auth_authority(&api_obs, Some("inst-a"), "default", Some("api"), false);
    assert_eq!(api_auth["billingMode"], "api");
    assert_eq!(api_auth["confirmedBillingMethod"], "api");
    assert_eq!(api_auth["billingConfirmationRequired"], false);
    assert_eq!(api_auth["cliAuth"], "authenticated");
    assert_eq!(api_auth["sdkAuth"], "authorized");
    assert_eq!(api_auth["entitlement"], "api_key_authorized");
    assert_eq!(api_auth["skipLogin"], true);
    assert!(api_auth["recoveryAction"].is_null());
}

#[tokio::test]
async fn cli_code_submission_rejects_mismatched_account_binding() {
    let (fixture, tab, _codes) = pending_with_code_channel(14, now_ms().saturating_add(60_000));
    let mut binding = show(&fixture.service, &tab).unwrap()["loginBinding"].clone();
    binding["account"] = json!("other-account");
    let req: LoginRequest = serde_json::from_value(json!({
        "action": "code",
        "code": "opaque-code-account-check",
        "loginId": "flow-current",
        "providerId": "fixture",
        "binding": binding
    }))
    .unwrap();
    let err = operate(&fixture.service, &tab, req).await.unwrap_err();
    assert!(err.contains("different account"), "{err}");
    close(&tab);
}

#[test]
fn pending_official_url_requires_exact_binding_and_live_pending_flow() {
    let (fixture, tab, _codes) = pending_with_code_channel(15, now_ms().saturating_add(60_000));
    assert_eq!(
        pending_official_url(
            &fixture.service,
            &tab,
            Some("fixture"),
            Some("default"),
            Some("flow-current"),
            Some("own-nonce"),
            Some(15),
        )
        .as_deref(),
        Some("https://example.test/oauth/authorize?state=current")
    );
    assert!(pending_official_url(
        &fixture.service,
        &tab,
        Some("fixture"),
        Some("other-account"),
        Some("flow-current"),
        Some("own-nonce"),
        Some(15),
    )
    .is_none());
    assert!(pending_official_url(
        &fixture.service,
        &tab,
        Some("fixture"),
        Some("default"),
        Some("flow-stale"),
        Some("own-nonce"),
        Some(15),
    )
    .is_none());
    assert!(pending_official_url(
        &fixture.service,
        &tab,
        Some("fixture"),
        Some("default"),
        Some("flow-current"),
        Some("own-nonce"),
        Some(99),
    )
    .is_none());
    close(&tab);
}

#[tokio::test]
async fn cli_login_finish_enforces_expiry_generation_and_observed_billing_authority() {
    use crate::service::provider_accounts::{advance_scope_generation, confirmed_billing_method};

    let configure = |fixture: &ServiceFixture| {
        let root = fixture.temp.path().join("accounts");
        let config_path = fixture.temp.path().join("config.toml");
        crate::service::provider_accounts::test_support::configure(
            &fixture.service,
            root,
            config_path,
        )
        .expect("configure account fixture");
    };

    // 1. Expired login fails without committing billing confirmation.
    let (fixture, tab, _stopping) = pending();
    configure(&fixture);
    let gen_expired = advance_scope_generation(
        &fixture.service,
        Some("inst-finish"),
        "fixture",
        "default",
        None,
    );
    {
        let mut jobs = JOBS.lock();
        let job = jobs.get_mut(&tab).unwrap();
        job.installation_id = Some("inst-finish".into());
        job.attempt_generation = gen_expired;
        job.expires_at_ms = Some(now_ms().saturating_sub(1));
        job.state["login"]["choice"] = json!("subscription");
    }
    finish(
        &fixture.service,
        &tab,
        "own-login",
        Ok(signed_in_observation()),
    )
    .await;
    let expired = show(&fixture.service, &tab).unwrap();
    assert_eq!(expired["state"]["auth"], "signedOut");
    assert!(expired["login"].is_null());
    assert_eq!(JOBS.lock()[&tab].state["login"]["status"], "failed");
    assert!(expired["login"].get("url").is_none());
    assert_eq!(
        confirmed_billing_method(
            &fixture.service,
            Some("inst-finish"),
            "fixture",
            "default",
            None,
        ),
        None
    );
    close(&tab);

    // 2. Observed billing mismatch (selected console/api vs observed subscription) fails closed.
    let (fixture, tab, _stopping) = pending();
    configure(&fixture);
    let gen_mismatch = advance_scope_generation(
        &fixture.service,
        Some("inst-finish"),
        "fixture",
        "default",
        None,
    );
    {
        let mut jobs = JOBS.lock();
        let job = jobs.get_mut(&tab).unwrap();
        job.installation_id = Some("inst-finish".into());
        job.attempt_generation = gen_mismatch;
        job.state["login"]["choice"] = json!("console");
    }
    finish(
        &fixture.service,
        &tab,
        "own-login",
        Ok(signed_in_observation()),
    )
    .await;
    let mismatched = show(&fixture.service, &tab).unwrap();
    assert_eq!(mismatched["state"]["auth"], "signedOut");
    assert!(mismatched["login"].is_null());
    assert_eq!(JOBS.lock()[&tab].state["login"]["status"], "failed");
    assert!(mismatched["login"].get("url").is_none());
    assert_eq!(
        confirmed_billing_method(
            &fixture.service,
            Some("inst-finish"),
            "fixture",
            "default",
            None,
        ),
        None
    );
    close(&tab);

    // 3. Superseded attempt generation fails closed; matching generation and billing commits.
    let (fixture, tab, _stopping) = pending();
    configure(&fixture);
    let stale_gen = advance_scope_generation(
        &fixture.service,
        Some("inst-finish"),
        "fixture",
        "default",
        None,
    );
    let current_gen = advance_scope_generation(
        &fixture.service,
        Some("inst-finish"),
        "fixture",
        "default",
        None,
    );
    {
        let mut jobs = JOBS.lock();
        let job = jobs.get_mut(&tab).unwrap();
        job.installation_id = Some("inst-finish".into());
        job.attempt_generation = stale_gen;
        job.state["login"]["choice"] = json!("subscription");
    }
    finish(
        &fixture.service,
        &tab,
        "own-login",
        Ok(signed_in_observation()),
    )
    .await;
    let superseded = show(&fixture.service, &tab).unwrap();
    assert_eq!(superseded["state"]["auth"], "signedOut");
    assert!(superseded["login"].is_null());
    assert_eq!(JOBS.lock()[&tab].state["login"]["status"], "failed");
    assert_eq!(
        confirmed_billing_method(
            &fixture.service,
            Some("inst-finish"),
            "fixture",
            "default",
            None,
        ),
        None
    );

    let (stop, _stopping) = watch::channel(false);
    {
        let mut jobs = JOBS.lock();
        let job = jobs.get_mut(&tab).unwrap();
        job.attempt_generation = current_gen;
        job.stop = Some(stop);
        job.state["login"] = json!({
            "status": "pending",
            "loginId": "own-login-current",
            "choice": "subscription",
            "url": "https://example.test/current"
        });
    }
    finish(
        &fixture.service,
        &tab,
        "own-login-current",
        Ok(signed_in_observation()),
    )
    .await;
    let completed = show(&fixture.service, &tab).unwrap();
    assert_eq!(completed["state"]["auth"], "signedIn");
    assert!(completed["login"].is_null());
    assert_eq!(JOBS.lock()[&tab].state["login"]["status"], "completed");
    assert_eq!(
        JOBS.lock()[&tab].state["login"]["confirmedBillingMethod"],
        "subscription"
    );
    assert!(completed["login"].get("url").is_none());
    assert_eq!(
        completed["state"]["authAuthority"]["confirmedBillingMethod"],
        "subscription"
    );
    assert_eq!(
        completed["state"]["authAuthority"]["billingConfirmationRequired"],
        false
    );
    assert_eq!(
        confirmed_billing_method(
            &fixture.service,
            Some("inst-finish"),
            "fixture",
            "default",
            None,
        )
        .as_deref(),
        Some("subscription")
    );
    close(&tab);
}

#[test]
fn classify_auth_authority_avoids_pointless_subscriber_reconfirmation_and_blocks_billing_mismatch()
{
    let sub_obs = signed_in_observation();
    let unconfirmed_sub = classify_auth_authority(&sub_obs, Some("inst-a"), "default", None, true);
    assert_eq!(unconfirmed_sub["billingMode"], "subscription");
    assert_eq!(unconfirmed_sub["billingConfirmationRequired"], false);
    assert_eq!(unconfirmed_sub["entitlement"], "blocked_unverified");
    assert_eq!(unconfirmed_sub["allowedForInference"], false);
    assert_eq!(unconfirmed_sub["skipLogin"], true);
    assert!(auth_authority_blocks_inference(Some(&unconfirmed_sub)));

    let api_obs = CliAuthObservation {
        logged_in: true,
        account_label: Some("api@example.test".into()),
        auth_method: Some("console".into()),
        subscription_type: None,
        config_directory: None,
    };
    let mismatched = classify_auth_authority(
        &api_obs,
        Some("inst-a"),
        "default",
        Some("subscription"),
        true,
    );
    assert_eq!(mismatched["entitlement"], "blocked_unverified");
    assert_eq!(mismatched["allowedForInference"], false);
    assert!(auth_authority_blocks_inference(Some(&mismatched)));

    let allowed_api =
        classify_auth_authority(&api_obs, Some("inst-a"), "default", Some("api"), true);
    assert_eq!(allowed_api["entitlement"], "api_key_authorized");
    assert_eq!(allowed_api["allowedForInference"], true);
    assert!(!auth_authority_blocks_inference(Some(&allowed_api)));
}

#[test]
fn stale_job_replacement_is_rejected_without_overwriting_newer_job() {
    let (fixture, tab, _stopping) = pending();
    let old_job_id = JOBS.lock().get(&tab).unwrap().job_id;
    let replacement_id = NEXT_JOB_ID.fetch_add(1, Ordering::Relaxed);
    {
        let mut jobs = JOBS.lock();
        let current = jobs.get_mut(&tab).unwrap();
        current.job_id = replacement_id;
        current.state["authAuthority"] = json!({"entitlement": "api_key_authorized"});
    }
    let scope = authority::LiveRefreshScope {
        tab: &tab,
        provider: "fixture",
        account: "default",
        profile: None,
        nonce: Some("own-nonce"),
        expected_epoch: 1,
    };
    let err = apply_live_refresh_to_job(
        &fixture.service,
        &scope,
        old_job_id,
        2,
        json!({"entitlement": "blocked_unverified"}),
    )
    .unwrap_err();
    assert_eq!(err, "The sign-in changed during the check. Check again.");
    let jobs = JOBS.lock();
    let kept = jobs.get(&tab).unwrap();
    assert_eq!(kept.job_id, replacement_id);
    assert_eq!(
        kept.state["authAuthority"]["entitlement"],
        "api_key_authorized"
    );
    drop(jobs);
    close(&tab);
}
