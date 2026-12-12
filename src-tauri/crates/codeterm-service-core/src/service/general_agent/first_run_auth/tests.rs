use super::*;
use crate::{multiplexer::state::MultiplexerState, service::test_fixture::ServiceFixture};

fn fixture() -> (ServiceFixture, String, String, PathBuf) {
    let mut mux = MultiplexerState::empty();
    super::super::ensure_first_run_tab(&mut mux);
    let picker = mux.all_tabs().next().unwrap().id.clone();
    let fixture = ServiceFixture::new(mux);
    let provider = codeterm_plugin::agent_claude::ClaudeProvider::new();
    let id = provider.id().to_owned();
    let home_variable = provider.account_capability().unwrap().home_environment;
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(provider));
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
    let (fixture, _, provider, store) = fixture();
    let svc = &fixture.service;
    let config = svc.ext::<crate::config::ConfigState>();
    let before_config = serde_json::to_value(&*config.lock()).unwrap();
    let before_mux = serde_json::to_value(svc.mux.read().snapshot()).unwrap();
    let events = fixture.ui.0.lock().len();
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
        before_mux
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
                    "provider" => svc.agent_registry.register_provider(Box::new(
                        codeterm_plugin::agent_claude::ClaudeProvider::new(),
                    )),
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

struct PtyStatusProvider(codeterm_plugin::agent_claude::ClaudeProvider);

impl AgentProvider for PtyStatusProvider {
    fn id(&self) -> &str {
        self.0.id()
    }
    fn display_name(&self) -> &str {
        self.0.display_name()
    }
    fn build_launch_command(&self, params: &crate::agent::provider::AgentLaunchParams) -> String {
        self.0.build_launch_command(params)
    }
    fn build_resume_command(&self, session: &str, bypass: bool) -> Option<String> {
        self.0.build_resume_command(session, bypass)
    }
    fn session_file_path(&self, cwd: &str, session: &str) -> Option<PathBuf> {
        self.0.session_file_path(cwd, session)
    }
    fn readiness_strategy(&self) -> crate::agent::provider::ReadinessStrategy {
        self.0.readiness_strategy()
    }
    fn task_delivery(&self) -> crate::agent::provider::TaskDelivery {
        self.0.task_delivery()
    }
    fn detect_from_title(&self, title: &str) -> bool {
        self.0.detect_from_title(title)
    }
    fn detect_from_output(&self, output: &str) -> bool {
        self.0.detect_from_output(output)
    }
    fn auth_status_probe(&self) -> Option<AuthStatusProbe> {
        self.0.auth_status_probe()
    }
}

#[test]
fn pty_status_declaration_does_not_authorize_an_ambient_shell_account_probe() {
    let (fixture, _, provider, _) = fixture();
    let svc = &fixture.service;
    svc.agent_registry
        .register_provider(Box::new(PtyStatusProvider(
            codeterm_plugin::agent_claude::ClaudeProvider::new(),
        )));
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
