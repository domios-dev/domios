pub mod app_server;
pub mod registry;
pub mod scope;
pub mod store;
pub mod types;
pub mod validation;

pub use registry::WorkspaceAppsRegistry;
pub use types::{
    ActiveAppInstance, AppScope, BindWorkspaceAppRequest, InstallWorkspaceAppRequest,
    LaunchWorkspaceAppRequest, ListAppsFilter, OpenWorkspaceAppRequest, PostWorkspaceAppBody,
    SaveWorkspaceAppRequest, SaveWorkspaceAppResponse, SavedWorkspaceApp,
    SetWorkspaceAppHandlesRequest, UninstallWorkspaceAppRequest, UpdateWorkspaceAppStateBody,
    WorkspaceAppError, WorkspaceAppSource, WorkspaceAppStateResponse, WorkspaceAppsSnapshot,
    WORKSPACE_APP_PROTOCOL_VERSION,
};

impl super::ServiceContext {
    pub fn workspace_apps(&self) -> &WorkspaceAppsRegistry {
        self.ext_or_init(WorkspaceAppsRegistry::new)
    }
}

#[cfg(test)]
mod scope_tests;
#[cfg(test)]
mod tests;
