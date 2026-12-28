use std::sync::Arc;

use codeterm_update::application_host::{ApplicationHost, NativeUnavailable};
use codeterm_update::apply::{ApplyOptions, ApplyResult};
use codeterm_update::UpdateStateHandle;

use crate::app_runtime::AppHandle;

/// The native client stops its attached server before an installer replaces the pair.
#[async_trait::async_trait]
pub trait ServerStop: Send + Sync {
    async fn inspect_install_job(
        &self,
        _query: codeterm_update::holders::HolderJobQuery,
    ) -> Result<Vec<codeterm_update::holders::JobMembership>, String> {
        Err("live update process ownership is unavailable".into())
    }
    async fn reserve_install_shutdown(
        &self,
        _request: codeterm_update::holders::ReserveHolders,
    ) -> Result<String, String> {
        Err("server-owned update shutdown reservation is unavailable".into())
    }

    async fn release_install_shutdown(&self, _id: &str) -> Result<(), String> {
        Err("server-owned update shutdown reservation release is unavailable".into())
    }

    async fn describe_install_holders(
        &self,
        processes: Vec<codeterm_update::holders::HolderProcess>,
    ) -> Result<Vec<codeterm_update::holders::HolderTab>, String> {
        if processes.is_empty() {
            Ok(Vec::new())
        } else {
            Err("install holder tab ownership is unavailable".into())
        }
    }

    #[cfg(target_os = "linux")]
    fn debian_quit_target(&self) -> Result<codeterm_update::debian::handoff::QuitTarget, String> {
        Err("the authenticated update quit target is unavailable".into())
    }
    async fn prepare_update(&self, _version: &str) -> Result<(), String> {
        Ok(())
    }
    async fn prepare_detached_update(&self, version: &str) -> Result<(), String> {
        self.prepare_update(version).await
    }
    fn install_identity(&self) -> Result<AttachedServerIdentity, String> {
        Err("the exact attached server identity is unavailable".into())
    }

    async fn ensure_attached(&self) -> Result<(), String> {
        Ok(())
    }

    /// Resolves only after the server process exit was observed, returning any cleanup leftovers.
    async fn stop_server(&self) -> Result<Vec<String>, ServerStopError>;
}

#[derive(Clone)]
pub struct AttachedServerIdentity {
    pub pid: u32,
    pub created: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerStopError {
    /// The stop request reached the server, so it may already be gone.
    pub dispatched: bool,
    pub reason: String,
}

pub struct ServerStopState(pub Arc<dyn ServerStop>);

#[async_trait::async_trait]
pub trait NativeUpdateApply: Send + Sync {
    async fn apply(&self, channel: codeterm_update::Channel) -> Result<serde_json::Value, String>;
}

pub struct NativeUpdateApplyState(pub Arc<dyn NativeUpdateApply>);

/// Blocking: cleans up, starts the client binary installed at this path and exits this process.
pub fn relaunch_installed_client(app: &AppHandle) -> Result<(), String> {
    codeterm_crash::crash::shutdown::mark_shutting_down_for(
        codeterm_crash::crash::lifecycle::ShutdownReason::Restart,
    );
    codeterm_util::restart_stdio::detach_for_restart();
    crate::update::restart::restart(app)
}

pub struct DesktopApplicationHost {
    pub app: AppHandle,
    pub update_state: UpdateStateHandle,
    pub server_stop: Arc<dyn ServerStop>,
}

#[async_trait::async_trait]
impl ApplicationHost for DesktopApplicationHost {
    fn admit_restart(&self) -> Result<(), NativeUnavailable> {
        Ok(())
    }

    async fn copy_image_to_clipboard(&self, path: String) -> Result<(), String> {
        crate::commands::copy_image_to_clipboard(path).await
    }

    fn restart(&self) -> Result<(), String> {
        relaunch_installed_client(&self.app)
    }

    fn exit(&self, code: i32) -> Result<(), String> {
        self.app.exit(code);
        Ok(())
    }

    async fn check_and_apply(&self, options: ApplyOptions) -> Result<ApplyResult, String> {
        crate::update::apply::check_and_apply(
            &self.app,
            options,
            self.update_state.clone(),
            self.server_stop.clone(),
        )
        .await
    }
}
