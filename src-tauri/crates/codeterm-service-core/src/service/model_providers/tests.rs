use super::*;
use crate::secrets::{mock::MockStore, SecretStore};
use codeterm_plugin::model_providers::{ConfigUpdate, EndpointKind};
use std::path::PathBuf;

mod endpoint_routing;

#[test]
fn provider_reads_share_config_lock_and_keep_writes_exclusive() {
    struct Probe {
        store: SecretStoreState,
        adapter: Adapter,
    }
    impl ModelProviderClient for Probe {
        fn models(
            &self,
            _: &ModelProviderDefinition,
            _: &SecretString,
        ) -> Result<Vec<String>, ModelProviderError> {
            panic!("Unexpected keyed request");
        }
        fn models_no_auth(
            &self,
            provider: &ModelProviderDefinition,
        ) -> Result<Vec<String>, ModelProviderError> {
            let listed = execute(
                &self.store,
                "fixture",
                &self.adapter,
                ModelProviderRequest::List,
            )?;
            assert_eq!(listed["providers"][0]["id"], provider.id);
            let mut next = provider.clone();
            next.id = "another".into();
            assert_eq!(
                execute(
                    &self.store,
                    "fixture",
                    &self.adapter,
                    ModelProviderRequest::AddNoAuth { provider: next },
                )
                .unwrap_err(),
                ModelProviderError::Busy
            );
            Ok(provider.models.clone())
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let probe = Probe {
        store: store(),
        adapter: adapter(dir.path().join("config.json")),
    };
    let mut provider = definition();
    provider.secret_name = None;
    execute(
        &probe.store,
        "fixture",
        &probe.adapter,
        ModelProviderRequest::AddNoAuth {
            provider: provider.clone(),
        },
    )
    .unwrap();
    let tested = execute_with_client(
        &probe.store,
        "fixture",
        &probe.adapter,
        ModelProviderRequest::Test { name: provider.id },
        &probe,
        None,
    )
    .unwrap();
    assert_eq!(tested["models"], json!(provider.models));
}

struct Adapter {
    path: PathBuf,
    provider_id: String,
    default_model: Option<String>,
    inner: Arc<dyn ModelProviderConfig>,
}

impl ModelProviderConfig for Adapter {
    fn read_presets(
        &self,
        config: &Value,
    ) -> Result<Vec<codeterm_plugin::model_providers::ModelPreset>, String> {
        self.inner.read_presets(config)
    }
    fn apply_presets(
        &self,
        config: &Value,
        presets: &[codeterm_plugin::model_providers::ModelPreset],
    ) -> Result<ConfigUpdate, String> {
        self.inner.apply_presets(config, presets)
    }
    fn preset_launch_args(&self, name: &str) -> Result<Vec<String>, String> {
        self.inner.preset_launch_args(name)
    }
    fn path(&self) -> Result<PathBuf, String> {
        Ok(self.path.clone())
    }
    fn read(&self, config: &Value) -> Result<Vec<ModelProviderDefinition>, String> {
        self.inner.read(config)
    }
    fn apply(
        &self,
        config: &Value,
        providers: &[ModelProviderDefinition],
    ) -> Result<ConfigUpdate, String> {
        self.inner.apply(config, providers)
    }
    fn key_env_name(&self, id: &str) -> Result<String, String> {
        self.inner.key_env_name(id)
    }
}

#[test]
fn model_provider_preset_owned_roundtrip_foreign_entries_and_launch_resolution() {
    use codeterm_plugin::model_providers::{ModelPreset, PresetParams};
    let dir = tempfile::tempdir().unwrap();
    let adapter = adapter(dir.path().join("config.json"));
    let store = store();
    let foreign = json!({"agent":{"foreign":{"model":"foreign/model","prompt":"opaque"}},"provider":{"foreign":{"npm":"foreign"}}});
    std::fs::write(&adapter.path, serde_json::to_vec(&foreign).unwrap()).unwrap();
    let preset = ModelPreset {
        name: "demo".into(),
        model: "endpoint/model".into(),
        prompt: "opaque-prompt".into(),
        params: PresetParams {
            temperature: Some(0.2),
            top_p: Some(0.8),
            steps: Some(12),
        },
    };
    execute(
        &store,
        "fixture",
        &adapter,
        ModelProviderRequest::PresetAdd {
            preset: preset.clone(),
        },
    )
    .unwrap();
    let listed = execute(
        &store,
        "fixture",
        &adapter,
        ModelProviderRequest::PresetList,
    )
    .unwrap();
    assert_eq!(listed["presets"], json!([preset]));
    assert_eq!(
        read_config(&adapter.path).unwrap()["provider"],
        foreign["provider"]
    );
    assert_eq!(
        presets::resolve(&adapter, "demo", None, &[]).unwrap(),
        (
            "endpoint/model".into(),
            vec!["--agent".into(), "demo".into()]
        )
    );
    assert_eq!(
        presets::resolve(&adapter, "demo", Some("other/model"), &[]).unwrap_err(),
        ModelProviderError::Conflict
    );
    assert_eq!(
        presets::resolve(&adapter, "demo", None, &["--agent=foreign".into()]).unwrap_err(),
        ModelProviderError::Conflict
    );
    let bytes = std::fs::read(&adapter.path).unwrap();
    let mut collision = preset.clone();
    collision.name = "foreign".into();
    assert_eq!(
        execute(
            &store,
            "fixture",
            &adapter,
            ModelProviderRequest::PresetAdd { preset: collision }
        )
        .unwrap_err(),
        ModelProviderError::Conflict
    );
    assert_eq!(
        execute(
            &store,
            "fixture",
            &adapter,
            ModelProviderRequest::PresetRemove {
                name: "foreign".into()
            }
        )
        .unwrap_err(),
        ModelProviderError::NotFound
    );
    assert_eq!(std::fs::read(&adapter.path).unwrap(), bytes);
    execute(
        &store,
        "fixture",
        &adapter,
        ModelProviderRequest::PresetRemove {
            name: "demo".into(),
        },
    )
    .unwrap();
    assert_eq!(read_config(&adapter.path).unwrap(), foreign);
}

#[test]
fn model_provider_preset_invalid_params_do_not_write_config() {
    use codeterm_plugin::model_providers::{ModelPreset, PresetParams};
    let dir = tempfile::tempdir().unwrap();
    let adapter = adapter(dir.path().join("config.json"));
    for params in [
        PresetParams {
            temperature: Some(f64::NAN),
            ..Default::default()
        },
        PresetParams {
            top_p: Some(2.0),
            ..Default::default()
        },
        PresetParams {
            steps: Some(0),
            ..Default::default()
        },
    ] {
        let preset = ModelPreset {
            name: "demo".into(),
            model: "endpoint/model".into(),
            prompt: "opaque".into(),
            params,
        };
        assert_eq!(
            execute(
                &store(),
                "fixture",
                &adapter,
                ModelProviderRequest::PresetAdd { preset }
            )
            .unwrap_err(),
            ModelProviderError::InvalidRequest
        );
        assert!(!adapter.path.exists());
    }
}

fn adapter(path: PathBuf) -> Adapter {
    let plugins_root =
        PathBuf::from(crate::test_support::fixture_manifest_dir()).join("../../../plugins");
    let manifest = std::fs::read_dir(plugins_root)
        .unwrap()
        .filter_map(Result::ok)
        .map(|entry| entry.path().join("plugin.json"))
        .find(|path| {
            std::fs::read(path)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .is_some_and(|manifest| {
                    manifest["capabilities"]["modelProviderConfig"].as_bool() == Some(true)
                })
        })
        .expect("a bundled plugin declares model provider configuration");
    let provider = codeterm_plugin::js_runtime::load_one(&manifest).unwrap();
    let descriptor = provider.describe();
    Adapter {
        path,
        provider_id: descriptor.id,
        default_model: descriptor.default_model,
        inner: provider.model_provider_config().unwrap(),
    }
}

fn bundled_cloud_provider() -> Arc<dyn AgentProvider> {
    let plugins_root =
        PathBuf::from(crate::test_support::fixture_manifest_dir()).join("../../../plugins");
    std::fs::read_dir(plugins_root)
        .expect("bundled plugins directory")
        .filter_map(Result::ok)
        .map(|entry| entry.path().join("plugin.json"))
        .filter_map(|path| codeterm_plugin::js_runtime::load_one(&path).ok())
        .find(|provider| {
            provider.agent_runtime().is_some()
                && provider
                    .remote_task_capability()
                    .is_some_and(|capability| capability.mode == "cloud")
        })
        .map(|provider| Arc::new(provider) as Arc<dyn AgentProvider>)
        .expect("a bundled provider declares a cloud runtime capability")
}

fn store() -> SecretStoreState {
    crate::service::blocking::install_test_runtime();
    Arc::new(tokio::sync::RwLock::new(
        Arc::new(MockStore::new()) as Arc<dyn SecretStore>
    ))
}

fn definition() -> ModelProviderDefinition {
    ModelProviderDefinition {
        id: "demo".into(),
        kind: EndpointKind::OpenaiCompatible,
        base_url: "http://localhost:1234/v1".into(),
        models: vec!["model-a".into()],
        key_env: None,
        name: None,
        secret_name: Some("slot".into()),
    }
}

#[test]
fn launch_credentials_ignore_unrelated_missing_endpoint_and_name_relevant_lookup() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = adapter(dir.path().join("config.json"));
    let mut provider = definition();
    provider.key_env = Some("DOMIOS_PROVIDER_DEMO_KEY".into());
    let store = store();

    let unspecified_model_env = launch_env(
        &store,
        &adapter.provider_id,
        &adapter,
        std::slice::from_ref(&provider),
        None,
    )
    .unwrap();
    assert!(unspecified_model_env.is_empty());

    let default_model_env = launch_env(
        &store,
        &adapter.provider_id,
        &adapter,
        std::slice::from_ref(&provider),
        adapter.default_model.as_deref(),
    )
    .unwrap();
    assert!(default_model_env.is_empty());

    let error = launch_env(
        &store,
        &adapter.provider_id,
        &adapter,
        &[provider],
        Some("demo/model-a"),
    )
    .unwrap_err();
    assert!(matches!(
        &error,
        ModelProviderError::LaunchSecretNotFound {
            model,
            endpoint_id,
            secret_name,
        } if model == "demo/model-a" && endpoint_id == "demo" && secret_name == "slot"
    ));
}

#[test]
fn model_provider_saved_secret_copy_is_owned_and_source_survives_removal() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = adapter(dir.path().join("config.json"));
    let store = store();
    crate::async_runtime::block_on(async {
        store
            .read()
            .await
            .save(SaveRequest {
                name: "source".into(),
                value: SecretString::from("opaque-fixture"),
                notes: Some("foreign-owner".into()),
                folder: None,
                organization: None,
                collection: None,
                overwrite: false,
            })
            .await
            .unwrap();
    });
    execute(
        &store,
        "fixture",
        &adapter,
        ModelProviderRequest::AddFromSecret {
            provider: definition(),
            source_secret: "source".into(),
        },
    )
    .unwrap();
    let providers = adapter.read(&read_config(&adapter.path).unwrap()).unwrap();
    assert_eq!(
        providers[0].secret_name.as_deref(),
        Some("domios/model-provider/demo")
    );
    assert!(get_secret(&store, "fixture", &providers[0]).is_ok());
    execute(
        &store,
        "fixture",
        &adapter,
        ModelProviderRequest::Remove {
            name: "demo".into(),
        },
    )
    .unwrap();
    crate::async_runtime::block_on(async {
        assert_eq!(
            store
                .read()
                .await
                .get("source")
                .await
                .unwrap()
                .notes
                .as_deref(),
            Some("foreign-owner")
        );
        assert!(store
            .read()
            .await
            .get("domios/model-provider/demo")
            .await
            .is_err());
    });
}

