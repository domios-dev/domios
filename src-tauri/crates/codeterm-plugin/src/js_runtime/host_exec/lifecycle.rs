use std::collections::HashMap;
use std::sync::{Arc, LazyLock};

use parking_lot::Mutex;

use super::{child, control, normalize_plugin_id, MAX_EXEC_JOBS_PER_PLUGIN};

const MAX_DETACHED_EXECS_PER_PLUGIN: usize = MAX_EXEC_JOBS_PER_PLUGIN;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ExecOwnership {
    pub job_id: String,
    pub plugin_id: String,
    pub detached: bool,
    pub scoped: bool,
    pub invocation: Option<String>,
    pub vm_instance: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum CloseTarget {
    Job {
        plugin_id: String,
        job_id: String,
        invocation: Option<String>,
    },
    Plugin {
        plugin_id: String,
        vm_instance: Option<String>,
    },
    All,
}

pub(super) fn should_close(entry: &ExecOwnership, target: &CloseTarget) -> bool {
    match target {
        CloseTarget::Job {
            plugin_id,
            job_id,
            invocation,
        } => {
            entry.job_id == *job_id
                && entry.plugin_id == *plugin_id
                && match (invocation, &entry.invocation) {
                    (Some(caller), Some(owner)) => caller == owner,
                    _ => true,
                }
        }
        CloseTarget::Plugin {
            plugin_id,
            vm_instance,
        } => {
            entry.plugin_id == *plugin_id
                && (!entry.scoped || entry.detached)
                && match (vm_instance, &entry.vm_instance) {
                    (Some(target_vm), Some(owner_vm)) => target_vm == owner_vm,
                    _ => true,
                }
        }
        CloseTarget::All => true,
    }
}

pub(super) fn select_execs_to_close(
    entries: &[ExecOwnership],
    target: &CloseTarget,
) -> Vec<String> {
    entries
        .iter()
        .filter(|entry| should_close(entry, target))
        .map(|entry| entry.job_id.clone())
        .collect()
}

pub(in crate::js_runtime) fn settings_disables_plugin(settings_json: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(settings_json)
        .ok()
        .and_then(|value| value.get("enabled")?.as_bool())
        == Some(false)
}

pub fn disabled_plugin_ids(
    before: &HashMap<String, serde_json::Value>,
    after: &HashMap<String, serde_json::Value>,
) -> Vec<String> {
    let mut disabled: Vec<String> = after
        .iter()
        .filter_map(|(id, settings)| {
            let now_disabled = settings.get("enabled").and_then(serde_json::Value::as_bool)
                == Some(false);
            let was_disabled = before
                .get(id)
                .and_then(|old| old.get("enabled"))
                .and_then(serde_json::Value::as_bool)
                == Some(false);
            (now_disabled && !was_disabled).then(|| id.clone())
        })
        .collect();
    disabled.sort();
    disabled
}

struct DetachedEntry {
    ownership: ExecOwnership,
    process: Arc<child::Detached>,
}

static DETACHED_EXECS: LazyLock<Mutex<HashMap<String, DetachedEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(super) fn register_detached(
    plugin_id: &str,
    job_id: Option<&str>,
    vm_instance: Option<&str>,
    detached: Arc<child::Detached>,
    control: Option<&control::Process>,
) -> Result<(), String> {
    let plugin_id = normalize_plugin_id(plugin_id);
    let (result, finished) = {
        let mut entries = DETACHED_EXECS.lock();
        let finished_ids: Vec<String> = entries
            .iter()
            .filter(|(_, entry)| entry.process.is_finished_naturally())
            .map(|(id, _)| id.clone())
            .collect();
        let finished: Vec<Arc<child::Detached>> = finished_ids
            .into_iter()
            .filter_map(|id| entries.remove(&id).map(|entry| entry.process))
            .collect();
        let result = if control.is_some_and(control::Process::is_cancelled) {
            Err("exec cancelled".to_string())
        } else {
            let count = entries
                .values()
                .filter(|entry| entry.ownership.plugin_id == plugin_id)
                .count();
            if count >= MAX_DETACHED_EXECS_PER_PLUGIN {
                Err(format!(
                    "plugin {plugin_id} reached the detached exec limit ({MAX_DETACHED_EXECS_PER_PLUGIN})"
                ))
            } else {
                let id = job_id.map(str::to_owned).unwrap_or_else(|| {
                    format!("detached:{plugin_id}:{}", uuid::Uuid::new_v4().simple())
                });
                entries.insert(
                    id.clone(),
                    DetachedEntry {
                        ownership: ExecOwnership {
                            job_id: id,
                            plugin_id,
                            detached: true,
                            scoped: false,
                            invocation: None,
                            vm_instance: vm_instance.map(str::to_owned),
                        },
                        process: detached.clone(),
                    },
                );
                Ok(())
            }
        };
        (result, finished)
    };
    drop(finished);
    if result.is_err() {
        detached.close_tree(
            child::GRACEFUL_TERMINATE_TIMEOUT,
            child::FORCED_TERMINATE_TIMEOUT,
        );
    }
    result
}

pub(super) fn has_owned_detached(plugin_id: &str, job_id: &str, invocation: &str) -> bool {
    let target = CloseTarget::Job {
        plugin_id: normalize_plugin_id(plugin_id),
        job_id: job_id.to_owned(),
        invocation: Some(invocation.to_owned()),
    };
    DETACHED_EXECS
        .lock()
        .get(job_id)
        .is_some_and(|entry| should_close(&entry.ownership, &target))
}

pub(super) fn take_matching_detached(target: &CloseTarget) -> Vec<Arc<child::Detached>> {
    let mut entries = DETACHED_EXECS.lock();
    let ownerships: Vec<ExecOwnership> = entries
        .values()
        .map(|entry| entry.ownership.clone())
        .collect();
    let ids = select_execs_to_close(&ownerships, target);
    ids.into_iter()
        .filter_map(|id| entries.remove(&id).map(|entry| entry.process))
        .collect()
}

#[cfg(test)]
pub(super) fn detached_count(plugin_id: &str) -> usize {
    let plugin_id = normalize_plugin_id(plugin_id);
    DETACHED_EXECS
        .lock()
        .values()
        .filter(|entry| entry.ownership.plugin_id == plugin_id)
        .count()
}

#[cfg(test)]
pub(super) fn clear_detached() {
    let drained = take_matching_detached(&CloseTarget::All);
    for process in drained {
        process.close_tree(
            child::GRACEFUL_TERMINATE_TIMEOUT,
            child::FORCED_TERMINATE_TIMEOUT,
        );
    }
}

#[cfg(test)]
mod tests;
