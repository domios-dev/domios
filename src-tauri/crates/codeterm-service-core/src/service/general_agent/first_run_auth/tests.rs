use super::*;
use crate::{multiplexer::state::MultiplexerState, service::test_fixture::ServiceFixture};

fn register_native_provider(svc: &ServiceContext) -> Arc<dyn AgentProvider> {
    let mut manager = codeterm_plugin::PluginManager::new();
    manager.set_registrar(svc.agent_registry.clone());
    manager
        .activate_builtin_native_plugins()
        .expect("activate built-in providers");
    svc.agent_registry
        .all_provider_arcs()
        .into_iter()
        .find(|provider| {
            provider.auth_status_probe().is_some()
                && provider.cli_binary().is_some()
                && provider.account_capability().is_some()
                && provider
                    .agent_runtime()
                    .and_then(|cap| cap.sdk_runtime)
                    .is_some_and(|sdk| sdk.required_cli_binary.as_deref() == provider.cli_binary())
        })
        .expect("native runtime provider with account status capability")
}

struct FixtureStoreEnv(PathBuf);

impl agent_runtime::session_store::StoreEnvPort for FixtureStoreEnv {
    fn env_var(&self, _name: &str) -> Option<String> {
        None
    }
    fn home_dir(&self) -> Option<PathBuf> {
        Some(self.0.clone())
    }
    fn instance_data_dir(&self) -> PathBuf {
        self.0.join("instance")
    }
}

fn fixture() -> (ServiceFixture, String, String, PathBuf) {
    let mut mux = MultiplexerState::empty();
    super::super::ensure_first_run_tab(&mut mux);
    let picker = mux.all_tabs().next().unwrap().id.clone();
    let fixture = ServiceFixture::new(mux);
    let provider = register_native_provider(&fixture.service);
    let id = provider.id().to_owned();
    let home_variable = provider.account_capability().unwrap().home_environment;
    assert!(provider.model_provider_config().is_none());
    assert!(fixture
        .service
        .set_ext(agent_runtime::session_store::TestStoreEnv(Arc::new(
            FixtureStoreEnv(fixture.temp.path().to_owned())
        )))
        .is_ok());
    let store = fixture.temp.path().join("account-store");
    codeterm_util::private_file::create_dir_owner_only(&store).unwrap();
    let config = fixture.service.ext::<crate::config::ConfigState>();
    {
        let mut cfg = config.lock();
        cfg.general_agent.enabled = true;
        cfg.general_agent.first_run_complete = false;
        let settings = cfg.agents.entry(id.clone()).or_default();
        settings
            .extra
            .insert("structured_signals".into(), toml::Value::Boolean(true));
        settings
            .store_overrides
            .insert(home_variable, store.to_string_lossy().into_owned());
    }
    (fixture, picker, id, store)
}

fn authenticated(store: &Path) -> serde_json::Value {
    serde_json::json!({"loggedIn":true,"configDirectory":store})
}

#[test]
fn exact_runtime_store_probe_returns_only_boolean_without_publishing_state() {
    let (fixture, picker, provider, store) = fixture();
    let svc = &fixture.service;
    let config = svc.ext::<crate::config::ConfigState>();
    let before_config = serde_json::to_value(&*config.lock()).unwrap();
    let mut expected_mux = svc.mux.read().snapshot();
    // Taking the comparison snapshot advances its generation even without a write.
    expected_mux.generation = expected_mux.generation.wrapping_add(1);
    let events = fixture.ui.0.lock().len();
    {
        let mux = svc.mux.read();
        let tab = mux.get_tab(&picker).unwrap();
        assert_eq!(tab.tab_type, crate::multiplexer::types::TabType::Choice);
        assert!(tab.skip_snapshot);
        assert!(tab.agent_runtime_config.is_none());
        assert!(tab.agent_type.is_none());
    }
    let result = read_with(
        svc,
        config,
        &provider,
        fixture.temp.path(),
        |_, _, scope| {
            assert_eq!(scope.store, std::fs::canonicalize(&store).unwrap());
            Some(authenticated(&store))
        },
    );
    assert_eq!(
        serde_json::to_value(result).unwrap(),
        serde_json::json!({"signedIn":true})
    );
    assert_eq!(
        serde_json::to_value(&*config.lock()).unwrap(),
        before_config
    );
    assert_eq!(
        serde_json::to_value(svc.mux.read().snapshot()).unwrap(),
        serde_json::to_value(expected_mux).unwrap()
    );
    assert_eq!(fixture.ui.0.lock().len(), events);
    assert!(svc.try_ext::<provider_accounts::State>().is_none());
}

