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
use codeterm_plugin::{
    js_runtime::{JsProvider, PluginManifest, PluginVm},
    provider::ProviderTrust,
};

fn sdk_fixture_manifest(id: &str, bundle_dir: Option<&std::path::Path>) -> PluginManifest {
    let manifest_json = serde_json::json!({
        "id": id,
        "version": "1.15.0",
        "displayName": "SDK Rerank Fixture",
        "binaryName": "fixture-cli",
        "cliBinary": "fixture-cli",
        "accounts": {
            "homeEnvironment": "FIXTURE_CONFIG_DIR",
            "defaultHome": "~/.fixture",
            "secretEnvironment": [
                "ANTHROPIC_API_KEY",
                "FIXTURE_API_KEY",
                "ANTHROPIC_AUTH_TOKEN",
                "FIXTURE_OAUTH_TOKEN"
            ],
            "excludedEnvironment": [
                "FIXTURE_SECURESTORAGE_DIR",
                "FIXTURE_EXCLUDED_DIR"
            ],
            "isolatedPaths": [".credentials.json"],
            "sharedPaths": [],
            "continuation": "unverified"
        },
        "capabilities": {
            "agentProvider": true,
            "chatBackend": { "spawnable": true, "sessionConfig": true, "agentTasks": false },
            "agentRuntime": {
                "runtime": "stdio-jsonrpc",
                "command": { "binary": "node", "args": [] },
                "sdkRuntime": {
                    "bundleScript": "sdk-host/index.mjs",
                    "sdkPackage": "@fixture/provider-sdk",
                    "sdkVersion": "0.3.321",
                    "minHostRuntimeVersion": "18.14.0",
                    "executableEnv": "DOMIOS_FIXTURE_EXECUTABLE",
                    "requiredCliBinary": "fixture-cli"
                },
                "inheritedEnvironmentExclusions": [
                    "FIXTURE_RUNTIME_MARKER",
                    "FIXTURE_SECURESTORAGE_DIR"
                ],
                "storeEnvironment": [
                    {
                        "variable": "FIXTURE_CONFIG_DIR",
                        "role": "config",
                        "defaultPath": "~/.fixture",
                        "kind": "directory"
                    }
                ],
                "requestMethods": { "initialize": ["initialize"] },
                "notificationMethods": []
            }
        },
        "permissions": { "subprocess": { "allow": ["node", "fixture-cli"] } }
    })
    .to_string();
    let mut manifest = PluginManifest::from_json_str(&manifest_json).unwrap();
    if let Some(dir) = bundle_dir {
        manifest.source_path = Some(dir.join("plugin.json"));
    }
    manifest
}

fn sdk_fixture_provider(
    id: &str,
    bundle_dir: Option<&std::path::Path>,
    trust: ProviderTrust,
) -> JsProvider {
    let manifest = sdk_fixture_manifest(id, bundle_dir);
    let vm = std::sync::Arc::new(PluginVm::from_source(id, "module.exports = {};".into()).unwrap());
    JsProvider::new_with_trust(manifest, vm, trust)
}

