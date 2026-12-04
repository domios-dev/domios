//! Owner approval for agent-requested forks, through the owner-only daemon question path.

use serde_json::{json, Value};

use super::model::{parse_fork_request, APPROVE_FORK_CHOICE, DENY_FORK_CHOICE};
use super::{create_shadow_fork, forkable};
use crate::service::workspace_apps::types::{SavedWorkspaceApp, WorkspaceAppError};
use crate::service::ServiceContext;

/// Publishes (or re-finds) the owner question for this exact slug and caller.
pub(super) fn ask_owner(
    svc: &ServiceContext,
    request: String,
    bundled: &SavedWorkspaceApp,
) -> Result<String, WorkspaceAppError> {
    let (slug, tab_id) = parse_fork_request(&request)
        .ok_or_else(|| WorkspaceAppError::Internal("invalid fork approval request".into()))?;
    let body = format!(
        "An agent (tab {tab_id}) asks to fork the bundled app '{slug}'. The fork is a local copy that replaces the bundled app everywhere until you unfork it. When the bundled app updates, the fork shows \"Upstream updated\"; merging those changes is up to you."
    );
    svc.publish_daemon_question(
        request.clone(),
        format!("Fork {}?", bundled.title),
        body,
        vec![APPROVE_FORK_CHOICE.into(), DENY_FORK_CHOICE.into()],
    )
    .map_err(WorkspaceAppError::Internal)
}

impl ServiceContext {
    /// Runs only from the owner's tap on the question that `ask_owner` published.
    pub(crate) fn answer_app_fork(&self, request: &str, label: &str) -> Result<Value, String> {
        let (slug, tab_id) = parse_fork_request(request).ok_or("Invalid app fork request")?;
        if label == DENY_FORK_CHOICE {
            return Ok(json!({ "state": "denied", "slug": slug, "tab_id": tab_id }));
        }
        if label != APPROVE_FORK_CHOICE {
            return Err("Invalid app fork choice".into());
        }
        let bundled = forkable(self, slug).map_err(|error| error.to_string())?;
        let forked = create_shadow_fork(self, bundled).map_err(|error| error.to_string())?;
        Ok(json!({
            "state": "forked",
            "slug": slug,
            "tab_id": tab_id,
            "dir": forked.dir,
        }))
    }
}
