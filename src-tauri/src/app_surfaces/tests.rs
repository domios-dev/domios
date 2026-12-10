use super::*;

#[test]
fn backend_override_forces_iframes_only_where_native_surfaces_exist() {
    assert!(native_backend_enabled(true, None));
    assert!(!native_backend_enabled(true, Some(" IFRAME ")));
    assert!(native_backend_enabled(true, Some("native")));
    assert!(!native_backend_enabled(false, None));
}

#[test]
#[cfg(debug_assertions)]
fn child_webviews_get_the_narrow_surface_capability_and_never_the_main_one() {
    use std::collections::BTreeMap;
    use tauri::ipc::{Origin, RuntimeAuthority};
    use tauri::utils::acl::{capability::Capability, manifest::Manifest, resolved::Resolved};
    use url::Url;

    let manifests: BTreeMap<String, Manifest> =
        serde_json::from_str(include_str!("../../gen/schemas/acl-manifests.json")).unwrap();
    let origin = "http://127.0.0.1:17891";
    let surface: Capability =
        serde_json::from_str(&surface_capability_json("app-surface-test", Some(origin)).unwrap())
            .unwrap();
    let main: Capability =
        serde_json::from_str(include_str!("../../capabilities/default.json")).unwrap();
    let resolved = Resolved::resolve(
        &manifests,
        BTreeMap::from([
            (surface.identifier.clone(), surface),
            (main.identifier.clone(), main),
        ]),
        tauri::utils::platform::Target::current(),
    )
    .unwrap();
    let authority = RuntimeAuthority::new(manifests, resolved);
    let child = "appsurf-7";
    let attached = Origin::Remote {
        url: Url::parse(origin).unwrap(),
    };
    let foreign = Origin::Remote {
        url: Url::parse("https://evil.example").unwrap(),
    };

    assert!(authority
        .resolve_access("reveal_file", "main", child, &attached)
        .is_some());
    assert!(authority
        .resolve_access("reveal_file", "main", child, &foreign)
        .is_none());
    // Children live inside window "main"; main's capability is scoped to the main webview only.
    assert!(authority
        .resolve_access("reveal_file", "main", "main", &Origin::Local)
        .is_some());
    assert!(authority
        .resolve_access("reveal_file", "main", child, &Origin::Local)
        .is_none());
}