#[test]
fn non_sdk_provider_returns_not_sdk_provider_without_hardcoded_branch() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(sdk_fixture_provider(
            "sdk-provider",
            None,
            ProviderTrust::System,
        )));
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
    use crate::mem::{rerank::RerankConfig, MemKind, MemScope, NewMemItem, SearchQuery};
    use crate::mem_ops::search::RecallBackend;

    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let svc = &fixture.service;
    svc.agent_registry
        .register_provider(Box::new(sdk_fixture_provider(
            "sdk-provider",
            None,
            ProviderTrust::System,
        )));
    assert!(
        svc.agent_registry
            .provider_arc("sdk-provider")
            .and_then(|provider| provider.agent_runtime())
            .and_then(|runtime| runtime.sdk_runtime)
            .is_some(),
        "registered SDK provider must declare real SDK runtime capability"
    );
    let root = fixture.temp.path().join("accounts");
    let config_path = fixture.temp.path().join("config.toml");
    crate::service::provider_accounts::test_support::configure(svc, root, config_path)
        .expect("configure account fixture");

    let make_item = |title: &str, body: &str, importance: f64| NewMemItem {
        kind: MemKind::Note,
        scope: MemScope::Global,
        title: title.into(),
        summary: None,
        area: None,
        tags: vec![],
        body: body.into(),
        source: None,
        importance,
        source_path: None,
        pinned: false,
    };
    svc.mem
        .save(make_item(
            "sdk rerank alpha",
            "billing guard alpha memory entry",
            3.0,
        ))
        .expect("save alpha");
    svc.mem
        .save(make_item(
            "sdk rerank beta",
            "billing guard beta memory entry",
            1.0,
        ))
        .expect("save beta");
    let query = SearchQuery {
        query: "billing guard".into(),
        limit: Some(5),
        ..Default::default()
    };
    let local_ids: Vec<String> = svc
        .mem
        .search(&query)
        .expect("local search")
        .into_iter()
        .map(|hit| hit.item.id)
        .collect();
    assert_eq!(local_ids.len(), 2);

    let rerank_ids = |provider: &str| -> Vec<String> {
        let cfg = RerankConfig {
            enabled: true,
            provider: provider.into(),
            api_key_env: None,
            model: None,
        };
        svc.legacy_rerank(&query, &cfg)
            .expect("legacy_rerank fallback")
            .into_iter()
            .map(|hit| hit.item.id)
            .collect()
    };

    // 1. Confirmed billing method absent -> Unavailable (no query, local order preserved).
    assert!(matches!(
        resolve_sdk_rerank(svc, "sdk-provider"),
        SdkRerankResolution::Unavailable
    ));
    assert!(matches!(
        resolve_sdk_rerank(svc, "sdk-provider-sdk"),
        SdkRerankResolution::Unavailable
    ));
    assert_eq!(rerank_ids("sdk-provider"), local_ids);
    assert_eq!(rerank_ids("sdk-provider-sdk"), local_ids);

    // 2. Confirm billing for implicit default account, then corrupt account policy so
    //    starting_account returns Err. Must return Unavailable instead of collapsing to "default".
    let inst = crate::service::agent_runtime::login::local_installation_id(svc);
    let gen =
        current_scope_generation(svc, inst.as_deref(), "sdk-provider", IMPLICIT_ACCOUNT, None);
    confirm_billing_selection(
        svc,
        BillingConfirmationRequest {
            installation_id: inst.as_deref(),
            provider: "sdk-provider",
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
            .entry("sdk-provider".into())
            .or_default()
            .accounts
            .get_or_insert_with(Default::default);
        accounts.order = vec!["nonexistent-work-account".into()];
    }
    assert!(
        crate::service::provider_accounts::starting_account(
            svc,
            "sdk-provider",
            None,
            None,
            crate::service::provider_accounts::WhenSignedOut::Refuse,
        )
        .is_err(),
        "corrupted account policy must fail starting_account"
    );
    assert!(matches!(
        resolve_sdk_rerank(svc, "sdk-provider"),
        SdkRerankResolution::Unavailable
    ));
    assert_eq!(rerank_ids("sdk-provider"), local_ids);
}

#[test]
fn sdk_rerank_fails_closed_on_unverified_plugin_or_tampered_vendor_bundle() {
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
        vendor_dir.join("provider-sdk.mjs"),
        "export function query() {}\n",
    )
    .unwrap();
    std::fs::write(
        vendor_dir.join("provider-sdk.manifest.json"),
        serde_json::json!({
            "schema": 1,
            "package": "@fixture/provider-sdk",
            "version": "0.3.321",
            "entry": "provider-sdk.mjs",
            "sha256": "0000000000000000000000000000000000000000000000000000000000000000",
            "minHostRuntimeVersion": "18.14.0"
        })
        .to_string(),
    )
    .unwrap();

    let manifest = sdk_fixture_manifest("sdk-rerank-fixture", Some(&bundle_dir));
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

