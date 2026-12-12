use super::*;
use serde_json::json;

fn capability() -> AgentRuntimeCapability {
    serde_json::from_value(json!({
        "runtime":"stdio-jsonrpc", "command":{"binary":"fallback","args":[]},
        "launchProfiles":{"selected":{"binary":"fixed-engine","args":["serve","--stdio"],"env":{"PROFILE":"fixed"}}},
        "requestMethods":{"initialize":["initialize"]},"notificationMethods":[]
    })).unwrap()
}

#[test]
fn known_profile_resolves_exact_argv_env_and_ignores_config_commands() {
    let selected = select(&capability(), &json!({
        "launchProfile":"selected","args":["injected"],"binary":"other","env":{"PROFILE":"injected"}
    }), Some("nonce"), "nonce").unwrap();
    assert_eq!(selected.capability.command.binary, "fixed-engine");
    assert_eq!(selected.capability.command.args, ["serve", "--stdio"]);
    assert_eq!(
        selected.env,
        BTreeMap::from([("PROFILE".into(), "fixed".into())])
    );
    assert_eq!(selected.profile.as_deref(), Some("selected"));
}

#[test]
fn unknown_missing_and_invalid_profile_refuse() {
    for config in [
        json!({"launchProfile":"unknown"}),
        json!({}),
        json!({"launchProfile":{ "binary":"other"}}),
    ] {
        assert!(select(&capability(), &config, Some("nonce"), "nonce").is_err());
    }
}

#[test]
fn nonce_mismatch_refuses() {
    for nonce in [None, Some("foreign")] {
        assert_eq!(
            select(
                &capability(),
                &json!({"launchProfile":"selected"}),
                nonce,
                "nonce"
            )
            .unwrap_err(),
            LaunchProfileError::BindingMismatch
        );
    }
}

#[test]
fn sandbox_environment_overrides_profile_collision() {
    let launch = ResolvedLaunch {
        binary: PathBuf::from("fixed-engine"),
        capability: capability(),
        env: BTreeMap::from([
            ("SANDBOX_POLICY".into(), "profile-override".into()),
            ("PROFILE".into(), "fixed".into()),
        ]),
        extra_bin_dirs: Vec::new(),
        working_directory: None,
        profile: Some("selected".into()),
        nonce: "nonce".into(),
    };
    let mut env = HashMap::from([("HOST".into(), "fixed".into())]);
    launch.apply_environment(
        &mut env,
        BTreeMap::from([("SANDBOX_POLICY".into(), "immutable".into())]),
    );
    assert_eq!(
        env.get("SANDBOX_POLICY").map(String::as_str),
        Some("immutable")
    );
    assert_eq!(env.get("PROFILE").map(String::as_str), Some("fixed"));
    assert_eq!(env.get("HOST").map(String::as_str), Some("fixed"));
}

#[test]
fn profile_client_capabilities_only_restrict_selected_bridges() {
    let mut capability = capability();
    capability.client_bridges = Some(codeterm_plugin::agent_runtime::RuntimeClientBridges {
        fs_read: true,
        fs_write: true,
        terminal: true,
    });
    let profiles = capability.launch_profiles.as_mut().unwrap();
    let default = profiles["selected"].clone();
    profiles.insert("default".into(), default);
    profiles.get_mut("selected").unwrap().client_capabilities =
        Some(serde_json::from_value(json!({"fs":{"readTextFile":false}})).unwrap());
    for (profile, expected_read) in [("selected", false), ("default", true)] {
        let selected = select(
            &capability,
            &json!({"launchProfile":profile}),
            Some("nonce"),
            "nonce",
        )
        .unwrap();
        let bridges = selected.capability.client_bridges.unwrap();
        assert_eq!(bridges.fs_read, expected_read);
        assert!(bridges.fs_write);
        assert!(bridges.terminal);
    }
    let selected = select(
        &capability,
        &json!({"launchProfile":"default","clientCapabilities":{"fs":{"readTextFile":false}}}),
        Some("nonce"),
        "nonce",
    )
    .unwrap();
    assert!(selected.capability.client_bridges.unwrap().fs_read);
    let client = capability
        .launch_profiles
        .as_mut()
        .unwrap()
        .get_mut("selected")
        .unwrap()
        .client_capabilities
        .as_mut()
        .unwrap();
    client.fs.as_mut().unwrap().read_text_file = Some(true);
    capability.client_bridges.as_mut().unwrap().fs_read = false;
    let selected = select(
        &capability,
        &json!({"launchProfile":"selected"}),
        Some("nonce"),
        "nonce",
    )
    .unwrap();
    assert!(!selected.capability.client_bridges.unwrap().fs_read);
    capability.client_bridges = None;
    let selected = select(
        &capability,
        &json!({"launchProfile":"selected"}),
        Some("nonce"),
        "nonce",
    )
    .unwrap();
    assert_eq!(selected.capability.client_bridges, None);
}

