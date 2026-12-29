use super::*;

fn declared(state: &str) -> Value {
    serde_json::json!({"state":"degraded","epoch":3,"auth":"unknown",
        "reason":"opaque other startup failure","failureCode":"runtime_start_unbound",
        "authentication":{"state":state,"methods":[{"id":"opaque-method","name":"Method","available":true}]},
        "loginBinding":{"providerId":"fixture","account":"default","nonce":"before-daemon","epoch":3}})
}

#[test]
fn declared_signin_need_survives_unknown_epochs_until_a_known_answer_or_scope_change() {
    let mut known = declared("needs_auth");
    retain_runtime_signin_requirement(None, &mut known, "fixture", "default", None, true);
    for mut next in [
        declared("unknown"),
        serde_json::json!({"state":"loading","epoch":4,"auth":"unknown"}),
    ] {
        retain_runtime_signin_requirement(
            Some(&known),
            &mut next,
            "fixture",
            "default",
            None,
            true,
        );
        assert_eq!(next["authentication"]["state"], "needs_auth");
        assert!(next.get("login").is_none());
        assert!(next.get("authAuthority").is_none());
    }
    for (provider, account, namespace) in [
        ("other", "default", None),
        ("fixture", "other", None),
        ("fixture", "default", Some("other")),
    ] {
        let mut next = declared("unknown");
        retain_runtime_signin_requirement(
            Some(&known),
            &mut next,
            provider,
            account,
            namespace,
            true,
        );
        assert_eq!(next["authentication"]["state"], "unknown");
        assert!(next.get("signInRequirement").is_none());
        let mut cached = known.clone();
        retain_runtime_signin_requirement(
            Some(&known),
            &mut cached,
            provider,
            account,
            namespace,
            false,
        );
        assert_eq!(cached["authentication"]["state"], "unknown");
        assert!(cached.get("signInRequirement").is_none());
    }
    let mut changed = declared("unknown");
    changed["authentication"]["methods"][0]["id"] = "another-method".into();
    retain_runtime_signin_requirement(Some(&known), &mut changed, "fixture", "default", None, true);
    assert_eq!(changed["authentication"]["state"], "unknown");
    let mut authenticated = declared("authenticated");
    retain_runtime_signin_requirement(
        Some(&known),
        &mut authenticated,
        "fixture",
        "default",
        None,
        true,
    );
    assert_eq!(authenticated["authentication"]["state"], "authenticated");
    assert!(authenticated.get("signInRequirement").is_none());
    let mut later = declared("unknown");
    retain_runtime_signin_requirement(
        Some(&authenticated),
        &mut later,
        "fixture",
        "default",
        None,
        true,
    );
    assert_eq!(later["authentication"]["state"], "unknown");
    let mut old = declared("unknown");
    old["reason"] = "Authentication required; sign in".into();
    let mut next = declared("unknown");
    retain_runtime_signin_requirement(Some(&old), &mut next, "fixture", "default", None, true);
    assert_eq!(next["authentication"]["state"], "unknown");
    assert_eq!(next["reason"], "opaque other startup failure");
}

#[test]
fn a_pending_declared_signin_restores_as_a_new_card_without_an_attempt_or_authority() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    let target = mux.get_tab_mut(&tab).unwrap();
    target.agent_type = Some("fixture".into());
    let mut state = declared("needs_auth");
    state["state"] = "loginPending".into();
    state["auth"] = "signedOut".into();
    state["login"] = serde_json::json!({"status":"pending","loginId":"old-attempt","url":"https://example.invalid/old","userCode":"old-code"});
    state["startId"] = "old-start".into();
    state["loginIdentity"] = serde_json::json!({"loginId":"old-attempt"});
    state["codeSubmission"] = serde_json::json!({"loginId":"old-attempt","status":"written"});
    state["authAuthority"] = serde_json::json!({"cliAuth":"authenticated","billingMode":"opaque"});
    target.agent_runtime_state = Some(state);
    let encoded = serde_json::to_vec(&mux.to_session_snapshot()).unwrap();
    let saved = serde_json::from_slice(&encoded).unwrap();
    let restored = crate::multiplexer::state::MultiplexerState::from_session_snapshot(&saved);
    let state = restored
        .get_tab(&tab)
        .unwrap()
        .agent_runtime_state
        .as_ref()
        .unwrap();
    assert_eq!(state["authentication"]["state"], "needs_auth");
    assert_eq!(state["auth"], "unknown");
    assert_eq!(state["state"], "unloaded");
    for field in [
        "login",
        "startId",
        "loginBinding",
        "loginIdentity",
        "codeSubmission",
        "authAuthority",
    ] {
        assert!(state.get(field).is_none(), "{field}");
    }
    assert!(!state.to_string().contains("old-attempt"));
    let mut initialized = declared("unknown");
    retain_runtime_signin_requirement(
        Some(state),
        &mut initialized,
        "fixture",
        "default",
        None,
        true,
    );
    assert_eq!(initialized["authentication"]["state"], "needs_auth");
    assert_eq!(initialized["reason"], "opaque other startup failure");
    let mut authenticated = declared("authenticated");
    retain_runtime_signin_requirement(
        Some(&initialized),
        &mut authenticated,
        "fixture",
        "default",
        None,
        true,
    );
    assert!(authenticated.get("signInRequirement").is_none());
}
#[test]
fn login_values_expire_in_live_tab_serialization() {
    let state = Some(
        serde_json::json!({"state":"loginPending","login":{"status":"pending","url":"https://example.invalid/opaque-path","userCode":"opaque-token","expiresAtMs":5000}}),
    );
    let visible = project(state.clone(), 4999).unwrap();
    assert_eq!(visible["login"]["userCode"], "opaque-token");
    let hidden = project(state, 5000).unwrap();
    assert!(hidden["login"].get("url").is_none());
    assert!(hidden["login"].get("userCode").is_none());
    assert_eq!(hidden["login"]["status"], "failed");
}

#[test]
fn expired_login_values_are_removed_from_actual_tab_readback() {
    let (mut mux, tab) = crate::multiplexer::state::MultiplexerState::new();
    mux.get_tab_mut(&tab).unwrap().agent_runtime_state = Some(
        serde_json::json!({"state":"loginPending","login":{"status":"pending","url":"https://example.invalid/opaque-path","userCode":"opaque-token","expiresAtMs":0}}),
    );
    let live = serde_json::to_value(mux.get_tab(&tab).unwrap()).unwrap();
    assert_eq!(live["agent_runtime_state"]["login"]["status"], "failed");
    assert!(live["agent_runtime_state"]["login"].get("url").is_none());
    assert!(live["agent_runtime_state"]["login"]
        .get("userCode")
        .is_none());
}
