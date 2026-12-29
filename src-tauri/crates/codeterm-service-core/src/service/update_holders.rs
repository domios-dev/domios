use codeterm_types::pty::TimelineState;
use codeterm_update::holders::{BusyTab, HolderProcess, HolderTab};

use crate::multiplexer::types::{ShellActivity, Tab};

#[cfg(windows)]
mod ownership;
mod reservation;
mod shell_restore;
pub use reservation::PtyInputRetirement;

// Only Windows discovers install-file owners through Restart Manager.
#[cfg_attr(not(windows), allow(dead_code))]
enum HolderOwner {
    Exited,
    Tab(String),
    Foreign,
}

impl super::ServiceContext {
    pub fn describe_update_holders(
        &self,
        processes: Vec<HolderProcess>,
    ) -> Result<Vec<HolderTab>, String> {
        let mut tabs: Vec<HolderTab> = Vec::new();
        for process in processes {
            if let HolderOwner::Tab(tab_id) = self.update_holder_tab(&process)? {
                if !tabs.iter().any(|tab| tab.tab_id == tab_id) {
                    tabs.push(self.snapshot_update_holder(&tab_id, process)?);
                }
            }
        }
        Ok(tabs)
    }

    fn snapshot_update_holder(
        &self,
        tab_id: &str,
        process: HolderProcess,
    ) -> Result<HolderTab, String> {
        let (pty_id, session) = {
            let mux = self.mux.read();
            let tab = mux.get_tab(tab_id).ok_or("update holder tab disappeared")?;
            let pty_id = tab.pty_id.clone().ok_or("update holder PTY disappeared")?;
            let session = self
                .pty
                .lock()
                .get_session(&pty_id)
                .ok_or("update holder PTY disappeared")?;
            (pty_id, session)
        };
        let input_revision = session.write_queue.input_revision();
        let command = self.running_utility_command(tab_id);
        let unsettled = self.chat_send_ledger.has_unsettled_update_input(tab_id);
        let mux = self.mux.read();
        let tab = mux.get_tab(tab_id).ok_or("update tab disappeared")?;
        let workspace = mux
            .find_workspace_for_tab(tab_id)
            .and_then(|id| mux.get_workspace(&id))
            .map(|ws| ws.name.clone())
            .unwrap_or_else(|| "Unknown workspace".into());
        let busy = self.update_block_reason(tab, true).is_some() || unsettled;
        let holder = HolderTab {
            process,
            shell: None,
            tab_id: tab_id.to_owned(),
            title: tab.title.clone(),
            workspace,
            command: command
                .or_else(|| {
                    tab.agent_state
                        .as_ref()
                        .and_then(|state| state.status_line.clone())
                })
                .or_else(|| tab.description.clone())
                .or_else(|| tab.agent_type.clone())
                .unwrap_or_else(|| "shell (activity unknown)".into()),
            busy,
            pty_id,
            pty_generation: session.generation,
            input_revision,
        };
        if tab.pty_id.as_deref() != Some(holder.pty_id.as_str()) {
            log::warn!(
                "[updater] tab={} shell changed during process snapshot",
                tab_id
            );
            return Err(codeterm_update::holders::changed_tab(&holder));
        }
        drop(mux);
        #[cfg(windows)]
        let holder = {
            let mut holder = holder;
            let shell = ownership::shell(&session).map_err(|reason| {
                log::warn!("[updater] shell snapshot refused tab={tab_id}: {reason}");
                codeterm_update::holders::changed_tab(&holder)
            })?;
            holder.shell = Some(shell);
            holder
        };
        Ok(holder)
    }

    pub fn inspect_update_job(
        &self,
        query: codeterm_update::holders::HolderJobQuery,
    ) -> Result<Vec<codeterm_update::holders::JobMembership>, String> {
        use codeterm_update::holders::{changed_tab, JOB_QUERY_LIMIT};
        if query.processes.len() > JOB_QUERY_LIMIT {
            return Err("Update process question is too large.".into());
        }
        let matches = |tab: &HolderTab| {
            tab.pty_id == query.pty_id
                && tab.pty_generation == query.pty_generation
                && tab.shell.as_ref().is_some_and(|shell| {
                    shell.pid == query.shell.pid && shell.created == query.shell.created
                })
        };
        let tab = self.snapshot_update_holder(&query.tab_id, query.shell.clone())?;
        if !matches(&tab) {
            return Err(changed_tab(&tab));
        }
        #[cfg(windows)]
        let states = {
            let session = self
                .pty
                .lock()
                .get_session(&query.pty_id)
                .ok_or_else(|| changed_tab(&tab))?;
            if session.generation != query.pty_generation {
                return Err(changed_tab(&tab));
            }
            ownership::inspect(&session, &query).map_err(|reason| {
                log::warn!(
                    "[updater] live job inspection refused tab={}: {reason}",
                    query.tab_id
                );
                changed_tab(&tab)
            })?
        };
        #[cfg(not(windows))]
        let states = vec![codeterm_update::holders::JobMembership::Foreign; query.processes.len()];
        let current = self.snapshot_update_holder(&query.tab_id, query.shell.clone())?;
        if !matches(&current) {
            return Err(changed_tab(&current));
        }
        Ok(states)
    }

