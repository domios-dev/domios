use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const WORKSPACE_APP_PROTOCOL_VERSION: u32 = 1;

fn default_entry() -> String {
    "index.html".to_string()
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WorkspaceAppSource {
    Dir {
        path: String,
        #[serde(default = "default_entry")]
        entry: String,
    },
    Url {
        url: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct SavedWorkspaceApp {
    pub id: String,
    pub slug: String,
    pub workspace_id: String,
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub open_handles: Vec<String>,
    pub source: WorkspaceAppSource,
    pub protocol_version: u32,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ActiveAppInstance {
    pub app_id: String,
    pub slug: Option<String>,
    pub workspace_id: String,
    pub title: String,
    pub description: Option<String>,
    pub icon: Option<String>,
    #[serde(default)]
    pub open_handles: Vec<String>,
    pub saved: bool,
    pub source: WorkspaceAppSource,
    pub serve_url: String,
    pub controller_tab_id: Option<String>,
    pub controller_tab_title: Option<String>,
    pub revision: u64,
    pub state: Option<Value>,
    pub created_at: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WorkspaceAppsSnapshot {
    pub active: Vec<ActiveAppInstance>,
    pub saved: Vec<SavedWorkspaceApp>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct OpenWorkspaceAppRequest {
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub open_handles: Option<Vec<String>>,
    #[serde(default)]
    pub source: Option<WorkspaceAppSource>,
    #[serde(default)]
    pub dir: Option<String>,
    #[serde(default)]
    pub entry: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub html: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct LaunchWorkspaceAppRequest {
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub slug: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct SaveWorkspaceAppRequest {
    pub slug: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub open_handles: Option<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct SetWorkspaceAppHandlesRequest {
    pub open_handles: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SaveWorkspaceAppResponse {
    #[serde(flatten)]
    pub instance: ActiveAppInstance,
    pub saved_app: SavedWorkspaceApp,
}

#[derive(Clone, Debug, Deserialize)]
pub struct BindWorkspaceAppRequest {
    pub controller_tab_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum PostWorkspaceAppBody {
    Wrapped(WrappedPayload),
    Raw(Value),
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WrappedPayload {
    pub payload: Value,
    #[serde(default)]
    pub handle: Option<String>,
}

impl PostWorkspaceAppBody {
    pub fn into_parts(self) -> (Option<String>, Value) {
        match self {
            Self::Wrapped(wrapped) => (wrapped.handle, wrapped.payload),
            Self::Raw(raw) => (None, raw),
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum UpdateWorkspaceAppStateBody {
    Wrapped(WrappedState),
    Raw(Value),
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WrappedState {
    pub state: Option<Value>,
}

impl UpdateWorkspaceAppStateBody {
    pub fn into_state(self) -> Option<Value> {
        match self {
            Self::Wrapped(wrapped) => wrapped.state,
            Self::Raw(Value::Null) => None,
            Self::Raw(raw) => Some(raw),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WorkspaceAppStateResponse {
    pub app_id: String,
    pub revision: u64,
    pub state: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WorkspaceAppError {
    AppAlreadyRunning {
        app_id: String,
        controller_tab_id: Option<String>,
        controller_tab_title: Option<String>,
    },
    ControlledByAnotherTab {
        controller_tab_id: Option<String>,
        controller_tab_title: Option<String>,
    },
    OwnerOnly(String),
    Forbidden(String),
    NotFound(String),
    BadRequest(String),
    Internal(String),
}

impl fmt::Display for WorkspaceAppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::AppAlreadyRunning { app_id, .. } => {
                write!(f, "workspace app is already running ({app_id})")
            }
            Self::ControlledByAnotherTab { .. } => {
                write!(f, "workspace app is controlled by another tab or the owner")
            }
            Self::OwnerOnly(msg)
            | Self::Forbidden(msg)
            | Self::NotFound(msg)
            | Self::BadRequest(msg)
            | Self::Internal(msg) => f.write_str(msg),
        }
    }
}

impl std::error::Error for WorkspaceAppError {}
