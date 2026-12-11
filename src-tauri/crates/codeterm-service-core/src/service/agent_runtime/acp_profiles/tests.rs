use super::*;
use crate::{multiplexer::state::MultiplexerState, service::test_fixture::ServiceFixture};

#[test]
fn built_in_name_conflicts_do_not_suggest_removing_a_built_in() {
    assert_eq!(
        name_conflict("gemini-cli", false),
        "gemini-cli is a built-in profile; choose another name"
    );
    assert!(name_conflict("custom", true).contains("remove the owner profile"));
}

fn request(value: Value) -> Result<(String, RuntimeLaunchProfile), String> {
    parse_add(serde_json::from_value(value).unwrap(), None)
}

fn derived(value: Value, base: Value) -> Result<RuntimeLaunchProfile, String> {
    parse_add(
        serde_json::from_value(value).unwrap(),
        Some(serde_json::from_value(base).unwrap()),
    )
    .map(|(_, profile)| profile)
}

fn bundled_base() -> Value {
    json!({"binary":"base-agent","args":["--acp"],"env":{"BASE_ONLY":"1"},"icon":"base-color.svg",
        "authEnv":{"BASE_KEY":{"secret":"domios:provider:acp:base-key","methods":["base-key"]}},
        "clientCapabilities":{"fs":{"readTextFile":false}},
        "hostWorkingDirectory":true,
        "askScope":"outsideWorkspace",
        "limitsSource":{"kind":"unavailable","reason":"Base quota has no public endpoint"}})
}

#[test]
fn derived_profiles_copy_declared_identity_but_never_the_launch_command_or_credentials() {
    let profile = derived(
        json!({"name":"derived","binary":"derived-agent","args":["--lite"]}),
        bundled_base(),
    )
    .unwrap();
    assert_eq!(profile.binary, "derived-agent");
    assert_eq!(profile.args, ["--lite"]);
    assert!(profile.env.is_empty() && profile.auth_env.is_empty() && profile.secret_env.is_empty());
    assert!(profile.owner_configured);
    assert_eq!(profile.icon.as_deref(), Some("base-color.svg"));
    assert!(profile.host_working_directory);
    assert_eq!(
        serde_json::to_value(profile.ask_scope).unwrap(),
        json!("outsideWorkspace")
    );
    let fs = profile
        .client_capabilities
        .as_ref()
        .unwrap()
        .fs
        .as_ref()
        .unwrap();
    assert_eq!(fs.read_text_file, Some(false));
    assert_eq!(
        profile.limits_source,
        Some(RuntimeProfileLimitsSource::Unavailable {
            reason: "Base quota has no public endpoint".into()
        })
    );
    let registry = derived(
        json!({"name":"derived","binary":"derived-agent"}),
        json!({"binary":"npx","args":["fixture@1.0.0"],"ownerConfigured":true,"registryId":"fixture-agent",
            "iconUrl":"https://cdn.example.test/fixture.svg","install":{"distribution":"npx","package":"fixture@1.0.0"}}),
    )
    .unwrap();
    assert_eq!(registry.registry_id.as_deref(), Some("fixture-agent"));
    assert_eq!(
        registry.icon_url.as_deref(),
        Some("https://cdn.example.test/fixture.svg")
    );
    assert!(registry.install.is_none());
}

#[test]
fn client_capability_overrides_merge_over_the_base_and_follow_the_declaration_type() {
    let profile = derived(
        json!({"name":"derived","binary":"derived-agent","clientCapabilities":["fs.writeTextFile=false","terminal=true"]}),
        bundled_base(),
    )
    .unwrap();
    let capabilities = profile.client_capabilities.unwrap();
    let fs = capabilities.fs.unwrap();
    assert_eq!(
        (fs.read_text_file, fs.write_text_file),
        (Some(false), Some(false))
    );
    assert_eq!(capabilities.terminal, Some(true));
    let restored = derived(
        json!({"name":"derived","binary":"derived-agent","clientCapabilities":["fs.readTextFile=true"]}),
        bundled_base(),
    )
    .unwrap();
    assert_eq!(
        restored
            .client_capabilities
            .unwrap()
            .fs
            .unwrap()
            .read_text_file,
        Some(true)
    );
    let plain = request(json!({"name":"plain","binary":"plain-agent","clientCapabilities":["fs.readTextFile=false"]})).unwrap().1;
    assert_eq!(
        plain
            .client_capabilities
            .unwrap()
            .fs
            .unwrap()
            .read_text_file,
        Some(false)
    );
    for bad in [
        "fs.readTextFile",
        "fs.readTextFile=no",
        "fs.unknown=false",
        "fs=false",
        "terminal.fs=false",
        "fs.readTextFile.deep=false",
        ".readTextFile=false",
        "network=false",
    ] {
        assert!(
            request(json!({"name":"plain","binary":"plain-agent","clientCapabilities":[bad]}))
                .is_err(),
            "{bad}"
        );
    }
    assert!(request(json!({"name":"plain","binary":"plain-agent","clientCapabilities":["terminal=false","terminal=true"]})).is_err());
}

