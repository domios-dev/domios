use super::*;

fn bundled(copy: SystemCopy) -> Option<String> {
    match copy {
        SystemCopy::Bundled { reason } => Some(reason),
        SystemCopy::Installed => None,
    }
}

#[test]
fn only_a_newer_copy_the_host_cannot_load_gives_way_to_the_bundle() {
    let host = Some("1.24.4");
    let min = |value: &str| Ok(Some(value.to_string()));
    let refused = || Err("opaque parse failure".to_string());

    assert_eq!(
        bundled(select_system_copy("1.14.0", Some("1.15.0"), host, refused)).as_deref(),
        Some("opaque parse failure")
    );
    let too_new = bundled(select_system_copy("1.14.0", Some("1.15.0"), host, || {
        min("1.24.5")
    }))
    .expect("a minimum above the host is refused");
    assert!(too_new.contains("1.24.5") && too_new.contains("1.24.4"));

    for (case, installed, host, load) in [
        ("loadable newer", Some("1.15.0"), host, min("1.24.4")),
        ("no declared minimum", Some("1.15.0"), host, Ok(None)),
        ("unknown host version", Some("1.15.0"), None, min("1.24.5")),
        ("same version", Some("1.14.0"), host, refused()),
        ("older version", Some("1.13.0"), host, refused()),
        ("no version", None, host, refused()),
    ] {
        assert_eq!(
            select_system_copy("1.14.0", installed, host, || load),
            SystemCopy::Installed,
            "{case}"
        );
    }
}

#[test]
fn a_recorded_fallback_holds_until_the_installed_manifest_changes() {
    let root = tempfile::tempdir().unwrap();
    let installed = root.path().join("plugins").join("claude");
    let stand_in = bundled_dir(&installed).unwrap();
    for (dir, version) in [(&installed, "1.15.0"), (&stand_in, "1.14.0")] {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(
            dir.join("plugin.json"),
            format!(r#"{{"id":"claude","version":"{version}"}}"#),
        )
        .unwrap();
    }
    assert!(is_set_aside(&stand_in) && !is_set_aside(&installed));

    let fallback = PluginFallback {
        installed_version: Some("1.15.0".into()),
        running_version: "1.14.0".into(),
        reason: "opaque".into(),
    };
    record(&installed, &fallback).unwrap();
    assert_eq!(active(&installed), Some(fallback));
    assert!(is_set_aside(&installed) && !is_set_aside(&stand_in));
    assert_eq!(running_dir(&installed), stand_in);
    assert_eq!(running_version(&installed).as_deref(), Some("1.14.0"));
    assert_eq!(state_dir(&stand_in), installed);

    std::fs::write(
        installed.join("plugin.json"),
        r#"{"id":"claude","version":"1.15.1"}"#,
    )
    .unwrap();
    assert_eq!(active(&installed), None);
    assert!(is_set_aside(&stand_in) && !is_set_aside(&installed));
    assert_eq!(running_version(&installed).as_deref(), Some("1.15.1"));

    clear(&installed).unwrap();
    assert!(!stand_in.exists() && installed.exists());
}
