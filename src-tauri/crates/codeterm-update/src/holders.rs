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
    pub jobs: Vec<HolderJobQuery>,
    pub initiating_tab: Option<String>,
}

pub const JOB_QUERY_LIMIT: usize = 64;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HolderJobQuery {
    pub tab_id: String,
    pub pty_id: String,
    pub pty_generation: u64,
    pub shell: HolderProcess,
    pub processes: Vec<HolderProcess>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobMembership {
    Member,
    Exited,
    Foreign,
}

pub fn classify_job_member(
    expected: &HolderProcess,
    actual_created: Option<u64>,
    exited: bool,
    in_job: bool,
) -> JobMembership {
    if actual_created.is_some_and(|created| created != expected.created) {
        return JobMembership::Foreign;
    }
    if exited {
        return JobMembership::Exited;
    }
    if actual_created.is_some() && in_job {
        JobMembership::Member
    } else {
        JobMembership::Foreign
    }
}

pub fn job_owner<'a>(jobs: &'a [HolderJobQuery], process: &HolderProcess) -> Option<&'a str> {
    jobs.iter()
        .find(|job| {
            job.processes
                .iter()
                .any(|member| member.pid == process.pid && member.created == process.created)
        })
        .map(|job| job.tab_id.as_str())
}

pub fn query_scan_jobs(
    tabs: &[HolderTab],
    processes: &[HolderProcess],
    mut query: impl FnMut(HolderJobQuery) -> Result<Vec<JobMembership>, String>,
) -> Result<Vec<HolderJobQuery>, String> {
    let mut verified = Vec::new();
    for tab in tabs {
        let Some(shell) = &tab.shell else {
            return Err(changed_tab(tab));
        };
        for chunk in processes.chunks(JOB_QUERY_LIMIT) {
            let mut question = HolderJobQuery {
                tab_id: tab.tab_id.clone(),
                pty_id: tab.pty_id.clone(),
                pty_generation: tab.pty_generation,
                shell: shell.clone(),
                processes: chunk.to_vec(),
            };
            let states = query(question.clone()).map_err(|reason| {
                log::warn!(
                    "[updater] live job query refused tab={}: {reason}",
                    tab.tab_id
                );
                changed_tab(tab)
            })?;
            if states.len() != chunk.len() {
                return Err(changed_tab(tab));
            }
            question.processes = chunk
                .iter()
                .zip(states)
                .filter_map(|(process, state)| {
                    (state == JobMembership::Member).then(|| process.clone())
                })
                .collect();
            if !question.processes.is_empty() {
                verified.push(question);
            }
        }
    }
    Ok(verified)
}

pub fn validate_reserved_jobs(
    tabs: &[HolderTab],
    jobs: &[HolderJobQuery],
    mut query: impl FnMut(HolderJobQuery) -> Result<Vec<JobMembership>, String>,
) -> Result<(), String> {
    for job in jobs {
        let tab = tabs.iter().find(|tab| tab.tab_id == job.tab_id).ok_or(
            "Update request includes a tab that was not approved. Review your tabs and try again.",
        )?;
        if tab.pty_id != job.pty_id
            || tab.pty_generation != job.pty_generation
            || !tab.shell.as_ref().is_some_and(|shell| {
                shell.pid == job.shell.pid && shell.created == job.shell.created
            })
            || job.processes.len() > JOB_QUERY_LIMIT
        {
            return Err(changed_tab(tab));
        }
        let states = query(job.clone()).map_err(|reason| {
            log::warn!(
                "[updater] reservation job inspection refused tab={}: {reason}",
                tab.tab_id
            );
            changed_tab(tab)
        })?;
        if states.len() != job.processes.len() || states.contains(&JobMembership::Foreign) {
            log::warn!(
                "[updater] reservation includes an unproven process tab={}",
                tab.tab_id
            );
            return Err(changed_tab(tab));
        }
    }
    Ok(())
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
