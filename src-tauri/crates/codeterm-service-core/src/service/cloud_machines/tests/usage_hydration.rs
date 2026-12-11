use super::*;

const CREATED_AT_MS: u64 = 1_700_000_000_000;

fn storage_entry(
    machine_id: &str,
    tier: CloudStorageTier,
    state: Option<&str>,
) -> CloudMachineStorageUsage {
    let archived = matches!(
        tier,
        CloudStorageTier::Cold | CloudStorageTier::RecoverableDeleted
    );
    CloudMachineStorageUsage {
        machine_id: machine_id.into(),
        create_request_id: None,
        name: None,
        state: state.map(str::to_owned),
        provider: None,
        size: None,
        installation_id: None,
        created_at_ms: Some(CREATED_AT_MS),
        tier,
        allocated_gb: if archived { 0 } else { 20 },
        used_bytes: None,
        used_gb: None,
        hot_monthly_cost_cents: 0,
        hot_accrued_cents: 0.0,
        cold_included: true,
        stopped_at: None,
        hot_until_at: None,
        cold_since_at: None,
        purge_at: archived.then_some(1_800_000_000),
        archive_id: archived.then(|| format!("archive-{machine_id}")),
        archive_bytes: None,
        archive_generation: 0,
        disk_full: false,
        volume_upgrade_max_gb: 500,
        snapshot_residual: None,
    }
}

fn storage_summary(machines: Vec<CloudMachineStorageUsage>) -> CloudStorageUsageSummary {
    CloudStorageUsageSummary {
        hot_gb_month_rate_cents: 15,
        hot_days: 1.0,
        purge_days: 90.0,
        purge_warning_days: [14.0, 3.0],
        cold_archive_included: true,
        total_allocated_gb: 40,
        total_used_bytes: 0,
        total_hot_monthly_cost_cents: 0,
        machines,
    }
}