#[test]
fn limits_sources_parse_validate_against_the_profile_and_override_the_base() {
    let account = request(
        json!({"name":"plain","binary":"plain-agent","limitsSource":"account:native-fixture"}),
    )
    .unwrap()
    .1;
    assert_eq!(
        account.limits_source,
        Some(RuntimeProfileLimitsSource::Account {
            provider: "native-fixture".into()
        })
    );
    let balance = request(json!({"name":"plain","binary":"plain-agent","secretEnv":["KEY=domios:provider:acp:key"],"limitsSource":"balance:fixture-balance:KEY"})).unwrap().1;
    assert!(matches!(
        balance.limits_source,
        Some(RuntimeProfileLimitsSource::Balance { .. })
    ));
    let reason = request(json!({"name":"plain","binary":"plain-agent","limitsSource":"unavailable:Quota: no public endpoint"})).unwrap().1;
    assert_eq!(
        reason.limits_source,
        Some(RuntimeProfileLimitsSource::Unavailable {
            reason: "Quota: no public endpoint".into()
        })
    );
    for bad in [
        "native-fixture",
        "account:",
        "account:Two Words",
        "balance:fixture-balance",
        "balance:fixture-balance:UNDECLARED",
        "unavailable:",
        "guess:anything",
    ] {
        assert!(
            request(json!({"name":"plain","binary":"plain-agent","limitsSource":bad})).is_err(),
            "{bad}"
        );
    }
    let overridden = derived(
        json!({"name":"derived","binary":"derived-agent","limitsSource":"account:fixture-native"}),
        bundled_base(),
    )
    .unwrap();
    assert_eq!(
        overridden.limits_source,
        Some(RuntimeProfileLimitsSource::Account {
            provider: "fixture-native".into()
        })
    );
    assert!(
        derived(
            json!({"name":"derived","binary":"derived-agent"}),
            json!({"binary":"base-agent","args":[],"secretEnv":{"KEY":"domios:provider:acp:key"},
            "limitsSource":{"kind":"balance","reader":"fixture-balance","credentialEnv":"KEY"}}),
        )
        .is_err(),
        "an inherited balance needs the derived profile's own credential"
    );
}

#[test]
fn add_validates_names_environment_and_secret_references() {
    let valid = json!({"name":"fixture","binary":"fixture-agent","args":["--stdio"],"env":["MODE=test"],"secretEnv":["TOKEN=domios:provider:acp:fixture"],"authEnv":["KEY=domios:provider:acp:key:api-key"]});
    let (_, profile) = request(valid.clone()).unwrap();
    assert_eq!(profile.args, ["--stdio"]);
    assert_eq!(profile.secret_env["TOKEN"], "domios:provider:acp:fixture");
    assert_eq!(profile.auth_env["KEY"].methods, ["api-key"]);
    for (field, bad) in [
        ("name", json!("two words")),
        ("name", json!("../escape")),
        ("name", json!("NUL")),
        ("env", json!(["CODETERM_API_TOKEN=override"])),
        ("env", json!(["codetermOther=override"])),
        ("env", json!(["9KEY=value"])),
        ("env", json!(["MODE=one", "mode=two"])),
        ("secretEnv", json!(["TOKEN=raw-value"])),
        ("secretEnv", json!(["TOKEN=domios:provider:other:key"])),
        ("secretEnv", json!(["MODE=domios:provider:acp:key"])),
        ("authEnv", json!(["KEY=domios:provider:acp:key:"])),
        ("authEnv", json!(["KEY=raw-value:api-key"])),
        ("binary", json!("npx")),
    ] {
        let mut value = valid.clone();
        value[field] = bad;
        assert!(request(value).is_err(), "{field}");
    }
}

