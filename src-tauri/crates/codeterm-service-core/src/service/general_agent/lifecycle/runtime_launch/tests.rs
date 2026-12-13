use super::*;
use crate::agent::provider::{AgentProvider, StarterPrompt, SystemPromptDelivery};
use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
use std::sync::Arc;

#[test]
fn cold_general_retains_only_the_exact_unused_runtime_proof() {
    let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.protected = true;
    tab.restored_from_snapshot = true;
    tab.agent_type = Some("fixture-runtime".into());
    tab.agent_session_id = Some("own-thread".into());
    tab.session_binding_nonce = Some("own-launch".into());
    tab.reported_session_binding_nonce = tab.session_binding_nonce.clone();
    tab.backing = crate::multiplexer::types::TabBacking::ChatBackend {
        plugin_id: "fixture-runtime".into(),
        session_id: "own-thread".into(),
    };
    tab.cwd = Some("/own-cwd".into());
    let proof = serde_json::json!({"unusedThreadId":"own-thread","launchProfile":"own-profile"});
    tab.agent_runtime_config = Some(proof.clone());
    let retained = |tab: &crate::multiplexer::types::Tab| {
        retained_unused_thread(
            tab,
            "fixture-runtime",
            Some("own-profile"),
            Some("own-thread"),
            "/own-cwd",
        )
    };
    assert_eq!(retained(tab).as_deref(), Some("own-thread"));
    for (field, value) in [
        ("unusedThreadId", "foreign-thread"),
        ("launchProfile", "foreign-profile"),
        ("usedThreadId", "own-thread"),
        ("switchExactResume", "own-thread"),
    ] {
        let mut config = proof.clone();
        config[field] = serde_json::json!(value);
        tab.agent_runtime_config = Some(config);
        assert!(retained(tab).is_none());
    }
}

#[test]
fn general_bootstrap_composition_follows_each_provider_capability() {
    let plugins = crate::test_support::fixture_manifest_dir().join("../../../plugins");
    let mut providers = 0;
    let mut runtimes = 0;
    for entry in std::fs::read_dir(plugins).unwrap() {
        let directory = entry.unwrap().path();
        let path = directory.join("plugin.json");
        if !path.is_file() {
            continue;
        }
        let mut manifest: PluginManifest =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        if !manifest.general_agent_offer_when_absent {
            continue;
        }
        manifest.id = format!("opaque-provider-{providers}");
        let source = std::fs::read_to_string(directory.join("plugin.js")).unwrap();
        let vm = PluginVm::from_source(&manifest.id, source).unwrap();
        let provider = JsProvider::new(manifest, Arc::new(vm));
        providers += 1;
        runtimes += usize::from(provider.agent_runtime().is_some());
        let delivery = provider.system_prompt_delivery();
        assert!(matches!(
            delivery,
            SystemPromptDelivery::CliFlag(_) | SystemPromptDelivery::SessionConfig
        ));
        for bootstrap in [None, Some("fragment-b72\nλ $() `opaque`\nfragment-c38")] {
            let expected = match bootstrap {
                Some(bootstrap) => format!("fragment-a19\n\n{bootstrap}"),
                None => "fragment-a19".into(),
            };
            let pty = compose_launch_instructions(
                "fragment-a19".into(),
                bootstrap.map(str::to_owned),
                &delivery,
            );
            assert_eq!(pty.task.as_deref(), Some(expected.as_str()));
            assert!(pty.startup_message.is_none());
            if bootstrap.is_some() {
                let prefix = pty.starter_prompt.system_prefix().unwrap();
                assert_eq!(
                    codeterm_wire::domios::parse_message(&format!("{prefix}opaque</domios>"))
                        .unwrap()
                        .attr("context"),
                    Some("general-bootstrap")
                );
            }
            assert_eq!(
                pty.starter_prompt,
                if bootstrap.is_some() {
                    StarterPrompt::GeneralBootstrap
                } else {
                    StarterPrompt::NoStarter
                }
            );
            if provider.agent_runtime().is_some() {
                let config = runtime_config("fragment-a19".into(), None, None, None, false);
                assert_eq!(config["systemPrompt"], "fragment-a19");
            }
        }
    }
    assert_eq!(providers, 3);
    assert_eq!(runtimes, 3);
}

