use super::*;
use crate::js_runtime::scan_roots;

/// Any bundled plugin that loads as a provider; the fallback must not depend on which one.
fn bundled_provider_id() -> &'static str {
    ids()
        .into_iter()
        .find(|id| {
            let plugins = tempfile::tempdir().unwrap();
            extract_to(id, plugins.path()).unwrap();
            !scan_roots(&[plugins.path().to_path_buf()]).0.is_empty()
        })
        .expect("the bundle ships a provider plugin")
}

fn manifest_with(installed: &std::path::Path, edit: impl FnOnce(&mut serde_json::Value)) {
    let path = installed.join("plugin.json");
    let mut manifest: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    edit(&mut manifest);
    std::fs::write(path, manifest.to_string()).unwrap();
}

fn loaded_version(root: &std::path::Path) -> Option<String> {
    let (providers, _) = scan_roots(&[system_fallback::bundled_root(root), root.join("plugins")]);
    assert!(providers.len() <= 1);
    providers
        .first()
        .map(|provider| provider.manifest().version.clone())
}

#[test]
fn a_rolled_back_host_runs_the_bundle_and_returns_to_the_newer_copy_once_it_loads() {
    let root = tempfile::tempdir().unwrap();
    let plugins = root.path().join("plugins");
    let id = bundled_provider_id();
    let installed = plugins.join(id);
    extract_to(id, &plugins).unwrap();
    let bundled = embedded_version(id).unwrap();

    manifest_with(&installed, |manifest| {
        manifest["version"] = "9999.0.0".into();
        manifest["minCodeterm"] = "2.0.0".into();
    });
    std::fs::write(installed.join("grants.yaml"), "spawn_agents: false\n").unwrap();

    let fallbacks = select_running_copies(&plugins, Some("1.0.0"));
    assert_eq!(fallbacks.len(), 1);
    assert_eq!(fallbacks[0].1.running_version, bundled);
    assert_eq!(loaded_version(root.path()), Some(bundled.clone()));
    let stand_in = system_fallback::bundled_dir(&installed).unwrap();
    assert_eq!(
        crate::js_runtime::grants::load_grants(&stand_in)
            .permissions
            .get("spawn_agents"),
        Some(&false),
        "a revoked permission stays revoked in the stand-in"
    );

    assert!(select_running_copies(&plugins, Some("2.0.0")).is_empty());
    assert_eq!(loaded_version(root.path()).as_deref(), Some("9999.0.0"));
    assert!(!stand_in.exists());

    manifest_with(&installed, |manifest| {
        manifest["futureSchemaField"] = true.into();
    });
    let fallbacks = select_running_copies(&plugins, Some("2.0.0"));
    assert!(fallbacks[0].1.reason.contains("futureSchemaField"));
    assert_eq!(loaded_version(root.path()), Some(bundled));
    assert_eq!(installed_version(&installed).as_deref(), Some("9999.0.0"));
}