#[test]
fn earlier_receipt_script_paths_are_simplified_at_launch() {
    for (script, expected) in [
        (r"\\?\C:\profile\agent.js", r"C:\profile\agent.js"),
        (r"\\?\UNC\server\share\agent.js", r"\\server\share\agent.js"),
        ("/profile/agent.js", "/profile/agent.js"),
    ] {
        let stored = AgentRuntimeCommand {
            binary: "node".into(),
            args: vec![script.into(), "--stdio".into(), r"\\?\C:\literal".into()],
        };
        let launched = command_from_receipt(stored.clone());
        assert_eq!(stored.args[0], script);
        assert_eq!(launched.binary, stored.binary);
        assert_eq!(launched.args, [expected, "--stdio", r"\\?\C:\literal"]);
    }
}

#[test]
fn missing_runtime_binary_reports_provider_not_installed_with_install_hint() {
    use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};

    let platform = crate::agent::provider::current_platform_tag();
    let manifest_json = json!({
        "id": "missing-runtime-fixture",
        "version": "1.0.0",
        "displayName": "Missing Runtime Fixture",
        "binaryName": "domios-missing-runtime-fixture-bin",
        "cliBinary": "domios-missing-runtime-fixture-bin",
        "installer": { platform: "opaque-install-command" },
        "capabilities": {
            "agentProvider": true,
            "chatBackend": { "spawnable": true, "sessionConfig": true, "agentTasks": false },
            "agentRuntime": {
                "runtime": "stdio-jsonrpc",
                "command": { "binary": "domios-missing-runtime-fixture-bin", "args": [] },
                "requestMethods": { "initialize": ["initialize"] },
                "notificationMethods": []
            }
        },
        "permissions": { "subprocess": { "allow": ["domios-missing-runtime-fixture-bin"] } }
    })
    .to_string();
    let manifest = PluginManifest::from_json_str(&manifest_json).unwrap();
    let vm =
        PluginVm::from_source("missing-runtime-fixture", "module.exports = {};".into()).unwrap();
    let adapter = JsProvider::new(manifest, std::sync::Arc::new(vm));

    let failure = runtime_binary_failure(
        &adapter,
        "domios-missing-runtime-fixture-bin",
        codeterm_plugin::js_runtime::manifest::RuntimeManifestError::BinaryUnavailable,
    );
    let RuntimeFailure::SpawnFailed { reason } = failure else {
        panic!("expected SpawnFailed, got {failure:?}");
    };
    assert!(reason.contains("Provider not installed:"), "{reason}");
    assert!(reason.contains("Missing Runtime Fixture"), "{reason}");
    assert!(reason.contains("opaque-install-command"), "{reason}");
    assert!(
        reason.contains("domios agent cli install missing-runtime-fixture"),
        "{reason}"
    );
}

#[test]
fn verify_min_runtime_version_accepts_supported_and_rejects_old_or_malformed() {
    assert_eq!(
        verify_min_runtime_version("v22.14.0\n", "18.14.0").unwrap(),
        "22.14.0"
    );
    assert_eq!(
        verify_min_runtime_version("v18.14.0", "18.14.0").unwrap(),
        "18.14.0"
    );
    assert!(verify_min_runtime_version("v18.13.9", "18.14.0").is_err());
    assert!(verify_min_runtime_version("unrecognized", "18.14.0").is_err());
    assert!(verify_min_runtime_version("v22.0.0", "invalid").is_err());
}

#[test]
fn billing_method_normalization_maps_approved_modes_and_rejects_unknown() {
    use crate::service::provider_accounts::normalize_billing_method;
    assert_eq!(normalize_billing_method("claudeai"), Some("subscription"));
    assert_eq!(normalize_billing_method("subscription"), Some("subscription"));
    assert_eq!(normalize_billing_method("console"), Some("api"));
    assert_eq!(normalize_billing_method("api_key"), Some("api"));
    assert_eq!(normalize_billing_method("sso"), Some("sso"));
    assert_eq!(normalize_billing_method("unknown"), None);
}
