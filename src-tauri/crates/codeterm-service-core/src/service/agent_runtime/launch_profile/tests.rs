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

    let cap = adapter.agent_runtime().unwrap();
    let failure = runtime_binary_failure(
        &adapter,
        &cap,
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
    assert_eq!(normalize_billing_method("oauth"), Some("subscription"));
    assert_eq!(
        normalize_billing_method("subscription"),
        Some("subscription")
    );
    assert_eq!(normalize_billing_method("console"), Some("api"));
    assert_eq!(normalize_billing_method("api_key"), Some("api"));
    assert_eq!(normalize_billing_method("sso"), Some("sso"));
    assert_eq!(normalize_billing_method("unknown"), None);
}

#[test]
fn sdk_runtime_missing_host_binary_reports_node_prerequisite_without_cli_installer() {
    use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};

    let platform = crate::agent::provider::current_platform_tag();
    let manifest_json = json!({
        "id": "sdk-missing-host-fixture",
        "version": "1.15.0",
        "displayName": "SDK Runtime Fixture",
        "binaryName": "fixture-cli",
        "cliBinary": "fixture-cli",
        "installer": { platform: "opaque-fixture-cli-installer" },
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
        "permissions": { "subprocess": { "allow": ["node", "fixture-cli"] } }
    })
    .to_string();
    let manifest = PluginManifest::from_json_str(&manifest_json).unwrap();
    let vm =
        PluginVm::from_source("sdk-missing-host-fixture", "module.exports = {};".into()).unwrap();
    let adapter = JsProvider::new(manifest, std::sync::Arc::new(vm));
    let cap = adapter.agent_runtime().unwrap();

    let failure = runtime_binary_failure(
        &adapter,
        &cap,
        "node",
        codeterm_plugin::js_runtime::manifest::RuntimeManifestError::BinaryUnavailable,
    );
    let RuntimeFailure::SpawnFailed { reason } = failure else {
        panic!("expected SpawnFailed, got {failure:?}");
    };
    assert!(reason.contains("Node.js >= 18.14.0"), "{reason}");
    assert!(!reason.contains("opaque-fixture-cli-installer"), "{reason}");
    assert!(reason.contains("does not download runtimes"), "{reason}");
}

#[test]
fn sdk_runtime_trust_gate_rejects_unverified_bundle() {
    use codeterm_plugin::{
        js_runtime::{JsProvider, PluginManifest, PluginVm},
        provider::ProviderTrust,
    };

    let manifest_json = json!({
        "id": "sdk-trust-fixture",
        "version": "1.15.0",
        "displayName": "SDK Trust Fixture",
        "binaryName": "fixture-cli",
        "capabilities": { "agentProvider": true },
        "permissions": { "subprocess": { "allow": ["node", "fixture-cli"] } }
    })
    .to_string();
    let manifest = PluginManifest::from_json_str(&manifest_json).unwrap();
    let vm = std::sync::Arc::new(
        PluginVm::from_source("sdk-trust-fixture", "module.exports = {};".into()).unwrap(),
    );
    let unverified =
        JsProvider::new_with_trust(manifest.clone(), vm.clone(), ProviderTrust::Unverified);
    let system = JsProvider::new_with_trust(manifest, vm, ProviderTrust::System);

    let err = super::super::sdk_runtime_preflight::verify_plugin_trust(&unverified).unwrap_err();
    assert!(err.contains("integrity verification failed"), "{err}");
    super::super::sdk_runtime_preflight::verify_plugin_trust(&system).unwrap();
}

