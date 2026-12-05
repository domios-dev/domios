use super::*;

fn browser(kind: &'static str) -> BrowserCandidate {
    BrowserCandidate {
        kind,
        path: PathBuf::from(format!("/{kind}")),
    }
}

#[test]
fn windows_arm64_uses_the_x86_testing_package() {
    assert_eq!(platform_for("windows", "aarch64"), Some("win32"));
    assert_eq!(platform_for("windows", "x86"), Some("win32"));
    assert_eq!(platform_for("windows", "x86_64"), Some("win64"));
    assert_eq!(platform_for("unknown", "aarch64"), None);
}

#[test]
fn automatic_prefers_system_edge_then_uses_installed_bundle() {
    let edge = browser("edge");
    let bundle = browser("chrome_for_testing");
    assert_eq!(
        choose_active(
            BrowserChoice::Auto,
            &[edge.clone()],
            Some(bundle.clone()),
            None
        ),
        Some(edge)
    );
    assert_eq!(
        choose_active(BrowserChoice::Auto, &[], Some(bundle.clone()), None),
        Some(bundle)
    );
    assert_eq!(choose_active(BrowserChoice::Auto, &[], None, None), None);
}

#[test]
fn explicit_choices_do_not_fall_back_to_another_browser() {
    let edge = browser("edge");
    let bundle = browser("chrome_for_testing");
    assert_eq!(
        choose_active(
            BrowserChoice::Custom,
            &[edge.clone()],
            Some(bundle.clone()),
            None
        ),
        None
    );
    assert_eq!(
        choose_active(BrowserChoice::System, &[], Some(bundle.clone()), None),
        None
    );
    assert_eq!(
        choose_active(BrowserChoice::Bundled, &[edge], Some(bundle.clone()), None),
        Some(bundle)
    );
}

#[test]
fn custom_preference_persists_and_missing_path_does_not_fall_back() {
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("missing-browser");
    let settings = RuntimeSettings::new(dir.path());
    settings
        .set(BrowserChoice::Custom, Some(missing.clone()))
        .unwrap();
    let restored = RuntimeSettings::new(dir.path());
    assert_eq!(restored.view().choice, BrowserChoice::Custom);
    assert_eq!(
        restored.select(),
        Err(LocateError::ConfiguredMissing(missing))
    );
}