#[test]
fn model_provider_add_launch_remove_preserves_foreign_config_and_secret_confinement() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = adapter(dir.path().join("config.json"));
    let store = store();
    let foreign =
        json!({"provider":{"foreign":{"npm":"foreign"}},"agent":{"owner":{"prompt":"opaque"}}});
    std::fs::write(&adapter.path, serde_json::to_vec(&foreign).unwrap()).unwrap();
    let key = ["generated", "fixture", "value"].join("-");
    let added = execute(
        &store,
        "arbitrary-plugin",
        &adapter,
        ModelProviderRequest::Add {
            provider: definition(),
            value: SecretString::from(key.clone()),
        },
    )
    .unwrap();
    let bytes = std::fs::read_to_string(&adapter.path).unwrap();
    assert!(!bytes.contains(&key));
    assert!(!added.to_string().contains(&key));
    assert!(bytes.contains("{env:DOMIOS_PROVIDER_DEMO_KEY}"));
    let providers = adapter.read(&read_config(&adapter.path).unwrap()).unwrap();
    let env = launch_env(&store, "arbitrary-plugin", &adapter, &providers, None).unwrap();
    assert_eq!(
        env,
        HashMap::from([("DOMIOS_PROVIDER_DEMO_KEY".into(), key)])
    );
    execute(
        &store,
        "arbitrary-plugin",
        &adapter,
        ModelProviderRequest::Remove {
            name: "demo".into(),
        },
    )
    .unwrap();
    assert_eq!(read_config(&adapter.path).unwrap(), foreign);
    assert!(
        crate::async_runtime::block_on(async { store.read().await.get("slot").await }).is_err()
    );
}