fn seed_files(id: &str) -> Vec<std::path::PathBuf> {
    let root = installer::profile_root(PROVIDER).unwrap();
    let directory = root.join(id);
    let cwd = directory.join("launch-cwd");
    let install = directory.join("install-fixture");
    std::fs::create_dir_all(&cwd).unwrap();
    std::fs::create_dir_all(&install).unwrap();
    let binary = install.join("agent");
    let receipt = root.join(format!("{id}.json"));
    let options = root.join(format!("{id}.options.json"));
    for file in [&binary, &receipt, &options] {
        std::fs::write(file, b"fixture").unwrap();
    }
    vec![receipt, options, directory, cwd, binary]
}

fn seed_owner(id: &str) {
    let profile = request(json!({"name":id,"binary":"fixture-agent"}))
        .unwrap()
        .1;
    owner_profiles::update(PROVIDER, |profiles| {
        profiles.insert(id.into(), profile);
        Ok(())
    })
    .unwrap();
}

fn declared(id: &str) -> bool {
    owner_profiles::load(PROVIDER).unwrap().contains_key(id)
}

fn all_exist(files: &[std::path::PathBuf]) -> bool {
    files.iter().all(|file| file.exists())
}

fn none_exist(files: &[std::path::PathBuf]) -> bool {
    files.iter().all(|file| !file.exists())
}

/// `remove` refuses while another removal holds the process-wide mutation lock.
static REMOVALS: parking_lot::Mutex<()> = parking_lot::const_mutex(());

fn fixture() -> (ServiceFixture, String, parking_lot::MutexGuard<'static, ()>) {
    let serial = REMOVALS.lock();
    let (mux, tab) = MultiplexerState::new();
    (ServiceFixture::new(mux), tab, serial)
}

#[test]
fn removal_deletes_the_profiles_own_files_and_no_prefix_sharing_profiles_files() {
    let (fixture, _, _serial) = fixture();
    let svc = &fixture.service;
    seed_owner("remove-own");
    seed_owner("remove-own-extra");
    let own = seed_files("remove-own");
    let longer = seed_files("remove-own-extra");
    let shorter = seed_files("remove-ow");

    remove(svc, "remove-own").unwrap();

    assert!(none_exist(&own), "{own:?}");
    assert!(!declared("remove-own"));
    assert!(all_exist(&longer) && all_exist(&shorter));
    assert!(declared("remove-own-extra"));
    assert_eq!(
        remove(svc, "remove-own").unwrap_err(),
        "Only owner-added profiles can be removed"
    );
}

#[test]
fn shipped_profiles_cannot_be_removed_and_keep_their_files() {
    let (fixture, _, _serial) = fixture();
    let files = seed_files("remove-shipped");
    assert_eq!(
        remove(&fixture.service, "remove-shipped").unwrap_err(),
        "Only owner-added profiles can be removed"
    );
    assert!(all_exist(&files));
}

#[test]
fn a_profile_a_tab_uses_is_refused_with_that_tab_named_and_loses_nothing() {
    let (fixture, tab, _serial) = fixture();
    let svc = &fixture.service;
    seed_owner("remove-live");
    let files = seed_files("remove-live");
    let bind = |agent: &str| {
        let mut mux = svc.mux.write();
        let target = mux.get_tab_mut(&tab).unwrap();
        target.agent_type = Some(agent.into());
        target.agent_runtime_config = Some(json!({"launchProfile":"remove-live"}));
    };

    bind(PROVIDER);
    let refusal = remove(svc, "remove-live").unwrap_err();
    assert!(
        refusal.contains("remove-live") && refusal.contains(&tab),
        "{refusal}"
    );
    assert!(all_exist(&files));
    assert!(declared("remove-live"));

    bind("another-provider");
    remove(svc, "remove-live").unwrap();
    assert!(
        none_exist(&files),
        "another provider's profile is unrelated"
    );
}

