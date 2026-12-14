use super::*;

#[test]
fn node_admission_requires_minimum_release() {
    assert_eq!(evaluate(None).unwrap().unwrap().found_version, None);
    assert_eq!(
        evaluate(Some("22.13.9"))
            .unwrap()
            .unwrap()
            .found_version
            .as_deref(),
        Some("22.13.9")
    );
    assert!(evaluate(Some("22.14.0-alpha.1")).unwrap().is_some());
    assert!(evaluate(Some("22.14.0")).unwrap().is_none());
    assert!(evaluate(Some("23.0.0")).unwrap().is_none());
    assert!(evaluate(Some("invalid")).is_err());
}

#[test]
fn the_persons_own_recent_node_wins_over_a_private_copy() {
    let (own, private) = (PathBuf::from("own"), PathBuf::from("private"));
    let pick = |own: Option<&PathBuf>, recent: bool, private: Option<&PathBuf>| {
        preferred(own.cloned(), |_| recent, || private.cloned())
    };
    assert_eq!(pick(Some(&own), true, Some(&private)), Some(own.clone()));
    assert_eq!(
        pick(Some(&own), false, Some(&private)),
        Some(private.clone())
    );
    assert_eq!(pick(None, false, Some(&private)), Some(private));
    // An old one is still reported, so the card can name its version.
    assert_eq!(pick(Some(&own), false, None), Some(own));
    assert_eq!(pick(None, false, None), None);
}

#[test]
fn requirement_contract_keeps_missing_version_null() {
    assert_eq!(
        serde_json::to_value(requirement(None)).unwrap(),
        serde_json::json!({
            "runtime": "node", "min_version": "22.14.0", "found_version": null, "install_supported": crate::service::workspace_apps::node_install::available()
        })
    );
}

#[test]
fn only_core_node_backends_require_node_admission() {
    use super::super::types::WorkspaceAppSource;
    let core = WorkspaceAppSource::Core {
        slug: "studio".into(),
        entry: "index.html".into(),
    };
    let external = WorkspaceAppSource::Backend;
    let updated = WorkspaceAppSource::Dir {
        path: "channel-or-override".into(),
        entry: "index.html".into(),
    };
    assert!(is_node_core_backend(&core, false, "node"));
    assert!(is_node_core_backend(&core, false, "node.exe"));
    assert!(is_node_core_backend(&updated, true, "node"));
    assert!(is_node_core_backend(&updated, true, "node.exe"));
    assert!(!is_node_core_backend(&updated, false, "node"));
    assert!(!is_node_core_backend(&external, false, "node"));
    assert!(!is_node_core_backend(&core, false, "python"));
}

#[test]
fn runtime_state_exposes_requirement_to_the_card() {
    let state = runtime_info(requirement(Some("22.13.1".into())));
    let json = serde_json::to_value(state).unwrap();
    assert_eq!(json["status"], "needs_runtime");
    assert_eq!(json["requirement"]["found_version"], "22.13.1");
    assert_eq!(json["requirement"]["min_version"], "22.14.0");
}
