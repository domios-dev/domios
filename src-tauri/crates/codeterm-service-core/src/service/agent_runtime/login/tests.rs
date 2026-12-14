use super::*;

#[test]
fn pending_login_ownership_is_scoped_to_the_account() {
    let (_first, first_tab, _peer_a, _cleanup_a) = engine::test_support::runtime_fixture();
    let (_second, second_tab, _peer_b, _cleanup_b) = engine::test_support::runtime_fixture();
    let first = engine::for_tab(&first_tab).unwrap();
    let second = engine::for_tab(&second_tab).unwrap();
    *first.account.lock() = "claim-fixture-a".into();
    *second.account.lock() = "claim-fixture-b".into();
    let pending =
        serde_json::from_value(json!({"status":"pending","loginId":"claim-fixture"})).unwrap();
    first.login.lock().login = Some(pending);
    claim(&first, &first_tab).unwrap();
    claim(&second, &second_tab).unwrap();
    forget(&second);
    *second.account.lock() = "claim-fixture-a".into();
    assert!(claim(&second, &second_tab).is_err());
    forget(&first);
    claim(&second, &second_tab).unwrap();
    forget(&second);
}

#[test]
fn account_mismatch_rejects_the_old_runtime_with_an_unchanged_nonce() {
    let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let session = engine::for_tab(&tab).unwrap();
    engine::validate_binding(&fixture.service, &session).unwrap();
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab)
        .unwrap()
        .restorable_launch
        .account_id = Some("different-account".into());
    assert!(matches!(
        engine::validate_binding(&fixture.service, &session),
        Err(RuntimeFailure::Superseded)
    ));
}

#[test]
fn login_binding_waits_for_mux_without_holding_a_session_lock() {
    let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let service = &fixture.service;
    let session = engine::for_tab(&tab).unwrap();
    let (reached, at_mux) = std::sync::mpsc::channel::<()>();
    let (report, result) = std::sync::mpsc::channel();
    assert!(service
        .set_ext(engine::ExpectedLaunchCommit {
            stage: "login_binding",
            callback: Mutex::new(Some(Box::new(move |_| {
                reached.send(()).unwrap();
                let free: bool = result.recv().unwrap();
                assert!(free, "a session lock is held while waiting for mux");
            }))),
        })
        .is_ok());
    let (live, target) = (&session, tab.as_str());
    std::thread::scope(|scope| {
        let restore = scope.spawn(move || {
            at_mux.recv().unwrap();
            let mux = service.mux.write();
            let free = live.context.try_lock().is_some()
                && live.account.try_lock().is_some()
                && live.state.try_lock().is_some();
            if free {
                engine::has_live_bound_session(mux.get_tab(target).unwrap());
            }
            drop(mux);
            report.send(free).unwrap();
        });
        let binding = session_login_binding(service, &tab, &session);
        assert_eq!(binding.nonce, session.context.lock().binding_nonce);
        restore.join().unwrap();
    });
}

#[test]
fn completion_requires_exact_pending_login_and_canceled_cannot_resume() {
    let pending = RuntimeLoginState {
        instructions: None,
        code_input: None,
        status: RuntimeLoginStatus::Pending,
        login_id: Some("own".into()),
        method: Some(RuntimeLoginMethod::Browser),
        url: None,
        user_code: None,
        expires_at_ms: None,
        error: None,
    };
    let event = RuntimeLoginState {
        status: RuntimeLoginStatus::Completed,
        ..pending.clone()
    };
    assert!(matching_completion(Some(&pending), &event));
    assert!(!matching_completion(
        Some(&pending),
        &RuntimeLoginState {
            login_id: Some("foreign".into()),
            ..event.clone()
        }
    ));
    assert!(!matching_completion(
        Some(&RuntimeLoginState {
            status: RuntimeLoginStatus::Canceled,
            ..pending
        }),
        &event
    ));
    assert!(!matching_completion(None, &event));
}

