use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HolderProcess {
    pub pid: u32,
    pub created: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HolderTab {
    pub process: HolderProcess,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shell: Option<HolderProcess>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub owned_processes: Vec<HolderProcess>,
    pub tab_id: String,
    pub title: String,
    pub workspace: String,
    pub command: String,
    pub busy: bool,
    pub pty_id: String,
    pub pty_generation: u64,
    pub input_revision: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ReserveHolders {
    pub tabs: Vec<HolderTab>,
    pub initiating_tab: Option<String>,
}

pub fn changed_tab(tab: &HolderTab) -> String {
    format!("Update paused: the tab \"{}\" in workspace \"{}\" changed. Review it, then try the update again.", tab.title, tab.workspace)
}

pub fn validate_refreshed_tabs(expected: &[HolderTab], actual: &[HolderTab]) -> Result<(), String> {
    for current in actual {
        let same_shell = expected.iter().any(|old| {
            old.tab_id == current.tab_id
                && old.pty_id == current.pty_id
                && old.pty_generation == current.pty_generation
                && old.input_revision == current.input_revision
                && same_shell_process(old, current)
        });
        if !same_shell {
            log::warn!("[updater] refreshed shell refused tab={}", current.tab_id);
            return Err(changed_tab(current));
        }
    }
    Ok(())
}

pub fn same_shell_process(left: &HolderTab, right: &HolderTab) -> bool {
    match (&left.shell, &right.shell) {
        (Some(left), Some(right)) => left.pid == right.pid && left.created == right.created,
        (None, None) => true,
        _ => false,
    }
}

pub fn owns_process(
    tab: &HolderTab,
    subject: &HolderProcess,
    process: impl Fn(u32) -> Option<(u64, u32)>,
) -> bool {
    if process(subject.pid).is_none_or(|(created, _)| created != subject.created) {
        return false;
    }
    let Some(shell) = &tab.shell else {
        return false;
    };
    if tab
        .owned_processes
        .iter()
        .any(|owned| owned.pid == subject.pid && owned.created == subject.created)
    {
        return true;
    }
    let (mut pid, mut created) = (subject.pid, subject.created);
    for _ in 0..256 {
        let Some((observed, parent)) = process(pid) else {
            return false;
        };
        if observed != created {
            return false;
        }
        if pid == shell.pid && created == shell.created {
            return true;
        }
        let Some((parent_created, _)) = process(parent) else {
            return false;
        };
        if parent_created >= created {
            return false;
        }
        (pid, created) = (parent, parent_created);
    }
    false
}

pub const REFUSAL_PREFIX: &str = "Update blocked by busy tabs: ";

#[derive(Serialize)]
pub struct BusyTab {
    pub tab_id: String,
    pub title: String,
    pub workspace: String,
    pub command: String,
}

pub fn refusal(tabs: impl IntoIterator<Item = BusyTab>) -> Option<String> {
    let busy: Vec<_> = tabs
        .into_iter()
        .map(|tab| (tab.tab_id.clone(), tab))
        .collect::<std::collections::BTreeMap<_, _>>()
        .into_values()
        .collect();
    if busy.is_empty() {
        return None;
    }
    let descriptions = busy
        .iter()
        .map(|tab| format!("{} in {}: {}", tab.title, tab.workspace, tab.command))
        .collect::<Vec<_>>()
        .join("; ");
    let details = serde_json::to_string(&busy).unwrap_or_default();
    Some(format!(
        "{REFUSAL_PREFIX}{descriptions}. Wait for these tabs to finish, then retry the update.\n[update-blocking-tabs]{details}"
    ))
}

#[cfg(test)]
mod tests;