#[test]
fn sdk_runtime_vendor_verification_checks_digest_version_spaces_and_forbidden_packages() {
    use codeterm_plugin::{
        agent_runtime::RuntimeSdkHost,
        js_runtime::{JsProvider, PluginManifest, PluginVm},
    };

    let manifest_json = json!({
        "id": "sdk-vendor-fixture",
        "version": "1.15.0",
        "displayName": "SDK Vendor Fixture",
        "binaryName": "fixture-cli",
        "cliBinary": "fixture-cli",
        "capabilities": { "agentProvider": true },
        "permissions": { "subprocess": { "allow": ["node", "fixture-cli"] } }
    })
    .to_string();
    let adapter = JsProvider::new(
        PluginManifest::from_json_str(&manifest_json).unwrap(),
        std::sync::Arc::new(
            PluginVm::from_source("sdk-vendor-fixture", "module.exports = {};".into()).unwrap(),
        ),
    );

    let tmp = tempfile::tempdir().unwrap();
    let bundle_dir = tmp.path().join("Plugin Dir With Spaces");
    let script_dir = bundle_dir.join("sdk-host");
    let vendor_dir = script_dir.join("vendor");
    std::fs::create_dir_all(&vendor_dir).unwrap();
    let script_path = script_dir.join("index.mjs");
    std::fs::write(&script_path, "export {};\n").unwrap();
    let bundle_path = vendor_dir.join("runtime-sdk.mjs");
    let bundle_bytes = b"export function query() { return null; }\r\n";
    std::fs::write(&bundle_path, bundle_bytes).unwrap();
    let expected_sha = super::super::sdk_runtime_preflight::sha256_normalized(bundle_bytes);
    let manifest_path = vendor_dir.join("runtime-sdk.manifest.json");
    let write_manifest = |version: &str, sha256: &str| {
        std::fs::write(
            &manifest_path,
            serde_json::to_string_pretty(&json!({
                "schema": 1,
                "package": "@fixture/runtime-sdk",
                "version": version,
                "entry": "runtime-sdk.mjs",
                "sha256": sha256,
                "minHostRuntimeVersion": "18.14.0"
            }))
            .unwrap(),
        )
        .unwrap();
    };
    write_manifest("0.3.321", &expected_sha);
    let sdk = RuntimeSdkHost {
        bundle_script: "sdk-host/index.mjs".into(),
        sdk_package: "@fixture/runtime-sdk".into(),
        sdk_version: "0.3.321".into(),
        min_host_runtime_version: "18.14.0".into(),
        executable_env: "DOMIOS_FIXTURE_EXECUTABLE".into(),
        required_cli_binary: Some("fixture-cli".into()),
        native_local_owner_subscription: false,
        native_prompt_suggestions: false,
        prompt_cache_lifetime: false,
        live_mcp_controls: false,
    };

    let verified = super::super::sdk_runtime_preflight::verify_packaged_sdk_vendor(
        &adapter,
        &script_path,
        &bundle_dir,
        &sdk,
    )
    .unwrap();
    assert_eq!(verified.sha256, expected_sha);

    // Unsafe package identifiers with path traversal are rejected before filesystem lookups.
    for bad_pkg in ["../escape", "@fixture/../escape", "@fixture/a/b", ".hidden"] {
        let mut bad_sdk = sdk.clone();
        bad_sdk.sdk_package = bad_pkg.into();
        let pkg_err = super::super::sdk_runtime_preflight::verify_packaged_sdk_vendor(
            &adapter,
            &script_path,
            &bundle_dir,
            &bad_sdk,
        )
        .unwrap_err();
        assert!(pkg_err.contains("invalid"), "{bad_pkg}: {pkg_err}");
    }

    // Tampered bundle bytes fail digest verification.
    std::fs::write(&bundle_path, b"export function query() { return 1; }\n").unwrap();
    let tampered_err = super::super::sdk_runtime_preflight::verify_packaged_sdk_vendor(
        &adapter,
        &script_path,
        &bundle_dir,
        &sdk,
    )
    .unwrap_err();
    assert!(
        tampered_err.contains("integrity check failed"),
        "{tampered_err}"
    );
    assert!(
        tampered_err.contains("update-system sdk-vendor-fixture"),
        "{tampered_err}"
    );
    std::fs::write(&bundle_path, bundle_bytes).unwrap();

    // Version mismatch fails closed.
    write_manifest("0.2.0", &expected_sha);
    let version_err = super::super::sdk_runtime_preflight::verify_packaged_sdk_vendor(
        &adapter,
        &script_path,
        &bundle_dir,
        &sdk,
    )
    .unwrap_err();
    assert!(version_err.contains("mismatch"), "{version_err}");
    write_manifest("0.3.321", &expected_sha);

    // Forbidden optional platform binary package directory fails closed (direct, nested, and optional node_modules).
    let node_modules_dir = bundle_dir.join("node_modules");
    assert!(
        !node_modules_dir.exists(),
        "absent optional node_modules was accepted above"
    );
    let benign_nm = node_modules_dir.join("@fixture").join("benign-pkg");
    std::fs::create_dir_all(&benign_nm).unwrap();
    std::fs::write(benign_nm.join("index.js"), "export {};\n").unwrap();
    super::super::sdk_runtime_preflight::verify_packaged_sdk_vendor(
        &adapter,
        &script_path,
        &bundle_dir,
        &sdk,
    )
    .unwrap();

    // Ordinary pnpm-style linked dependency leaves (Unix symlinks / Windows NTFS junctions)
    // pointing outside the plugin are treated as opaque without descending into external targets,
    // while forbidden-named links, root node_modules links, and mandatory vendor links fail closed.
    let outside = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(outside.path().join("runtime-sdk-trap-x64")).unwrap();
    let remove_dir_link = |link: &std::path::Path| {
        #[cfg(unix)]
        std::fs::remove_file(link).unwrap();
        #[cfg(windows)]
        std::fs::remove_dir(link).unwrap();
    };

    let benign_dep_link = node_modules_dir.join("benign-linked-dep");
    let scoped_pkg_link = node_modules_dir.join("@fixture").join("runtime-sdk");
    codeterm_util::fs_links::directory_link(outside.path(), &benign_dep_link).unwrap();
    codeterm_util::fs_links::directory_link(outside.path(), &scoped_pkg_link).unwrap();
    super::super::sdk_runtime_preflight::verify_packaged_sdk_vendor(
        &adapter,
        &script_path,
        &bundle_dir,
        &sdk,
    )
    .unwrap();

    let forbidden_link = node_modules_dir
        .join("@fixture")
        .join("runtime-sdk-win32-x64");
    codeterm_util::fs_links::directory_link(outside.path(), &forbidden_link).unwrap();
    let forbidden_link_err = super::super::sdk_runtime_preflight::verify_packaged_sdk_vendor(
        &adapter,
        &script_path,
        &bundle_dir,
        &sdk,
    )
    .unwrap_err();
    assert!(
        forbidden_link_err.contains("Forbidden optional SDK Vendor Fixture SDK platform binary"),
        "{forbidden_link_err}"
    );
    remove_dir_link(&forbidden_link);
    remove_dir_link(&scoped_pkg_link);
    remove_dir_link(&benign_dep_link);

    for (root_dir, forbidden_dir) in [
        (&vendor_dir, vendor_dir.join("runtime-sdk-win32-x64")),
        (
            &vendor_dir,
            vendor_dir.join("nested").join("runtime-sdk-linux-x64"),
        ),
        (
            &node_modules_dir,
            node_modules_dir
                .join("@fixture")
                .join("runtime-sdk-darwin-arm64"),
        ),
    ] {
        std::fs::create_dir_all(&forbidden_dir).unwrap();
        let forbidden_err = super::super::sdk_runtime_preflight::verify_packaged_sdk_vendor(
            &adapter,
            &script_path,
            &bundle_dir,
            &sdk,
        )
        .unwrap_err();
        assert!(
            forbidden_err.contains("Forbidden optional SDK Vendor Fixture SDK platform binary"),
            "{forbidden_err}"
        );
        std::fs::remove_dir_all(
            forbidden_dir
                .ancestors()
                .find(|p| p.parent() == Some(root_dir.as_path()))
                .unwrap(),
        )
        .unwrap();
    }
    std::fs::remove_dir_all(&node_modules_dir).unwrap();

    // Failed inspection of optional node_modules (non-directory file where directory expected) fails closed.
    std::fs::write(&node_modules_dir, "not a directory").unwrap();
    let bad_nm_err = super::super::sdk_runtime_preflight::verify_packaged_sdk_vendor(
        &adapter,
        &script_path,
        &bundle_dir,
        &sdk,
    )
    .unwrap_err();
    assert!(
        bad_nm_err.contains("must be a regular directory"),
        "{bad_nm_err}"
    );
    std::fs::remove_file(&node_modules_dir).unwrap();

    // Unsafe root node_modules link and mandatory vendor directory link fail closed cross-platform.
    codeterm_util::fs_links::directory_link(outside.path(), &node_modules_dir).unwrap();
    let nm_link_err = super::super::sdk_runtime_preflight::verify_packaged_sdk_vendor(
        &adapter,
        &script_path,
        &bundle_dir,
        &sdk,
    )
    .unwrap_err();
    assert!(
        nm_link_err.contains("cannot be a symlink or junction"),
        "{nm_link_err}"
    );
    remove_dir_link(&node_modules_dir);

    let vendor_link = vendor_dir.join("linked-dir");
    codeterm_util::fs_links::directory_link(outside.path(), &vendor_link).unwrap();
    let vendor_link_err = super::super::sdk_runtime_preflight::verify_packaged_sdk_vendor(
        &adapter,
        &script_path,
        &bundle_dir,
        &sdk,
    )
    .unwrap_err();
    assert!(
        vendor_link_err.contains("cannot be a symlink or junction"),
        "{vendor_link_err}"
    );
    remove_dir_link(&vendor_link);

    // Unreadable mandatory vendor subdirectories fail closed on Unix.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        let unreadable = vendor_dir.join("unreadable");
        std::fs::create_dir_all(&unreadable).unwrap();
        std::fs::set_permissions(&unreadable, std::fs::Permissions::from_mode(0o000)).unwrap();
        if std::fs::read_dir(&unreadable).is_err() {
            let unreadable_err = super::super::sdk_runtime_preflight::verify_packaged_sdk_vendor(
                &adapter,
                &script_path,
                &bundle_dir,
                &sdk,
            )
            .unwrap_err();
            assert!(
                unreadable_err.contains("could not be inspected"),
                "{unreadable_err}"
            );
        }
        std::fs::set_permissions(&unreadable, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::remove_dir_all(&unreadable).unwrap();
    }

    // Missing vendor directory fails with recovery hint.
    std::fs::remove_dir_all(&vendor_dir).unwrap();
    let missing_err = super::super::sdk_runtime_preflight::verify_packaged_sdk_vendor(
        &adapter,
        &script_path,
        &bundle_dir,
        &sdk,
    )
    .unwrap_err();
    assert!(
        missing_err.contains("update-system sdk-vendor-fixture"),
        "{missing_err}"
    );
}