#[test]
fn model_provider_foreign_collision_never_creates_a_secret() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = adapter(dir.path().join("config.json"));
    let store = store();
    let config = json!({"provider":{"demo":{"npm":"foreign"}}});
    std::fs::write(&adapter.path, serde_json::to_vec(&config).unwrap()).unwrap();
    assert_eq!(
        execute(
            &store,
            "plugin",
            &adapter,
            ModelProviderRequest::Add {
                provider: definition(),
                value: SecretString::from("opaque")
            }
        )
        .unwrap_err(),
        ModelProviderError::Conflict
    );
    assert_eq!(read_config(&adapter.path).unwrap(), config);
    assert!(
        crate::async_runtime::block_on(async { store.read().await.get("slot").await }).is_err()
    );
    assert_eq!(
        execute(
            &store,
            "plugin",
            &adapter,
            ModelProviderRequest::Remove {
                name: "demo".into()
            }
        )
        .unwrap_err(),
        ModelProviderError::NotFound
    );
}

#[test]
fn model_provider_secret_ownership_refuses_foreign_secret_cleanup_and_launch() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = adapter(dir.path().join("config.json"));
    let store = store();
    execute(
        &store,
        "owner",
        &adapter,
        ModelProviderRequest::Add {
            provider: definition(),
            value: SecretString::from("opaque"),
        },
    )
    .unwrap();
    let config = read_config(&adapter.path).unwrap();
    let providers = adapter.read(&config).unwrap();
    let launch_error = launch_env(&store, "foreign-owner", &adapter, &providers, None).unwrap_err();
    assert!(launch_error.to_string().contains("launch secret lookup"));
    assert!(launch_error.to_string().contains("demo"));
    assert!(launch_error.to_string().contains("slot"));
    assert_eq!(
        execute(
            &store,
            "foreign-owner",
            &adapter,
            ModelProviderRequest::Remove {
                name: "demo".into()
            }
        )
        .unwrap_err(),
        ModelProviderError::SecretOwnership
    );
    assert_eq!(read_config(&adapter.path).unwrap(), config);
}

