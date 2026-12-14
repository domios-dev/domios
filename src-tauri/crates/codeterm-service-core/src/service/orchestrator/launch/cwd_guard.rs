use crate::service::{boot_stage::BootStage, ServiceContext};

#[cfg(test)]
#[path = "cwd_guard_tests.rs"]
mod tests;

fn refuse(svc: &ServiceContext, tab_id: &str, reason: &str) {
    log::error!("[launch] Tab {tab_id} refused: {reason}");
    if let Some(tab) = svc.mux.write().get_tab_mut(tab_id) {
        tab.agent_booting = false;
    }
    svc.emit_boot_stage(tab_id, BootStage::SpawnFailed, Some(reason));
}

/// A blank command would only press Enter in the Tab's shell and look like a start.
pub(super) fn refuse_empty_launch(
    svc: &ServiceContext,
    tab_id: &str,
    provider: &str,
    command: &str,
) -> Option<String> {
    if !command.trim().is_empty() {
        return None;
    }
    let reason = format!("launch_command_empty: {provider} gave no command to run, so nothing was started; restart the tab");
    refuse(svc, tab_id, &reason);
    Some(reason)
}

/// Refuse a launch whose Tab cwd is not a directory on this host: the PTY layer
/// would start it in the home directory while the Tab still names the old path.
pub(super) fn refuse_launch_without_cwd(svc: &ServiceContext, tab_id: &str) -> Option<String> {
    let cwd = svc
        .mux
        .read()
        .get_tab(tab_id)?
        .cwd
        .clone()
        .filter(|cwd| !cwd.trim().is_empty())?;
    let problem = crate::service::spawn_cwd::cwd_problem(&cwd)?;
    let reason = format!("working directory {problem}; the agent was not launched");
    refuse(svc, tab_id, &reason);
    svc.log_system_notice("Agent not launched: working directory missing".into(), Some(format!(
            "{reason}. Restore the directory, then run `domios agent restart --tab {tab_id}`, or close the Tab."
        )), Some("error"));
    Some(reason)
}
