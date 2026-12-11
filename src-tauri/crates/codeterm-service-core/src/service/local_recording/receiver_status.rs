use super::hotplug::LocalRecordingHotplug;
use crate::service::ServiceContext;
use codeterm_local_recording::ReceiverStatusQuery;
use codeterm_plugin::local_recording::RecordingStatus;
use parking_lot::Mutex;
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

const PRESS_REFRESH_COOLDOWN: Duration = Duration::from_millis(1000);

pub(crate) fn status_bubble_invalidate_kind(plugin_id: &str) -> String {
    format!("status_bubble:invalidate:{plugin_id}")
}

pub(crate) fn should_emit_press_refresh(
    has_query: bool,
    last_refresh: Option<Instant>,
    now: Instant,
    cooldown: Duration,
) -> bool {
    if !has_query {
        return false;
    }
    match last_refresh {
        None => true,
        Some(previous) => now.saturating_duration_since(previous) >= cooldown,
    }
}

struct TrackedReceiverStatus {
    query: ReceiverStatusQuery,
    active_watch_generation: Option<u64>,
    last_press_refresh: Option<Instant>,
}

#[derive(Default)]
pub(crate) struct ReceiverStatusTracker {
    entries: Mutex<BTreeMap<String, TrackedReceiverStatus>>,
}

impl ReceiverStatusTracker {
    pub(crate) fn remember_query(
        &self,
        plugin_id: &str,
        query: ReceiverStatusQuery,
        watch_generation: Option<u64>,
    ) {
        let mut entries = self.entries.lock();
        match entries.get_mut(plugin_id) {
            Some(entry) => {
                entry.query = query;
                if watch_generation.is_some() {
                    entry.active_watch_generation = watch_generation;
                }
            }
            None => {
                entries.insert(
                    plugin_id.to_string(),
                    TrackedReceiverStatus {
                        query,
                        active_watch_generation: watch_generation,
                        last_press_refresh: None,
                    },
                );
            }
        }
    }

    pub(crate) fn query_for(&self, plugin_id: &str) -> Option<ReceiverStatusQuery> {
        self.entries
            .lock()
            .get(plugin_id)
            .map(|entry| entry.query.clone())
    }

    pub(crate) fn record_press_refresh_if_due(&self, plugin_id: &str, now: Instant) -> bool {
        let mut entries = self.entries.lock();
        let Some(entry) = entries.get_mut(plugin_id) else {
            return false;
        };
        if !should_emit_press_refresh(true, entry.last_press_refresh, now, PRESS_REFRESH_COOLDOWN) {
            return false;
        }
        entry.last_press_refresh = Some(now);
        true
    }

    pub(crate) fn take_watch_generation(
        &self,
        plugin_id: &str,
        expected: Option<u64>,
    ) -> Option<u64> {
        let mut entries = self.entries.lock();
        let entry = entries.get_mut(plugin_id)?;
        let active = entry.active_watch_generation?;
        if expected.is_none_or(|generation| generation == active) {
            entry.active_watch_generation = None;
            Some(active)
        } else {
            None
        }
    }
}

impl ServiceContext {
    pub(crate) fn notify_receiver_status_bubble_invalidated(&self, plugin_id: &str) {
        self.events
            .publish(codeterm_events::SystemEvent::ContributionsChanged {
                kind: status_bubble_invalidate_kind(plugin_id),
            });
    }

    pub(crate) fn emit_local_recording_status_event(&self, status: &RecordingStatus) {
        self.ui.emit(
            "local-recording-status",
            serde_json::to_value(status).unwrap_or_default(),
        );
        self.notify_receiver_status_bubble_invalidated(&status.plugin_id);
    }

