use super::*;

fn reservation() -> DeskStartupReservation {
    DeskStartupReservation {
        team_id: "team-pair".into(),
        generation: "generation-a".into(),
        creator_tab_id: "creator".into(),
        member_tab_ids: vec!["orchestrator".into(), "planner".into()],
    }
}

fn add_reserved_members(snapshot: &mut DeskSnapshot) {
    for (index, id) in ["orchestrator", "planner"].iter().enumerate() {
        snapshot.workspaces[0].tabs.push(DeskTab {
            id: (*id).into(),
            title: (*id).into(),
            description: None,
            sort_order: index as i32 + 10,
            layout: DeskLayoutNode::Leaf {
                tab_id: (*id).into(),
                cwd: None,
                fields: DeskLeafFields::new(serde_json::json!({"team_id": "team-pair"})),
            },
        });
    }
}

#[test]
fn reservation_creation_and_retirement_survive_restart() {
    let (root, storage) = storage();
    let mut initial = desk();
    initial.teams.clear();
    storage
        .desk()
        .import(initial.clone())
        .wait(Duration::from_secs(5))
        .unwrap();
    let current = storage
        .desk()
        .snapshot()
        .wait(Duration::from_secs(5))
        .unwrap();
    initial.teams.push(DeskTeam {
        id: "team-pair".into(),
        name: None,
        lifecycle: DeskTeamLifecycle::Forming,
        created_at: 10,
        workspace_id: "ws-a".into(),
    });
    add_reserved_members(&mut initial);
    let expected = reservation();
    storage
        .desk()
        .save_preserving_with_startup_reservation(initial, current.value.revision, expected.clone())
        .wait(Duration::from_secs(5))
        .unwrap();
    let read = storage
        .desk()
        .startup_reservation(expected.team_id.clone())
        .wait(Duration::from_secs(5))
        .unwrap()
        .value
        .unwrap();
    assert_eq!(read.reservation, expected);
    assert!(!read.retired);
    assert!(storage
        .desk()
        .retire_startup_reservation(expected.team_id.clone(), "stale-generation".into())
        .wait(Duration::from_secs(5))
        .is_err());
    assert!(
        !storage
            .desk()
            .startup_reservation(expected.team_id.clone())
            .wait(Duration::from_secs(5))
            .unwrap()
            .value
            .unwrap()
            .retired
    );
    storage
        .desk()
        .retire_startup_reservation(expected.team_id.clone(), expected.generation.clone())
        .wait(Duration::from_secs(5))
        .unwrap();
    storage.shutdown().wait(Duration::from_secs(5)).unwrap();
    drop(storage);

    let reopened = Storage::open(root.path(), StorageConfig::default()).unwrap();
    let after = reopened
        .desk()
        .startup_reservation(expected.team_id.clone())
        .wait(Duration::from_secs(5))
        .unwrap()
        .value
        .unwrap();
    assert_eq!(after.reservation, expected);
    assert!(after.retired);
}

#[test]
fn reservation_cannot_claim_an_existing_or_nonforming_team() {
    let (_root, storage) = storage();
    let mut existing = desk();
    existing.teams[0].id = "team-pair".into();
    existing.teams[0].lifecycle = DeskTeamLifecycle::Forming;
    storage
        .desk()
        .import(existing.clone())
        .wait(Duration::from_secs(5))
        .unwrap();
    let current = storage
        .desk()
        .snapshot()
        .wait(Duration::from_secs(5))
        .unwrap();
    assert!(storage
        .desk()
        .save_preserving_with_startup_reservation(existing, current.value.revision, reservation())
        .wait(Duration::from_secs(5))
        .is_err());
    assert!(storage
        .desk()
        .startup_reservation("team-pair".into())
        .wait(Duration::from_secs(5))
        .unwrap()
        .value
        .is_none());

    let mut new_snapshot = current.value.snapshot.clone();
    new_snapshot.teams.push(DeskTeam {
        id: "team-new".into(),
        name: None,
        lifecycle: DeskTeamLifecycle::Active,
        created_at: 11,
        workspace_id: "ws-a".into(),
    });
    let mut candidate = reservation();
    candidate.team_id = "team-new".into();
    assert!(storage
        .desk()
        .save_preserving_with_startup_reservation(new_snapshot, current.value.revision, candidate)
        .wait(Duration::from_secs(5))
        .is_err());
    let after = storage
        .desk()
        .snapshot()
        .wait(Duration::from_secs(5))
        .unwrap();
    assert_eq!(after.value.snapshot, current.value.snapshot);
}

#[test]
fn reservation_requires_the_exact_persisted_members() {
    let (_root, storage) = storage();
    let mut snapshot = desk();
    snapshot.teams.clear();
    storage
        .desk()
        .import(snapshot.clone())
        .wait(Duration::from_secs(5))
        .unwrap();
    let before = storage
        .desk()
        .snapshot()
        .wait(Duration::from_secs(5))
        .unwrap();
    snapshot.teams.push(DeskTeam {
        id: "team-pair".into(),
        name: None,
        lifecycle: DeskTeamLifecycle::Forming,
        created_at: 10,
        workspace_id: "ws-a".into(),
    });
    add_reserved_members(&mut snapshot);
    snapshot.workspaces[0].tabs.pop();
    assert!(storage
        .desk()
        .save_preserving_with_startup_reservation(snapshot, before.value.revision, reservation())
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
#[cfg(feature = "test-support")]
fn failed_reservation_commit_keeps_team_and_reservation_absent() {
    let (_root, storage) = storage();
    let mut initial = desk();
    initial.teams.clear();
    storage
        .desk()
        .import(initial.clone())
        .wait(Duration::from_secs(5))
        .unwrap();
    let before = storage
        .desk()
        .snapshot()
        .wait(Duration::from_secs(5))
        .unwrap();
    initial.teams.push(DeskTeam {
        id: "team-pair".into(),
        name: None,
        lifecycle: DeskTeamLifecycle::Forming,
        created_at: 10,
        workspace_id: "ws-a".into(),
    });
    add_reserved_members(&mut initial);
    storage
        .inject_fault(crate::Fault::FailNextCommit)
        .wait(Duration::from_secs(5))
        .unwrap();
    assert!(storage
        .desk()
        .save_preserving_with_startup_reservation(initial, before.value.revision, reservation())
        .wait(Duration::from_secs(5))
        .is_err());
    let after = storage
        .desk()
        .snapshot()
        .wait(Duration::from_secs(5))
        .unwrap();
    assert_eq!(after.value.snapshot, before.value.snapshot);
    assert!(storage
        .desk()
        .startup_reservation("team-pair".into())
        .wait(Duration::from_secs(5))
        .unwrap()
        .value
        .is_none());
}
