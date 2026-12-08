mod action;
mod cli;
mod diff_cache;
mod host_action;
mod permissions;
mod settings;
mod snapshot;
mod view;

pub use action::{
    agent_install_requires_guard, agent_install_requires_guard_with, run_action,
    PluginManagerAction,
};
pub use host_action::{
    view_host_action, view_host_download, view_host_input, DocumentStamp, HostActionRequest,
    PickedSource,
};
pub use view::bubble_poll;
pub use view::glance_render;
pub use view::view_call;

pub async fn plugin_manager_snapshot_for_service(
    svc: codeterm_service_core::service::ServiceState,
    lifetime: impl Send + Sync + 'static,
) -> Result<serde_json::Value, String> {
    action::plugin_manager_snapshot_for_service(svc, lifetime).await
}

pub fn invalidate_plugin_snapshot() {
    action::invalidate_plugin_snapshot();
}

pub use view::host::{
    recording_suggestion as plugin_recording_suggestion,
    remote_task_call as plugin_remote_task_call,
};
