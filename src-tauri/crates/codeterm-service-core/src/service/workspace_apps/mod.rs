pub mod app_server;
pub mod backend;
pub mod builtin_apps;
pub mod canvas_boards;
pub mod capabilities;
pub mod core_apps;
pub mod core_prompt;
pub mod domapp;
pub mod drop_inbox;
pub mod fork;
pub mod inspect;
mod plugin_apps;
pub mod registry;
mod registry_ops;
pub mod reveal;
pub mod scope;
pub mod store;
pub(crate) mod team_apps;
pub mod types;
pub mod validation;

pub use domapp::{
    DomappExportRequest, DomappExportResponse, DomappExportedBytes, DomappImportConsent,
    DomappImportPreview, DomappImportRequest, DomappImportResponse, DomappManifest, DomappPackage,
    DomappSecretAsk, DOMAPP_FORMAT_VERSION, DOMAPP_MAX_ARCHIVE_BYTES, DOMAPP_MAX_UPLOAD_BODY_BYTES,
};
pub use drop_inbox::{
    DropError, DropPolicy, DropProgressEvent, DroppedFileEntry, APP_INBOX_DIR_NAME,
    DEFAULT_MAX_DROP_BYTES,
};
pub use inspect::{
    InspectAppQuery, InspectClientKind, InspectFrameAction, InspectFrameRegistration,
    SubmitInspectResultRequest, UpdateInspectFrameRequest, DEFAULT_INSPECT_DEPTH,
    DEFAULT_INSPECT_MAX_LINES, MAX_INSPECT_DEPTH, MAX_INSPECT_MAX_LINES,
    MAX_INSPECT_RESULT_BODY_BYTES,
};
pub use registry::WorkspaceAppsRegistry;
pub use reveal::{admit_reveal_path, AppRevealRoots, RevealPathError};
pub use types::{
    ActiveAppInstance, AppBackendRuntimeInfo, AppBackendSpec, AppBackendStatus, AppCliSpec,
    AppForkProvenance, AppImportProvenance, AppScope, BindWorkspaceAppRequest, CapabilityAppEntry,
    CoreAppAudience, ForkWorkspaceAppRequest, ForkWorkspaceAppResponse, InstallWorkspaceAppRequest,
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
