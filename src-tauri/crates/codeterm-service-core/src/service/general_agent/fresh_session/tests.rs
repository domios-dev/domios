use super::*;
use crate::service::general_agent::{ensure_general_workspace, GENERAL_ALIAS, MAIN_ALIAS};

#[test]
fn fresh_spawn_response_uses_the_published_generation_and_includes_the_new_tab() {
    let (mux, _, request) = fixture();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let tab_id = create_fresh_tab(
        &mut fixture.service.mux.write(),
        &request.workspace_id,
        true,
        None,
        &SpawnAgentParams::default(),
    )
    .unwrap();
    let result = published_spawn_result(&fixture.service, tab_id.clone(), request.workspace_id);
    let published: serde_json::Value =
        serde_json::from_slice(&fixture.service.published_mux_state()).unwrap();
    assert_eq!(result.snapshot, published);
    assert_eq!(
        serde_json::to_value(&result).unwrap()["snapshot"],
        published
    );
    assert_eq!(result.snapshot["tabs"][&tab_id]["id"], tab_id);
    assert_eq!(
        result.snapshot["generation"],
        fixture.service.published_mux_state_versioned().0
    );
    let off_chain = fixture.service.mux.read().snapshot();
    assert!(off_chain.generation > result.snapshot["generation"].as_u64().unwrap());
    assert_eq!(
        fixture.service.published_mux_state_versioned().0,
        result.snapshot["generation"]
    );
}

fn fixture() -> (
    MultiplexerState,
    crate::config::schema::GeneralAgentConfig,
    ResolvedFreshGeneralSessionRequest,
) {
    let mut mux = MultiplexerState::empty();
    ensure_general_workspace(&mut mux, false);
    let config = crate::config::schema::GeneralAgentConfig {
        agent_provider: "community-provider".into(),
        first_run_complete: true,
        ..Default::default()
    };
    let request = FreshGeneralSessionRequest {
        workspace_id: Some(crate::service::general_agent::general_workspace_id(&mux).unwrap()),
        provider_id: Some(config.agent_provider.clone()),
        launch_profile: None,
        _cwd: None,
        role: crate::service::general_agent::GENERAL_AGENT_KIND.into(),
        intent: "fresh_general".into(),
        model: None,
        reasoning_effort: None,
        preset: None,
        account_id: None,
    }
    .resolve(&mux, &config)
    .unwrap();
    (mux, config, request)
}

#[test]
fn a_second_general_tab_is_refused_naming_the_general_and_the_fresh_restart() {
    let (mut mux, _, _) = fixture();
    let main_id = mux.resolve_tab_id(GENERAL_ALIAS).unwrap();
    let _ = mux.rename_tab(&main_id, "Domios");
    let tab_count = |mux: &MultiplexerState| {
        mux.list_workspaces()
            .iter()
            .map(|workspace| workspace.tab_ids.len())
            .sum::<usize>()
    };
    let tabs_before = tab_count(&mux);

    let refusal = refuse_second_general(&mux).unwrap_err();

    assert!(refusal.starts_with(SECOND_GENERAL_REFUSED));
    assert!(refusal.contains("\"Domios\""));
    assert!(refusal.contains(&format!("tab {main_id}")));
    assert!(refusal.contains(&format!("domios agent restart --tab {main_id} --fresh")));
    assert_eq!(tab_count(&mux), tabs_before);
    assert_eq!(mux.resolve_tab_id(GENERAL_ALIAS), Some(main_id));
}

#[test]
fn without_a_general_tab_there_is_nothing_to_refuse() {
    assert!(refuse_second_general(&MultiplexerState::empty()).is_ok());
}

