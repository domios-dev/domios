use super::*;

fn family() -> ModelIdentityFamily {
    ModelIdentityFamily {
        alias: "family".into(),
        id_prefix: "vendor-family-".into(),
        display_name: "Family".into(),
        legacy_display_names: Some(vec!["Vendor Family".into()]),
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
    for saved in [
        "vendor-family-5",
        "vendor-family-5-5-20261101",
        "vendor-family-5[1m]",
    ] {
        assert_eq!(
            rule.request_model_id(saved, &models).as_deref(),
            Some(saved)
        );
    }
    for (saved, resolved) in [
        ("Family 5.6", "vendor-family-5-6"),
        ("Family 5.5", "family"),
        ("Family 5.5[1m]", "family[1m]"),
        ("Family 5.5 (1M context)", "family[1m]"),
    ] {
        assert_eq!(
            rule.request_model_id(saved, &models).as_deref(),
            Some(resolved)
        );
    }
    for malformed in [
        "other-family-5",
        "vendor-family-5--6",
        "vendor-family-not-a-version",
        "Family 5.5 extra",
    ] {
        assert_eq!(rule.request_model_id(malformed, &models), None);
    }
}

#[test]
fn availability_is_applied_after_resolving_every_spelling() {
    let rule = family();
    let models = vec![ModelInfo {
        id: "vendor-family-5-6".into(),
        display_name: "Family 5.6".into(),
        available: Some(false),
        description: Some("The provider CLI needs an update".into()),
        ..Default::default()
    }];
    let reason = unavailable_model_reason(&models[0]).unwrap();
    for spelling in ["vendor-family-5-6", "Family 5.6", "Vendor Family 5.6"] {
        let result = rule.resolve_model_request(spelling, &models).unwrap();
        assert_eq!(result.id, "vendor-family-5-6");
        assert_eq!(result.unavailable_reason.as_deref(), Some(reason.as_str()));
    }
    let absent = rule
        .resolve_model_request("vendor-family-5-5", &models)
        .unwrap();
    assert_eq!(absent.id, "vendor-family-5-5");
    assert_eq!(absent.unavailable_reason, None);
}

#[test]
fn only_declared_legacy_labels_resolve_within_their_family() {
    let rule = family();
    let models = ["vendor-family-5", "vendor-family-5-5"]
        .into_iter()
        .map(|id| ModelInfo {
            id: id.into(),
            ..Default::default()
        })
        .collect::<Vec<_>>();
    assert_eq!(
        rule.resolve_model_request("Vendor Family 5", &models)
            .unwrap()
            .id,
        "vendor-family-5"
    );
    assert_eq!(
        rule.resolve_model_request("Vendor Family 5.5", &models)
            .unwrap()
            .id,
        "vendor-family-5-5"
    );
    assert_eq!(
        rule.resolve_model_request("Vendor Family 4.5", &models)
            .unwrap()
            .id,
        "family"
    );
    assert_eq!(
        rule.resolve_model_request("Other Vendor Family 5.5", &models),
        None
    );
    let mut undeclared = rule;
    undeclared.legacy_display_names = None;
    assert_eq!(
        undeclared.resolve_model_request("Vendor Family 5.5", &models),
        None
    );
}

#[test]
fn undated_requests_accept_their_dated_release_in_one_direction_only() {
    let rule = family();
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
        (
            "vendor-family-5-6-20261221[1m]",
            "vendor-family-5-6[1m]",
            false,
        ),
    ] {
        assert_eq!(
            rule.observed_matches(requested, actual),
            expected,
            "{requested} / {actual}"
        );
    }
    let mut undeclared = rule;
    undeclared.undated_accepts_dated = None;
    assert!(!undeclared.observed_matches("vendor-family-5-6", "vendor-family-5-6-20261221"));
}
