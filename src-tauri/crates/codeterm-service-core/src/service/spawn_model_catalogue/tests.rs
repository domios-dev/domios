use super::*;

#[path = "tests/saved.rs"]
mod saved;

fn catalogue() -> Vec<ModelInfo> {
    [
        ("opus", "Opus (CLI alias)"),
        ("claude-opus-5-5", "Opus 5.5"),
        ("claude-opus-5-6", "Opus 5.6"),
        ("claude-opus-5-6-20261221", "Opus 5.6 dated"),
        ("claude-opus-5-6[1m]", "Opus 5.6 (1M)"),
        ("sonnet", "Sonnet (CLI alias)"),
    ]
    .into_iter()
    .map(|(id, name)| ModelInfo {
        id: id.into(),
        display_name: name.into(),
        ..Default::default()
    })
    .collect()
}

#[test]
fn exact_ids_win_over_family_aliases_and_display_collisions() {
    let mut models = catalogue();
    models[0].display_name = "claude-opus-5-6".into();
    for requested in [
        "claude-opus-5-6",
        "claude-opus-5-6-20261221",
        "claude-opus-5-6[1m]",
    ] {
        assert_eq!(catalogue_lookup_model(requested, &models), requested);
        assert_eq!(
            find_catalogue_model(requested, &models).unwrap().id,
            requested
        );
        assert_eq!(
            preserve_context_suffix(requested.into(), requested),
            requested
        );
    }
    models[2].available = Some(false);
    assert!(find_catalogue_model("claude-opus-5-6", &models).is_none());
    assert!(find_catalogue_model("claude-opus-5-7", &models).is_none());
}

#[test]
fn model_comparison_only_resolves_an_explicitly_requested_alias() {
    let models = catalogue();
    for (requested, actual, expected) in [
        ("opus", "claude-opus-5-6", true),
        ("opus", "claude-opus-5-6-20261221", true),
        ("opus[1m]", "claude-opus-5-6[1m]", true),
        ("claude-opus-5-6", "Opus 5.6", true),
        ("claude-opus-5-6", "claude-opus-5-5", false),
        ("claude-opus-5-6", "opus", false),
        (
            "claude-opus-5-6-20261221",
            "claude-opus-5-6-20261222",
            false,
        ),
        ("claude-opus-5-6[1m]", "claude-opus-5-6", false),
        ("opus[1m]", "claude-opus-5-6", false),
        ("opus", "claude-sonnet-5-6", false),
    ] {
        assert_eq!(
            catalogue_model_names_match(requested, actual, &models),
            expected,
            "{requested} / {actual}"
        );
    }
}
