use super::*;
use crate::service::agent_runtime::launch_profile_install::{
    self as installer, AgentRuntimeCommand,
};
use serde_json::json;

fn profile() -> RuntimeLaunchProfile {
    serde_json::from_value(json!({"binary":"agent", "args":[], "ownerConfigured":true,
        "install":{"distribution":"binary", "package":"fixture@1.2.3", "url":"https://example.test/a.zip", "sha256":"a".repeat(64), "executable":"agent"}})).unwrap()
}

fn installed(root: &Path, operation: &str, profile: &RuntimeLaunchProfile) -> InstallReceipt {
    let stage = root.join("fixture").join(format!("install-{operation}"));
    let tree = stage.join("tree");
    std::fs::create_dir_all(&tree).unwrap();
    let binary = tree.join("agent");
    std::fs::write(&binary, b"binary").unwrap();
    let binary = binary.canonicalize().unwrap();
    installer::make_receipt(
        root,
        "fixture",
        profile,
        "fixture@1.2.3".into(),
        "1.2.3".into(),
        Some("hash".into()),
        AgentRuntimeCommand {
            binary: binary.to_string_lossy().into_owned(),
            args: vec![],
        },
        Some(operation),
    )
    .unwrap()
}

#[test]
fn interrupted_publication_restores_previous_receipt_and_removes_only_its_stage() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let profile = profile();
    std::fs::write(root.join("fixture.json"), b"prior").unwrap();
    let operation = begin(root, "fixture", &profile).unwrap();
    let _installed = installed(root, &operation, &profile);
    assert!(installer::read_receipt_readonly(root, "fixture", &profile).is_err());
    let journal = read(root, "fixture").unwrap();
    recover_locked(root, "fixture", &journal, &owner_profiles::Profiles::new()).unwrap();
    assert_eq!(std::fs::read(root.join("fixture.json")).unwrap(), b"prior");
    assert!(!root
        .join("fixture")
        .join(format!("install-{operation}"))
        .exists());
    assert!(!pending(root, "fixture").unwrap());
}

#[test]
fn changed_declaration_or_receipt_stays_uncertain_and_preserved() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let profile = profile();
    let operation = begin(root, "fixture", &profile).unwrap();
    let installed = installed(root, &operation, &profile);
    let journal = read(root, "fixture").unwrap();
    let mut newer = profile.clone();
    newer.args.push("--changed".into());
    let mut profiles = owner_profiles::Profiles::new();
    profiles.insert("fixture".into(), newer);
    assert!(recover_locked(root, "fixture", &journal, &profiles).is_err());
    assert!(pending(root, "fixture").unwrap());
    assert_eq!(
        snapshot_receipt(root, "fixture").unwrap().unwrap(),
        serde_json::to_vec(&installed).unwrap()
    );
    std::fs::write(root.join("fixture.json"), b"newer receipt").unwrap();
    assert!(recover_locked(root, "fixture", &journal, &owner_profiles::Profiles::new()).is_err());
    assert_eq!(
        std::fs::read(root.join("fixture.json")).unwrap(),
        b"newer receipt"
    );
    assert!(root
        .join("fixture")
        .join(format!("install-{operation}"))
        .exists());
}

#[test]
fn completed_exact_publication_settles_without_deleting_tree() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let profile = profile();
    let operation = begin(root, "fixture", &profile).unwrap();
    let _ = installed(root, &operation, &profile);
    let journal = read(root, "fixture").unwrap();
    let mut profiles = owner_profiles::Profiles::new();
    profiles.insert("fixture".into(), profile);
    std::fs::write(
        root.join("owner-profiles.json"),
        serde_json::to_vec(&profiles).unwrap(),
    )
    .unwrap();
    assert!(recover_locked(root, "fixture", &journal, &profiles).unwrap());
    assert!(!pending(root, "fixture").unwrap());
    assert!(root
        .join("fixture")
        .join(format!("install-{operation}"))
        .join("tree/agent")
        .exists());
}

#[test]
fn active_stage_and_superseded_publication_remain_safe() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let profile = profile();
    let operation = begin(root, "fixture", &profile).unwrap();
    let profile_dir = root.join("fixture");
    std::fs::create_dir(&profile_dir).unwrap();
    let stage = super::super::distribution::Stage::new(&profile_dir, &operation).unwrap();
    let journal = read(root, "fixture").unwrap();
    assert!(recover_locked(root, "fixture", &journal, &owner_profiles::Profiles::new()).is_err());
    assert!(pending(root, "fixture").unwrap());
    drop(stage);
    recover_locked(root, "fixture", &journal, &owner_profiles::Profiles::new()).unwrap();
    assert!(installer::make_receipt(
        root,
        "fixture",
        &profile,
        "fixture@1.2.3".into(),
        "1.2.3".into(),
        Some("hash".into()),
        AgentRuntimeCommand {
            binary: "agent".into(),
            args: vec![]
        },
        Some(&operation)
    )
    .is_err());
    assert!(!root.join("fixture.json").exists());
}

#[test]
fn malformed_journal_preserves_unknown_state() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let profile = profile();
    std::fs::write(path(root, "fixture").unwrap(), b"incomplete").unwrap();
    assert!(pending(root, "fixture").unwrap());
    assert!(read(root, "fixture").is_err());
    assert!(installer::read_receipt_readonly(root, "fixture", &profile).is_err());
    assert!(root.join(".fixture.install-pending.json").exists());
}

#[test]
fn missing_interrupted_tree_still_restores_the_prior_receipt() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let profile = profile();
    std::fs::write(root.join("fixture.json"), b"prior").unwrap();
    let operation = begin(root, "fixture", &profile).unwrap();
    let _ = installed(root, &operation, &profile);
    std::fs::remove_dir_all(root.join("fixture").join(format!("install-{operation}"))).unwrap();
    let journal = read(root, "fixture").unwrap();
    recover_locked(root, "fixture", &journal, &owner_profiles::Profiles::new()).unwrap();
    assert_eq!(std::fs::read(root.join("fixture.json")).unwrap(), b"prior");
    assert!(!pending(root, "fixture").unwrap());
}

#[test]
fn superseded_journal_is_never_cleared_by_stale_recovery() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let profile = profile();
    let _operation = begin(root, "fixture", &profile).unwrap();
    let stale = read(root, "fixture").unwrap();
    let mut newer = read(root, "fixture").unwrap();
    newer.operation = uuid::Uuid::new_v4().to_string();
    std::fs::write(
        path(root, "fixture").unwrap(),
        serde_json::to_vec(&newer).unwrap(),
    )
    .unwrap();
    assert!(recover_locked(root, "fixture", &stale, &owner_profiles::Profiles::new()).is_err());
    assert_eq!(read(root, "fixture").unwrap().operation, newer.operation);
}

#[test]
fn initialized_journal_is_complete_and_never_replaced() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let profile = profile();
    let operation = begin(root, "fixture", &profile).unwrap();
    let before = std::fs::read(path(root, "fixture").unwrap()).unwrap();
    assert_eq!(read(root, "fixture").unwrap().operation, operation);
    assert!(begin(root, "fixture", &profile).is_err());
    assert_eq!(
        std::fs::read(path(root, "fixture").unwrap()).unwrap(),
        before
    );
}