#[test]
fn sdk_runtime_executable_header_and_shell_checks_enforce_target_architecture() {
    use super::super::sdk_runtime_preflight::{
        validate_executable_header, verify_executable_binary, HostPlatform,
    };

    let pe = |machine: u16| {
        let mut bytes = vec![0u8; 0x80];
        bytes[0..2].copy_from_slice(b"MZ");
        bytes[0x3c..0x40].copy_from_slice(&0x40u32.to_le_bytes());
        bytes[0x40..0x44].copy_from_slice(b"PE\0\0");
        bytes[0x44..0x46].copy_from_slice(&machine.to_le_bytes());
        bytes
    };
    let elf = |machine: u16| {
        let mut bytes = vec![0u8; 64];
        bytes[0..4].copy_from_slice(b"\x7fELF");
        bytes[4] = 2;
        bytes[5] = 1;
        bytes[18..20].copy_from_slice(&machine.to_le_bytes());
        bytes
    };
    let macho_thin = |cputype: u32| {
        let mut bytes = vec![0u8; 32];
        bytes[0..4].copy_from_slice(&0xfeed_facfu32.to_le_bytes());
        bytes[4..8].copy_from_slice(&cputype.to_le_bytes());
        bytes
    };
    let macho_fat = |cpus: &[u32]| {
        let mut bytes = vec![0u8; 8 + cpus.len() * 20];
        bytes[0..4].copy_from_slice(&0xcafe_babeu32.to_be_bytes());
        bytes[4..8].copy_from_slice(&(cpus.len() as u32).to_be_bytes());
        for (index, cpu) in cpus.iter().enumerate() {
            let offset = 8 + index * 20;
            bytes[offset..offset + 4].copy_from_slice(&cpu.to_be_bytes());
        }
        bytes
    };

    validate_executable_header(&pe(0x8664), HostPlatform::WindowsX64, "fixture-cli").unwrap();
    validate_executable_header(&pe(0xaa64), HostPlatform::WindowsArm64, "fixture-cli").unwrap();
    assert!(
        validate_executable_header(&pe(0xaa64), HostPlatform::WindowsX64, "fixture-cli").is_err()
    );
    assert!(
        validate_executable_header(&pe(0x8664), HostPlatform::LinuxX64, "fixture-cli").is_err()
    );

    validate_executable_header(&elf(62), HostPlatform::LinuxX64, "fixture-cli").unwrap();
    validate_executable_header(&elf(183), HostPlatform::LinuxArm64, "fixture-cli").unwrap();
    assert!(validate_executable_header(&elf(183), HostPlatform::LinuxX64, "fixture-cli").is_err());

    validate_executable_header(
        &macho_thin(0x0100_000c),
        HostPlatform::MacosArm64,
        "fixture-cli",
    )
    .unwrap();
    validate_executable_header(
        &macho_thin(0x0100_0007),
        HostPlatform::MacosX64,
        "fixture-cli",
    )
    .unwrap();
    assert!(validate_executable_header(
        &macho_thin(0x0100_0007),
        HostPlatform::MacosArm64,
        "fixture-cli"
    )
    .is_err());

    let universal = macho_fat(&[0x0100_0007, 0x0100_000c]);
    validate_executable_header(&universal, HostPlatform::MacosArm64, "fixture-cli").unwrap();
    validate_executable_header(&universal, HostPlatform::MacosX64, "fixture-cli").unwrap();
    assert!(validate_executable_header(&universal, HostPlatform::LinuxX64, "fixture-cli").is_err());
    assert!(validate_executable_header(
        &macho_fat(&[0x0100_0007]),
        HostPlatform::MacosArm64,
        "fixture-cli"
    )
    .is_err());

    // Shebang script passes header check on all targets.
    validate_executable_header(
        b"#!/usr/bin/env node\n",
        HostPlatform::LinuxX64,
        "fixture-cli",
    )
    .unwrap();

    // Shell wrappers are rejected before reading.
    let tmp = tempfile::tempdir().unwrap();
    for shell_name in ["bash", "cmd.exe", "powershell.exe", "pwsh.exe"] {
        let p = tmp.path().join(shell_name);
        std::fs::write(&p, b"#!/bin/sh\n").unwrap();
        let err = verify_executable_binary(&p, "SDK Runtime Fixture").unwrap_err();
        assert!(err.contains("cannot be a shell wrapper"), "{err}");
    }
}

