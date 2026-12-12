use super::*;
use crate::{multiplexer::state::MultiplexerState, service::test_fixture::ServiceFixture};
use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};

#[test]
fn an_unverified_draft_is_not_a_roster_account_and_cancellation_requires_its_own_id() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let provider = format!("account-fixture-{}", uuid::Uuid::new_v4().simple());
    let usual = fixture.temp.path().join("usual-home");
    std::fs::create_dir(&usual).unwrap();
    std::fs::write(usual.join("auth.json"), "opaque-usual-auth").unwrap();
    super::super::test_support::configure(
        &fixture.service,
        fixture.temp.path().join("account-data"),
        fixture.temp.path().join("config.json"),
    )
    .unwrap();
    let manifest = PluginManifest::from_json_str(&json!({
        "id":provider,"version":"1.0.0","displayName":"Fixture",
        "capabilities":{"agentProvider":true,"binaryName":"fixture-cli","cliBinary":"fixture-cli"},"accounts":{
            "homeEnvironment":"ACCOUNT_ACTOR_TEST_HOME","defaultHome":usual,"secretEnvironment":["ACCOUNT_ACTOR_TEST_TOKEN"],
            "isolatedPaths":["auth.json"],"sharedPaths":[],"continuation":"unverified"
        },
        "cliLogin":{"methods":[{"id":"browser","label":"Browser","args":["login"]}],"urlPattern":"(https://example.test/[^ ]+)","timeoutMs":1000,"codeInput":false}
    }).to_string()).unwrap();
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(JsProvider::new(
            manifest,
            Arc::new(PluginVm::from_source(&provider, "module.exports={}".into()).unwrap()),
        )));
    begin(&fixture.service, &provider, None).unwrap();
    let state = fixture.service.ext_or_init::<State>(State::default);
    let entry = state.sign_ins.lock().get(&provider).cloned().unwrap();
    assert!(policy(&fixture.service, &provider).profiles.is_empty());
    let context = entry.context.as_ref().unwrap();
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&context.tab)
        .is_some_and(|tab| tab.hidden
            && tab.skip_snapshot
            && super::super::selected_account(tab) == entry.account));
    let home = state
        .root
        .join("provider-accounts")
        .join(&provider)
        .join(&entry.account);
    std::fs::write(home.join("auth.json"), "opaque-draft-auth").unwrap();
    assert!(cancel(&fixture.service, &provider, None, Some("foreign-attempt")).is_err());
    assert!(home.exists());
    cancel(&fixture.service, &provider, None, Some(&entry.generation)).unwrap();
    assert!(!home.exists());
    assert!(fixture.service.mux.read().get_tab(&context.tab).is_none());
    assert!(!state.sign_ins.lock().contains_key(&provider));
    assert!(policy(&fixture.service, &provider).profiles.is_empty());
    assert_eq!(
        std::fs::read_to_string(usual.join("auth.json")).unwrap(),
        "opaque-usual-auth"
    );
}

#[test]
fn duplicate_retry_remembers_only_declared_method_identity_never_credential_values() {
    let state = json!({"authentication":{"methods":[{"id":"declared-key","available":true}]}});
    let request: login::LoginRequest = serde_json::from_value(
        json!({"methodId":"declared-key","apiKey":"opaque-private-value","code":"opaque-code"}),
    )
    .unwrap();
    let remembered = method_preference(&state, &request).unwrap();
    assert_eq!(remembered["methodId"], "declared-key");
    assert_eq!(remembered["apiKey"], true);
    assert!(!remembered.to_string().contains("opaque-private-value"));
    assert!(!remembered.to_string().contains("opaque-code"));
    let undeclared: login::LoginRequest = serde_json::from_value(
        json!({"methodId":"opaque-private-value","apiKey":"opaque-private-value"}),
    )
    .unwrap();
    assert!(method_preference(&state, &undeclared).is_none());
    let unavailable =
        json!({"authentication":{"methods":[{"id":"declared-key","available":false}]}});
    assert!(method_preference(&unavailable, &request).is_none());
}

