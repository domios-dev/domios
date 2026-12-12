use super::*;
use crate::{
    config::ConfigState,
    multiplexer::state::MultiplexerState,
    service::{
        provider_accounts::{
            confirm_billing_selection, current_scope_generation, BillingConfirmationRequest,
        },
        test_fixture::ServiceFixture,
    },
};

#[test]
fn non_sdk_provider_returns_not_sdk_provider_without_hardcoded_branch() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    for provider in [
        "auto",
        "",
        "anthropic",
        "openai",
        "haiku",
        "unknown-provider",
    ] {
        assert!(
            matches!(
                resolve_sdk_rerank(&fixture.service, provider),
                SdkRerankResolution::NotSdkProvider
            ),
            "provider '{provider}' should not resolve as SDK runtime"
        );
    }
}

#[test]
fn sdk_provider_without_confirmed_billing_or_on_account_error_preserves_local_order() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let svc = &fixture.service;
    let root = fixture.temp.path().join("accounts");
    let config_path = fixture.temp.path().join("config.toml");
    crate::service::provider_accounts::test_support::configure(svc, root, config_path)
        .expect("configure account fixture");

    // 1. Confirmed billing method absent -> Unavailable (no query, local order preserved).
    assert!(matches!(
        resolve_sdk_rerank(svc, "claude"),
        SdkRerankResolution::Unavailable
    ));
    assert!(matches!(
        resolve_sdk_rerank(svc, "claude-sdk"),
        SdkRerankResolution::Unavailable
    ));

    // 2. Confirm billing for implicit default account, then corrupt account policy so
    //    starting_account returns Err. Must return Unavailable instead of collapsing to "default".
    let inst = crate::service::agent_runtime::login::local_installation_id(svc);
    let gen = current_scope_generation(svc, inst.as_deref(), "claude", IMPLICIT_ACCOUNT, None);
    confirm_billing_selection(
        svc,
        BillingConfirmationRequest {
            installation_id: inst.as_deref(),
            provider: "claude",
            account: IMPLICIT_ACCOUNT,
            profile: None,
            selected_method: "api",
            observed_mode: "api",
            expected_generation: gen,
        },
    )
    .expect("confirm billing");

    if let Some(cfg_state) = svc.try_ext::<ConfigState>() {
        let mut cfg = cfg_state.lock();
        let accounts = cfg
            .agents
            .entry("claude".into())
            .or_default()
            .accounts
            .get_or_insert_with(Default::default);
        accounts.order = vec!["nonexistent-work-account".into()];
    }
    assert!(matches!(
        resolve_sdk_rerank(svc, "claude"),
        SdkRerankResolution::Unavailable
    ));
}

#[test]
fn sdk_rerank_fails_closed_on_unverified_plugin_or_tampered_vendor_bundle() {
    use codeterm_plugin::{
        js_runtime::{JsProvider, PluginManifest, PluginVm},
        provider::ProviderTrust,
    };

    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let svc = &fixture.service;
    let root = fixture.temp.path().join("accounts");
    let config_path = fixture.temp.path().join("config.toml");
    crate::service::provider_accounts::test_support::configure(svc, root, config_path)
        .expect("configure account fixture");

    let bundle_dir = fixture.temp.path().join("sdk-rerank-bundle");
    let sdk_host_dir = bundle_dir.join("sdk-host");
    let vendor_dir = sdk_host_dir.join("vendor");
    std::fs::create_dir_all(&vendor_dir).unwrap();
    std::fs::write(sdk_host_dir.join("index.mjs"), "export {};\n").unwrap();
    std::fs::write(sdk_host_dir.join("rerank.mjs"), "export {};\n").unwrap();
    std::fs::write(
        vendor_dir.join("claude-agent-sdk.mjs"),
        "export function query() {}\n",
    )
    .unwrap();
    std::fs::write(
        vendor_dir.join("claude-agent-sdk.manifest.json"),
        serde_json::json!({
            "schema": 1,
            "package": "@anthropic-ai/claude-agent-sdk",
            "version": "0.3.321",
            "entry": "claude-agent-sdk.mjs",
            "sha256": "0000000000000000000000000000000000000000000000000000000000000000",
            "minHostRuntimeVersion": "18.14.0"
        })
        .to_string(),
    )
    .unwrap();

    let manifest_json = serde_json::json!({
        "id": "sdk-rerank-fixture",
        "version": "1.15.0",
        "displayName": "SDK Rerank Fixture",
        "binaryName": "claude",
        "cliBinary": "claude",
        "capabilities": {
            "agentProvider": true,
            "chatBackend": { "spawnable": true, "sessionConfig": true, "agentTasks": false },
            "agentRuntime": {
                "runtime": "stdio-jsonrpc",
                "command": { "binary": "node", "args": [] },
                "sdkRuntime": {
                    "bundleScript": "sdk-host/index.mjs",
                    "sdkPackage": "@anthropic-ai/claude-agent-sdk",
                    "sdkVersion": "0.3.321",
                    "minHostRuntimeVersion": "18.14.0",
                    "executableEnv": "DOMIOS_CLAUDE_EXECUTABLE",
                    "requiredCliBinary": "claude"
                },
                "requestMethods": { "initialize": ["initialize"] },
                "notificationMethods": []
            }
        },
        "permissions": { "subprocess": { "allow": ["node", "claude"] } }
    })
    .to_string();
    let mut manifest = PluginManifest::from_json_str(&manifest_json).unwrap();
    manifest.source_path = Some(bundle_dir.join("plugin.json"));
    let vm = std::sync::Arc::new(
        PluginVm::from_source("sdk-rerank-fixture", "module.exports = {};".into()).unwrap(),
    );

    let inst = crate::service::agent_runtime::login::local_installation_id(svc);
    let gen = current_scope_generation(
        svc,
        inst.as_deref(),
        "sdk-rerank-fixture",
        IMPLICIT_ACCOUNT,
        None,
    );
    confirm_billing_selection(
        svc,
        BillingConfirmationRequest {
            installation_id: inst.as_deref(),
            provider: "sdk-rerank-fixture",
            account: IMPLICIT_ACCOUNT,
            profile: None,
            selected_method: "api",
            observed_mode: "api",
            expected_generation: gen,
        },
    )
    .expect("confirm billing");

    // 1. Unverified trust must fail closed and preserve local order.
    svc.agent_registry
        .register_provider(Box::new(JsProvider::new_with_trust(
            manifest.clone(),
            vm.clone(),
            ProviderTrust::Unverified,
        )));
    assert!(matches!(
        resolve_sdk_rerank(svc, "sdk-rerank-fixture"),
        SdkRerankResolution::Unavailable
    ));

    // 2. System trust with mismatched vendor SHA-256 must also fail closed.
    svc.agent_registry
        .register_provider(Box::new(JsProvider::new_with_trust(
            manifest,
            vm,
            ProviderTrust::System,
        )));
    assert!(matches!(
        resolve_sdk_rerank(svc, "sdk-rerank-fixture"),
        SdkRerankResolution::Unavailable
    ));
}
