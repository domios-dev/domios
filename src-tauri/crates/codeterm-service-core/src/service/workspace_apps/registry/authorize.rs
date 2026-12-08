use std::path::Path;

use super::WorkspaceAppsRegistry;
use crate::service::workspace_apps::scope;
use crate::service::workspace_apps::types::WorkspaceAppError;
use crate::service::workspace_apps::validation::is_path_within;
use crate::service::ServiceContext;

impl WorkspaceAppsRegistry {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn authorize_agent_dir(
        &self,
        svc: &ServiceContext,
        data_dir: &Path,
        tab_id: &str,
        target: &scope::ResolvedTarget,
        canonical_dir: &Path,
        is_ephemeral: bool,
        allowed_saved_dir: Option<&Path>,
    ) -> Result<(), WorkspaceAppError> {
        if is_ephemeral {
            let mux = svc.mux.read();
            let guard = self.inner.lock();
            let owned_by_other = guard.active.values().any(|entry| {
                entry.ephemeral_dir.as_deref() == Some(canonical_dir)
                    && !scope::has_full_control_locked(&mux, Some(tab_id), &entry.instance)
            });
            if owned_by_other {
                return Err(WorkspaceAppError::Forbidden(
                    "Ephemeral app directory belongs to another tab".into(),
                ));
            }
            return Ok(());
        }

        let in_own_saved_dir = allowed_saved_dir
            .and_then(|dir| dir.canonicalize().ok())
            .is_some_and(|saved_root| canonical_dir == saved_root);
        let in_workspace = target
            .workspace_cwd
            .as_deref()
            .is_some_and(|root| is_path_within(canonical_dir, Path::new(root)));
        let in_tab_cwd = target
            .caller_tab_cwd
            .as_deref()
            .is_some_and(|root| is_path_within(canonical_dir, Path::new(root)));
        let in_agent_pad = crate::service::agent_pad::AgentPad::open(data_dir, tab_id)
            .ok()
            .is_some_and(|pad| is_path_within(canonical_dir, pad.path()));

        if !in_own_saved_dir && !in_workspace && !in_tab_cwd && !in_agent_pad {
            return Err(WorkspaceAppError::Forbidden(
                "App directory must be inside the caller's workspace or AgentPad".into(),
            ));
        }
        Ok(())
    }
}