#[cfg(any(unix, windows))]
#[test]
fn failed_add_draft_can_be_canceled_without_touching_existing_accounts_or_shared_history() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let provider = format!("account-fixture-{}", uuid::Uuid::new_v4().simple());
    let usual = fixture.temp.path().join("usual-home");
    let projects = usual.join("projects");
    std::fs::create_dir_all(&projects).unwrap();
    std::fs::write(usual.join("auth.json"), "opaque-usual-auth").unwrap();
    std::fs::write(projects.join("session.jsonl"), "opaque-shared-session").unwrap();
    super::super::test_support::configure(
        &fixture.service,
        fixture.temp.path().join("account-data"),
        fixture.temp.path().join("config.json"),
    )
    .unwrap();
    let manifest = PluginManifest::from_json_str(&json!({
        "id":provider,"version":"1.0.0","displayName":"Fixture",
        "capabilities":{"agentProvider":true,"binaryName":"fixture-cli","cliBinary":"fixture-cli"},"accounts":{
            "homeEnvironment":"ACCOUNT_ACTOR_TEST_HOME","defaultHome":usual,"secretEnvironment":["ACCOUNT_ACTOR_TEST_TOKEN"],
            "isolatedPaths":["auth.json"],"sharedPaths":[{"path":"projects","kind":"directory"}],"continuation":"unverified"
        },
        "cliLogin":{"methods":[{"id":"browser","label":"Browser","args":["login"]}],"urlPattern":"(https://example.test/[^ ]+)","timeoutMs":1000,"codeInput":false}
    }).to_string()).unwrap();
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(JsProvider::new(
            manifest,
            Arc::new(PluginVm::from_source(&provider, "module.exports={}".into()).unwrap()),
        )));
    super::super::mutate_config(&fixture.service, |config| {
        let accounts = config
            .agents
            .entry(provider.clone())
            .or_default()
            .accounts
            .get_or_insert_with(Default::default);
        accounts
            .profiles
            .insert("existing-account".into(), ProviderAccountConfig::default());
        accounts.order.push("existing-account".into());
        accounts.validate()
    })
    .unwrap();
    super::super::invocation(&fixture.service, &provider, Some("existing-account")).unwrap();
    let state = fixture.service.ext_or_init::<State>(State::default);
    let existing_home = state
        .root
        .join("provider-accounts")
        .join(&provider)
        .join("existing-account");
    std::fs::write(existing_home.join("auth.json"), "opaque-existing-auth").unwrap();

    let planted_alias = projects.join("escaped-existing");
    codeterm_util::fs_links::directory_link(&existing_home, &planted_alias).unwrap();

    begin(&fixture.service, &provider, None).unwrap();
    let entry = state.sign_ins.lock().get(&provider).cloned().unwrap();
    assert!(entry.phase == Phase::Failed);
    assert!(entry.context.is_none());
    assert!(entry.details.is_some());
    let projected = project(&fixture.service, &provider);
    assert_eq!(projected.id.as_deref(), Some(entry.generation.as_str()));
    assert_eq!(
        projected.adding.as_ref().map(|adding| adding.status),
        Some("failed")
    );
    let draft_home = state
        .root
        .join("provider-accounts")
        .join(&provider)
        .join(&entry.account);
    assert!(draft_home.exists());

    assert!(cancel(&fixture.service, &provider, None, Some("stale-attempt")).is_err());
    assert!(cancel(
        &fixture.service,
        &provider,
        Some(&entry.account),
        Some(&entry.generation)
    )
    .is_err());
    assert!(draft_home.exists());

    cancel(&fixture.service, &provider, None, Some(&entry.generation)).unwrap();
    assert!(!draft_home.exists());
    assert!(!state.sign_ins.lock().contains_key(&provider));
    let after_cancel = project(&fixture.service, &provider);
    assert!(after_cancel.adding.is_none());
    assert!(after_cancel.id.is_none());
    assert_eq!(
        policy(&fixture.service, &provider).order,
        vec![IMPLICIT_ACCOUNT.to_owned(), "existing-account".to_owned()]
    );
    assert_eq!(
        std::fs::read_to_string(existing_home.join("auth.json")).unwrap(),
        "opaque-existing-auth"
    );
    assert_eq!(
        std::fs::read_to_string(usual.join("auth.json")).unwrap(),
        "opaque-usual-auth"
    );
    assert_eq!(
        std::fs::read_to_string(projects.join("session.jsonl")).unwrap(),
        "opaque-shared-session"
    );

    #[cfg(windows)]
    std::fs::remove_dir(&planted_alias).unwrap();
    #[cfg(not(windows))]
    std::fs::remove_file(&planted_alias).unwrap();

    begin(&fixture.service, &provider, None).unwrap();
    let fresh = state.sign_ins.lock().get(&provider).cloned().unwrap();
    assert!(fresh.phase == Phase::SigningIn);
    assert!(fresh.context.is_some());
    cancel(&fixture.service, &provider, None, Some(&fresh.generation)).unwrap();
    assert!(!state.sign_ins.lock().contains_key(&provider));
}