#[tokio::test]
async fn usage_hydrates_and_persists_cross_device_machines_for_cloud_actions() {
    use CloudLifecycleState::*;
    use CloudStorageTier::*;
    let clock = FakeClock::new(CREATED_AT_MS + 10_000);
    let (dir, ctrl) = temp_controller(clock.clone());
    let prov = FakeProvisioningPort::new(CloudSleepMode::Stop, clock);
    let mut cold = storage_entry("remote-cold", Cold, Some("asleep"));
    cold.name = Some("  Remote archive  ".into());
    cold.provider = Some("timeweb".into());
    cold.size = Some("medium".into());
    cold.installation_id = Some("cold-installation".into());
    let mut hot = storage_entry("remote-hot", Hot, Some("asleep"));
    hot.created_at_ms = None;
    prov.usage.lock().storage = Some(storage_summary(vec![
        cold,
        hot,
        storage_entry("remote-awake", Hot, Some("awake")),
        storage_entry("remote-deleted", RecoverableDeleted, None),
        storage_entry("remote-purged", Purged, None),
    ]));
    assert!(ctrl.needs_backend_sync());
    let mut changes = ctrl.subscribe_lifecycle();
    ctrl.usage(prov.as_ref()).await.unwrap();
    assert!(!ctrl.needs_backend_sync());
    assert!(changes.has_changed().unwrap());
    changes.borrow_and_update();

    assert_eq!(ctrl.list().len(), 3);
    for (id, state) in [
        ("remote-hot", Asleep),
        ("remote-awake", Awake),
        ("remote-cold", Asleep),
    ] {
        let record = ctrl.find_by_peer(id).unwrap();
        assert_eq!(record.state, state);
        assert_eq!(record.ownership.provider_machine_id, id);
    }
    let cold = ctrl.find_by_peer("cold-installation").unwrap();
    assert_eq!(cold.name, "Remote archive");
    assert_eq!(cold.provider, "timeweb");
    assert_eq!(cold.size, "medium");
    assert_eq!(cold.created_at_ms, CREATED_AT_MS);
    let aux = &cold.ownership.auxiliary_resource_ids;
    assert_eq!(aux[AUX_KEY_STORAGE_TIER], "cold");
    assert_eq!(aux[AUX_KEY_ALLOCATED_GB], "0");
    assert_eq!(aux[AUX_KEY_RECOVERABLE_ARCHIVE_ID], "archive-remote-cold");
    assert_eq!(aux[AUX_KEY_PURGE_AT], "1800000000");
    let hot = ctrl.find_by_peer("remote-hot").unwrap();
    assert_eq!(hot.name, "remote-hot");
    assert_eq!(hot.provider, "fly_machines");
    assert_eq!(hot.size, "small");
    assert_eq!(hot.created_at_ms, CREATED_AT_MS + 10_000);
    let archived = ctrl
        .find_record_including_deleted("remote-deleted")
        .unwrap();
    assert_eq!(archived.state, Deleted);
    assert_eq!(archived.ownership.provider_machine_id, "remote-deleted");
    assert!(ctrl.find_any_record("remote-purged").is_err());

    ctrl.usage(prov.as_ref()).await.unwrap();
    assert!(!changes.has_changed().unwrap());
    let store = CloudMachineStore::new(dir.path().join("cloud_machines.json"));
    assert_eq!(store.load(), *ctrl.machines.lock());

    let enrollment = FakeEnrollment::ok("new-installation", "new-peer");
    let peer = FakePeerControl::new();
    for id in ["remote-cold", "remote-deleted"] {
        let receipt = ctrl
            .recreate_from_archive(
                id,
                None,
                prov.as_ref(),
                enrollment.as_ref(),
                peer.as_ref(),
                1000,
            )
            .await
            .unwrap();
        assert_eq!(receipt.state, Awake);
    }
    assert_eq!(
        *prov.cold_wakes.lock(),
        vec![
            ("remote-cold".into(), Some("archive-remote-cold".into())),
            (
                "remote-deleted".into(),
                Some("archive-remote-deleted".into())
            ),
        ]
    );
    let receipt = ctrl
        .delete("remote-awake", true, prov.as_ref())
        .await
        .unwrap();
    assert_eq!(receipt.state, Deleted);
    assert_eq!(prov.delete_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn usage_keeps_transitions_and_matches_an_uncertain_create_by_request_id() {
    use CloudLifecycleState::*;
    let clock = FakeClock::new(CREATED_AT_MS + 10_000);
    let (_dir, ctrl) = temp_controller(clock.clone());
    let prov = FakeProvisioningPort::new(CloudSleepMode::Stop, clock);
    let states = [Creating, Enrolling, Waking, Draining, Failed];
    prov.usage.lock().storage = Some(storage_summary(
        states
            .iter()
            .map(|state| storage_entry(state.as_str(), CloudStorageTier::Hot, None))
            .collect(),
    ));
    ctrl.usage(prov.as_ref()).await.unwrap();

    for state in states {
        ctrl.update_record(state.as_str(), |record| {
            let mut record = record.clone();
            record.state = state;
            if state == Failed {
                record.ownership.provider_machine_id.clear();
                record
                    .ownership
                    .labels
                    .insert(LABEL_CREATE_REQUEST_ID.into(), "create-request".into());
            }
            Ok(record)
        })
        .unwrap();
    }
    let mut by_request = storage_entry("backend-create", CloudStorageTier::Hot, Some("asleep"));
    by_request.create_request_id = Some("create-request".into());
    prov.usage.lock().storage = Some(storage_summary(vec![
        storage_entry("creating", CloudStorageTier::Cold, Some("asleep")),
        storage_entry("enrolling", CloudStorageTier::Hot, Some("awake")),
        storage_entry("waking", CloudStorageTier::Hot, Some("deleted")),
        by_request,
    ]));
    let summary = ctrl.usage(prov.as_ref()).await.unwrap();
    for state in [Creating, Enrolling, Waking, Draining] {
        assert_eq!(ctrl.find_by_peer(state.as_str()).unwrap().state, state);
    }
    let adopted = ctrl.find_by_peer("backend-create").unwrap();
    assert_eq!(adopted.machine_id, "failed");
    assert_eq!(adopted.state, Asleep);
    assert_eq!(
        summary.storage.unwrap().machines[3].name.as_deref(),
        Some("failed")
    );
    assert_eq!(ctrl.list().len(), 5);
}

#[tokio::test]
async fn usage_marks_remotely_removed_records_purged_and_rejects_a_previous_account_epoch() {
    let clock = FakeClock::new(CREATED_AT_MS + 10_000);
    let (_dir, ctrl) = temp_controller(clock.clone());
    let prov = FakeProvisioningPort::new(CloudSleepMode::Stop, clock);
    prov.usage.lock().storage = Some(storage_summary(vec![
        storage_entry("removed", CloudStorageTier::Cold, None),
        storage_entry("purged", CloudStorageTier::Cold, None),
    ]));
    let mut old_summary = ctrl.usage(prov.as_ref()).await.unwrap();
    let old_epoch = ctrl.usage_account_epoch();
    ctrl.mark_backend_sync_needed();
    assert!(ctrl.needs_backend_sync());
    assert!(ctrl
        .apply_usage_summary_for_epoch(&mut old_summary, old_epoch)
        .is_err());
    assert!(ctrl.needs_backend_sync());

    prov.usage.lock().storage = Some(storage_summary(vec![storage_entry(
        "purged",
        CloudStorageTier::Purged,
        None,
    )]));
    ctrl.usage(prov.as_ref()).await.unwrap();
    for id in ["removed", "purged"] {
        assert!(ctrl.find_by_peer(id).is_none());
        let record = ctrl.find_any_record(id).unwrap();
        assert_eq!(record.state, CloudLifecycleState::Deleted);
        let aux = &record.ownership.auxiliary_resource_ids;
        assert_eq!(aux[AUX_KEY_STORAGE_TIER], "purged");
        assert!(!aux.contains_key(AUX_KEY_RECOVERABLE_ARCHIVE_ID));
    }
    assert!(ctrl.list().is_empty());
}
