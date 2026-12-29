use super::*;

#[test]
fn a_declared_signin_requirement_survives_unknown_publication_and_owner_read_then_clears() {
    let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let session = engine::for_tab(&tab).unwrap();
    let authentication = |state: &str| {
        serde_json::from_value(json!({"state":state,
        "methods":[{"id":"opaque-method","name":"Method","available":true}]}))
        .unwrap()
    };
    session.maps.lock().authentication = Some(authentication("needs_auth"));
    *session.auth.lock() = RuntimeAuthState::SignedOut;
    engine::publish(&fixture.service, &tab, &session);
    session.maps.lock().authentication = Some(authentication("unknown"));
    *session.auth.lock() = RuntimeAuthState::Unknown;
    let epoch = session.state.lock().epoch;
    session.state.lock().degrade(
        epoch,
        &RuntimeFailure::Refused("opaque binary startup failure".into()),
    );
    engine::publish(&fixture.service, &tab, &session);
    let owner = account_pending::show(&fixture.service, &tab).unwrap();
    assert_eq!(owner["authentication"]["state"], "needs_auth");
    assert_eq!(owner["state"]["authentication"]["state"], "needs_auth");
    assert_eq!(owner["state"]["state"], "degraded");
    assert!(owner["state"]["reason"]
        .as_str()
        .unwrap()
        .contains("opaque binary startup failure"));
    assert!(owner["login"].is_null());
    assert_eq!(*session.auth.lock(), RuntimeAuthState::Unknown);
    assert_eq!(
        session.maps.lock().authentication.as_ref().unwrap().state,
        codeterm_plugin::agent_runtime::RuntimeAuthenticationState::Unknown
    );
    session.maps.lock().authentication = Some(authentication("authenticated"));
    *session.auth.lock() = RuntimeAuthState::SignedIn;
    engine::publish(&fixture.service, &tab, &session);
    let owner = account_pending::show(&fixture.service, &tab).unwrap();
    assert_eq!(owner["authentication"]["state"], "authenticated");
    assert!(owner["state"].get("signInRequirement").is_none());
}

fn challenge(svc: &ServiceContext, tab: &str) -> (String, Value) {
    let session = engine::for_tab(tab).unwrap();
    *session.auth.lock() = RuntimeAuthState::SignedOut;
    session.login.lock().login = Some(
        serde_json::from_value(json!({
            "status":"pending", "loginId":"private-attempt", "method":"device",
            "url":"https://example.test/private-challenge", "userCode":"private-device-code",
            "instructions":"private-instructions", "error":"private-error"
        }))
        .unwrap(),
    );
    account_pending::observe(svc, &session);
    let other = {
        let mut mux = svc.mux.write();
        let other = mux.create_tab_record();
        let target = mux.get_tab_mut(&other).unwrap();
        target.agent_type = Some(session.provider.clone());
        target.session_binding_nonce = Some(format!("nonce-{other}"));
        other
    };
    let private = account_pending::show(svc, &other).unwrap();
    (other, private["state"].clone())
}