#[test]
fn model_provider_names_have_unique_env_encoding() {
    for id in [
        "",
        "MyLLM",
        "my_llm",
        "my--llm",
        "my.llm",
        "../escape",
        "-demo",
    ] {
        assert!(!valid_id(id));
    }
    for id in ["demo", "my-llm", "demo2"] {
        assert!(valid_id(id));
    }
}

#[test]
fn model_provider_config_lock_is_immediate_refusal() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config.json");
    let first = config_lock(&path, false).unwrap();
    let inherited = first.0.try_clone().unwrap();
    assert_eq!(
        config_lock(&path, false).unwrap_err(),
        ModelProviderError::Busy
    );
    drop(first);
    assert!(config_lock(&path, false).is_ok());
    drop(inherited);
}

#[test]
fn model_provider_bad_json_is_never_replaced() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = adapter(dir.path().join("config.json"));
    std::fs::write(&adapter.path, b"invalid").unwrap();
    assert_eq!(
        execute(&store(), "owner", &adapter, ModelProviderRequest::List).unwrap_err(),
        ModelProviderError::Config
    );
    assert_eq!(std::fs::read(&adapter.path).unwrap(), b"invalid");
}

#[test]
fn model_provider_routing_uses_the_declared_capability_and_refuses_ambiguity() {
    use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
    let manifest: PluginManifest = serde_json::from_value(json!({
        "id":"arbitrary-owner", "version":"0.1.0", "displayName":"Fixture",
        "capabilities":{"agentProvider":true,"modelProviderConfig":true}
    }))
    .unwrap();
    let provider: Arc<dyn AgentProvider> = Arc::new(JsProvider::new(
        manifest,
        Arc::new(
            PluginVm::from_source("arbitrary-owner", "module.exports.default = {};".into())
                .unwrap(),
        ),
    ));
    let cloud = bundled_cloud_provider();
    assert!(requires_fresh_pty(&*provider));
    assert!(!requires_fresh_pty(&*cloud));
    assert_eq!(
        select_owner(&[cloud.clone(), provider.clone()])
            .unwrap()
            .id(),
        "arbitrary-owner"
    );
    assert!(matches!(
        select_owner(&[cloud]),
        Err(ModelProviderError::Unsupported)
    ));
    assert!(matches!(
        select_owner(&[provider.clone(), provider]),
        Err(ModelProviderError::Ambiguous)
    ));
}