#[test]
fn sdk_rerank_scoped_env_scrubs_declared_provider_secrets_and_exclusions_by_billing_mode() {
    let provider = sdk_fixture_provider("sdk-env-fixture", None, ProviderTrust::System);
    let runtime = provider.agent_runtime().expect("agent runtime");
    let account_cap = provider.account_capability();

    let overlay = BTreeMap::from([
        (
            "FIXTURE_CONFIG_DIR".to_owned(),
            Some("/verified/overlay-home".to_owned()),
        ),
        (
            "ANTHROPIC_API_KEY".to_owned(),
            Some("leaked-overlay-key".to_owned()),
        ),
    ]);
    let verified_api_secrets = BTreeMap::from([
        (
            "ANTHROPIC_API_KEY".to_owned(),
            "verified-scoped-api-key".to_owned(),
        ),
        (
            "FIXTURE_OAUTH_TOKEN".to_owned(),
            "oauth-must-not-inject-in-api".to_owned(),
        ),
        (
            "UNDECLARED_SECRET".to_owned(),
            "undeclared-must-not-inject".to_owned(),
        ),
    ]);

    // 1. Subscription mode strips every declared secret/store/exclusion var even if secrets are supplied.
    let sub_env = compose_scoped_env(
        &runtime,
        account_cap.as_ref(),
        "subscription",
        Some(&overlay),
        None,
        Some(&verified_api_secrets),
    );
    assert_eq!(
        sub_env.get("FIXTURE_CONFIG_DIR"),
        Some(&Some("/verified/overlay-home".to_owned()))
    );
    for stripped in [
        "FIXTURE_RUNTIME_MARKER",
        "FIXTURE_SECURESTORAGE_DIR",
        "FIXTURE_EXCLUDED_DIR",
        "ANTHROPIC_API_KEY",
        "FIXTURE_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "FIXTURE_OAUTH_TOKEN",
    ] {
        assert_eq!(
            sub_env.get(stripped),
            Some(&None),
            "{stripped} must be stripped in subscription mode"
        );
    }
    assert_eq!(sub_env.get("UNDECLARED_SECRET"), None);

    // 2. API mode without verified scoped secrets still clears every declared inherited secret.
    let api_unverified = compose_scoped_env(
        &runtime,
        account_cap.as_ref(),
        "api",
        Some(&overlay),
        None,
        None,
    );
    assert_eq!(
        api_unverified.get("FIXTURE_CONFIG_DIR"),
        Some(&Some("/verified/overlay-home".to_owned()))
    );
    for stripped in [
        "FIXTURE_RUNTIME_MARKER",
        "FIXTURE_SECURESTORAGE_DIR",
        "FIXTURE_EXCLUDED_DIR",
        "ANTHROPIC_API_KEY",
        "FIXTURE_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "FIXTURE_OAUTH_TOKEN",
    ] {
        assert_eq!(
            api_unverified.get(stripped),
            Some(&None),
            "{stripped} must be stripped in api mode without verified scoped credentials"
        );
    }

    // 3. API mode with verified scoped credentials injects only declared non-OAuth verified secrets.
    let api_verified = compose_scoped_env(
        &runtime,
        account_cap.as_ref(),
        "api",
        Some(&overlay),
        None,
        Some(&verified_api_secrets),
    );
    assert_eq!(
        api_verified.get("FIXTURE_CONFIG_DIR"),
        Some(&Some("/verified/overlay-home".to_owned()))
    );
    assert_eq!(
        api_verified.get("ANTHROPIC_API_KEY"),
        Some(&Some("verified-scoped-api-key".to_owned()))
    );
    for stripped in [
        "FIXTURE_RUNTIME_MARKER",
        "FIXTURE_SECURESTORAGE_DIR",
        "FIXTURE_EXCLUDED_DIR",
        "FIXTURE_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "FIXTURE_OAUTH_TOKEN",
    ] {
        assert_eq!(
            api_verified.get(stripped),
            Some(&None),
            "{stripped} must remain stripped in verified api mode"
        );
    }
    assert_eq!(api_verified.get("UNDECLARED_SECRET"), None);
}