#[test]
fn a_profile_named_like_the_owner_store_never_deletes_the_store() {
    let (fixture, _, _serial) = fixture();
    let svc = &fixture.service;
    seed_owner("remove-beside-store");
    seed_owner("owner-profiles");
    let directory = installer::profile_root(PROVIDER)
        .unwrap()
        .join("owner-profiles");
    std::fs::create_dir_all(&directory).unwrap();

    remove(svc, "owner-profiles").unwrap();

    let store = owner_profiles::read(&owner_profiles::path(PROVIDER).unwrap()).unwrap();
    assert!(store.contains_key("remove-beside-store"));
    assert!(!store.contains_key("owner-profiles"));
    assert!(!directory.exists());
    for name in ["owner-profiles", "Owner-Profiles"] {
        assert!(
            available_name(svc, name).unwrap_err().contains("reserved"),
            "{name}"
        );
    }
}

#[test]
fn names_differing_only_by_case_are_refused_because_they_can_share_files() {
    let (fixture, _, _serial) = fixture();
    let svc = &fixture.service;
    seed_owner("remove-case");
    seed_owner("REMOVE-CASE");
    let root = installer::profile_root(PROVIDER).unwrap();
    let receipt = root.join("remove-case.json");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(&receipt, b"fixture").unwrap();

    let refusal = remove(svc, "REMOVE-CASE").unwrap_err();

    assert!(refusal.contains("remove-case"), "{refusal}");
    assert!(receipt.exists());
    assert!(declared("remove-case") && declared("REMOVE-CASE"));
}

#[test]
fn a_failed_delete_names_the_path_and_keeps_the_profile_removable() {
    let (fixture, _, _serial) = fixture();
    let svc = &fixture.service;
    seed_owner("remove-retry");
    let root = installer::profile_root(PROVIDER).unwrap();
    std::fs::create_dir_all(&root).unwrap();
    let receipt = root.join("remove-retry.json");
    let blocker = root.join("remove-retry");
    std::fs::write(&receipt, b"fixture").unwrap();
    std::fs::write(&blocker, b"a file where the profile folder belongs").unwrap();

    let refusal = remove(svc, "remove-retry").unwrap_err();

    assert!(refusal.contains("remove-retry"), "{refusal}");
    assert!(declared("remove-retry"));
    assert!(receipt.exists());
    std::fs::remove_file(&blocker).unwrap();
    remove(svc, "remove-retry").unwrap();
    assert!(!receipt.exists() && !declared("remove-retry"));
}