#[test]
fn an_owner_read_stays_private_and_publication_preserves_a_newer_sibling_turn() {
    let (fixture, source, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let (other, private) = challenge(&fixture.service, &source);
    assert!(private["login"]["url"].is_string());
    let changed = other.clone();
    assert!(fixture
        .service
        .set_ext(engine::ExpectedLaunchCommit {
            stage: "login_view_before_commit",
            callback: Mutex::new(Some(Box::new(move |svc| {
                svc.mux
                    .write()
                    .get_tab_mut(&changed)
                    .unwrap()
                    .agent_runtime_state = Some(json!({
                    "state":"busy", "epoch":19, "activeTurnId":"new-turn",
                    "controls":{"opaque":"new-controls"}, "reason":"new-reason"
                }));
            }))),
        })
        .is_ok());
    publish(&fixture.service, &other, &private);
    let state = fixture
        .service
        .mux
        .read()
        .get_tab(&other)
        .unwrap()
        .agent_runtime_state
        .clone()
        .unwrap();
    assert_eq!(state["state"], "busy");
    assert_eq!(state["epoch"], 19);
    assert_eq!(state["activeTurnId"], "new-turn");
    assert_eq!(state["controls"]["opaque"], "new-controls");
    assert_eq!(state["reason"], "new-reason");
    assert_eq!(state["login"]["loginId"], "private-attempt");
    for field in ["url", "userCode", "instructions", "error"] {
        assert!(state["login"].get(field).is_none());
    }
    let events = serde_json::to_string(&*fixture.ui.0.lock()).unwrap();
    for secret in [
        "private-challenge",
        "private-device-code",
        "private-instructions",
        "private-error",
    ] {
        assert!(!events.contains(secret));
        assert!(!serde_json::to_string(&state).unwrap().contains(secret));
    }
    assert_eq!(
        account_pending::show(&fixture.service, &other).unwrap()["login"]["userCode"],
        "private-device-code"
    );
}

#[test]
fn a_cached_login_view_cannot_replace_a_new_binding_or_a_newer_attempt() {
    for new_binding in [false, true] {
        let (fixture, source, _peer, _cleanup) = engine::test_support::runtime_fixture();
        let (other, private) = challenge(&fixture.service, &source);
        let changed = other.clone();
        let owner = source.clone();
        assert!(fixture
            .service
            .set_ext(engine::ExpectedLaunchCommit {
                stage: "login_view_before_commit",
                callback: Mutex::new(Some(Box::new(move |svc| {
                    svc.mux
                        .write()
                        .get_tab_mut(&changed)
                        .unwrap()
                        .agent_runtime_state = Some(json!({"state":"busy","epoch":20}));
                    if new_binding {
                        svc.mux
                            .write()
                            .get_tab_mut(&changed)
                            .unwrap()
                            .session_binding_nonce = Some("replacement".into());
                    } else {
                        engine::for_tab(&owner)
                            .unwrap()
                            .login
                            .lock()
                            .login
                            .as_mut()
                            .unwrap()
                            .login_id = Some("new-attempt".into());
                        let _ = account_pending::show(svc, &changed).unwrap();
                    }
                }))),
            })
            .is_ok());
        publish(&fixture.service, &other, &private);
        let state = fixture
            .service
            .mux
            .read()
            .get_tab(&other)
            .unwrap()
            .agent_runtime_state
            .clone()
            .unwrap();
        assert_eq!(state, json!({"state":"busy","epoch":20}));
    }
}

#[tokio::test]
async fn failed_completion_details_stay_in_the_owner_read_and_out_of_every_public_view() {
    let (fixture, source, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let (other, _) = challenge(&fixture.service, &source);
    let session = engine::for_tab(&source).unwrap();
    let epoch = session.context.lock().epoch;
    session.login.lock().code_submission = Some(CodeSubmissionRecord {
        status: CodeSubmissionStatus::Submitted,
        login_id: "private-attempt".into(),
        reason: None,
    });
    let reason = "Provider refused https://example.test/secret-callback?code=echoed-private-code";
    let failed = RuntimeLoginState {
        status: RuntimeLoginStatus::Failed,
        error: Some(reason.into()),
        ..session.login.lock().login.clone().unwrap()
    };
    super::super::finish(&fixture.service, &session, epoch, failed)
        .await
        .unwrap();
    for tab in [&source, &other] {
        let public = fixture
            .service
            .mux
            .read()
            .get_tab(tab)
            .unwrap()
            .agent_runtime_state
            .clone()
            .unwrap();
        assert!(public["login"].is_null());
        assert!(public["codeSubmission"].is_null());
        assert!(public["login"].get("error").is_none());
        assert!(public["codeSubmission"].get("reason").is_none());
        assert!(!public.to_string().contains("secret-callback"));
        assert!(!public.to_string().contains("echoed-private-code"));
        let owner = account_pending::show(&fixture.service, tab).unwrap();
        if tab == &source {
            assert_eq!(owner["failure"]["error"], reason);
            assert_eq!(owner["failure"]["loginId"], "private-attempt");
        } else {
            assert!(owner["failure"].is_null());
        }
    }
    let submission = session.login.lock().code_submission.clone().unwrap();
    assert_eq!(submission.status, CodeSubmissionStatus::Failed);
    assert_eq!(submission.reason.as_deref(), Some(reason));
    let events = serde_json::to_string(&*fixture.ui.0.lock()).unwrap();
    assert!(!events.contains("secret-callback"));
    assert!(!events.contains("echoed-private-code"));
}
