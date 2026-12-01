pub mod app_server;
pub mod backend;
pub mod builtin_apps;
pub mod canvas_boards;
pub mod capabilities;
pub mod core_apps;
pub mod core_prompt;
pub mod fork;
mod plugin_apps;
pub mod registry;
mod registry_ops;
pub mod scope;
pub mod store;
mod team_apps;
pub mod types;
pub mod validation;

pub use registry::WorkspaceAppsRegistry;
pub use types::{
    ActiveAppInstance, AppBackendRuntimeInfo, AppBackendSpec, AppBackendStatus, AppCliSpec,
    AppForkProvenance, AppScope, BindWorkspaceAppRequest, CapabilityAppEntry, CoreAppAudience,
    ForkWorkspaceAppRequest, ForkWorkspaceAppResponse, InstallWorkspaceAppRequest,
    LaunchWorkspaceAppRequest, ListAppsFilter, OpenWorkspaceAppRequest, PostWorkspaceAppBody,
    SaveWorkspaceAppRequest, SaveWorkspaceAppResponse, SavedWorkspaceApp,
    SetWorkspaceAppOpenHandlesRequest, UninstallWorkspaceAppRequest, UpdateWorkspaceAppStateBody,
    WorkspaceAppBackendLogsResponse, WorkspaceAppError, WorkspaceAppSource,
    WorkspaceAppStateResponse, WorkspaceAppsSnapshot, WORKSPACE_APP_PROTOCOL_VERSION,
};

impl super::ServiceContext {
    pub fn workspace_apps(&self) -> &WorkspaceAppsRegistry {
        self.ext_or_init(WorkspaceAppsRegistry::new)
    }
}

#[cfg(test)]
mod backend_tests;
#[cfg(test)]
mod plugin_bundled_tests;
#[cfg(test)]
mod scope_tests;
#[cfg(test)]
mod tests;