#[test]
fn management_requires_owner_or_live_orchestrator_credentials() {
    let (mut mux, ordinary) = MultiplexerState::new();
    let workspace = mux.find_workspace_for_tab(&ordinary).unwrap();
    let orchestrator = mux.create_tab(&workspace).unwrap();
    mux.set_orchestrator_role(&orchestrator).unwrap();
    mux.resolve_or_mint_team_for_parent(&orchestrator).unwrap();
    let team_id = mux.get_tab(&orchestrator).unwrap().team_id.clone().unwrap();
    let worker = mux.create_tab(&workspace).unwrap();
    {
        let tab = mux.get_tab_mut(&worker).unwrap();
        tab.role = Some(crate::multiplexer::types::AgentRole::Worker);
        tab.team_id = Some(team_id);
        tab.parent_tab_id = Some(orchestrator.clone());
    }
    let forged_general = mux.create_tab(&workspace).unwrap();
    {
        let tab = mux.get_tab_mut(&forged_general).unwrap();
        tab.title = crate::service::general_agent::DEFAULT_GENERAL_NAME.into();
        tab.role = Some(crate::multiplexer::types::AgentRole::Manager);
    }
    crate::service::general_agent::ensure_general_workspace(&mut mux, false);
    let general = mux
        .resolve_tab_id(crate::service::general_agent::GENERAL_ALIAS)
        .unwrap();
    let general_workspace = mux.find_workspace_for_tab(&general).unwrap();
    let general_nonce = "general-current-nonce";
    mux.get_tab_mut(&general).unwrap().session_binding_nonce = Some(general_nonce.into());
    let fixture = ServiceFixture::new(mux);
    let svc = &fixture.service;
    let refusal =
        "ACP profile management requires the local owner, an authenticated local General Agent, or a live Orchestrator";
    svc.ext::<crate::config::ConfigState>().lock().api.token = Some("owner-fixture".into());
    let ordinary_token = svc
        .frontend_pty_env(Some(&ordinary))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let worker_token = svc
        .frontend_pty_env(Some(&worker))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let forged_general_token = svc
        .frontend_pty_env(Some(&forged_general))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let orchestrator_token = svc
        .frontend_pty_env(Some(&orchestrator))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let general_token = svc
        .mint_tab_credential(&general, general_nonce)
        .expect("General launch credential");

    assert!(authorize(svc, "owner-fixture").is_ok());
    assert!(authorize(svc, &orchestrator_token).is_ok());
    for token in [&ordinary_token, &worker_token, &forged_general_token] {
        assert_eq!(authorize(svc, token).unwrap_err(), refusal);
        assert!(svc
            .bind_local_rpc(token, "agent.acp", &mut Some(json!({"operation":"list"})))
            .is_err());
    }
    assert_eq!(authorize(svc, &general_token).unwrap_err(), refusal);
    assert!(svc
        .bind_local_rpc(
            &general_token,
            "agent.acp",
            &mut Some(json!({"operation":"list"}))
        )
        .is_err());

    {
        let mut mux = svc.mux.write();
        let tab = mux.get_tab_mut(&general).unwrap();
        tab.agent_session_id = Some("general-session".into());
        tab.reported_session_binding_nonce = Some(general_nonce.into());
    }
    assert!(authorize(svc, &general_token).is_ok());
    let mut general_params = Some(json!({"operation":"list"}));
    svc.bind_local_rpc(&general_token, "agent.acp", &mut general_params)
        .unwrap();
    let bound = general_params.unwrap();
    assert_eq!(bound["caller_tab_id"].as_str(), Some(general.as_str()));
    assert_eq!(bound["session_binding_nonce"].as_str(), Some(general_nonce));

    assert!(svc
        .bind_local_rpc(
            &ordinary_token,
            "agent.acp",
            &mut Some(json!({"operation":"list"}))
        )
        .is_err());
    assert!(svc
        .bind_local_rpc(
            &orchestrator_token,
            "agent.acp",
            &mut Some(json!({"operation":"list"}))
        )
        .is_ok());

    {
        let mut mux = svc.mux.write();
        mux.get_tab_mut(&general)
            .unwrap()
            .reported_session_binding_nonce = Some("prior-general-nonce".into());
    }
    assert_eq!(authorize(svc, &general_token).unwrap_err(), refusal);
    assert!(svc
        .bind_local_rpc(
            &general_token,
            "agent.acp",
            &mut Some(json!({"operation":"list"}))
        )
        .is_err());
    svc.mux
        .write()
        .get_tab_mut(&general)
        .unwrap()
        .reported_session_binding_nonce = Some(general_nonce.into());

    let stale_nonce = "replacement-general-nonce";
    {
        let mut mux = svc.mux.write();
        let tab = mux.get_tab_mut(&general).unwrap();
        tab.session_binding_nonce = Some(stale_nonce.into());
        tab.agent_session_id = Some("replacement-general-session".into());
        tab.reported_session_binding_nonce = Some(stale_nonce.into());
    }
    assert!(authorize(svc, &general_token).is_err());
    assert!(svc
        .bind_local_rpc(
            &general_token,
            "agent.acp",
            &mut Some(json!({"operation":"list"}))
        )
        .is_err());

    let current_general_token = svc
        .mint_tab_credential(&general, stale_nonce)
        .expect("replacement General launch credential");
    assert!(authorize(svc, &current_general_token).is_ok());
    svc.revoke_tab_credential(&general);
    assert!(authorize(svc, &current_general_token).is_err());
    assert!(svc
        .bind_local_rpc(
            &current_general_token,
            "agent.acp",
            &mut Some(json!({"operation":"list"}))
        )
        .is_err());

    let replaced_general_token = svc
        .mint_tab_credential(&general, stale_nonce)
        .expect("General credential after explicit revocation");
    let replacement_general = {
        let mut mux = svc.mux.write();
        let replacement = mux.create_tab(&general_workspace).unwrap();
        let tab = mux.get_tab_mut(&replacement).unwrap();
        crate::service::general_agent::identity::apply_general_agent_kind(tab);
        tab.provisioned_cwd = Some(
            crate::service::general_agent::general_dir()
                .to_string_lossy()
                .into_owned(),
        );
        tab.agent_session_id = Some("new-main-session".into());
        tab.session_binding_nonce = Some("new-main-nonce".into());
        tab.reported_session_binding_nonce = Some("new-main-nonce".into());
        mux.register_alias(crate::service::general_agent::GENERAL_ALIAS, &replacement);
        replacement
    };
    assert_ne!(general, replacement_general);
    assert_eq!(
        authorize(svc, &replaced_general_token).unwrap_err(),
        refusal
    );
    assert!(svc
        .bind_local_rpc(
            &replaced_general_token,
            "agent.acp",
            &mut Some(json!({"operation":"list"}))
        )
        .is_err());

    assert!(execute(
        svc,
        &json!({"operation":"list","authenticated_mesh_peer_id":"fixture-peer"})
    )
    .is_err());
    assert!(authorize(svc, "forged").is_err());
    svc.revoke_tab_credential(&orchestrator);
    assert!(authorize(svc, &orchestrator_token).is_err());
}

