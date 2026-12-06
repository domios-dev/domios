use super::*;

fn fenced_desk() -> (TempRoot, Storage, DeskSnapshot) {
    let (root, storage) = storage();
    let stale = desk();
    storage
        .desk()
        .import(stale.clone())
        .wait(Duration::from_secs(5))
        .unwrap();
    storage.shutdown().wait(Duration::from_secs(5)).unwrap();
    drop(storage);

    let database = rusqlite::Connection::open(root.path().join("storage/state.db")).unwrap();
    database
        .execute("DELETE FROM desk_teams WHERE id = 'team-a'", [])
        .unwrap();
    database
        .execute(
            "INSERT INTO team_reap_fences (team_id, generation, revision) VALUES (?1, ?2, ?3)",
            rusqlite::params!["team-a", "generation-a", 1],
        )
        .unwrap();
    drop(database);
    let reopened = Storage::open(root.path(), StorageConfig::default()).unwrap();
    (root, reopened, stale)
}

#[test]
fn rebased_stale_snapshot_cannot_reintroduce_a_fenced_team() {
    let (_root, storage, mut stale) = fenced_desk();
    let before = storage
        .desk()
        .snapshot()
        .wait(Duration::from_secs(5))
        .unwrap();
    stale.workspaces[0].record.name = "Pending change".into();
    assert!(storage
        .desk()
        .save_preserving(stale, before.value.revision)
        .wait(Duration::from_secs(5))
        .is_err());
    let unchanged = storage
        .desk()
        .snapshot()
        .wait(Duration::from_secs(5))
        .unwrap();
    assert_eq!(unchanged.value.snapshot, before.value.snapshot);

    let mut fresh = unchanged.value.snapshot;
    fresh.workspaces[0].record.name = "Pending change".into();
    storage
        .desk()
        .save_preserving(fresh, unchanged.value.revision)
        .wait(Duration::from_secs(5))
        .unwrap();
    let after = storage
        .desk()
        .snapshot()
        .wait(Duration::from_secs(5))
        .unwrap();
    assert_eq!(
        after.value.snapshot.workspaces[0].record.name,
        "Pending change"
    );
    assert!(after.value.snapshot.teams.is_empty());
}

#[test]
fn restore_and_membership_only_snapshots_cannot_cross_a_reap_fence() {
    let (_root, storage, mut stale) = fenced_desk();
    let before = storage
        .desk()
        .snapshot()
        .wait(Duration::from_secs(5))
        .unwrap();
    assert!(storage
        .desk()
        .additive_restore(stale.clone())
        .wait(Duration::from_secs(5))
        .is_err());

    stale.teams.clear();
    let DeskLayoutNode::Split { children, .. } = &mut stale.workspaces[0].tabs[0].layout else {
        panic!("fixture root must be split");
    };
    let DeskLayoutNode::Leaf { fields, .. } = &mut children[0] else {
        panic!("fixture first child must be a leaf");
    };
    fields.values["team_id"] = serde_json::json!("team-a");
    assert!(storage
        .desk()
        .save_authorized_reduction(stale, before.value.revision)
        .wait(Duration::from_secs(5))
        .is_err());
    let after = storage
        .desk()
        .snapshot()
        .wait(Duration::from_secs(5))
        .unwrap();
    assert_eq!(after.value.snapshot, before.value.snapshot);
}

#[test]
fn unavailable_fence_store_does_not_authorize_a_snapshot() {
    let database = rusqlite::Connection::open_in_memory().unwrap();
    assert!(super::super::reap_fence::reject_fenced_references(&database, &desk()).is_err());
}
