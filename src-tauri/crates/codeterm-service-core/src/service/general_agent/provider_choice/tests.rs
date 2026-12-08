use super::test_support::profile_runtime_with_test_profiles;
use super::*;
use crate::agent::provider::AgentProvider;
use crate::agent::test_provider::MockProvider;

#[test]
fn general_eligibility_uses_capabilities_instead_of_provider_identity() {
    let registry = crate::agent::registry::AgentRegistry::new();
    // A provider named "acp" without launch_profiles behaves as a plain PTY provider.
    registry.register_provider(Box::new(MockProvider::new("acp")));
    assert!(validate_general_agent_provider(&registry, "acp", None).is_ok());
    assert!(
        validate_general_agent_provider(&registry, "acp", Some("unexpected"))
            .unwrap_err()
            .starts_with("unknown_launch_profile:")
    );

    let mut runtime = profile_runtime_with_test_profiles();
    let adapter = MockProvider::new("opaque-adapter").with_agent_runtime(runtime.clone());
    registry.register_provider(Box::new(adapter));

    assert!(
        validate_general_agent_provider(&registry, "opaque-adapter", Some("installed")).is_ok()
    );
    assert!(
        validate_general_agent_provider(&registry, "opaque-adapter", None)
            .unwrap_err()
            .starts_with("launch_profile_required:")
    );
    assert!(
        validate_general_agent_provider(&registry, "opaque-adapter", Some("unknown"))
            .unwrap_err()
            .starts_with("unknown_launch_profile:")
    );
    assert!(
        validate_general_agent_provider(&registry, "opaque-adapter", Some("uninstalled"))
            .unwrap_err()
            .starts_with("launch_profile_not_installed:")
    );

    let mut empty_profiles = runtime.clone();
    empty_profiles.launch_profiles = Some(Default::default());
    registry.register_provider(Box::new(
        MockProvider::new("opaque-empty-profiles").with_agent_runtime(empty_profiles),
    ));
    assert!(
        validate_general_agent_provider(&registry, "opaque-empty-profiles", None)
            .unwrap_err()
            .starts_with("launch_profile_required:")
    );
    assert!(
        validate_general_agent_provider(&registry, "opaque-empty-profiles", Some("installed"))
            .unwrap_err()
            .starts_with("unknown_launch_profile:")
    );

    runtime.launch_profiles = None;
    let harness = MockProvider::new("opaque-harness").with_agent_runtime(runtime);
    assert!(validate_descriptor(&harness.describe(), None, |_, _| panic!("no profile")).is_ok());
    assert!(
        validate_descriptor(&harness.describe(), Some("installed"), |_, _| {
            panic!("no profile")
        })
        .unwrap_err()
        .starts_with("unknown_launch_profile:")
    );

    let mut plain_chat = MockProvider::new("plain-chat").describe();
    plain_chat.transport = ProviderTransport::ChatBackend;
    assert!(validate_descriptor(&plain_chat, None, |_, _| true)
        .unwrap_err()
        .starts_with("general_agent_provider_ineligible:"));
    assert!(
        validate_descriptor(&plain_chat, Some("installed"), |_, _| true)
            .unwrap_err()
            .starts_with("general_agent_provider_ineligible:")
    );

    assert!(validate_general_agent_provider(&registry, "missing", None)
        .unwrap_err()
        .starts_with("Unknown provider:"));
}