#[test]
fn model_provider_existing_secret_is_not_overwritten() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = adapter(dir.path().join("config.json"));
    let store = store();
    let saved = crate::async_runtime::block_on(async {
        store
            .read()
            .await
            .save(SaveRequest {
                name: "slot".into(),
                value: SecretString::from("foreign-value"),
                notes: None,
                folder: None,
                organization: None,
                collection: None,
                overwrite: false,
            })
            .await
            .unwrap()
    });
    assert_eq!(
        execute(
            &store,
            "owner",
            &adapter,
            ModelProviderRequest::Add {
                provider: definition(),
                value: SecretString::from("new-value")
            }
        )
        .unwrap_err(),
        ModelProviderError::Conflict
    );
    let secret = crate::async_runtime::block_on(async {
        store.read().await.get(&saved.item_id).await.unwrap()
    });
    assert_eq!(secret.value.expose_secret(), "foreign-value");
    assert!(!adapter.path.exists());
}

#[test]
fn model_provider_config_failure_cleans_the_new_secret() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    struct FailSecondApply {
        adapter: Adapter,
        calls: AtomicUsize,
    }
    impl ModelProviderConfig for FailSecondApply {
        fn path(&self) -> Result<PathBuf, String> {
            self.adapter.path()
        }
        fn read(&self, config: &Value) -> Result<Vec<ModelProviderDefinition>, String> {
            self.adapter.read(config)
        }
        fn key_env_name(&self, id: &str) -> Result<String, String> {
            self.adapter.key_env_name(id)
        }
        fn apply(
            &self,
            config: &Value,
            providers: &[ModelProviderDefinition],
        ) -> Result<ConfigUpdate, String> {
            if self.calls.fetch_add(1, Ordering::SeqCst) == 1 {
                return Err("injected failure".into());
            }
            self.adapter.apply(config, providers)
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let store = store();
    let adapter = FailSecondApply {
        adapter: adapter(dir.path().join("config.json")),
        calls: AtomicUsize::new(0),
    };
    assert_eq!(
        execute(
            &store,
            "owner",
            &adapter,
            ModelProviderRequest::Add {
                provider: definition(),
                value: SecretString::from("opaque")
            }
        )
        .unwrap_err(),
        ModelProviderError::Config
    );
    assert!(
        crate::async_runtime::block_on(async { store.read().await.get("slot").await }).is_err()
    );
    assert!(!adapter.adapter.path.exists());
}

#[test]
fn model_provider_scoped_owner_requires_the_declared_capability() {
    use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
    let manifest: PluginManifest = serde_json::from_value(json!({
        "id":"scoped-owner", "version":"0.1.0", "displayName":"Fixture",
        "capabilities":{"agentProvider":true,"modelProviderConfig":true}
    }))
    .unwrap();
    let provider: Arc<dyn AgentProvider> = Arc::new(JsProvider::new(
        manifest,
        Arc::new(
            PluginVm::from_source("scoped-owner", "module.exports.default = {};".into()).unwrap(),
        ),
    ));
    let cloud = bundled_cloud_provider();
    let providers = [cloud.clone(), provider.clone(), provider];
    assert!(matches!(
        select_owner_for(&providers, None),
        Err(ModelProviderError::Ambiguous)
    ));
    assert_eq!(
        select_owner_for(&providers, Some("scoped-owner"))
            .unwrap()
            .id(),
        "scoped-owner"
    );
    assert!(matches!(
        select_owner_for(&providers, Some(cloud.id())),
        Err(ModelProviderError::Unsupported)
    ));
}

#[test]
fn model_provider_update_rewrites_endpoint_and_rotates_owned_key_outside_config() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = adapter(dir.path().join("config.json"));
    let store = store();
    let first = ["first", "fixture", "value"].join("-");
    execute(
        &store,
        "owner",
        &adapter,
        ModelProviderRequest::Add {
            provider: definition(),
            value: SecretString::from(first),
        },
    )
    .unwrap();
    let rotated = ["rotated", "fixture", "value"].join("-");
    let mut patch = definition();
    patch.base_url = "http://localhost:4321/v1".into();
    patch.models = vec!["model-b".into(), "model-c".into()];
    patch.secret_name = None;
    let updated = execute(
        &store,
        "owner",
        &adapter,
        ModelProviderRequest::Update {
            provider: patch,
            value: Some(SecretString::from(rotated.clone())),
        },
    )
    .unwrap();
    assert!(!updated.to_string().contains(&rotated));
    let bytes = std::fs::read_to_string(&adapter.path).unwrap();
    assert!(!bytes.contains(&rotated));
    let providers = adapter.read(&read_config(&adapter.path).unwrap()).unwrap();
    assert_eq!(providers.len(), 1);
    assert_eq!(providers[0].base_url, "http://localhost:4321/v1");
    assert_eq!(providers[0].models, vec!["model-b", "model-c"]);
    assert_eq!(providers[0].secret_name.as_deref(), Some("slot"));
    let env = launch_env(&store, "owner", &adapter, &providers, None).unwrap();
    assert_eq!(
        env,
        HashMap::from([("DOMIOS_PROVIDER_DEMO_KEY".into(), rotated)])
    );
}

