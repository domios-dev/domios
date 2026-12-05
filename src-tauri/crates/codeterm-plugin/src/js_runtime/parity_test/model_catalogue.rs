use super::super::{PluginManifest, PluginVm};
use super::*;

struct RequiredLiveNativeStub {
    id: String,
    display_name: String,
    model_catalogue: crate::provider::ModelCatalogueCapability,
}

#[async_trait::async_trait]
impl AgentProvider for RequiredLiveNativeStub {
    fn id(&self) -> &str {
        &self.id
    }

    fn display_name(&self) -> &str {
        &self.display_name
    }

    fn build_launch_command(&self, _: &AgentLaunchParams) -> String {
        String::new()
    }

    fn session_file_path(&self, _: &str, _: &str) -> Option<std::path::PathBuf> {
        None
    }

    fn detect_session_id(
        &self,
        _: &str,
        _: &[String],
        _: Option<std::time::Duration>,
    ) -> Option<String> {
        None
    }

    fn build_resume_command(&self, _: &str, _: bool) -> Option<String> {
        None
    }

    fn readiness_strategy(&self) -> crate::provider::ReadinessStrategy {
        crate::provider::ReadinessStrategy::FixedDelay {
            duration: std::time::Duration::ZERO,
        }
    }

    fn task_delivery(&self) -> crate::provider::TaskDelivery {
        crate::provider::TaskDelivery::PtyInput
    }

    fn detect_from_title(&self, _: &str) -> bool {
        false
    }

    fn detect_from_output(&self, _: &str) -> bool {
        false
    }

    fn model_catalogue_capability(&self) -> crate::provider::ModelCatalogueCapability {
        self.model_catalogue.clone()
    }
}

fn provider_with_config_environments() -> (PluginManifest, JsProvider) {
    let root = super::workspace_plugins_root();
    let manifest_path = std::fs::read_dir(root)
        .expect("bundled plugins directory")
        .filter_map(Result::ok)
        .map(|entry| entry.path().join("plugin.json"))
        .find(|path| {
            PluginManifest::load(path)
                .is_ok_and(|manifest| !manifest.model_catalogue.config_file_environments.is_empty())
        })
        .expect("a bundled provider declares config environment roots");
    let manifest = PluginManifest::load(&manifest_path).unwrap();
    let provider = load_one(&manifest_path).unwrap();
    (manifest, provider)
}

#[test]
fn model_catalogue_authority_native_js_parity() {
    use std::sync::Arc;

    let (manifest, js_required_live) = provider_with_config_environments();
    let native_required_live = RequiredLiveNativeStub {
        id: manifest.id.clone(),
        display_name: manifest.display_name.clone(),
        model_catalogue: manifest.model_catalogue,
    };
    assert_eq!(
        native_required_live.model_catalogue_capability(),
        js_required_live.model_catalogue_capability()
    );

    let manifest_json = r#"{
        "id":"discover-fixture",
        "version":"0.1.0",
        "hostIoJobs":true,"displayName":"Discover Fixture",
        "modelCatalogue":{"authority":"authoritative","liveDiscoveryRequired":true},
        "spawn":{"readinessStrategy":{"kind":"fixed_delay","durationMs":0},
                 "taskDelivery":"pty_input","verifySubmit":{"kind":"none"}}
    }"#;
    let manifest: PluginManifest = serde_json::from_str(manifest_json).unwrap();
    let vm = PluginVm::from_source_with(
        "discover-fixture",
        "module.exports.default = {};".into(),
        Some(manifest_json.into()),
    )
    .unwrap();
    let js_discover = JsProvider::new(manifest, Arc::new(vm));
    let native_discover = DiscoverModelsNativeStub;
    assert_eq!(
        native_discover.model_catalogue_capability(),
        js_discover.model_catalogue_capability()
    );
    assert_eq!(
        native_discover.describe().model_catalogue,
        js_discover.describe().model_catalogue
    );
}

#[test]
fn catalogue_inputs_use_only_declared_credential_home_for_both_transports() {
    use super::super::JsChatBackend;
    use std::sync::Arc;

    let mut env = codeterm_util::test_env::EnvGuard::lock();
    let default_home = tempfile::tempdir().unwrap();
    let selected_home = tempfile::tempdir().unwrap();
    let default_file = default_home.path().join("auth.json");
    std::fs::write(&default_file, "owner-credential-fixture").unwrap();
    for variable in ["FIXTURE_HOME", "FIXTURE_PROVIDER_HOME", "XDG_DATA_HOME"] {
        let manifest_json = serde_json::json!({
            "id": "credential-home-fixture",
            "version": "0.1.0",
            "hostIoJobs":true,"displayName": "Fixture",
            "credentials": [{
                "id": "fixtureAuth",
                "file": default_file,
                "fileEnvironment": {"variable": variable, "subdir": "provider/auth.json"}
            }],
            "spawn": {
                "readinessStrategy": {"kind": "fixed_delay", "durationMs": 0},
                "taskDelivery": "pty_input",
                "verifySubmit": {"kind": "none"}
            }
        })
        .to_string();
        let js = load_inline_js_with_manifest(
            "credential-home-fixture",
            &manifest_json,
            "module.exports.default = {};",
        );
        let manifest: PluginManifest = serde_json::from_str(&manifest_json).unwrap();
        let vm = Arc::new(
            PluginVm::from_source_with(
                "credential-home-fixture",
                "module.exports.default = {};".into(),
                Some(manifest_json),
            )
            .unwrap(),
        );
        for value in [
            Some(selected_home.path().as_os_str()),
            None,
            Some(std::ffi::OsStr::new("")),
        ] {
            if let Some(value) = value {
                env.set(variable, value);
            } else {
                env.remove(variable);
            }
            let expected = if value.is_some_and(|value| !value.is_empty()) {
                selected_home.path().join("provider/auth.json")
            } else {
                default_file.clone()
            };
            let chat = JsChatBackend::from_manifest(vm.clone(), &manifest);
            assert_eq!(js.model_credential_files(), vec![expected.clone()]);
            assert_eq!(chat.model_catalogue_input_files(), vec![expected.clone()]);
            assert_eq!(
                js.model_catalogue_capability()
                    .fingerprint_files(js.model_credential_files()),
                vec![expected]
            );
        }
    }
}

