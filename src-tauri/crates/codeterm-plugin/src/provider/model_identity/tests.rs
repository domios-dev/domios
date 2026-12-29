use super::*;

fn family() -> ModelIdentityFamily {
    ModelIdentityFamily {
        alias: "family".into(),
        id_prefix: "vendor-family-".into(),
        display_name: "Family".into(),
        undated_accepts_dated: Some(true),
    }
}

#[test]
fn saved_ids_stay_exact_and_old_labels_never_cross_families() {
    let rule = family();
    let models = vec![ModelInfo {
        id: "vendor-family-5-6".into(),
        display_name: "Family 5.6".into(),
        ..Default::default()
    }];
    for saved in ["vendor-family-5", "vendor-family-5-5-20261101", "vendor-family-5[1m]"] {
        assert_eq!(rule.saved_model(saved, &models).as_deref(), Some(saved));
    }
    for (saved, resolved) in [
        ("Family 5.6", "vendor-family-5-6"),
        ("Family 5.5", "family"),
        ("Family 5.5[1m]", "family[1m]"),
        ("Family 5.5 (1M context)", "family[1m]"),
    ] {
        assert_eq!(rule.saved_model(saved, &models).as_deref(), Some(resolved));
    }
    for malformed in ["other-family-5", "vendor-family-5--6", "vendor-family-not-a-version", "Family 5.5 extra"] {
        assert_eq!(rule.saved_model(malformed, &models), None);
    }
}

#[test]
fn undated_requests_accept_their_dated_release_in_one_direction_only() {
    let rule = family();
    for (requested, actual, expected) in [
        ("vendor-family-5-6", "vendor-family-5-6-20261221", true),
        ("vendor-family-5-6-20261221", "vendor-family-5-6", false),
        ("vendor-family-5-6-20261221", "vendor-family-5-6-20261222", false),
        ("vendor-family-5-6", "vendor-family-5-5-20261221", false),
        ("vendor-family-5-6[1m]", "vendor-family-5-6-20261221[1m]", true),
        ("vendor-family-5-6[1m]", "vendor-family-5-6-20261221", false),
        ("vendor-family-5-6-20261221[1m]", "vendor-family-5-6[1m]", false),
    ] {
        assert_eq!(rule.observed_matches(requested, actual), expected, "{requested} / {actual}");
    }
    let mut undeclared = rule;
    undeclared.undated_accepts_dated = None;
    assert!(!undeclared.observed_matches("vendor-family-5-6", "vendor-family-5-6-20261221"));
}