#[test]
fn model_provider_update_refuses_unknown_endpoint_and_foreign_owner() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = adapter(dir.path().join("config.json"));
    let store = store();
    let update = || ModelProviderRequest::Update {
        provider: definition(),
        value: Some(SecretString::from("opaque-fixture")),
    };
    assert!(matches!(
        execute(&store, "owner", &adapter, update()),
        Err(ModelProviderError::NotFound)
    ));
    execute(
        &store,
        "owner",
        &adapter,
        ModelProviderRequest::Add {
            provider: definition(),
            value: SecretString::from("original-fixture"),
        },
    )
    .unwrap();
    let before = std::fs::read(&adapter.path).unwrap();
    assert!(matches!(
        execute(&store, "intruder", &adapter, update()),
        Err(ModelProviderError::SecretOwnership)
    ));
    assert_eq!(std::fs::read(&adapter.path).unwrap(), before);
}

#[test]
fn model_provider_discover_allows_no_key_and_refuses_conflicting_sources() {
    struct Client;
    impl ModelProviderClient for Client {
        fn models(
            &self,
            _: &ModelProviderDefinition,
            _: &SecretString,
        ) -> Result<Vec<String>, ModelProviderError> {
            panic!("Unexpected keyed discovery");
        }
        fn models_no_auth(
            &self,
            provider: &ModelProviderDefinition,
        ) -> Result<Vec<String>, ModelProviderError> {
            assert!(provider.secret_name.is_none());
            assert!(provider.key_env.is_none());
            Ok(vec!["opaque-model".into()])
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let adapter = adapter(dir.path().join("config.json"));
    let store = store();
    let discover = |value: Option<&str>, source_secret: Option<&str>| {
        execute_with_client(
            &store,
            "owner",
            &adapter,
            ModelProviderRequest::Discover {
                kind: EndpointKind::OpenaiCompatible,
                base_url: "https://model.example.test/v1".into(),
                value: value.map(SecretString::from),
                source_secret: source_secret.map(str::to_owned),
            },
            &Client,
            None,
        )
    };
    assert_eq!(
        discover(None, None).unwrap(),
        json!({"models": ["opaque-model"]})
    );
    assert!(matches!(
        discover(Some("opaque"), Some("source")),
        Err(ModelProviderError::InvalidRequest)
    ));
    assert!(matches!(
        discover(Some(""), None),
        Err(ModelProviderError::InvalidRequest)
    ));
    assert!(matches!(
        discover(None, Some("missing")),
        Err(ModelProviderError::NotFound)
    ));
    assert!(!adapter.path.exists());
}

#[test]
fn model_provider_wire_accepts_update_and_discover_without_a_key() {
    let update: ModelProviderRequest = serde_json::from_value(json!({
        "action":"update",
        "provider":{"id":"demo","kind":"anthropic","baseUrl":"https://example.test","models":[]}
    }))
    .unwrap();
    assert!(matches!(
        update,
        ModelProviderRequest::Update { value: None, .. }
    ));
    let discover: ModelProviderRequest = serde_json::from_value(json!({
        "action":"discover","kind":"openai-compatible","base_url":"https://example.test",
        "source_secret":"saved"
    }))
    .unwrap();
    assert!(matches!(
        discover,
        ModelProviderRequest::Discover {
            value: None,
            source_secret: Some(_),
            ..
        }
    ));
}

#[test]
fn no_auth_endpoints_persist_without_vault_or_launch_environment() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = adapter(dir.path().join("config.json"));
    let store = store();
    let mut provider = definition();
    provider.id = "blackstar-llama".into();
    provider.base_url = "http://127.0.0.1:18084/v1".into();
    provider.models = vec!["qwen4-35b-a3b".into()];
    provider.secret_name = None;
    execute(
        &store,
        "fixture",
        &adapter,
        ModelProviderRequest::AddNoAuth {
            provider: provider.clone(),
        },
    )
    .unwrap();
    let config = read_config(&adapter.path).unwrap();
    let entry = &config["provider"]["blackstar-llama"];
    assert!(entry["options"].get("apiKey").is_none());
    assert!(entry.get("x-domios-secret").is_none());
    let providers = adapter.read(&config).unwrap();
    assert_eq!(providers[0].models, ["qwen4-35b-a3b"]);
    assert!(launch_env(
        &store,
        "fixture",
        &adapter,
        &providers,
        Some("blackstar-llama/qwen4-35b-a3b")
    )
    .unwrap()
    .is_empty());
    provider.id = "remote".into();
    provider.base_url = "https://example.com/v1".into();
    execute(
        &store,
        "fixture",
        &adapter,
        ModelProviderRequest::AddNoAuth { provider },
    )
    .unwrap();
    let remote = read_config(&adapter.path).unwrap();
    assert!(remote["provider"]["remote"]["options"]
        .get("apiKey")
        .is_none());
    assert!(remote["provider"]["remote"]
        .get("x-domios-secret")
        .is_none());
}

#[test]
fn no_auth_discovery_rechecks_binding_and_grant_before_persistence() {
    use crate::service::test_fixture::ServiceFixture;
    struct Probe {
        svc: ServiceContext,
        tab: String,
        change: u8,
    }
    impl ModelProviderClient for Probe {
        fn models(
            &self,
            _: &ModelProviderDefinition,
            _: &SecretString,
        ) -> Result<Vec<String>, ModelProviderError> {
            panic!("keyed discovery");
        }
        fn models_no_auth(
            &self,
            _: &ModelProviderDefinition,
        ) -> Result<Vec<String>, ModelProviderError> {
            match self.change {
                1 => {
                    self.svc.rotate_session_binding_nonce(&self.tab);
                }
                2 => {
                    self.svc
                        .mux
                        .write()
                        .get_tab_mut(&self.tab)
                        .unwrap()
                        .restorable_launch
                        .permission_bypass_requested = false;
                }
                _ => {}
            }
            Ok(vec!["qwen4-35b-a3b".into()])
        }
    }
    for change in [0, 1, 2] {
        let (mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
        let fixture = ServiceFixture::new(mux);
        let calls = crate::service::test_fixture::model_provider::install(&fixture);
        let caller = super::super::tab_credentials::TabCaller {
            tab_id: tab_id.clone(),
            binding_nonce: "probe-nonce".into(),
        };
        {
            let mut mux = fixture.service.mux.write();
            let tab = mux.get_tab_mut(&tab_id).unwrap();
            tab.agent_type = Some("authority-fixture".into());
            tab.agent_session_id = Some("probe-session".into());
            tab.session_binding_nonce = Some(caller.binding_nonce.clone());
            tab.reported_session_binding_nonce = Some(caller.binding_nonce.clone());
            tab.restorable_launch.permission_bypass_requested = true;
        }
        let adapter = adapter(fixture.temp.path().join("probe.json"));
        let mut provider = definition();
        provider.secret_name = None;
        provider.models.clear();
        let client = Probe {
            svc: fixture.service.clone(),
            tab: tab_id,
            change,
        };
        let result = execute_with_client(
            &fixture.service.secrets,
            "fixture",
            &adapter,
            ModelProviderRequest::AddNoAuth { provider },
            &client,
            Some((&fixture.service, &caller, "probe-session")),
        );
        assert_eq!(calls.snapshot()[0..2], [0, 0]);
        if change == 0 {
            assert!(result.is_ok());
            assert!(adapter.path.exists());
        } else {
            assert_eq!(result.unwrap_err(), ModelProviderError::AuthorityChanged);
            assert!(!adapter.path.exists());
        }
    }
}
