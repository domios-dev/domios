use super::*;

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