#[test]
fn stale_picker_generation_configuration_and_provider_cannot_publish_positive() {
    for change in [
        "picker",
        "nonce",
        "session",
        "generation",
        "config",
        "provider",
        "profile",
        "account",
        "namespace",
        "store-identity",
    ] {
        let (fixture, picker, provider, store) = fixture();
        let svc = &fixture.service;
        let config = svc.ext::<crate::config::ConfigState>();
        let result = read_with(
            svc,
            config,
            &provider,
            fixture.temp.path(),
            |_, _, scope| {
                match change {
                    "picker" => svc.mux.write().get_tab_mut(&picker).unwrap().description = None,
                    "nonce" => {
                        svc.mux
                            .write()
                            .get_tab_mut(&picker)
                            .unwrap()
                            .session_binding_nonce = Some("changed".into())
                    }
                    "session" => {
                        svc.mux
                            .write()
                            .get_tab_mut(&picker)
                            .unwrap()
                            .agent_session_id = Some("changed".into())
                    }
                    "generation" => {
                        provider_accounts::advance_scope_generation(
                            svc,
                            scope.installation.as_deref(),
                            &provider,
                            IMPLICIT_ACCOUNT,
                            None,
                        );
                    }
                    "config" => config.lock().general_agent.first_run_complete = true,
                    "provider" => {
                        let before = svc.agent_registry.provider_arc(&provider).unwrap();
                        let replacement = register_native_provider(svc);
                        assert!(!Arc::ptr_eq(&before, &replacement));
                    }
                    "profile" => {
                        svc.mux
                            .write()
                            .get_tab_mut(&picker)
                            .unwrap()
                            .agent_runtime_config =
                            Some(serde_json::json!({"launchProfile":"changed"}))
                    }
                    "account" => {
                        svc.mux
                            .write()
                            .get_tab_mut(&picker)
                            .unwrap()
                            .restorable_launch
                            .account_id = Some("changed".into())
                    }
                    "namespace" => {
                        svc.mux
                            .write()
                            .get_tab_mut(&picker)
                            .unwrap()
                            .restorable_launch
                            .account_namespace = Some("changed".into());
                    }
                    "store-identity" => {
                        let replacement = fixture.temp.path().join("replacement-store");
                        codeterm_util::private_file::create_dir_owner_only(&replacement).unwrap();
                        std::fs::rename(&store, fixture.temp.path().join("retired-store")).unwrap();
                        std::fs::rename(replacement, &store).unwrap();
                    }
                    _ => unreachable!(),
                }
                Some(authenticated(&store))
            },
        );
        assert!(!result.signed_in, "{change}");
    }
}

struct ProviderOverride {
    provider: Arc<dyn AgentProvider>,
    runtime: bool,
    model_config: Option<Arc<dyn codeterm_plugin::model_providers::ModelProviderConfig>>,
}

impl AgentProvider for ProviderOverride {
    fn id(&self) -> &str {
        self.provider.id()
    }
    fn display_name(&self) -> &str {
        self.provider.display_name()
    }
    fn build_launch_command(&self, params: &crate::agent::provider::AgentLaunchParams) -> String {
        self.provider.build_launch_command(params)
    }
    fn build_resume_command(&self, session: &str, bypass: bool) -> Option<String> {
        self.provider.build_resume_command(session, bypass)
    }
    fn session_file_path(&self, cwd: &str, session: &str) -> Option<PathBuf> {
        self.provider.session_file_path(cwd, session)
    }
    fn readiness_strategy(&self) -> crate::agent::provider::ReadinessStrategy {
        self.provider.readiness_strategy()
    }
    fn task_delivery(&self) -> crate::agent::provider::TaskDelivery {
        self.provider.task_delivery()
    }
    fn detect_from_title(&self, title: &str) -> bool {
        self.provider.detect_from_title(title)
    }
    fn detect_from_output(&self, output: &str) -> bool {
        self.provider.detect_from_output(output)
    }
    fn detect_session_id(
        &self,
        cwd: &str,
        exclude: &[String],
        max_age: Option<std::time::Duration>,
    ) -> Option<String> {
        self.provider.detect_session_id(cwd, exclude, max_age)
    }
    fn auth_status_probe(&self) -> Option<AuthStatusProbe> {
        self.provider.auth_status_probe()
    }
    fn cli_binary(&self) -> Option<&str> {
        self.provider.cli_binary()
    }
    fn agent_runtime(&self) -> Option<codeterm_plugin::agent_runtime::AgentRuntimeCapability> {
        self.runtime
            .then(|| self.provider.agent_runtime())
            .flatten()
    }
    fn account_capability(
        &self,
    ) -> Option<codeterm_plugin::provider_account::storage::AccountCapability> {
        self.provider.account_capability()
    }
    fn model_provider_config(
        &self,
    ) -> Option<Arc<dyn codeterm_plugin::model_providers::ModelProviderConfig>> {
        self.model_config.clone()
    }
}