#[test]
fn general_runtime_config_preserves_permanent_context_and_tab_controls() {
    for bypass in [false, true] {
        let config = runtime_config(
            "opaque-general-developer-context".into(),
            Some("opaque-model".into()),
            Some("opaque-effort".into()),
            Some("opaque-profile".into()),
            bypass,
        );
        assert_eq!(config["systemPrompt"], "opaque-general-developer-context");
        assert_eq!(config["launchProfile"], "opaque-profile");
        assert_eq!(
            crate::service::agent_runtime::model::settings_from_config(&config),
            codeterm_plugin::agent_runtime::RuntimeSettings {
                model: Some("opaque-model".into()),
                effort: Some("opaque-effort".into()),
                mode: Some(
                    if bypass {
                        "full-access"
                    } else {
                        "auto-accept-edits"
                    }
                    .into()
                ),
                ..Default::default()
            }
        );
        assert!(config.get("task").is_none());
        assert!(config.get("env").is_none());

        let unprofiled = runtime_config(
            "opaque-general-developer-context".into(),
            Some("opaque-model".into()),
            None,
            None,
            bypass,
        );
        assert!(unprofiled.get("launchProfile").is_none());
    }
}

#[test]
fn general_runtime_target_matching_tracks_both_provider_and_launch_profile() {
    assert!(is_same_runtime_target(
        Some("runtime"),
        Some("alpha"),
        "runtime",
        Some("alpha")
    ));
    assert!(is_same_runtime_target(
        Some("runtime"),
        Some("alpha"),
        "runtime",
        None
    ));
    assert!(is_same_runtime_target(
        Some("runtime"),
        None,
        "runtime",
        None
    ));
    assert!(!is_same_runtime_target(
        Some("runtime"),
        Some("alpha"),
        "runtime",
        Some("beta")
    ));
    assert!(!is_same_runtime_target(
        Some("runtime"),
        None,
        "runtime",
        Some("alpha")
    ));
    assert!(!is_same_runtime_target(
        Some("other"),
        Some("alpha"),
        "runtime",
        Some("alpha")
    ));
}

#[test]
fn general_runtime_launch_refuses_missing_or_uninstalled_launch_profile() {
    let mut mux = crate::multiplexer::state::MultiplexerState::empty();
    crate::service::general_agent::ensure_general_workspace(&mut mux, true);
    let tab_id = mux
        .resolve_tab_id(crate::service::general_agent::GENERAL_ALIAS)
        .expect("general tab");
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    fixture.service.agent_registry.register_provider(Box::new(
        crate::agent::test_provider::MockProvider::new("opaque-profile-provider")
            .with_agent_runtime(
                crate::service::general_agent::provider_choice::test_support::profile_runtime_with_test_profiles(),
            ),
    ));
    let svc = Arc::new(fixture.service.clone());
    let config = svc.ext::<crate::config::ConfigState>().clone();

    for (profile, expected_prefix) in [
        (None, "launch_profile_required:"),
        (Some("unknown"), "unknown_launch_profile:"),
        (Some("uninstalled"), "launch_profile_not_installed:"),
    ] {
        let error = launch(
            &svc,
            &svc.mux,
            &config,
            TabLaunch {
                tab_id: tab_id.clone(),
                session_id: None,
                provider: "opaque-profile-provider",
                permission_bypass: true,
                ownership: LaunchOwnership::Main,
                allow_bootstrap: false,
                selection: crate::service::general_agent::session_contract::FreshLaunchSelection {
                    launch_profile: profile.map(str::to_owned),
                    model: None,
                    reasoning_effort: None,
                    preset_args: Vec::new(),
                },
            },
        )
        .unwrap_err();
        assert!(
            error.starts_with(expected_prefix),
            "{profile:?}: unexpected error {error}"
        );
    }
}

#[path = "tests/capture.rs"]
mod capture;

#[path = "tests/subscription.rs"]
mod subscription;

#[test]
fn general_runtime_restore_keeps_the_exact_thread_and_fresh_sibling_stays_independent() {
    assert_eq!(
        general_agent_session_plan(true, false, Some("opaque-own-thread".into())),
        GeneralAgentSessionPlan::Restore("opaque-own-thread".into())
    );
    assert_eq!(
        LaunchOwnership::Main.select_session(Some("opaque-own-thread".into())),
        Some("opaque-own-thread".into())
    );
    assert!(LaunchOwnership::FreshSession
        .select_session(Some("opaque-own-thread".into()))
        .is_none());
    assert!(!LaunchOwnership::FreshSession.bootstrap());
}
