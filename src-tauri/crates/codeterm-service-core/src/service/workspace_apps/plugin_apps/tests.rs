use super::*;

#[test]
fn channel_update_requires_official_provenance_and_newer_app_version() {
    let mut desc = PluginBundledAppDescriptor {
        plugin_id: "studio".into(),
        plugin_display_name: "Studio".into(),
        plugin_version: "1.1.0".into(),
        slug: "studio".into(),
        title: "Studio".into(),
        description: "Studio".into(),
        icon: "film".into(),
        dir: PathBuf::from("app"),
        entry: "index.html".into(),
        open_handles: vec![],
        opens: vec![],
        backend: None,
        when: vec![],
        cli: None,
        skill: None,
        embeds: vec![],
        audience: None,
        revision: 1,
        content_revision: 10,
        official_channel: false,
    };
    let core = semver::Version::parse("1.0.0").unwrap();
    assert!(!channel_is_newer(&desc, Some(&core)));
    desc.official_channel = true;
    assert!(channel_is_newer(&desc, Some(&core)));
    desc.plugin_version = "1.0.0+build.2".into();
    desc.revision = 999;
    assert!(!channel_is_newer(&desc, Some(&core)));
    assert!(!channel_is_newer(&desc, None));
    desc.plugin_version = "1.1.0".into();
    let upgraded_core = semver::Version::parse("1.2.0").unwrap();
    assert!(!channel_is_newer(&desc, Some(&upgraded_core)));
    desc.plugin_version = "1.3.0".into();
    desc.revision = 1;
    assert!(channel_is_newer(&desc, Some(&upgraded_core)));
    desc.plugin_version = "invalid".into();
    assert!(!channel_is_newer(&desc, Some(&core)));
}