#[test]
fn cli_login_provider_with_agent_runtime_opens_method_picker_and_enforces_sdk_trust() {
    use codeterm_plugin::provider::ProviderTrust;

    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let provider = format!("sdk-login-fixture-{}", uuid::Uuid::new_v4().simple());
    let usual = fixture.temp.path().join("usual-home");
    std::fs::create_dir_all(&usual).unwrap();
    super::super::test_support::configure(
        &fixture.service,
        fixture.temp.path().join("account-data"),
        fixture.temp.path().join("config.json"),
    )
    .unwrap();
    let manifest_json = json!({
        "id": provider,
        "version": "1.15.0",
        "displayName": "SDK Login Fixture",
        "binaryName": "fixture-cli",
        "cliBinary": "fixture-cli",
        "permissions": { "subprocess": { "allow": ["node", "fixture-cli"] } },
        "capabilities": {
            "agentProvider": true,
            "chatBackend": { "spawnable": true, "sessionConfig": true, "agentTasks": false },
            "agentRuntime": {
                "runtime": "stdio-jsonrpc",
                "command": { "binary": "node", "args": [] },
                "sdkRuntime": {
                    "bundleScript": "sdk-host/index.mjs",
                    "sdkPackage": "@fixture/runtime-sdk",
                    "sdkVersion": "0.3.321",
                    "minHostRuntimeVersion": "18.14.0",
                    "executableEnv": "DOMIOS_FIXTURE_EXECUTABLE",
                    "requiredCliBinary": "fixture-cli"
                },
                "requestMethods": { "initialize": ["initialize"] },
                "notificationMethods": []
            }
        },
        "accounts": {
            "homeEnvironment": "ACCOUNT_ACTOR_TEST_HOME",
            "defaultHome": usual,
            "secretEnvironment": ["ACCOUNT_ACTOR_TEST_TOKEN"],
            "isolatedPaths": [".credentials.json"],
            "sharedPaths": [],
            "continuation": "unverified"
        },
        "cliLogin": {
            "methods": [
                { "id": "subscription", "label": "Subscription", "args": ["auth", "login", "--subscription"] },
                { "id": "console", "label": "Console", "args": ["auth", "login", "--console"] },
                { "id": "sso", "label": "SSO", "args": ["auth", "login", "--sso"] }
            ],
            "urlPattern": "(https://example.test/[^ ]+)",
            "timeoutMs": 1000,
            "codeInput": true
        }
    })
    .to_string();
    let manifest = PluginManifest::from_json_str(&manifest_json).unwrap();
    let vm = Arc::new(PluginVm::from_source(&provider, "module.exports={}".into()).unwrap());
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(JsProvider::new_with_trust(
            manifest,
            vm,
            ProviderTrust::System,
        )));

    begin(&fixture.service, &provider, None).unwrap();
    let projected = project(&fixture.service, &provider);
    let adding = projected.adding.as_ref().unwrap();
    assert_eq!(adding.status, "signingIn");
    let context = adding.context.as_ref().unwrap();
    assert_eq!(context.state["state"], "loginPending");
    assert_eq!(context.state["epoch"], 0);
    assert_eq!(context.state["loginCodeInput"], true);
    let choice_ids: Vec<_> = context.state["loginChoices"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|choice| choice["id"].as_str())
        .collect();
    assert_eq!(choice_ids, vec!["subscription", "console", "sso"]);
    cancel(&fixture.service, &provider, None, projected.id.as_deref()).unwrap();
    assert!(project(&fixture.service, &provider).adding.is_none());

    let unverified = format!("sdk-unverified-{}", uuid::Uuid::new_v4().simple());
    let unverified_manifest =
        PluginManifest::from_json_str(&manifest_json.replace(&provider, &unverified)).unwrap();
    let unverified_vm =
        Arc::new(PluginVm::from_source(&unverified, "module.exports={}".into()).unwrap());
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(JsProvider::new_with_trust(
            unverified_manifest,
            unverified_vm,
            ProviderTrust::Unverified,
        )));
    begin(&fixture.service, &unverified, None).unwrap();
    let failed = project(&fixture.service, &unverified);
    assert_eq!(
        failed.adding.as_ref().map(|entry| entry.status),
        Some("failed")
    );
    assert!(failed
        .adding
        .as_ref()
        .and_then(|entry| entry.details.as_deref())
        .is_some_and(|detail| detail.contains("integrity verification failed")));
    cancel(&fixture.service, &unverified, None, failed.id.as_deref()).unwrap();
    assert!(project(&fixture.service, &unverified).adding.is_none());
}