#[test]
fn login_projection_removes_expired_and_finished_values() {
    let pending: RuntimeLoginState = serde_json::from_value(json!({"status":"pending","loginId":"opaque-id","url":"https://example.invalid/opaque-path","userCode":"opaque-token","expiresAtMs":5000,"instructions":"Opaque challenge instructions","codeInput":true})).unwrap();
    let current = serde_json::to_value(project(Some(&pending), 4999)).unwrap();
    assert_eq!(current["url"], "https://example.invalid/opaque-path");
    assert_eq!(current["userCode"], "opaque-token");
    assert_eq!(current["expiresAtMs"], 5000);
    assert_eq!(current["instructions"], "Opaque challenge instructions");
    assert_eq!(current["codeInput"], true);
    for state in [
        pending.clone(),
        RuntimeLoginState {
            status: RuntimeLoginStatus::Completed,
            ..pending.clone()
        },
        RuntimeLoginState {
            status: RuntimeLoginStatus::Canceled,
            ..pending
        },
    ] {
        let hidden = serde_json::to_value(project(Some(&state), 5000)).unwrap();
        assert!(hidden.get("url").is_none());
        assert!(hidden.get("userCode").is_none());
        assert!(hidden.get("instructions").is_none());
        assert!(hidden.get("codeInput").is_none());
    }
    assert!(project(None, 0).is_none());
}

#[test]
fn only_a_live_pending_sign_in_blocks_another_and_names_its_tab() {
    let pending: RuntimeLoginState =
        serde_json::from_value(json!({"status":"pending","loginId":"opaque","expiresAtMs":5000}))
            .unwrap();
    let refusal = claim_refusal(Some("other"), Some(&pending), "own", 4999).unwrap();
    assert!(refusal.contains("tab other"));
    assert!(claim_refusal(Some("own"), Some(&pending), "own", 4999)
        .unwrap()
        .contains("this tab"));
    let starting = RuntimeLoginState {
        expires_at_ms: None,
        ..pending.clone()
    };
    assert!(claim_refusal(Some("other"), Some(&starting), "own", u64::MAX).is_some());
    assert!(claim_refusal(Some("other"), Some(&pending), "own", 5000).is_none());
    for status in [
        RuntimeLoginStatus::Completed,
        RuntimeLoginStatus::Failed,
        RuntimeLoginStatus::Canceled,
    ] {
        let finished = RuntimeLoginState {
            status,
            ..pending.clone()
        };
        assert!(claim_refusal(Some("other"), Some(&finished), "own", 0).is_none());
    }
    assert!(claim_refusal(Some("other"), None, "own", 0).is_none());
    assert!(claim_refusal(None, Some(&pending), "own", 0).is_none());
}

#[test]
fn sign_in_failures_keep_the_real_reason_without_the_submitted_key() {
    let provider = codeterm_plugin::agent_runtime::RuntimeFailure::new(
        RuntimeFailureCode::ProviderRefused,
        "Sign-in failed: failed to start login server",
    );
    assert_eq!(
        run_failure_reason(&RuntimeFailure::Refused(provider.to_string())),
        "Sign-in failed: failed to start login server"
    );
    assert_eq!(
        run_failure_reason(&RuntimeFailure::Refused(
            "RPC method outside declared contract".into()
        )),
        "Sign-in failed: RPC method outside declared contract"
    );
    assert_eq!(
        run_failure_reason(&RuntimeFailure::Deadline),
        "Sign-in failed: Runtime did not respond in time"
    );
    assert_eq!(
        safe_reason(
            "Invalid key\n opaque-key-value  rejected",
            Some(" opaque-key-value ")
        ),
        "Invalid key <redacted> rejected"
    );
    assert_eq!(safe_reason("  ", None), "Sign-in failed. Try again.");
    let bounded = safe_reason(&"x".repeat(400), None);
    assert_eq!(bounded.chars().count(), 300);
    assert!(bounded.ends_with('…'));
}
