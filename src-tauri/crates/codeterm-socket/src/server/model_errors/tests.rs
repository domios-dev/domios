use super::*;

#[test]
fn spawn_profile_error_keeps_typed_rpc_data() {
    let refusal = codeterm_service_core::service::spawn_params::LaunchProfileRefusal {
        code: "unknown_launch_profile".into(),
        provider: "fixture".into(),
        requested_profile: Some("nope".into()),
        declared_profile_ids: vec!["selected".into()],
        message: "unknown_launch_profile: fixture/nope; declared profile ids: [selected]".into(),
    };
    let error = launch_profile_rpc_error(refusal);
    assert_eq!(error.code, -32602);
    let data = error.data.unwrap();
    assert_eq!(data["code"], "unknown_launch_profile");
    assert_eq!(
        data["declared_profile_ids"],
        serde_json::json!(["selected"])
    );
}

#[test]
fn sandbox_spawn_refusal_preserves_typed_rpc_code_and_human_message() {
    let error = spawn_target_rpc_error(
        codeterm_service_core::service::spawn_params::SpawnTargetRefusal::ExecutionSandbox {
            provider: "opaque-runtime".into(),
            message: "opaque confinement refusal".into(),
        },
    );
    assert_eq!(error.code, -32602);
    assert_eq!(error.message, "opaque confinement refusal");
    assert_eq!(error.data.unwrap()["code"], "execution_sandbox_unsupported");
}

#[test]
fn general_workspace_agent_refusal_is_invalid_arguments_with_typed_code() {
    let code = codeterm_service_core::service::general_agent::GENERAL_WORKSPACE_AGENT_REFUSED;
    let message = format!("{code}: pass a project --workspace <id>");
    let error = spawn_rpc_error(message.clone());
    assert_eq!(error.code, -32602);
    assert_eq!(error.message, message);
    assert_eq!(error.data.unwrap()["code"], code);
}

#[test]
fn manager_admission_refusals_are_invalid_arguments_with_their_typed_code() {
    for code in MANAGER_ADMISSION_REFUSALS {
        let error = spawn_rpc_error(format!("{code}: opaque reason"));
        assert_eq!(error.code, -32602);
        assert_eq!(error.message, format!("{code}: opaque reason"));
        assert_eq!(error.data.unwrap()["code"], code);
    }
    let other = spawn_rpc_error("opaque daemon fault: detail".into());
    assert_eq!(other.code, -32603);
    assert!(other.data.is_none());
}

#[test]
fn account_refusal_reaches_rpc_callers_as_typed_data_and_readable_text() {
    use codeterm_service_core::service::provider_accounts::refusal::{
        AccountRefusal, RefusalReason,
    };
    let refusal = AccountRefusal {
        reason: RefusalReason::AtLimit {
            resets_at_ms: Some(1_700_000_000_000),
        },
        provider: "fixture".into(),
        provider_name: "Fixture".into(),
        account_id: "default".into(),
    };
    let error = account_refusal(JsonRpcError {
        code: -32603,
        message: refusal.error_message(),
        data: Some(serde_json::json!({"attempt_id": "opaque"})),
    });
    assert_eq!(error.code, -32602);
    assert_eq!(error.message, refusal.message());
    let data = error.data.unwrap();
    assert_eq!(data["code"], "provider_at_limit");
    assert_eq!(data["resets_at_ms"], 1_700_000_000_000_u64);
    assert_eq!(data["attempt_id"], "opaque");
}
