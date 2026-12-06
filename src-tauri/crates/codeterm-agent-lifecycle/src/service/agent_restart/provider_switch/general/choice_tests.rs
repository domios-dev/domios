//! General Agent provider-choice acceptance and refusal through the in-place provider switch;
//! moved from the core provider-choice tests with the switch it exercises.

use crate::agent::provider::{
    AgentLaunchParams, AgentProvider, ProviderDescriptor, ProviderTransport, ReadinessStrategy,
    TaskDelivery,
};
use crate::agent::test_provider::MockProvider;
use crate::prelude::*;
use crate::service::general_agent::provider_choice::test_support::profile_runtime_with_test_profiles;

struct PlainChatProvider(MockProvider);

impl AgentProvider for PlainChatProvider {
    fn id(&self) -> &str {
        self.0.id()
    }
    fn display_name(&self) -> &str {
        self.0.display_name()
    }
    fn describe(&self) -> ProviderDescriptor {
        let mut descriptor = self.0.describe();
        descriptor.transport = ProviderTransport::ChatBackend;
        descriptor.agent_runtime = None;
        descriptor
    }
    fn build_launch_command(&self, params: &AgentLaunchParams) -> String {
        self.0.build_launch_command(params)
    }
    fn readiness_strategy(&self) -> ReadinessStrategy {
        self.0.readiness_strategy()
    }
    fn task_delivery(&self) -> TaskDelivery {
        self.0.task_delivery()
    }
    fn detect_from_title(&self, title: &str) -> bool {
        self.0.detect_from_title(title)
    }
    fn detect_from_output(&self, text: &str) -> bool {
        self.0.detect_from_output(text)
    }
    fn session_file_path(&self, cwd: &str, session_id: &str) -> Option<std::path::PathBuf> {
        self.0.session_file_path(cwd, session_id)
    }
    fn detect_session_id(
        &self,
        cwd: &str,
        exclude: &[String],
        max_age: Option<std::time::Duration>,
    ) -> Option<String> {
        self.0.detect_session_id(cwd, exclude, max_age)
    }
    fn build_resume_command(&self, session_id: &str, skip_permissions: bool) -> Option<String> {
        self.0.build_resume_command(session_id, skip_permissions)
    }
}

#[test]
fn rejected_general_choices_leave_configuration_and_source_session_untouched() {
    let (mut mux, tab_id) = crate::multiplexer::state::MultiplexerState::new();
    let tab = mux.get_tab_mut(&tab_id).unwrap();
    crate::service::general_agent::identity::apply_general_agent_kind(tab);
    tab.agent_type = Some("source".into());
    tab.agent_session_id = Some("source-session".into());
    tab.agent_booting = true;
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(MockProvider::new("source")));
    fixture.service.agent_registry.register_provider(Box::new(
        MockProvider::new("opaque-adapter")
            .with_agent_runtime(profile_runtime_with_test_profiles()),
    ));
    fixture
        .service
        .agent_registry
        .register_provider(Box::new(PlainChatProvider(MockProvider::new(
            "plain-chat",
        ))));
    let config = fixture.service.ext::<crate::config::ConfigState>();
    let service = std::sync::Arc::new(fixture.service.clone());
    let before = serde_json::to_value(fixture.service.configuration()).unwrap();

    assert!(crate::service::general_agent::complete_first_run_core(
        &service,
        config,
        "opaque-adapter"
    )
    .unwrap_err()
    .starts_with("launch_profile_required:"));

    assert!(crate::service::general_agent::complete_first_run_core(
        &service,
        config,
        "plain-chat"
    )
    .unwrap_err()
    .starts_with("general_agent_provider_ineligible:"));

    for (provider, profile, expected_prefix) in [
        ("opaque-adapter", None, "launch_profile_required:"),
        ("opaque-adapter", Some("unknown"), "unknown_launch_profile:"),
        (
            "opaque-adapter",
            Some("uninstalled"),
            "launch_profile_not_installed:",
        ),
        ("plain-chat", None, "general_agent_provider_ineligible:"),
        (
            "plain-chat",
            Some("installed"),
            "general_agent_provider_ineligible:",
        ),
    ] {
        let error = fixture
            .service
            .switch_provider_in_place(
                &tab_id,
                provider,
                None,
                None,
                profile.map(str::to_owned),
                false,
            )
            .err()
            .expect("ineligible or invalid profile target must refuse");
        assert!(
            error.starts_with(expected_prefix),
            "{provider}/{profile:?}: unexpected error {error}"
        );
    }

    // A launch-profile provider with a valid installed profile passes General Agent eligibility
    // and routing, reaching the downstream idle/launch check rather than failing eligibility.
    let admitted_error = fixture
        .service
        .switch_provider_in_place(
            &tab_id,
            "opaque-adapter",
            None,
            None,
            Some("installed".into()),
            false,
        )
        .err()
        .expect("booting source tab stops at the launch-busy check after passing eligibility");
    assert!(
        admitted_error.starts_with("provider_switch_launch_busy:"),
        "installed profile must pass general eligibility and routing: {admitted_error}"
    );

    assert_eq!(
        serde_json::to_value(fixture.service.configuration()).unwrap(),
        before
    );
    let mux = fixture.service.mux.read();
    let tab = mux.get_tab(&tab_id).unwrap();
    assert_eq!(tab.agent_type.as_deref(), Some("source"));
    assert_eq!(tab.agent_session_id.as_deref(), Some("source-session"));
}