#[test]
fn fresh_general_selection_preserves_main_aliases_binding_and_focus() {
    let (mut mux, config, request) = fixture();
    let main_id = mux.resolve_tab_id(GENERAL_ALIAS).unwrap();
    let main = mux.get_tab_mut(&main_id).unwrap();
    main.agent_type = Some("community-provider".into());
    main.agent_session_id = Some("main-owned-session".into());
    main.session_binding_nonce = Some("main-binding".into());
    main.pty_id = Some("main-pty".into());
    let before = serde_json::to_value(&*main).unwrap();
    let selection = mux.snapshot();

    validate_request(&mux, &config, &request).unwrap();
    let fresh = create_fresh_tab(
        &mut mux,
        &request.workspace_id,
        true,
        None,
        &SpawnAgentParams::default(),
    )
    .unwrap();
    assert_ne!(fresh, main_id);
    let tab = mux.get_tab(&fresh).unwrap();
    assert!(crate::service::general_agent::is_general_agent(tab));
    let general_dir = super::super::general_dir();
    assert_eq!(tab.cwd.as_deref(), general_dir.to_str());
    assert_eq!(tab.provisioned_cwd, tab.cwd);
    assert_eq!(tab.agent_session_id, None);
    assert_eq!(tab.pty_id, None);
    assert_eq!(tab.session_binding_nonce, None);
    assert_eq!(tab.team_id, None);
    assert_eq!(tab.parent_tab_id, None);
    assert!(!tab.protected);
    assert!(tab.chat_view);
    assert!(crate::service::general_agent::confine_general_agent_kind(&mut mux).is_empty());
    assert_eq!(mux.resolve_tab_id(GENERAL_ALIAS), Some(main_id.clone()));
    assert_eq!(mux.resolve_tab_id(MAIN_ALIAS), Some(main_id.clone()));
    assert_eq!(
        serde_json::to_value(mux.get_tab(&main_id).unwrap()).unwrap(),
        before
    );
    assert_eq!(mux.snapshot().focused_tab_id, selection.focused_tab_id);
    assert_eq!(
        mux.get_workspace(&request.workspace_id)
            .unwrap()
            .active_tab_id,
        Some(main_id)
    );
}

#[test]
fn snapshot_restore_keeps_only_the_machine_general() {
    let (mut mux, _, request) = fixture();
    let main = mux.resolve_tab_id(GENERAL_ALIAS).unwrap();
    let fresh = create_fresh_tab(
        &mut mux,
        &request.workspace_id,
        false,
        None,
        &SpawnAgentParams::default(),
    )
    .unwrap();
    let mut restored = MultiplexerState::from_session_snapshot(&mux.to_session_snapshot());
    ensure_general_workspace(&mut restored, false);
    assert_eq!(restored.resolve_tab_id(GENERAL_ALIAS), Some(main.clone()));
    assert!(crate::service::general_agent::is_general_agent(
        restored.get_tab(&main).unwrap()
    ));
    assert!(restored.get_tab(&fresh).is_none());
    assert!(crate::service::general_agent::confine_general_agent_kind(&mut restored).is_empty());
}

#[test]
fn fresh_general_launch_requires_the_general_workspace_and_accepts_provider_selection() {
    let (mut mux, config, mut request) = fixture();
    let original = request.workspace_id.clone();
    request.workspace_id = mux.create_workspace("Project".into(), None).id;
    assert!(validate_request(&mux, &config, &request).is_err());
    request.workspace_id = original;
    request.provider_id = "foreign-provider".into();
    assert!(validate_request(&mux, &config, &request).is_ok());
    request.provider_id = String::new();
    assert!(validate_request(&mux, &config, &request).is_err());
}

#[test]
fn fresh_general_launch_requires_completed_setup_and_explicit_intent() {
    let (mux, mut config, mut request) = fixture();
    config.first_run_complete = false;
    assert!(validate_request(&mux, &config, &request).is_err());
    config.first_run_complete = true;
    config.enabled = false;
    assert!(validate_request(&mux, &config, &request).is_err());
    config.enabled = true;
    request.intent = "resume".into();
    assert!(validate_request(&mux, &config, &request).is_err());
    request.intent = "fresh_general".into();
    request.role = "orchestrator".into();
    assert!(validate_request(&mux, &config, &request).is_err());
}

