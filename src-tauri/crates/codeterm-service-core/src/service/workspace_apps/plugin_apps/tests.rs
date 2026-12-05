use super::*;

#[test]
fn channel_update_requires_official_provenance_and_newer_revision_or_semver() {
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
    assert!(!channel_is_newer(&desc, 1, Some(&core)));
    desc.official_channel = true;
    assert!(channel_is_newer(&desc, 1, Some(&core)));
    desc.plugin_version = "1.0.0+build.2".into();
    assert!(!channel_is_newer(&desc, 1, Some(&core)));
    desc.revision = 2;
    assert!(channel_is_newer(&desc, 1, Some(&core)));
    desc.plugin_version = "invalid".into();
    assert!(!channel_is_newer(&desc, 1, Some(&core)));
}