#[test]
fn registry_install_exposes_sanitized_icon_and_isolates_invalid_or_offline_icons() {
    let (fixture, _, _serial) = fixture();
    let svc = &fixture.service;
    let mut events = svc.events.subscribe();

    let registry_profile = |icon_url: &str| -> RuntimeLaunchProfile {
        serde_json::from_value(json!({
            "binary":"npx",
            "args":["@fixture/agent@1.0.0"],
            "ownerConfigured":true,
            "registryId":"fixture-agent",
            "iconUrl":icon_url,
            "install":{"distribution":"npx","package":"@fixture/agent@1.0.0"}
        }))
        .unwrap()
    };

    let valid_svg = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="currentColor" d="M2 2h20v20H2z"/></svg>"#;
    let expected = codeterm_plugin::plugin_icon::registry::sanitize("image/svg+xml", valid_svg)
        .expect("valid icon");
    finalize_registry_install(
        svc,
        "icon-valid",
        registry_profile("https://cdn.example.test/valid.svg"),
        |_| codeterm_plugin::plugin_icon::registry::sanitize("image/svg+xml", valid_svg),
    )
    .unwrap();
    let saved = owner_profiles::load(PROVIDER).unwrap();
    assert_eq!(
        saved["icon-valid"].icon_svg.as_deref(),
        Some(expected.as_str())
    );
    let mut saw_contributions_changed = false;
    while let Ok(envelope) = events.try_recv() {
        if matches!(
            envelope.event,
            codeterm_events::SystemEvent::ContributionsChanged { ref kind } if kind == "agent_provider"
        ) {
            saw_contributions_changed = true;
        }
    }
    assert!(
        saw_contributions_changed,
        "saving a registry profile must notify agent_provider consumers"
    );

    finalize_registry_install(
        svc,
        "icon-malicious",
        registry_profile("https://cdn.example.test/malicious.svg"),
        |_| {
            codeterm_plugin::plugin_icon::registry::sanitize(
                "image/svg+xml",
                b"<svg><script>alert(1)</script></svg>",
            )
        },
    )
    .unwrap();
    assert!(owner_profiles::load(PROVIDER).unwrap()["icon-malicious"]
        .icon_svg
        .is_none());

    finalize_registry_install(
        svc,
        "icon-oversized",
        registry_profile("https://cdn.example.test/oversized.svg"),
        |_| {
            codeterm_plugin::plugin_icon::registry::sanitize(
                "image/svg+xml",
                &vec![b'x'; codeterm_plugin::plugin_icon::MAX_PLUGIN_ICON_BYTES + 1],
            )
        },
    )
    .unwrap();
    assert!(owner_profiles::load(PROVIDER).unwrap()["icon-oversized"]
        .icon_svg
        .is_none());

    finalize_registry_install(
        svc,
        "icon-offline",
        registry_profile("https://cdn.example.test/offline.svg"),
        |_| None,
    )
    .unwrap();
    assert!(owner_profiles::load(PROVIDER).unwrap()["icon-offline"]
        .icon_svg
        .is_none());

    let mut local_override = registry_profile("https://cdn.example.test/ignored.svg");
    local_override.icon = Some("local-color.svg".into());
    let mut fetched_for_local = false;
    finalize_registry_install(svc, "icon-local-override", local_override, |_| {
        fetched_for_local = true;
        Some(expected.clone())
    })
    .unwrap();
    assert!(
        !fetched_for_local,
        "explicit local icon override must not be replaced by a remote registry icon"
    );

    for id in [
        "icon-valid",
        "icon-malicious",
        "icon-oversized",
        "icon-offline",
        "icon-local-override",
    ] {
        remove(svc, id).unwrap();
    }
}
