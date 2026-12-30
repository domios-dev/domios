use std::ffi::OsString;
use std::path::PathBuf;

use super::*;

fn fixture_root() -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(r"C:\domios-catalogue-fixture")
    } else {
        PathBuf::from("/domios-catalogue-fixture")
    }
}

#[test]
fn fallback_config_environment_isolates_selected_home_and_preserves_additive_inputs() {
    let root = fixture_root();
    let owner_home = root.join("owner-home");
    let scratch_home = root.join("scratch-home");
    let cwd = root.join("work");
    let credential = scratch_home.join("auth.json");
    let expand_home = |path: &str| {
        if let Some(rest) = path.strip_prefix("~/") {
            Some(owner_home.join(rest))
        } else if path == "~" {
            Some(owner_home.clone())
        } else {
            Some(PathBuf::from(path))
        }
    };

    let isolated_provider = ModelCatalogueCapability {
        identity_families: None,
        authority: ModelCatalogueAuthority::Authoritative,
        live_discovery_required: true,
        harness_default: false,
        config_files: Vec::new(),
        config_file_environments: vec![ModelCatalogueConfigFileEnvironment {
            variable: "FIXTURE_HOME".into(),
            subdir: "models_cache.json".into(),
            fallback_file: Some("~/.fixture/models_cache.json".into()),
        }],
    };
    let default_cache = owner_home.join(".fixture/models_cache.json");
    let selected_cache = scratch_home.join("models_cache.json");

    let selected_files = isolated_provider.fingerprint_files_with(
        vec![credential.clone()],
        |var| (var == "FIXTURE_HOME").then(|| scratch_home.as_os_str().to_os_string()),
        expand_home,
        || Some(cwd.clone()),
    );
    assert_eq!(
        selected_files,
        vec![credential.clone(), selected_cache.clone()]
    );
    assert!(!selected_files.contains(&default_cache));

    for unset in [None, Some(OsString::new())] {
        let fallback_files = isolated_provider.fingerprint_files_with(
            vec![credential.clone()],
            |_| unset.clone(),
            expand_home,
            || Some(cwd.clone()),
        );
        assert_eq!(
            fallback_files,
            vec![credential.clone(), default_cache.clone()]
        );
    }

    let account_unset = isolated_provider.fingerprint_files_resolved(
        vec![credential.clone()],
        |_| ConfigEnvironmentLookup::AccountScoped {
            selected: None,
            inherited: Some(scratch_home.as_os_str().to_os_string()),
        },
        expand_home,
        || Some(cwd.clone()),
    );
    assert_eq!(account_unset, vec![credential.clone()]);

    for selected in [None, Some(None), Some(Some(OsString::new()))] {
        let files = isolated_provider.fingerprint_files_resolved(
            vec![credential.clone()],
            |_| ConfigEnvironmentLookup::AccountScoped {
                selected: selected.clone(),
                inherited: Some(owner_home.as_os_str().to_os_string()),
            },
            expand_home,
            || Some(cwd.clone()),
        );
        assert_eq!(files, vec![credential.clone()]);
    }

    let account_selected = isolated_provider.fingerprint_files_resolved(
        vec![credential.clone()],
        |_| ConfigEnvironmentLookup::AccountScoped {
            selected: Some(Some(scratch_home.as_os_str().to_os_string())),
            inherited: None,
        },
        expand_home,
        || Some(cwd.clone()),
    );
    assert_eq!(account_selected, vec![credential.clone(), selected_cache]);

    let additive_provider = ModelCatalogueCapability {
        identity_families: None,
        authority: ModelCatalogueAuthority::Authoritative,
        live_discovery_required: true,
        harness_default: false,
        config_files: vec![
            "~/.additive/base.json".into(),
            "relative/extra.json".into(),
            "~/.additive/base.json".into(),
        ],
        config_file_environments: vec![ModelCatalogueConfigFileEnvironment {
            variable: "ADDITIVE_HOME".into(),
            subdir: "override.json".into(),
            fallback_file: None,
        }],
    };
    let additive_files = additive_provider.fingerprint_files_with(
        vec![credential.clone()],
        |var| (var == "ADDITIVE_HOME").then(|| scratch_home.as_os_str().to_os_string()),
        expand_home,
        || Some(cwd.clone()),
    );
    assert_eq!(
        additive_files,
        vec![
            credential.clone(),
            owner_home.join(".additive/base.json"),
            cwd.join("relative/extra.json"),
            scratch_home.join("override.json"),
        ]
    );

    let account_additive_files = additive_provider.fingerprint_files_resolved(
        vec![credential],
        |_| ConfigEnvironmentLookup::AccountScoped {
            selected: None,
            inherited: Some(scratch_home.as_os_str().to_os_string()),
        },
        expand_home,
        || Some(cwd.clone()),
    );
    assert_eq!(account_additive_files, additive_files);
}