    pub(crate) fn read_receiver_status_report(
        &self,
        plugin_id: &str,
        query: &ReceiverStatusQuery,
    ) -> Result<Vec<u8>, String> {
        if !query.valid() {
            return Err("receiver_status_invalid_declaration".into());
        }
        let status = self.local_recording_status(plugin_id)?;
        if !status.granted || !status.enabled || !status.available {
            return Err("receiver_status_unavailable".into());
        }
        let (devices, generation) = self
            .ext::<codeterm_plugin::local_recording::LocalRecordingRegistryHandle>()
            .selected_devices(plugin_id)
            .ok_or("devices_unavailable")?;
        #[cfg(windows)]
        let report = codeterm_input_windows::receiver_status::read(query, &devices.input_id)?;
        #[cfg(not(windows))]
        let report = {
            let _ = &devices;
            Vec::<u8>::new()
        };
        let current = self.local_recording_status(plugin_id)?;
        if !current.granted
            || !current.enabled
            || !current.available
            || current.generation != generation
        {
            return Err("local_recording_configuration_changed".into());
        }
        self.arm_receiver_status_watch(
            plugin_id,
            &devices.input_id,
            generation,
            query.clone(),
            Some(report.clone()),
        );
        Ok(report)
    }

    pub(crate) fn rearm_receiver_status_watch_if_known(&self, plugin_id: &str) {
        let Some(query) = self
            .ext::<Arc<LocalRecordingHotplug>>()
            .status_refresh
            .query_for(plugin_id)
        else {
            return;
        };
        let Ok(status) = self.local_recording_status(plugin_id) else {
            return;
        };
        if !status.granted || !status.enabled || !status.available {
            return;
        }
        let Some((devices, generation)) = self
            .ext::<codeterm_plugin::local_recording::LocalRecordingRegistryHandle>()
            .selected_devices(plugin_id)
        else {
            return;
        };
        if generation != status.generation {
            return;
        }
        self.arm_receiver_status_watch(plugin_id, &devices.input_id, generation, query, None);
    }

    fn arm_receiver_status_watch(
        &self,
        plugin_id: &str,
        selected_input_id: &str,
        generation: u64,
        query: ReceiverStatusQuery,
        initial_report: Option<Vec<u8>>,
    ) {
        self.ext::<Arc<LocalRecordingHotplug>>()
            .status_refresh
            .remember_query(plugin_id, query.clone(), Some(generation));
        #[cfg(windows)]
        {
            let weak = self.weak_self();
            let id = plugin_id.to_string();
            let on_change = Arc::new(move || {
                let Some(service) = weak.upgrade() else {
                    return;
                };
                let id = id.clone();
                crate::async_runtime::spawn_blocking(move || {
                    service.handle_receiver_status_push(&id, generation);
                });
            });
            if let Err(error) = codeterm_input_windows::status_watch::register(
                selected_input_id,
                generation,
                query,
                initial_report,
                on_change,
            ) {
                log::debug!(
                    "[local-recording] receiver status watch skipped for {plugin_id}: {error}"
                );
            }
        }
        #[cfg(not(windows))]
        {
            let _ = (selected_input_id, initial_report);
        }
    }

    #[cfg(any(windows, test))]
    pub(crate) fn handle_receiver_status_push(&self, plugin_id: &str, generation: u64) {
        let Ok(status) = self.local_recording_status(plugin_id) else {
            return;
        };
        if status.granted && status.enabled && status.available && status.generation == generation {
            self.notify_receiver_status_bubble_invalidated(plugin_id);
        }
    }

    pub(crate) fn maybe_refresh_receiver_status_on_press(&self, plugin_id: &str) {
        let due = self
            .ext::<Arc<LocalRecordingHotplug>>()
            .status_refresh
            .record_press_refresh_if_due(plugin_id, Instant::now());
        if due {
            self.notify_receiver_status_bubble_invalidated(plugin_id);
        }
    }

    pub(crate) fn stop_receiver_status_watch(&self, plugin_id: &str, generation: u64) {
        let removed = self
            .ext::<Arc<LocalRecordingHotplug>>()
            .status_refresh
            .take_watch_generation(plugin_id, Some(generation));
        #[cfg(windows)]
        if let Some(active) = removed {
            codeterm_input_windows::status_watch::unregister(active);
        }
        #[cfg(not(windows))]
        let _ = removed;
    }

    pub(crate) fn stop_receiver_status_watch_for_plugin(&self, plugin_id: &str) {
        let removed = self
            .ext::<Arc<LocalRecordingHotplug>>()
            .status_refresh
            .take_watch_generation(plugin_id, None);
        #[cfg(windows)]
        if let Some(active) = removed {
            codeterm_input_windows::status_watch::unregister(active);
        }
        #[cfg(not(windows))]
        let _ = removed;
    }
}

#[cfg(test)]
#[path = "receiver_status/tests.rs"]
mod tests;