    pub(crate) fn require_update_ready(
        &self,
        initiating_tab: Option<&str>,
        require_idle: bool,
    ) -> Result<(), String> {
        use crate::multiplexer::types::{TabBacking, TabType};

        let mux = self.mux.read();
        let candidates: Vec<_> = mux
            .all_tabs()
            .filter(|tab| Some(tab.id.as_str()) != initiating_tab)
            .filter(|tab| match tab.backing {
                TabBacking::Pty => tab.pty_id.is_some() || tab.agent_booting,
                TabBacking::ChatBackend { .. } => tab.agent_type.is_some() && !tab.frozen,
                TabBacking::Surface(_) => false,
            })
            .filter(|tab| tab.tab_type == TabType::Terminal)
            .filter_map(|tab| {
                let reason = self.update_block_reason(tab, require_idle);
                if reason.is_none() && !require_idle {
                    return None;
                }
                let row = BusyTab {
                    tab_id: tab.id.clone(),
                    title: tab.title.clone(),
                    workspace: mux
                        .find_workspace_for_tab(&tab.id)
                        .and_then(|id| mux.get_workspace(&id))
                        .map(|workspace| workspace.name.clone())
                        .unwrap_or_else(|| "Unknown workspace".into()),
                    command: tab
                        .agent_state
                        .as_ref()
                        .and_then(|state| state.status_line.clone())
                        .unwrap_or_default(),
                };
                Some((reason, row))
            })
            .collect();
        drop(mux);
        let busy = candidates.into_iter().filter_map(|(reason, mut tab)| {
            let reason = reason.or_else(|| {
                (require_idle
                    && self
                        .chat_send_ledger
                        .has_unsettled_update_input(&tab.tab_id))
                .then_some("Input delivery has not settled")
            })?;
            tab.command = if tab.command.is_empty() {
                reason.into()
            } else {
                format!("{reason} ({})", tab.command)
            };
            Some(tab)
        });
        codeterm_update::holders::refusal(busy).map_or(Ok(()), Err)
    }

    fn update_block_reason(&self, tab: &Tab, require_idle: bool) -> Option<&'static str> {
        if require_idle && (tab.utility_command_pending || tab.pending_delivery.is_some()) {
            return Some("Input delivery has not settled");
        }
        if require_idle && super::background_work::has_active_for_tab(tab) {
            return Some("Background work is running");
        }
        if !tab.is_utility_shell() || tab.agent_booting {
            return (require_idle
                && tab.agent_state.as_ref().map(|state| state.state) != Some(TimelineState::Idle))
            .then_some("An idle agent is required by the updater settings");
        }
        match tab.shell_command_state.activity {
            ShellActivity::Running => self
                .shutdown_shell_command(tab)
                .is_none()
                .then_some("The running shell command could not be saved for rerun"),
            ShellActivity::Unknown if require_idle => Some("Shell activity could not be verified"),
            _ => None,
        }
    }

    #[cfg(not(windows))]
    fn update_holder_tab(&self, _: &HolderProcess) -> Result<HolderOwner, String> {
        Ok(HolderOwner::Foreign)
    }

    #[cfg(windows)]
    fn update_holder_tab(&self, process: &HolderProcess) -> Result<HolderOwner, String> {
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
        use windows_sys::Win32::{Foundation::FILETIME, System::Threading::*};
        let raw = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION
                    | windows_sys::Win32::Storage::FileSystem::SYNCHRONIZE,
                0,
                process.pid,
            )
        };
        if raw.is_null() {
            let error = std::io::Error::last_os_error();
            return if error.raw_os_error()
                == Some(windows_sys::Win32::Foundation::ERROR_INVALID_PARAMETER as i32)
            {
                Ok(HolderOwner::Exited)
            } else {
                log::debug!("[updater] cannot verify process {}: {error}", process.pid);
                Ok(HolderOwner::Foreign)
            };
        }
        let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
        let mut created = FILETIME::default();
        let mut exit = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        if unsafe { GetProcessTimes(raw, &mut created, &mut exit, &mut kernel, &mut user) } == 0 {
            return Err("cannot verify update holder creation time".into());
        }
        if ((created.dwHighDateTime as u64) << 32 | created.dwLowDateTime as u64) != process.created
        {
            log::warn!("[updater] process {} creation time changed", process.pid);
            return Ok(HolderOwner::Foreign);
        }
        if unsafe { WaitForSingleObject(raw, 0) } == windows_sys::Win32::Foundation::WAIT_OBJECT_0 {
            return Ok(HolderOwner::Exited);
        }
        let mux = self.mux.read();
        let pty_id = self.pty.lock().owning_pty(handle.as_raw_handle())?;
        Ok(pty_id
            .and_then(|id| {
                mux.all_tabs()
                    .find(|tab| tab.pty_id.as_ref() == Some(&id))
                    .map(|tab| tab.id.clone())
            })
            .map_or(HolderOwner::Foreign, HolderOwner::Tab))
    }
}

#[cfg(test)]
mod tests;
