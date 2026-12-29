use super::*;
use crate::service::spawn::tests::ModelProvider;

fn registry(provider_id: &'static str) -> AgentRegistry {
    let registry = AgentRegistry::new();
    registry.register_provider(Box::new(ModelProvider::new(
        provider_id, &["other-family", "family", "vendor-family-5-6"],
    ).with_model_catalogue(crate::agent::provider::ModelCatalogueCapability {
        identity_families: Some(vec![crate::agent::provider::ModelIdentityFamily {
            alias: "family".into(), id_prefix: "vendor-family-".into(), display_name: "Family".into(),
            undated_accepts_dated: Some(true),
        }]),
        ..crate::agent::provider::ModelCatalogueCapability::authoritative()
    })));
    registry
}

#[test]
fn saved_missing_ids_and_display_names_keep_their_declared_family() {
    let provider = "saved-identity-fixture";
    let registry = registry(provider);
    let mut config = crate::config::schema::AppConfig::default();
    for (saved, resolved) in [
        ("vendor-family-5", "vendor-family-5"),
        ("vendor-family-5-5-20261101[1m]", "vendor-family-5-5-20261101[1m]"),
        ("Family 5.6", "vendor-family-5-6"),
        ("Family 5.5", "family"),
    ] {
        assert!(validate_agent_model(&registry, provider, Some(saved)).is_ok());
        let selected = resolve_agent_model_selection(&registry, None, Some(saved), "other").unwrap();
        assert_eq!(selected.provider_id, provider);
        for resumed in [None, Some("saved-session")] {
            let result = crate::service::spawn::resolve_fresh_agent_model_with_notice(
                &config, &registry, provider, Some(saved.into()), resumed,
            );
            assert_eq!(result.model.as_deref(), Some(resolved));
            assert!(result.fallback_notice.is_none());
            config.agents.entry(provider.into()).or_default().default_model = Some(saved.into());
            let configured = crate::service::spawn::resolve_launch_model_with_notice(
                true, &config, &registry, provider, None, resumed,
            );
            assert_eq!(configured.model.as_deref(), Some(resolved));
        }
    }
    for malformed in ["vendor-family-no-version", "vendor-family-5--6", "Other 5.5"] {
        assert!(validate_agent_model(&registry, provider, Some(malformed)).is_err());
    }
    crate::agent::model_catalog::unregister(provider);
}

#[test]
fn provider_declared_dated_confirmation_is_directional_and_context_exact() {
    let provider = "dated-identity-fixture";
    let registry = registry(provider);
    for (requested, actual, expected) in [
        ("vendor-family-5-6", "vendor-family-5-6-20261221", true),
        ("vendor-family-5-6-20261221", "vendor-family-5-6", false),
        ("vendor-family-5-6-20261221", "vendor-family-5-6-20261222", false),
        ("vendor-family-5-6", "vendor-family-5-5-20261221", false),
        ("vendor-family-5-6[1m]", "vendor-family-5-6-20261221[1m]", true),
        ("vendor-family-5-6[1m]", "vendor-family-5-6-20261221", false),
        ("Family 5.5", "vendor-family-5-6-20261221", true),
    ] {
        assert_eq!(crate::service::session_model::session_model_matches(
            &registry, provider, requested, actual,
        ), expected, "{requested} / {actual}");
    }
    crate::agent::model_catalog::unregister(provider);
}
