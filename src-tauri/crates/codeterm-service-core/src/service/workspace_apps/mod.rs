pub mod app_server;
pub mod ask;
pub mod backend;
pub mod builtin_apps;
pub mod canvas_boards;
pub mod capabilities;
pub mod channel_apps;
pub mod core_apps;
pub mod core_prompt;
pub mod deep_link;
pub mod domapp;
pub mod drop_inbox;
pub mod fork;
pub mod inspect;
pub mod mem_index;
pub(crate) mod node_install;
pub mod node_runtime;
pub mod paths;
pub mod placement;
mod plugin_apps;
pub mod registry;
mod registry_control;
mod registry_ops;
pub mod remote_frames;
pub mod reveal;
pub mod root_move;
pub mod run_cli;
pub mod runtime_install;
pub mod scope;
pub mod scope_visibility;
mod source_override;
pub use source_override::{AppSourceActor, AppSourceRequest};
pub mod store;
pub mod surface_apps;
pub(crate) mod team_apps;
pub mod types;
pub mod validation;

pub use ask::{
    AskAppElement, AskAppRegion, AskWorkspaceAppRequest, AskWorkspaceAppResponse,
    AREA_QUESTION_CONTEXT,
};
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
pub use paths::AppsPaths;
pub use placement::{
    PlacementHostAction, PlacementHostKind, PlacementStreamGuard, PlacementStreamOwner,
    PreparedPlacement, SubmitPlacementResultRequest, UpdatePlacementHostRequest,
    DEFAULT_PLACEMENT_TIMEOUT_MS, MAX_PLACEMENT_RESULT_BODY_BYTES,
};
pub use registry::WorkspaceAppsRegistry;
pub use reveal::{admit_reveal_path, AppRevealRoots, RevealPathError};
pub use root_move::{
    AppsRootMoveError, AppsRootMovePlan, AppsRootMoveProgress, AppsRootStatus,
    DeletePreviousAppsRootResponse, MoveAppsRootResponse, APPS_ROOT_CHANGED_EVENT,
    APPS_ROOT_MOVE_PROGRESS_EVENT,
};
pub use types::{
    ActiveAppInstance, AmbiguousInstanceCandidate, AppBackendRuntimeInfo, AppBackendSpec,
    AppBackendStatus, AppChannelCatalogState, AppChannelCatalogStatus, AppCliSpec, AppDockZone,
    AppEmbedHeightSpec, AppEmbedSpec, AppForkProvenance, AppImportProvenance, AppScope,
    AppUndockTarget, AvailableChannelApp, BindWorkspaceAppRequest, CapabilityAppEntry,
    CoreAppAudience, DockWorkspaceAppRequest, ForkWorkspaceAppRequest, ForkWorkspaceAppResponse,
    InstallWorkspaceAppRequest, LaunchWorkspaceAppRequest, ListAppsFilter, OpenAppLinkRequest,
    OpenAppLinkResponse, OpenWorkspaceAppRequest, PostWorkspaceAppBody, ResolveAppCliRequest,
    ResolvedAppCliPlan, SaveWorkspaceAppRequest, SaveWorkspaceAppResponse, SavedWorkspaceApp,
    SetWorkspaceAppOpenHandlesRequest, UndockWorkspaceAppRequest, UnforkWorkspaceAppRequest,
    UninstallWorkspaceAppRequest, UpdateWorkspaceAppStateBody, WorkspaceAppBackendLogsResponse,
    WorkspaceAppError, WorkspaceAppPlacementResponse, WorkspaceAppSource,
    WorkspaceAppStateResponse, WorkspaceAppsSnapshot, DEFAULT_OPEN_LINK_HANDLE,
    WORKSPACE_APP_PROTOCOL_VERSION,
};

impl super::ServiceContext {
    pub fn workspace_apps(&self) -> &WorkspaceAppsRegistry {
        self.ext_or_init(WorkspaceAppsRegistry::new)
    }
}

#[cfg(test)]
mod backend_site_tests;
#[cfg(test)]
mod backend_tests;
#[cfg(test)]
mod plugin_bundled_tests;
#[cfg(test)]
mod scope_tests;
#[cfg(test)]
mod tests;
