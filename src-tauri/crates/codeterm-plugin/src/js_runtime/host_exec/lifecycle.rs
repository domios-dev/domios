use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, LazyLock};

use parking_lot::Mutex;

use super::{
    apply_search_path, child, control, err, normalize_plugin_id,
    protocol::{ExecResult, ExecWriteErrorCode, ExecWriteResult},
    ExecOpts, PluginSandbox, MAX_EXEC_JOBS_PER_PLUGIN,
};

const MAX_DETACHED_EXECS_PER_PLUGIN: usize = MAX_EXEC_JOBS_PER_PLUGIN;
pub(super) const MAX_EXEC_WRITE_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum DetachedStdinMode {
    Null,
    Pipe,
}

pub(super) fn parse_detached_stdin(stdin: Option<&str>) -> Result<DetachedStdinMode, &'static str> {
    match stdin {
        None => Ok(DetachedStdinMode::Null),
        Some("pipe") => Ok(DetachedStdinMode::Pipe),
        Some(_) => Err("detached exec supports only stdin: \"pipe\""),
    }
}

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
                // A per-VM drop closes only that VM's jobs; an unowned job is left to a plugin-wide close.
                && match (vm_instance, &entry.vm_instance) {
                    (None, _) => true,
                    (Some(target_vm), owner_vm) => owner_vm.as_ref() == Some(target_vm),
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
            let now_disabled =
                settings.get("enabled").and_then(serde_json::Value::as_bool) == Some(false);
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

pub(super) fn spawn_detached(
    plugin_id: &str,
    job_id: Option<&str>,
    opts: &ExecOpts,
    resolved: &Path,
    sandbox: &PluginSandbox,
) -> String {
    let stdin_mode = match parse_detached_stdin(opts.stdin.as_deref()) {
        Ok(mode) => mode,
        Err(error) => return err(error),
    };
    if control::is_cancelled() {
        return err("exec cancelled before spawn");
    }
    let log = |p: &str| {
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(p)
            .ok()
    };
    let (out, errout) = match opts.log_file.as_deref().and_then(log) {
        Some(f) => match f.try_clone() {
            Ok(f2) => (Stdio::from(f), Stdio::from(f2)),
            Err(_) => (Stdio::from(f), Stdio::null()),
        },
        None => (Stdio::null(), Stdio::null()),
    };
    let mut command = match crate::provider_command::command(resolved) {
        Ok(command) => command,
        Err(error) => return err(&error),
    };
    apply_search_path(&mut command, resolved, &opts.env, sandbox.extra_bin_dirs());
    let pipe_stdin = stdin_mode == DetachedStdinMode::Pipe;
    let stdin_stdio = if pipe_stdin {
        Stdio::piped()
    } else {
        Stdio::null()
    };
    let detached = match child::Detached::spawn(
        command
            .args(&opts.args)
            .envs(&opts.env)
            .stdin(stdin_stdio)
            .stdout(out)
            .stderr(errout),
        pipe_stdin,
    ) {
        Ok(child) => Arc::new(child),
        Err(e) => return err(&format!("spawn {}: {e}", opts.bin)),
    };
    let pid = detached.pid();
    let process = control::current();
    if let Err(error) = register_detached(
        plugin_id,
        job_id,
        sandbox.vm_instance(),
        detached,
        process.as_deref(),
    ) {
        return err(&error);
    }
    serde_json::to_string(&ExecResult {
        code: Some(0),
        pid: Some(pid),
        ..Default::default()
    })
    .unwrap_or_else(|_| "null".into())
}

pub(super) fn lookup_owned_detached(
    plugin_id: &str,
    job_id: &str,
    invocation: &str,
) -> Option<Arc<child::Detached>> {
    let target = CloseTarget::Job {
        plugin_id: normalize_plugin_id(plugin_id),
        job_id: job_id.to_owned(),
        invocation: Some(invocation.to_owned()),
    };
    DETACHED_EXECS
        .lock()
        .get(job_id)
        .filter(|entry| should_close(&entry.ownership, &target))
        .map(|entry| entry.process.clone())
}

pub(super) fn has_owned_detached(plugin_id: &str, job_id: &str, invocation: &str) -> bool {
    lookup_owned_detached(plugin_id, job_id, invocation).is_some()
}

pub(super) fn write_detached(
    plugin_id: &str,
    job_id: &str,
    invocation: &str,
    data: &str,
    close: bool,
    is_owned_foreground_job: bool,
) -> ExecWriteResult {
    if data.len() > MAX_EXEC_WRITE_BYTES {
        return ExecWriteResult::refused(ExecWriteErrorCode::DataTooLarge);
    }
    let Some(detached) = lookup_owned_detached(plugin_id, job_id, invocation) else {
        return ExecWriteResult::refused(if is_owned_foreground_job {
            ExecWriteErrorCode::NotPiped
        } else {
            ExecWriteErrorCode::NotFound
        });
    };
    match detached.write_stdin(data.as_bytes(), close) {
        Ok(bytes) => ExecWriteResult::written(bytes),
        Err(code) => ExecWriteResult::refused(code),
    }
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
