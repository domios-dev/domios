use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::Ordering;

use super::controller::CloudMachineController;
use super::ports::CloudProvisioningPort;
use super::state::{transition, LifecycleEvent, LABEL_CREATE_REQUEST_ID};
use super::storage::{
    CloudMachineStorageUsage, CloudStorageTier, AUX_KEY_ALLOCATED_GB, AUX_KEY_PURGE_AT,
    AUX_KEY_RECOVERABLE_ARCHIVE_ID, AUX_KEY_STORAGE_TIER,
};
use super::types::{
    CloudError, CloudLifecycleState, CloudMachineRecord, CloudOwnershipReceipt, CloudSleepMode,
    CloudUsageSummary,
};

struct BackendSyncFlight<'a>(&'a tokio::sync::watch::Sender<bool>);

impl Drop for BackendSyncFlight<'_> {
    fn drop(&mut self) {
        self.0.send_replace(false);
    }
}

impl CloudMachineController {
    pub fn needs_backend_sync(&self) -> bool {
        self.needs_backend_sync.load(Ordering::Acquire)
    }

    pub fn mark_backend_sync_needed(&self) {
        let _machines = self.machines.lock();
        self.usage_account_epoch.fetch_add(1, Ordering::AcqRel);
        self.needs_backend_sync.store(true, Ordering::Release);
    }

    pub fn usage_account_epoch(&self) -> u64 {
        self.usage_account_epoch.load(Ordering::Acquire)
    }

    pub async fn hydrate_backend(&self, provisioning: &dyn CloudProvisioningPort, refresh: bool) {
        let mut running = self.backend_sync_running.subscribe();
        let started = self.backend_sync_running.send_if_modified(|running| {
            if *running || (!refresh && !self.needs_backend_sync()) {
                return false;
            }
            *running = true;
            true
        });
        if started {
            let _flight = BackendSyncFlight(&self.backend_sync_running);
            let _ = self.usage(provisioning).await;
        } else {
            let _ = running.wait_for(|running| !*running).await;
        }
    }

    pub async fn usage(
        &self,
        provisioning: &dyn CloudProvisioningPort,
    ) -> Result<CloudUsageSummary, CloudError> {
        let epoch = self.usage_account_epoch();
        let mut summary = provisioning.usage().await?;
        self.apply_usage_summary_for_epoch(&mut summary, epoch)?;
        Ok(summary)
    }

    pub fn apply_usage_summary(&self, summary: &mut CloudUsageSummary) {
        if let Err(error) = self.apply_usage_summary_for_epoch(summary, self.usage_account_epoch())
        {
            log::debug!("[cloud] usage summary could not be applied: {error}");
        }
    }

    pub fn apply_usage_summary_for_epoch(
        &self,
        summary: &mut CloudUsageSummary,
        epoch: u64,
    ) -> Result<(), CloudError> {
        let now_ms = self.now_ms();
        self.update_usage_records(Some(epoch), |records| {
            if let Some(storage) = summary.storage.as_mut() {
                reconcile_storage(records, &mut storage.machines, now_ms);
            }
            restore_credits(records, summary.remaining, now_ms);
        })
    }

    pub(super) fn restore_credits_if_available(&self, remaining: f64) {
        if remaining.is_finite() && remaining > 0.0 {
            let now_ms = self.now_ms();
            let _ = self.update_usage_records(None, |records| {
                restore_credits(records, remaining, now_ms);
            });
        }
    }

    fn update_usage_records(
        &self,
        epoch: Option<u64>,
        update: impl FnOnce(&mut Vec<CloudMachineRecord>),
    ) -> Result<(), CloudError> {
        let mut records = self.machines.lock();
        if epoch.is_some_and(|epoch| epoch != self.usage_account_epoch()) {
            return Err(CloudError::ProviderUnavailable(
                "cloud account changed".into(),
            ));
        }
        let mut next = records.clone();
        update(&mut next);
        let changed = *records != next;
        if changed {
            self.persist_locked(&next)?;
            *records = next;
        }
        if epoch.is_some() {
            self.needs_backend_sync.store(false, Ordering::Release);
        }
        drop(records);
        if changed {
            self.notify_lifecycle();
        }
        Ok(())
    }
}

fn reconcile_storage(
    records: &mut Vec<CloudMachineRecord>,
    entries: &mut [CloudMachineStorageUsage],
    now_ms: u64,
) {
    let mut matched = HashSet::new();
    for entry in entries {
        if entry.machine_id.trim().is_empty() {
            continue;
        }
        let index = records
            .iter()
            .position(|record| record.ownership.provider_machine_id == entry.machine_id)
            .or_else(|| {
                records
                    .iter()
                    .position(|record| record.machine_id == entry.machine_id)
            })
            .or_else(|| {
                let id = nonempty(entry.create_request_id.as_deref())?;
                records
                    .iter()
                    .position(|record| record.create_request_id() == Some(id))
            });
        if let Some(index) = index {
            let record = &mut records[index];
            matched.insert(record.machine_id.clone());
            let has_backend_name =
                nonempty(entry.name.as_deref()).is_some_and(|name| name != entry.machine_id);
            if !has_backend_name && !record.name.trim().is_empty() {
                entry.name = Some(record.name.clone());
            }
            if entry.tier != CloudStorageTier::Purged {
                update_storage_metadata(record, entry);
            }
            if !transitional(record.state) {
                let state = usage_state(entry);
                if let Some(state) = state {
                    sync_state(record, state, now_ms);
                }
                if entry.tier == CloudStorageTier::Purged {
                    mark_purged(record, now_ms);
                } else if record.ownership.provider_machine_id.is_empty() {
                    record.ownership.provider_machine_id = entry.machine_id.clone();
                }
            }
        } else if entry.tier != CloudStorageTier::Purged {
            matched.insert(entry.machine_id.clone());
            records.push(hydrated_record(entry, now_ms));
        }
    }
    for record in records {
        if !record.ownership.provider_machine_id.is_empty()
            && !transitional(record.state)
            && !matched.contains(&record.machine_id)
        {
            mark_purged(record, now_ms);
        }
    }
}

