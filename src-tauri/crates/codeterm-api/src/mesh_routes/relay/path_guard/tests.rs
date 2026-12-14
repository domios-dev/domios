use super::zeroize_if_sensitive;

#[test]
fn an_answer_to_a_prompt_is_wiped_like_every_other_relayed_secret() {
    let after = |path: &str, body: serde_json::Value| {
        let mut body = body;
        zeroize_if_sensitive("POST", path, &mut body);
        body
    };
    let secret = || serde_json::json!({ "value": "opaque-secret" });
    let wiped = serde_json::json!({ "value": "" });
    for path in ["/api/tabs/t/prompt/respond", "/api/secure-input/deliver"] {
        assert_eq!(after(path, secret()), wiped);
    }
    let typed = || serde_json::json!({ "text": "opaque-secret" });
    let answered = after("/api/tabs/t/prompt/respond", typed());
    assert!(!answered.to_string().contains("opaque-secret"));
    assert_eq!(after("/api/tabs/t/send", typed()), typed());
    let login = serde_json::json!({ "action": "code", "code": "opaque-code" });
    assert_eq!(after("/api/tabs/t/agent/runtime/login", login)["code"], "");
    assert_eq!(after("/api/tabs/t/send", secret()), secret());
}
