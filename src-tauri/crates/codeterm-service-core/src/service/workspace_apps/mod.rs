pub mod app_server;
pub mod registry;
pub mod store;
pub mod types;
pub mod validation;

pub use registry::WorkspaceAppsRegistry;
pub use types::{
    ActiveAppInstance, BindWorkspaceAppRequest, LaunchWorkspaceAppRequest, OpenWorkspaceAppRequest,
    PostWorkspaceAppBody, SaveWorkspaceAppRequest, SaveWorkspaceAppResponse, SavedWorkspaceApp,
    SetWorkspaceAppHandlesRequest, UpdateWorkspaceAppStateBody, WorkspaceAppError,
    WorkspaceAppSource, WorkspaceAppStateResponse, WorkspaceAppsSnapshot,
    WORKSPACE_APP_PROTOCOL_VERSION,
};

impl super::ServiceContext {
    pub fn workspace_apps(&self) -> &WorkspaceAppsRegistry {
        self.ext_or_init(WorkspaceAppsRegistry::new)
    }
}

#[cfg(test)]
mod tests;
