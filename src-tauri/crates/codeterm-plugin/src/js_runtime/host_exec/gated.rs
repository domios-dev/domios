//! Test-only jobs whose completion is driven by a gate instead of a subprocess,
//! so a blocking plugin call can be released by an event the test controls.

use super::{err, finish_exec_job, start_exec_job, EXEC_JOBS};

pub(in crate::js_runtime) fn start_gated_job<F>(plugin_id: &str, gate: F) -> String
where
    F: FnOnce() + Send + 'static,
{
    spawn(plugin_id, None, gate)
}

/// A gated job owned like a plugin's own job: by the calling session VM, else `vm_instance`.
pub(in crate::js_runtime) fn start_owned_gated_job<F>(
    plugin_id: &str,
    vm_instance: Option<&str>,
    gate: F,
) -> String
where
    F: FnOnce() + Send + 'static,
{
    let owner = super::super::chatbackend::session::current_session_owner(plugin_id);
    spawn(plugin_id, owner.as_deref().or(vm_instance), gate)
}

pub(in crate::js_runtime) fn job_registered(job_id: &str) -> bool {
    EXEC_JOBS.lock().contains_key(job_id)
}

fn spawn<F>(plugin_id: &str, owner: Option<&str>, gate: F) -> String
where
    F: FnOnce() + Send + 'static,
{
    let job_id = match start_exec_job(plugin_id, owner) {
        Ok(id) => id,
        Err(e) => return err(&e),
    };
    let worker = job_id.clone();
    std::thread::spawn(move || {
        gate();
        finish_exec_job(
            &worker,
            &serde_json::json!({ "code": 0, "stdout": "", "stderr": "" }),
        );
    });
    job_id
}
