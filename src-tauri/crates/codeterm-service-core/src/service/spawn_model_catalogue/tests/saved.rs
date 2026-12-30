use super::*;
use crate::service::spawn::tests::ModelProvider;

fn registry(provider_id: &'static str) -> AgentRegistry {
    crate::service::spawn::tests::registry_with(
        ModelProvider::new(
            provider_id,
            &["other-family", "family", "vendor-family-5-6"],
        )
        .with_model_catalogue(crate::agent::provider::ModelCatalogueCapability {
            identity_families: Some(vec![crate::agent::provider::ModelIdentityFamily {
                alias: "family".into(),
                id_prefix: "vendor-family-".into(),
                display_name: "Family".into(),
                legacy_display_names: Some(vec!["Vendor Family".into()]),
                undated_accepts_dated: Some(true),
            }]),
            ..crate::agent::provider::ModelCatalogueCapability::authoritative()
        }),
    )
}

#[test]
fn saved_missing_ids_and_display_names_keep_their_declared_family() {
    let provider = "saved-identity-fixture";
    let registry = registry(provider);
    let mut config = crate::config::schema::AppConfig::default();
    for (saved, resolved) in [
        ("vendor-family-5", "vendor-family-5"),
        (
            "vendor-family-5-5-20261101[1m]",
            "vendor-family-5-5-20261101[1m]",
        ),
        ("Family 5.6", "vendor-family-5-6"),
        ("Family 5.5", "family"),
    ] {
        assert!(validate_agent_model(&registry, provider, Some(saved)).is_ok());
        let selected =
            resolve_agent_model_selection(&registry, None, Some(saved), "other").unwrap();
        assert_eq!(selected.provider_id, provider);
        for resumed in [None, Some("saved-session")] {
            let result = crate::service::spawn::resolve_fresh_agent_model_with_notice(
                &config,
                &registry,
                provider,
                Some(saved.into()),
                resumed,
            );
            assert_eq!(result.model.as_deref(), Some(resolved));
            assert!(result.fallback_notice.is_none());
            config
                .agents
                .entry(provider.into())
                .or_default()
                .default_model = Some(saved.into());
            let configured = crate::service::spawn::resolve_launch_model_with_notice(
                true, &config, &registry, provider, None, resumed,
            );
            assert_eq!(configured.model.as_deref(), Some(resolved));
        }
    }
    for malformed in [
        "vendor-family-no-version",
        "vendor-family-5--6",
        "Other 5.5",
    ] {
        assert!(validate_agent_model(&registry, provider, Some(malformed)).is_err());
    }
    crate::agent::model_catalog::unregister(provider);
}

#[test]
fn unavailable_resolved_ids_refuse_names_ids_and_restored_launches_with_one_reason() {
    let provider = "unavailable-identity-fixture";
    let registry = registry(provider);
    crate::agent::model_catalog::put_live(
        provider,
        vec![ModelInfo {
            id: "vendor-family-5-6".into(),
            display_name: "Family 5.6".into(),
            available: Some(false),
            description: Some("Update the provider CLI before using this model".into()),
            ..Default::default()
        }],
        None,
    );
    let mut reasons = Vec::new();
    for spelling in ["vendor-family-5-6", "Family 5.6", "Vendor Family 5.6"] {
        let error = validate_agent_model(&registry, provider, Some(spelling)).unwrap_err();
        reasons.push(error.to_string());
        for resumed in [None, Some("restored-session")] {
            let resolution = crate::service::spawn::resolve_fresh_agent_model_with_notice(
                &crate::config::schema::AppConfig::default(),
                &registry,
                provider,
                Some(spelling.into()),
                resumed,
            );
            assert_eq!(resolution.model.as_deref(), Some("vendor-family-5-6"));
            assert_eq!(resolution.provider_resolved_model, None);
            assert_eq!(
                resolution.warning.as_deref(),
                Some(reasons.last().unwrap().as_str())
            );
            assert!(
                validate_agent_model(&registry, provider, resolution.model.as_deref()).is_err()
            );
        }
    }
    assert!(reasons.windows(2).all(|pair| pair[0] == pair[1]));
    assert!(reasons[0].contains("Update the provider CLI"));
    assert!(validate_agent_model(&registry, provider, Some("vendor-family-5-5")).is_ok());
    crate::agent::model_catalog::unregister(provider);
}

#[test]
fn provider_declared_dated_confirmation_is_directional_and_context_exact() {
    let provider = "dated-identity-fixture";
    let registry = registry(provider);
    for (requested, actual, expected) in [
        ("vendor-family-5-6", "vendor-family-5-6-20261221", true),
        ("vendor-family-5-6-20261221", "vendor-family-5-6", false),
        (
            "vendor-family-5-6-20261221",
            "vendor-family-5-6-20261222",
            false,
        ),
        ("vendor-family-5-6", "vendor-family-5-5-20261221", false),
        (
            "vendor-family-5-6[1m]",
            "vendor-family-5-6-20261221[1m]",
            true,
        ),
        ("vendor-family-5-6[1m]", "vendor-family-5-6-20261221", false),
        ("Family 5.5", "vendor-family-5-6-20261221", true),
    ] {
        assert_eq!(
            crate::service::session_model::session_model_matches(
                &registry, provider, requested, actual,
            ),
            expected,
            "{requested} / {actual}"
        );
    }
    crate::agent::model_catalog::unregister(provider);
}