fn transitional(state: CloudLifecycleState) -> bool {
    use CloudLifecycleState::*;
    matches!(state, Creating | Enrolling | Waking | Draining)
}

fn nonempty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

fn usage_state(entry: &CloudMachineStorageUsage) -> Option<CloudLifecycleState> {
    use CloudLifecycleState::*;
    match (entry.tier, entry.state.as_deref()) {
        (CloudStorageTier::Purged, _) | (_, Some("deleted")) => Some(Deleted),
        (_, Some("awake")) => Some(Awake),
        (_, Some("out_of_credits")) => Some(OutOfCredits),
        (_, Some("asleep")) => Some(Asleep),
        (CloudStorageTier::RecoverableDeleted, _) => Some(Deleted),
        _ => None,
    }
}

fn sync_state(record: &mut CloudMachineRecord, state: CloudLifecycleState, now_ms: u64) {
    use CloudLifecycleState::*;
    if record.state == state {
        return;
    }
    let event = match (record.state, state) {
        (_, Deleted) => Some(LifecycleEvent::Deleted),
        (Awake, Asleep) => Some(LifecycleEvent::ProviderStopped),
        (OutOfCredits, Asleep) => Some(LifecycleEvent::CreditsRestored),
        (Awake | Asleep, OutOfCredits) => Some(LifecycleEvent::CreditsExhausted),
        _ => None,
    };
    if let Some(next) = event.and_then(|event| transition(record, event, now_ms).ok()) {
        *record = next;
    } else {
        record.state = state;
        record.last_error = None;
    }
}

fn mark_purged(record: &mut CloudMachineRecord, now_ms: u64) {
    sync_state(record, CloudLifecycleState::Deleted, now_ms);
    let aux = &mut record.ownership.auxiliary_resource_ids;
    aux.insert(
        AUX_KEY_STORAGE_TIER.into(),
        CloudStorageTier::Purged.as_str().into(),
    );
    aux.remove(AUX_KEY_RECOVERABLE_ARCHIVE_ID);
    aux.remove(AUX_KEY_PURGE_AT);
}

fn update_storage_metadata(record: &mut CloudMachineRecord, entry: &CloudMachineStorageUsage) {
    let aux = &mut record.ownership.auxiliary_resource_ids;
    aux.insert(AUX_KEY_STORAGE_TIER.into(), entry.tier.as_str().into());
    aux.insert(AUX_KEY_ALLOCATED_GB.into(), entry.allocated_gb.to_string());
    if let Some(archive_id) = nonempty(entry.archive_id.as_deref()) {
        aux.insert(AUX_KEY_RECOVERABLE_ARCHIVE_ID.into(), archive_id.into());
    }
    if let Some(purge_at) = entry.purge_at {
        aux.insert(AUX_KEY_PURGE_AT.into(), purge_at.to_string());
    }
    for (local, remote) in [
        (&mut record.name, &entry.name),
        (&mut record.provider, &entry.provider),
        (&mut record.size, &entry.size),
    ] {
        if local.trim().is_empty() {
            if let Some(value) = nonempty(remote.as_deref()) {
                *local = value.into();
            }
        }
    }
    if nonempty(record.installation_id.as_deref()).is_none() {
        record.installation_id = nonempty(entry.installation_id.as_deref()).map(str::to_owned);
    }
}

fn hydrated_record(entry: &CloudMachineStorageUsage, now_ms: u64) -> CloudMachineRecord {
    let labels = nonempty(entry.create_request_id.as_deref())
        .map(|id| BTreeMap::from([(LABEL_CREATE_REQUEST_ID.into(), id.into())]))
        .unwrap_or_default();
    let mut record = CloudMachineRecord {
        machine_id: entry.machine_id.clone(),
        name: nonempty(entry.name.as_deref())
            .unwrap_or(&entry.machine_id)
            .into(),
        provider: nonempty(entry.provider.as_deref())
            .unwrap_or("fly_machines")
            .into(),
        size: nonempty(entry.size.as_deref()).unwrap_or("small").into(),
        state: usage_state(entry).unwrap_or(CloudLifecycleState::Asleep),
        sleep_mode: CloudSleepMode::default(),
        installation_id: None,
        peer_instance_id: None,
        endpoint: None,
        rate_per_hour: None,
        created_at_ms: entry.created_at_ms.unwrap_or(now_ms),
        last_awake_at_ms: None,
        last_owner_interaction_at_ms: None,
        accumulated_awake_secs: 0,
        period_start_ms: now_ms,
        lease_id: None,
        lease_expires_at_ms: None,
        exhaustion_pending: false,
        idle_since_ms: None,
        apply_unconfirmed: false,
        pending_request: None,
        last_error: None,
        ownership: CloudOwnershipReceipt {
            provider_machine_id: entry.machine_id.clone(),
            labels,
            ..Default::default()
        },
    };
    update_storage_metadata(&mut record, entry);
    record
}

fn restore_credits(records: &mut [CloudMachineRecord], remaining: f64, now_ms: u64) {
    if !remaining.is_finite() || remaining <= 0.0 {
        return;
    }
    for record in records {
        if record.state == CloudLifecycleState::OutOfCredits {
            sync_state(record, CloudLifecycleState::Asleep, now_ms);
        }
    }
}