#[test]
fn pty_status_declaration_does_not_authorize_an_ambient_shell_account_probe() {
    let (fixture, _, provider, _) = fixture();
    let svc = &fixture.service;
    svc.agent_registry
        .register_provider(Box::new(ProviderOverride {
            provider: svc.agent_registry.provider_arc(&provider).unwrap(),
            runtime: false,
            model_config: None,
        }));
    assert!(
        !read_with(
            svc,
            svc.ext::<crate::config::ConfigState>(),
            &provider,
            fixture.temp.path(),
            |_, _, _| panic!("PTY auth scope is unproven")
        )
        .signed_in
    );
}

#[test]
fn missing_policy_store_and_ambiguous_picker_skip_the_probe() {
    for change in ["policy", "store", "picker", "ambiguous", "bound", "main"] {
        let (fixture, picker, provider, _) = fixture();
        let svc = &fixture.service;
        let config = svc.ext::<crate::config::ConfigState>();
        match change {
            "policy" => {
                config
                    .lock()
                    .agents
                    .get_mut(&provider)
                    .unwrap()
                    .extra
                    .clear();
            }
            "store" => {
                config
                    .lock()
                    .agents
                    .get_mut(&provider)
                    .unwrap()
                    .store_overrides
                    .clear();
            }
            "picker" => svc.mux.write().get_tab_mut(&picker).unwrap().description = None,
            "ambiguous" => {
                let mut mux = svc.mux.write();
                let workspace = mux.list_workspaces()[0].id.clone();
                let duplicate = mux.create_tab(&workspace).unwrap();
                mux.get_tab_mut(&duplicate).unwrap().description =
                    Some(super::super::FIRST_RUN_TAB_MARKER.into());
            }
            "bound" => {
                svc.mux.write().get_tab_mut(&picker).unwrap().agent_type = Some(provider.clone())
            }
            "main" => {
                super::super::ensure_general_workspace(&mut svc.mux.write(), true);
            }
            _ => unreachable!(),
        }
        let result = read_with(svc, config, &provider, fixture.temp.path(), |_, _, _| {
            panic!("{change} probed")
        });
        assert!(!result.signed_in, "{change}");
    }
}

#[test]
fn failed_signed_out_unverified_and_foreign_store_reads_fail_closed() {
    let (fixture, _, provider, _) = fixture();
    let svc = &fixture.service;
    let config = svc.ext::<crate::config::ConfigState>();
    for record in [
        None,
        Some(serde_json::json!({"loggedIn":false})),
        Some(serde_json::json!({"loggedIn":"true"})),
        Some(authenticated(fixture.temp.path())),
        Some(authenticated(Path::new("."))),
    ] {
        assert!(
            !read_with(svc, config, &provider, fixture.temp.path(), |_, _, _| {
                record
            })
            .signed_in
        );
    }
}

#[test]
fn exact_invocation_does_not_require_optional_provider_directory_echo() {
    let (fixture, _, provider, _) = fixture();
    let svc = &fixture.service;
    assert!(
        read_with(
            svc,
            svc.ext::<crate::config::ConfigState>(),
            &provider,
            fixture.temp.path(),
            |_, _, _| Some(serde_json::json!({"loggedIn":true}))
        )
        .signed_in
    );
}

#[test]
fn main_selection_and_accounts_match_both_launch_callers_without_preserving_sibling_accounts() {
    use super::super::session_contract::{
        main_launch_selection, FreshLaunchSelection, LaunchOwnership,
    };
    let (fixture, picker, provider, _) = fixture();
    let mut mux = fixture.service.mux.write();
    let tab = mux.get_tab_mut(&picker).unwrap();
    tab.agent_type = Some(provider.clone());
    tab.agent_runtime_config = Some(serde_json::json!({"launchProfile":"opaque-profile"}));
    tab.restorable_launch.account_id = Some("sibling-account".into());
    tab.restorable_launch.account_namespace = Some("sibling-namespace".into());
    let main = main_launch_selection(&provider, Some(tab), FreshLaunchSelection::default());
    assert_eq!(main.launch_profile.as_deref(), Some("opaque-profile"));
    assert_eq!(
        LaunchOwnership::Main.runtime_accounts(Some(tab)),
        (None, None)
    );
    assert_eq!(
        LaunchOwnership::FreshSession.runtime_accounts(Some(tab)),
        (
            Some("sibling-account".into()),
            Some("sibling-namespace".into())
        )
    );
    assert_eq!(
        main_launch_selection(&provider, None, FreshLaunchSelection::default()),
        FreshLaunchSelection::default()
    );
}