#[test]
fn account_context_selects_catalogue_home_without_inheriting_fallback() {
    use crate::provider_account::{with_context, InvocationContext};

    let selected_home = fixture_root().join("selected-home");
    let capability = ModelCatalogueCapability {
        config_file_environments: vec![ModelCatalogueConfigFileEnvironment {
            variable: "FIXTURE_HOME".into(),
            subdir: "models_cache.json".into(),
            fallback_file: Some("~/.fixture/models_cache.json".into()),
        }],
        ..Default::default()
    };
    for (environment, expected) in [
        (Default::default(), Vec::new()),
        ([("FIXTURE_HOME".into(), None)].into(), Vec::new()),
        (
            [(
                "FIXTURE_HOME".into(),
                Some(selected_home.to_string_lossy().into_owned()),
            )]
            .into(),
            vec![selected_home.join("models_cache.json")],
        ),
    ] {
        let context = InvocationContext::new(
            "catalogue-fixture".into(),
            "selected".into(),
            environment,
            Vec::new(),
            Vec::new(),
        )
        .unwrap();
        let files = with_context(Some(context), || capability.fingerprint_files(Vec::new()));
        assert_eq!(files, expected);
    }
}

#[test]
fn manifest_validates_catalogue_environment_without_extending_read_roots() {
    use crate::js_runtime::PluginManifest;

    let mut manifest = serde_json::json!({
        "id": "catalogue-fixture", "version": "0.1.0", "displayName": "Fixture",
        "hostIoJobs": true,
        "modelCatalogue": {"configFileEnvironments": [{
            "variable": "FIXTURE_HOME", "subdir": "models_cache.json",
            "fallbackFile": "~/.fixture/models_cache.json"
        }]}
    });
    assert!(PluginManifest::from_json_str(&manifest.to_string()).is_ok());
    for fallback in ["", "   ", "bad\0path"] {
        manifest["modelCatalogue"]["configFileEnvironments"][0]["fallbackFile"] = fallback.into();
        assert!(PluginManifest::from_json_str(&manifest.to_string()).is_err());
    }
    assert!(
        serde_json::from_value::<crate::js_runtime::manifest::ReadRootEnvironment>(
            serde_json::json!({"variable": "FIXTURE_HOME", "fallbackFile": "owner-cache.json"})
        )
        .is_err()
    );
}

#[test]
fn config_file_environment_validation_rejects_empty_or_nul_fallback() {
    let base = ModelCatalogueConfigFileEnvironment {
        variable: "FIXTURE_HOME".into(),
        subdir: "models_cache.json".into(),
        fallback_file: Some("~/.fixture/models_cache.json".into()),
    };
    assert!(base.validate().is_ok());
    for bad in ["", "   ", "bad\0path"] {
        assert!(ModelCatalogueConfigFileEnvironment {
            fallback_file: Some(bad.into()),
            ..base.clone()
        }
        .validate()
        .is_err());
    }
    assert!(ModelCatalogueConfigFileEnvironment {
        subdir: "../outside".into(),
        ..base
    }
    .validate()
    .is_err());
}

#[test]
fn typed_follow_up_is_limited_to_valid_messages_above_the_threshold() {
    let capability = PasteCapability {
        supports_bracketed_paste: true,
        multiline: None,
        untrusted_above_lines: 4,
        typed_follow_up: " ::marker::".into(),
        paste_marker_when: PasteMarkerWhen::Always,
        marks_routed_messages: true,
    };

    assert_eq!(capability.typed_follow_up_for("a\nb\nc"), None);
    assert_eq!(capability.typed_follow_up_for("a\nb\nc\nd"), None);
    assert_eq!(
        capability.typed_follow_up_for("a\nb\nc\nd\ne"),
        Some(" ::marker::")
    );

    let multiline = PasteCapability {
        typed_follow_up: "marker\x1b[201~".into(),
        ..capability
    };
    assert_eq!(multiline.typed_follow_up_for("a\nb\nc\nd\ne"), None);

    let multiline_only = PasteCapability {
        untrusted_above_lines: 0,
        paste_marker_when: PasteMarkerWhen::Multiline,
        typed_follow_up: " ::marker::".into(),
        ..multiline
    };
    assert_eq!(multiline_only.typed_follow_up_for("single line"), None);
    assert_eq!(
        multiline_only.typed_follow_up_for("a\nb"),
        Some(" ::marker::")
    );
}
