use super::*;

#[test]
fn an_old_completion_cannot_clear_a_newer_failure_and_ended_attempts_cannot_republish() {
    let (fixture, a, _stopping) = super::super::cli::tests::pending();
    let b = {
        let mut mux = fixture.service.mux.write();
        let b = mux.create_tab_record();
        let target = mux.get_tab_mut(&b).unwrap();
        target.agent_type = Some("fixture".into());
        target.session_binding_nonce = Some("other-nonce".into());
        b
    };
    let login: RuntimeLoginState = serde_json::from_value(json!({"status":"failed",
        "loginId":"provider-id","error":"opaque owner-only failure"}))
    .unwrap();
    begin(&fixture.service, &a, "fixture", "default", "A").unwrap();
    let a_binding =
        super::super::view::binding(&fixture.service, &a, "fixture", "default").unwrap();
    note(&fixture.service, &a, &a_binding, Some("A"), &login);
    begin(&fixture.service, &b, "fixture", "default", "B").unwrap();
    let b_binding =
        super::super::view::binding(&fixture.service, &b, "fixture", "default").unwrap();
    note(&fixture.service, &b, &b_binding, Some("B"), &login);
    success(&fixture.service, "fixture", "default", Some("A"));
    assert!(view(&fixture.service, &a).is_null());
    assert_eq!(
        view(&fixture.service, &b)["error"],
        "opaque owner-only failure"
    );
    begin(&fixture.service, &b, "fixture", "default", "C").unwrap();
    note(&fixture.service, &b, &b_binding, Some("B"), &login);
    assert!(view(&fixture.service, &b).is_null());
    note(&fixture.service, &b, &b_binding, Some("C"), &login);
    assert_eq!(view(&fixture.service, &b)["startId"], "C");
    cancel(&fixture.service, "fixture", "default", Some("C"));
    note(&fixture.service, &b, &b_binding, Some("C"), &login);
    assert!(view(&fixture.service, &b).is_null());
    super::super::cli::close(&a);
}
