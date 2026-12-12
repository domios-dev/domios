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
