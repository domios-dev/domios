use super::*;
use codeterm_decision::physical::RequestScope;
use std::time::{Duration, Instant};

#[test]
fn grant_tab_workspace_grants_read_and_write_when_project_write_enabled() {
    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path().join("workspace");
    let sub = ws.join("nested");
    let outside = tmp.path().join("outside");
    std::fs::create_dir_all(&sub).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    let file = ws.join("readme.md");
    std::fs::write(&file, "hello").unwrap();
    let grants_file = ws.join("grants.yaml");
    std::fs::write(&grants_file, "permissions: {}").unwrap();
    let outside_file = outside.join("secret.txt");
    std::fs::write(&outside_file, "nope").unwrap();

    let sb = PluginSandbox::restricted(Vec::new(), Vec::new())
        .with_project_roots(Vec::new(), Vec::new(), grants_file.clone())
        .with_project_write_grant(true);

    assert!(sb.lifecycle_permission_allowed("project_write"));
    assert!(!sb.can_read(file.to_str().unwrap()));
    assert!(!sb.can_write(file.to_str().unwrap()));
    assert!(!sb.project_write_allowed(ws.to_str().unwrap()));

    sb.grant_tab_workspace(&ws);

    assert!(sb.can_read(file.to_str().unwrap()));
    assert!(sb.can_canonicalize(ws.to_str().unwrap()));
    assert!(sb.project_write_allowed(ws.to_str().unwrap()));
    assert!(sb.project_write_allowed(sub.to_str().unwrap()));
    assert!(sb.can_write(file.to_str().unwrap()));
    assert!(sb.can_write(sub.join("new.rs").to_str().unwrap()));
    assert!(
        !sb.can_write(grants_file.to_str().unwrap()),
        "denied_writes must still block grants.yaml inside a granted workspace"
    );
    assert!(!sb.can_read(outside_file.to_str().unwrap()));
    assert!(!sb.can_write(outside_file.to_str().unwrap()));
    assert!(!sb.project_write_allowed(outside.to_str().unwrap()));

    {
        let _scope = RequestScope::observation_only(Instant::now() + Duration::from_secs(2));
        assert!(!sb.project_write_allowed(ws.to_str().unwrap()));
        assert!(!sb.can_write(file.to_str().unwrap()));
    }
}

#[test]
fn grant_tab_workspace_is_read_only_when_project_write_disabled() {
    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path().join("workspace");
    std::fs::create_dir_all(&ws).unwrap();
    let file = ws.join("readme.md");
    std::fs::write(&file, "hello").unwrap();

    let sb = PluginSandbox::restricted(Vec::new(), Vec::new())
        .with_project_roots(Vec::new(), Vec::new(), tmp.path().join("grants.yaml"))
        .with_project_write_grant(false);

    assert!(!sb.lifecycle_permission_allowed("project_write"));

    sb.grant_tab_workspace(&ws);

    assert!(sb.can_read(file.to_str().unwrap()));
    assert!(sb.can_canonicalize(ws.to_str().unwrap()));
    assert!(
        !sb.project_write_allowed(ws.to_str().unwrap()),
        "project_write_allowed must stay false without persisted project_write grant"
    );
    assert!(
        !sb.can_write(file.to_str().unwrap()),
        "can_write must stay false without persisted project_write grant"
    );
    assert!(!sb.can_write(ws.join("new.rs").to_str().unwrap()));
}

#[cfg(unix)]
#[test]
fn grant_tab_workspace_refuses_symlink_escape() {
    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path().join("workspace");
    let outside = tmp.path().join("outside");
    std::fs::create_dir_all(&ws).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    std::os::unix::fs::symlink(&outside, ws.join("escape")).unwrap();
    let outside_root = outside.canonicalize().unwrap();

    let sb = PluginSandbox::restricted(vec![outside_root.clone()], vec![outside_root])
        .with_project_roots(Vec::new(), Vec::new(), tmp.path().join("grants.yaml"))
        .with_project_write_grant(true);
    sb.grant_tab_workspace(&ws);

    let escaped = ws.join("escape").join("file.txt");
    assert!(!sb.can_read(escaped.to_str().unwrap()));
    assert!(!sb.can_write(escaped.to_str().unwrap()));
}
