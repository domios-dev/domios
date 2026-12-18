use super::*;

#[test]
fn update_handoff_waits_for_turn_and_recovers_only_once() {
    assert_eq!(decide(true, false, false, false, false), Decision::Restart);
    assert_eq!(decide(true, true, false, false, false), Decision::Wait);
    assert_eq!(decide(true, false, false, true, false), Decision::Observe);
    assert_eq!(decide(true, false, true, true, false), Decision::Restart);
    assert_eq!(decide(true, false, false, true, true), Decision::Observe);
    assert_eq!(decide(true, false, true, true, true), Decision::Stop);
    assert_eq!(decide(false, false, true, false, false), Decision::Stop);
    assert_eq!(decide(true, true, true, true, false), Decision::Wait);
}

#[test]
fn runtime_version_mismatch_uses_only_reported_version() {
    assert!(!version_mismatch(None, Some("2.0")));
    assert!(!version_mismatch(Some("2.0"), Some("2.0")));
    assert!(version_mismatch(Some("1.0"), Some("2.0")));
    assert!(!version_mismatch(Some("0.3.346"), None));
}

#[test]
fn non_cli_runtime_hosts_stay_ready_when_reporting_unrelated_version() {
    let direct: AgentRuntimeCapability = serde_json::from_value(serde_json::json!({
        "runtime": "stdio-jsonrpc",
        "command": { "binary": "provider-cli", "args": [] },
        "requestMethods": {},
        "notificationMethods": []
    }))
    .unwrap();
    assert!(runtime_reports_cli_version(&direct, &["provider-cli"]));
    assert!(runtime_reports_cli_version(
        &direct,
        &["primary-cli", "provider-cli"]
    ));

    let sdk_hosted: AgentRuntimeCapability = serde_json::from_value(serde_json::json!({
        "runtime": "stdio-jsonrpc",
        "command": { "binary": "node", "args": [] },
        "sdkRuntime": {
            "bundleScript": "sdk-host/index.mjs",
            "sdkPackage": "@example/sdk",
            "sdkVersion": "0.3.346",
            "minHostRuntimeVersion": "18.14.0",
            "executableEnv": "DOMIOS_EXAMPLE_EXECUTABLE",
            "requiredCliBinary": "provider-cli"
        },
        "requestMethods": {},
        "notificationMethods": []
    }))
    .unwrap();
    assert!(!runtime_reports_cli_version(&sdk_hosted, &["provider-cli"]));

    let profile_hosted: AgentRuntimeCapability = serde_json::from_value(serde_json::json!({
        "runtime": "stdio-jsonrpc",
        "command": { "binary": "acp-agent", "args": [] },
        "launchProfiles": {
            "example": { "binary": "example-acp", "args": [] }
        },
        "requestMethods": {},
        "notificationMethods": []
    }))
    .unwrap();
    assert!(!runtime_reports_cli_version(&profile_hosted, &["acp"]));

    let wrapper_hosted: AgentRuntimeCapability = serde_json::from_value(serde_json::json!({
        "runtime": "stdio-jsonrpc",
        "command": { "binary": "node", "args": [] },
        "requestMethods": {},
        "notificationMethods": []
    }))
    .unwrap();
    assert!(!runtime_reports_cli_version(
        &wrapper_hosted,
        &["provider-cli"]
    ));

    for capability in [&sdk_hosted, &profile_hosted, &wrapper_hosted] {
        let expected =
            runtime_reports_cli_version(capability, &["provider-cli"]).then_some("2.1.352");
        let mismatch = version_mismatch(Some("0.3.346"), expected);
        assert!(!mismatch);
        assert_eq!(
            decide(true, false, mismatch, true, false),
            Decision::Observe
        );
    }
}

#[test]
fn recoverable_failure_is_loading_until_the_single_recovery_is_exhausted() {
    let mut state = super::super::model::RuntimeState::unloaded(Some("own-thread".into()));
    state.degrade(
        0,
        &RuntimeFailure::SpawnFailed {
            reason: "fixture".into(),
        },
    );
    let mut hidden = state.snapshot();
    mask_recoverable_failure(&mut hidden, true);
    assert_eq!(hidden.state, "loading");
    assert_eq!(hidden.reason, None);
    let mut visible = state.snapshot();
    mask_recoverable_failure(&mut visible, false);
    assert_eq!(visible.state, "degraded");
    assert!(visible.reason.is_some());
}

#[test]
fn failed_update_handoff_preserves_failure_codes_for_refusals_and_transient_errors() {
    use super::super::model::RuntimeState;
    use codeterm_plugin::agent_runtime::RuntimeFailureCode;

    let mut grant_refused = RuntimeState::unloaded(Some("own-thread".into()));
    let epoch = grant_refused.begin();
    grant_refused.degrade(
        epoch,
        &RuntimeFailure::Refused("neighbor_restore_grant_required: opaque".into()),
    );
    let snapshot = grant_refused.snapshot();
    assert_eq!(snapshot.state, "degraded");
    assert_eq!(
        grant_refused.failure_code,
        Some(RuntimeFailureCode::ProviderRefused)
    );
    assert_eq!(
        grant_refused.access_failure.as_deref(),
        Some("neighbor_restore_grant_required")
    );

    let mut refused = RuntimeState::unloaded(Some("own-thread".into()));
    let epoch = refused.begin();
    refused.degrade(epoch, &RuntimeFailure::Refused("restart refused".into()));
    let snapshot = refused.snapshot();
    assert_eq!(snapshot.state, "degraded");
    assert!(snapshot
        .reason
        .as_deref()
        .is_some_and(|reason| reason.contains("restart refused")));
    assert_eq!(
        refused.failure_code,
        Some(RuntimeFailureCode::ProviderRefused)
    );

    let mut dead = RuntimeState::unloaded(Some("own-thread".into()));
    let epoch = dead.begin();
    dead.degrade(
        epoch,
        &RuntimeFailure::ProcessExited {
            code: Some(1),
            signal: None,
            stderr: "runtime dead".into(),
            requested: false,
        },
    );
    let snapshot = dead.snapshot();
    assert_eq!(snapshot.state, "degraded");
    assert!(snapshot
        .reason
        .as_deref()
        .is_some_and(|reason| reason.contains("runtime dead")));
    assert_eq!(
        dead.failure_code,
        Some(RuntimeFailureCode::ProcessUnavailable)
    );

    let mut timed_out = RuntimeState::unloaded(Some("own-thread".into()));
    let epoch = timed_out.begin();
    timed_out.degrade(epoch, &RuntimeFailure::Deadline);
    assert_eq!(timed_out.failure_code, Some(RuntimeFailureCode::Deadline));
}
