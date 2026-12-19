use super::*;

#[test]
fn only_a_listed_code_the_plugin_vouches_for_proves_a_prompt_unwritten() {
    let mut capability: codeterm_plugin::agent_runtime::AgentRuntimeCapability =
        serde_json::from_value(serde_json::json!({
            "runtime":"stdio-jsonrpc", "command":{"binary":"fixture-cli","args":[]},
            "requestMethods":{"submitTurn":["fixture/submit"]}, "notificationMethods":[],
            "turnScopedRequests":["submitTurn"]
        }))
        .unwrap();
    let reply = serde_json::from_value::<RpcReply>(serde_json::json!({
        "kind":"error", "error":{"code":-32096,"message":"opaque"}
    }))
    .unwrap();
    let code = RuntimeFailureCode::ProviderRefused;
    assert!(!proven_unwritten(
        &capability,
        &reply,
        code,
        true,
        false,
        false
    ));
    capability.unwritten_refusal_codes = vec![-32602];
    assert!(!proven_unwritten(
        &capability,
        &reply,
        code,
        true,
        false,
        false
    ));
    capability.unwritten_refusal_codes = vec![-32096];
    assert!(proven_unwritten(
        &capability,
        &reply,
        code,
        true,
        false,
        false
    ));
    assert!(!proven_unwritten(
        &capability,
        &reply,
        code,
        false,
        false,
        false
    ));
    assert!(!proven_unwritten(
        &capability,
        &reply,
        code,
        true,
        true,
        false
    ));
    assert!(!proven_unwritten(
        &capability,
        &reply,
        code,
        true,
        false,
        true
    ));
}

#[test]
fn only_correlated_overlapping_rpc_refusal_before_any_acceptance_settles_uncertain() {
    let error = |code, message| {
        serde_json::from_value::<RpcReply>(serde_json::json!({
            "kind":"error", "error":{"code":code,"message":message}
        }))
        .unwrap()
    };
    let reply = error(-32602, "opaque");
    let code = RuntimeFailureCode::ProviderRefused;
    assert!(eligible(&reply, code, true, true, false, false));
    assert!(eligible(
        &error(-32602, "unrelated wording"),
        code,
        true,
        true,
        false,
        false
    ));
    assert!(!eligible(
        &error(-32000, "opaque"),
        code,
        true,
        true,
        false,
        false
    ));
    assert!(!eligible(
        &RpcReply::Success {
            value: serde_json::json!({})
        },
        code,
        true,
        true,
        false,
        false
    ));
    assert!(!eligible(&reply, code, false, true, false, false));
    assert!(!eligible(&reply, code, true, false, false, false));
    assert!(!eligible(&reply, code, true, true, true, false));
    assert!(!eligible(&reply, code, true, true, false, true));
    assert!(!eligible(
        &reply,
        RuntimeFailureCode::AuthenticationRequired,
        true,
        true,
        false,
        false
    ));
}
