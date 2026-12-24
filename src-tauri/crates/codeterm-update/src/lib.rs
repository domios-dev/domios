//! App update model and backend-free updater core, shared by the native client and the server.

pub mod application_host;
pub mod apply;
pub mod channel;
pub mod check_throttle;
pub mod checker;
pub mod container;
pub mod contracts;
pub mod debian;
pub mod discovery_policy;
pub mod headless;
pub mod holders;
pub mod installer_evidence;
pub mod manifest;
pub mod native_handoff;
pub mod receipt;
pub mod release_transport;
pub mod single_flight;
pub mod update_state;

pub use channel::Channel;
pub use codeterm_types::native_update::install_result;
pub use manifest::Manifest;
pub use update_state::{InstallMethod, UpdatePhase, UpdateState};

pub type UpdateStateHandle = std::sync::Arc<parking_lot::Mutex<UpdateState>>;