#[test]
fn fresh_general_request_deserializes_chosen_launch_settings() {
    let request: FreshGeneralSessionRequest = serde_json::from_value(serde_json::json!({
        "workspaceId": "general", "providerId": "selected-provider", "cwd": "general-home",
        "role": "general_agent", "intent": "fresh_general", "model": "chosen-model",
        "reasoningEffort": "high", "preset": "owned-preset"
    }))
    .unwrap();
    assert_eq!(request.provider_id.as_deref(), Some("selected-provider"));
    assert_eq!(request.model.as_deref(), Some("chosen-model"));
    assert_eq!(request.reasoning_effort.as_deref(), Some("high"));
    assert_eq!(request.preset.as_deref(), Some("owned-preset"));
}

#[test]
fn general_paths_and_relayed_requests_use_the_receiving_machines_home() {
    let (mut mux, mut config, base) = fixture();
    config.agent_provider = "peer-default-provider".into();
    config.model = Some("peer-default-model".into());
    config.reasoning_effort = Some("peer-default-effort".into());
    let home = super::super::general_dir().to_string_lossy().into_owned();
    let relay_body = serde_json::json!({"role": "general_agent", "intent": "fresh_general"});
    let local_bodies = [
        (
            "/Users/example/.domios",
            "chosen-provider",
            "chosen-provider",
        ),
        (
            "/Users/example/.domios/general/",
            "",
            "peer-default-provider",
        ),
        ("/var/run/domios/general", " ", "peer-default-provider"),
        (
            "/private/var/run/domios/general",
            "",
            "peer-default-provider",
        ),
    ];
    let requests = local_bodies.into_iter().map(|(path, provider, expected)| {
        let mut body = relay_body.clone();
        body["workspaceId"] = serde_json::json!(base.workspace_id);
        body["cwd"] = serde_json::json!(path);
        body["providerId"] = serde_json::json!(provider);
        (body, expected)
    });
    for (body, expected) in requests.chain([(relay_body.clone(), "peer-default-provider")]) {
        let request: FreshGeneralSessionRequest = serde_json::from_value(body).unwrap();
        let resolved = request.resolve(&mux, &config).unwrap();
        validate_request(&mux, &config, &resolved).unwrap();
        assert_eq!(resolved.workspace_id, base.workspace_id);
        assert_eq!(resolved.provider_id, expected);
        assert_eq!(resolved.model.as_deref(), Some("peer-default-model"));
        assert_eq!(
            resolved.reasoning_effort.as_deref(),
            Some("peer-default-effort")
        );
        let fresh = create_fresh_tab(
            &mut mux,
            &resolved.workspace_id,
            false,
            None,
            &SpawnAgentParams::default(),
        )
        .unwrap();
        let tab = mux.get_tab(&fresh).unwrap();
        assert_eq!(tab.cwd.as_deref(), Some(home.as_str()));
        assert_eq!(tab.provisioned_cwd, tab.cwd);
    }
}