#[test]
fn default_store_matches_actual_launch_resolver_and_requires_directory_echo() {
    let (fixture, _, provider, _) = fixture();
    let svc = &fixture.service;
    let config = svc.ext::<crate::config::ConfigState>();
    config
        .lock()
        .agents
        .get_mut(&provider)
        .unwrap()
        .store_overrides
        .clear();
    let adapter = svc.agent_registry.provider_arc(&provider).unwrap();
    let runtime = adapter.agent_runtime().unwrap();
    let account = adapter.account_capability().unwrap();
    let declared = runtime.effective_store_environment(None);
    let capture = || {
        agent_runtime::session_store::capture_binding_with_policy(
            &provider,
            None,
            &declared,
            store_env(svc).as_ref(),
            &BTreeMap::new(),
            None,
            false,
        )
        .unwrap()
    };
    let before_creation = capture();
    let root = before_creation
        .entries
        .iter()
        .find(|entry| entry.variable == account.home_environment)
        .unwrap();
    let store = PathBuf::from(root.resolved_path.as_ref().unwrap());
    assert!(store.starts_with(fixture.temp.path()));
    assert!(!store.exists());
    std::fs::create_dir_all(store.parent().unwrap()).unwrap();
    codeterm_util::private_file::create_dir_owner_only(&store).unwrap();
    let launch_binding = capture();
    let before_config = serde_json::to_value(&*config.lock()).unwrap();
    assert!(
        read_with(
            svc,
            config,
            &provider,
            fixture.temp.path(),
            |_, _, scope| {
                assert_eq!(scope.store_binding, launch_binding);
                assert_eq!(
                    scope.environment.get(&account.home_environment),
                    Some(&None)
                );
                assert!(scope.requires_directory_echo);
                Some(authenticated(&store))
            }
        )
        .signed_in
    );
    for record in [
        serde_json::json!({"loggedIn":true}),
        authenticated(fixture.temp.path()),
    ] {
        assert!(
            !read_with(svc, config, &provider, fixture.temp.path(), |_, _, _| Some(
                record
            ))
            .signed_in
        );
    }
    assert_eq!(
        serde_json::to_value(&*config.lock()).unwrap(),
        before_config
    );
    assert!(config.lock().agents[&provider].store_overrides.is_empty());
}

#[test]
fn fresh_policy_and_missing_working_directory_never_probe_or_create_state() {
    let (fixture, _, provider, _) = fixture();
    let svc = &fixture.service;
    let config = svc.ext::<crate::config::ConfigState>();
    let missing_cwd = fixture.temp.path().join("missing-general");
    assert!(
        !read_with(svc, config, &provider, &missing_cwd, |_, _, _| panic!(
            "missing cwd probed"
        ))
        .signed_in
    );
    assert!(!missing_cwd.exists());
    config.lock().agents.remove(&provider);
    let before = serde_json::to_value(&*config.lock()).unwrap();
    assert!(
        !read_with(
            svc,
            config,
            &provider,
            fixture.temp.path(),
            |_, _, _| panic!("default disabled policy probed")
        )
        .signed_in
    );
    assert_eq!(serde_json::to_value(&*config.lock()).unwrap(), before);
}

#[test]
fn model_provider_configuration_fails_closed_without_reading_credentials() {
    let (fixture, _, provider, _) = fixture();
    let svc = &fixture.service;
    let calls = crate::service::test_fixture::model_provider::install(&fixture);
    let config_adapter = svc
        .agent_registry
        .all_provider_arcs()
        .into_iter()
        .find_map(|adapter| adapter.model_provider_config())
        .unwrap();
    svc.agent_registry
        .register_provider(Box::new(ProviderOverride {
            provider: svc.agent_registry.provider_arc(&provider).unwrap(),
            runtime: true,
            model_config: Some(config_adapter),
        }));
    let before = calls.snapshot();
    assert!(
        !read_with(
            svc,
            svc.ext::<crate::config::ConfigState>(),
            &provider,
            fixture.temp.path(),
            |_, _, _| panic!("model configuration probed")
        )
        .signed_in
    );
    assert_eq!(calls.snapshot(), before);
}