#[test]
fn subscription_scope_is_local_owner_general_only_and_keeps_distribution_approval_unverified() {
    use crate::multiplexer::state::MultiplexerState;
    use crate::service::test_fixture::ServiceFixture;

    let (mux, tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let mut manager = codeterm_plugin::PluginManager::new();
    manager.set_registrar(fixture.service.agent_registry.clone());
    manager
        .activate_builtin_native_plugins()
        .expect("activate built-in native plugins");
    let provider = fixture
        .service
        .agent_registry
        .all_provider_arcs()
        .into_iter()
        .find(|p| {
            p.agent_runtime()
                .and_then(|c| c.sdk_runtime)
                .is_some_and(|sdk| sdk.native_local_owner_subscription)
        })
        .expect("native sdk provider with local-owner subscription capability");
    let provider_id = provider.id().to_owned();

    // Local General tab receives local_owner_general scope.
    let mut guard = fixture.service.mux.write();
    let target = guard.get_tab_mut(&tab).unwrap();
    target.agent_type = Some(provider_id);
    crate::service::general_agent::identity::apply_general_agent_kind(target);
    assert_eq!(
        super::super::login::subscription_scope_for_tab(&fixture.service, target),
        "local_owner_general"
    );
    // Team/worker membership immediately revokes local_owner_general scope.
    target.team_id = Some("team-worker".into());
    assert_eq!(
        super::super::login::subscription_scope_for_tab(&fixture.service, target),
        "none"
    );
    target.team_id = None;
    target.parent_tab_id = Some("parent-tab".into());
    assert_eq!(
        super::super::login::subscription_scope_for_tab(&fixture.service, target),
        "none"
    );
}