#[test]
fn fresh_general_binds_the_requested_account_and_credential_home() {
    use crate::service::{provider_accounts, test_fixture::ServiceFixture};
    use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
    use codeterm_types::config::provider_accounts::{
        AccountRemovalConfig, ProviderAccountConfig, IMPLICIT_ACCOUNT,
    };
    use serde_json::json;
    use std::sync::Arc;

    let (mux, config, base) = fixture();
    let fixture = ServiceFixture::new(mux);
    let svc = &fixture.service;
    let root = fixture.temp.path().join("accounts");
    provider_accounts::test_support::configure(
        svc,
        root.clone(),
        fixture.temp.path().join("account-config.toml"),
    )
    .unwrap();
    let provider = "general-account-fixture";
    let manifest = PluginManifest::from_json_str(
        &json!({
            "id": provider,
            "version": "1.0.0",
            "displayName": "Account fixture",
            "capabilities": { "agentProvider": true },
            "accounts": {
                "homeEnvironment": "FIXTURE_GENERAL_HOME",
                "defaultHome": fixture.temp.path().join("usual-home"),
                "secretEnvironment": [],
                "isolatedPaths": ["auth.json"],
                "sharedPaths": [],
                "continuation": "unverified"
            }
        })
        .to_string(),
    )
    .unwrap();
    let vm = PluginVm::from_source(provider, "module.exports = {};".into()).unwrap();
    svc.agent_registry
        .register_provider(Box::new(JsProvider::new(manifest, Arc::new(vm))));
    {
        let mut config = svc.ext::<crate::config::ConfigState>().lock();
        let policy = config
            .agents
            .entry(provider.into())
            .or_default()
            .accounts
            .get_or_insert_with(Default::default);
        policy.order.push("work".into());
        policy.profiles.insert(
            "work".into(),
            ProviderAccountConfig {
                credential_namespace: Some("work-home".into()),
                ..Default::default()
            },
        );
    }
    let request: FreshGeneralSessionRequest = serde_json::from_value(json!({
        "workspaceId": base.workspace_id,
        "providerId": provider,
        "role": "general_agent",
        "intent": "fresh_general",
        "accountId": "work"
    }))
    .unwrap();
    let request = request.resolve(&svc.mux.read(), &config).unwrap();
    validate_request(&svc.mux.read(), &config, &request).unwrap();
    let (account, invocation, _reservation) =
        provider_accounts::spawn_params(svc, request.account_launch_params()).unwrap();
    let home = root
        .join("provider-accounts")
        .join(provider)
        .join("work-home");
    assert_eq!(
        invocation
            .unwrap()
            .environment_entries()
            .find(|(key, _)| *key == "FIXTURE_GENERAL_HOME")
            .unwrap()
            .1,
        home.to_str()
    );
    let (mux, fresh, main_id) = {
        let mut mux = svc.mux.write();
        let main_id = mux.resolve_tab_id(MAIN_ALIAS).unwrap();
        let tab = create_fresh_tab(&mut mux, &request.workspace_id, false, None, &account).unwrap();
        (
            MultiplexerState::from_session_snapshot(&mux.to_session_snapshot()),
            tab,
            main_id,
        )
    };
    let tab = mux.get_tab(&fresh).unwrap();
    assert!(crate::service::general_agent::is_general_agent(tab));
    assert_eq!(provider_accounts::selected_account(tab), "work");
    assert_eq!(
        tab.restorable_launch.account_namespace.as_deref(),
        Some("work-home")
    );
    let main = mux.get_tab(&main_id).unwrap();
    assert_eq!(provider_accounts::selected_account(main), IMPLICIT_ACCOUNT);

    let mut config = svc.ext::<crate::config::ConfigState>().lock();
    config
        .agents
        .get_mut(provider)
        .unwrap()
        .accounts
        .as_mut()
        .unwrap()
        .profiles
        .get_mut("work")
        .unwrap()
        .removal = Some(AccountRemovalConfig {
        id: "removing-work".into(),
        failure: "pending".into(),
    });
    drop(config);
    let refused = provider_accounts::starting_account(
        svc,
        provider,
        Some(&request.workspace_id),
        Some("work"),
        provider_accounts::WhenSignedOut::OpenTab,
    )
    .unwrap_err();
    let (refusal, _) =
        provider_accounts::refusal::AccountRefusal::from_error_message(&refused).unwrap();
    assert_eq!(
        refusal.reason,
        provider_accounts::refusal::RefusalReason::Removing
    );
    assert_eq!(refusal.provider, provider);
    assert_eq!(refusal.account_id, "work");
}

#[test]
fn fresh_chat_backend_general_tab_starts_with_chat_backing_and_no_pty_stage() {
    let (mut mux, _, request) = fixture();
    let fresh = create_fresh_tab(
        &mut mux,
        &request.workspace_id,
        false,
        Some("fixture-runtime"),
        &SpawnAgentParams::default(),
    )
    .unwrap();
    let tab = mux.get_tab(&fresh).unwrap();
    assert_eq!(
        tab.backing,
        crate::multiplexer::types::TabBacking::ChatBackend {
            plugin_id: "fixture-runtime".into(),
            session_id: String::new(),
        }
    );
    assert!(tab.chat_view);
    assert!(tab.pty_id.is_none());
    assert_eq!(
        tab.boot_stage,
        Some(codeterm_types::pty::BootStage::AgentLaunching)
    );
}