#[test]
fn bundled_fallback_config_environment_isolates_explicit_home_with_native_js_parity() {
    use super::super::JsChatBackend;
    use std::ffi::OsString;
    use std::path::PathBuf;
    use std::sync::Arc;

    let root = super::workspace_plugins_root();
    let fallback_manifests: Vec<_> = std::fs::read_dir(root)
        .expect("bundled plugins directory")
        .filter_map(Result::ok)
        .map(|entry| entry.path().join("plugin.json"))
        .filter_map(|path| {
            let manifest = PluginManifest::load(&path).ok()?;
            manifest
                .model_catalogue
                .config_file_environments
                .iter()
                .any(|entry| entry.fallback_file.is_some())
                .then_some((path, manifest))
        })
        .collect();
    assert!(
        !fallback_manifests.is_empty(),
        "expected at least one bundled provider declaring fallbackFile"
    );

    let fixture_root = if cfg!(windows) {
        PathBuf::from(r"C:\domios-catalogue-isolation-fixture")
    } else {
        PathBuf::from("/domios-catalogue-isolation-fixture")
    };
    let default_home = fixture_root.join("owner-home");
    let selected_home = fixture_root.join("scratch-home");
    let cwd = fixture_root.join("cwd");
    let expand_home = |path: &str| {
        if let Some(rest) = path.strip_prefix("~/") {
            Some(default_home.join(rest))
        } else if path == "~" {
            Some(default_home.clone())
        } else {
            Some(PathBuf::from(path))
        }
    };

    for (manifest_path, manifest) in fallback_manifests {
        let js = load_one(&manifest_path).unwrap();
        let native = RequiredLiveNativeStub {
            id: manifest.id.clone(),
            display_name: manifest.display_name.clone(),
            model_catalogue: manifest.model_catalogue.clone(),
        };
        assert_eq!(
            native.model_catalogue_capability(),
            js.model_catalogue_capability()
        );
        let vm = Arc::new(
            PluginVm::from_source_with(
                &manifest.id,
                "module.exports.default = {};".into(),
                Some(std::fs::read_to_string(&manifest_path).unwrap()),
            )
            .unwrap(),
        );
        let chat = JsChatBackend::from_manifest(vm.clone(), &manifest);
        assert_eq!(
            chat.model_catalogue_capability(),
            js.model_catalogue_capability()
        );

        let capability = js.model_catalogue_capability();
        let credential = selected_home.join("auth.json");
        for entry in capability
            .config_file_environments
            .iter()
            .filter(|entry| entry.fallback_file.is_some())
        {
            let fallback_raw = entry.fallback_file.as_deref().unwrap();
            let default_cache = expand_home(fallback_raw).unwrap();
            let selected_cache = entry
                .subdir
                .split(['/', '\\'])
                .filter(|part| !part.is_empty())
                .fold(selected_home.clone(), |path, part| path.join(part));

            let isolated = capability.fingerprint_files_with(
                vec![credential.clone()],
                |var| (var == entry.variable).then(|| selected_home.as_os_str().to_os_string()),
                expand_home,
                || Some(cwd.clone()),
            );
            assert!(isolated.contains(&credential));
            assert!(isolated.contains(&selected_cache));
            assert!(
                !isolated.contains(&default_cache),
                "explicit {} must exclude default cache {}",
                entry.variable,
                default_cache.display()
            );

            for value in [None, Some(selected_home.to_string_lossy().into_owned())] {
                let inherited_default_cache = PluginManifest::expand_home(fallback_raw).unwrap();
                let context = crate::provider_account::InvocationContext::new(
                    manifest.id.clone(),
                    "catalogue-fixture".into(),
                    [(entry.variable.clone(), value.clone())].into(),
                    Vec::new(),
                    Vec::new(),
                )
                .unwrap();
                crate::provider_account::with_context(Some(context), || {
                    let chat = JsChatBackend::from_manifest(vm.clone(), &manifest);
                    for files in [
                        native
                            .model_catalogue_capability()
                            .fingerprint_files(Vec::new()),
                        js.model_credential_files(),
                        chat.model_catalogue_input_files(),
                    ] {
                        assert!(!files.contains(&default_cache));
                        assert!(!files.contains(&inherited_default_cache));
                        assert_eq!(files.contains(&selected_cache), value.is_some());
                    }
                });
            }

            for unset in [None, Some(OsString::new())] {
                let fallback_files = capability.fingerprint_files_with(
                    vec![credential.clone()],
                    |_| unset.clone(),
                    expand_home,
                    || Some(cwd.clone()),
                );
                assert!(fallback_files.contains(&credential));
                assert!(
                    fallback_files.contains(&default_cache),
                    "absent/empty {} must retain default cache {}",
                    entry.variable,
                    default_cache.display()
                );
            }
        }
    }
}