#[test]
fn degraded_sign_in_runtime_maps_typed_failure_codes_and_never_projects_untrusted_text() {
    let secret = "opaque-secret-token-value";
    let bearer = "Bearer opaque-bearer-credential";
    let callback_url = "https://oauth.example.test/callback?code=opaque-callback-code";
    let leaked_reason = format!("runtime failed: {secret} {bearer} {callback_url}");

    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let provider = format!("degraded-fixture-{}", uuid::Uuid::new_v4().simple());
    let usual = fixture.temp.path().join("usual-home");
    std::fs::create_dir_all(&usual).unwrap();
    super::super::test_support::configure(
        &fixture.service,
        fixture.temp.path().join("account-data"),
        fixture.temp.path().join("config.json"),
    )
    .unwrap();
    let manifest = PluginManifest::from_json_str(
        &json!({
            "id": provider,
            "version": "1.0.0",
            "displayName": "Fixture",
            "capabilities": { "agentProvider": true, "binaryName": "fixture-cli", "cliBinary": "fixture-cli" },
            "accounts": {
                "homeEnvironment": "ACCOUNT_ACTOR_TEST_HOME",
                "defaultHome": usual,
                "secretEnvironment": ["ACCOUNT_ACTOR_TEST_TOKEN"],
                "isolatedPaths": ["auth.json"],
                "sharedPaths": [],
                "continuation": "unverified"
            },
            "cliLogin": {
                "methods": [{ "id": "browser", "label": "Browser", "args": ["login"] }],
                "urlPattern": "(https://example.test/[^ ]+)",
                "timeoutMs": 1000,
                "codeInput": false
            }
        })
        .to_string(),
    )
    .unwrap();
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(JsProvider::new(
            manifest,
            Arc::new(PluginVm::from_source(&provider, "module.exports={}".into()).unwrap()),
        )));

    begin(&fixture.service, &provider, None).unwrap();
    let tab_id = project(&fixture.service, &provider)
        .adding
        .unwrap()
        .context
        .unwrap()
        .tab_id;
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .agent_runtime_state = Some(json!({
        "state": "degraded",
        "epoch": 1,
        "auth": "unknown",
        "failureCode": "invalid_schema",
        "reason": &leaked_reason,
    }));
    changed(&fixture.service, &tab_id);
    let projected = project(&fixture.service, &provider);
    let adding = projected.adding.as_ref().unwrap();
    assert_eq!(adding.status, "failed");
    assert_eq!(adding.error.as_deref(), Some("Couldn't add the account."));
    assert_eq!(
        adding.details.as_deref(),
        Some(
            "The sign-in runtime returned an incompatible protocol response. Cancel and try again."
        )
    );
    let serialized = serde_json::to_string(adding).unwrap();
    for forbidden in [secret, bearer, callback_url, "opaque-callback-code"] {
        assert!(
            !serialized.contains(forbidden),
            "unexpected secret or url fragment in projection: {forbidden}"
        );
    }
    cancel(&fixture.service, &provider, None, projected.id.as_deref()).unwrap();
    assert!(project(&fixture.service, &provider).adding.is_none());

    assert_eq!(
        degraded_runtime_details(&json!({
            "state": "degraded",
            "failureCode": "process_unavailable",
            "reason": &leaked_reason,
        })),
        "The sign-in runtime failed to start or exited unexpectedly. Cancel and try again."
    );
    assert_eq!(
        degraded_runtime_details(&json!({
            "state": "degraded",
            "failureCode": "deadline",
            "reason": &leaked_reason,
        })),
        "The sign-in runtime timed out before becoming ready. Cancel and try again."
    );
    assert_eq!(
        degraded_runtime_details(&json!({
            "state": "degraded",
            "failureCode": "runtime_start_unbound",
            "reason": &leaked_reason,
        })),
        "The sign-in runtime refused to initialize for this account. Cancel and try again."
    );
    assert_eq!(
        degraded_runtime_details(&json!({
            "state": "degraded",
            "failureCode": "session_store_unavailable",
            "reason": &leaked_reason,
        })),
        "The isolated account store is unavailable for sign-in. Cancel and try again."
    );
    let untrusted_code = degraded_runtime_details(&json!({
        "state": "degraded",
        "failureCode": format!("unknown:{secret}:{callback_url}"),
        "reason": &leaked_reason,
    }));
    assert_eq!(
        untrusted_code,
        "The sign-in runtime could not start. Cancel and try again."
    );
    assert!(!untrusted_code.contains(secret));
    assert!(!untrusted_code.contains(callback_url));
    assert_eq!(
        degraded_runtime_details(&json!({ "state": "degraded", "reason": &leaked_reason })),
        "The sign-in runtime could not start. Cancel and try again."
    );
}
