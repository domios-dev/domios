use super::{
    refused, roster, snapshot, validate_current_session, BackgroundProcessAuthority,
    BackgroundProcessEntry, BackgroundProcessSnapshot, BackgroundStopDegradation,
    BackgroundStopResult,
};
use crate::service::{
    agent_runtime::{
        client_bridge,
        engine::{self, Session},
        model::RuntimeFailure,
        process::Process,
        process_boundary::{
            format_os_process_id, parse_os_process_id, wait_for_any_exit, ExitWaitCancel,
            HostMcpFilter, OsBackgroundSnapshot, SelectedBackgroundProcess, SnapshotFreshness,
        },
    },
    ServiceContext,
};
use codeterm_plugin::{
    agent_runtime::{RuntimeBackgroundProcess, RuntimeContext, MAX_BACKGROUND_PROCESSES},
    api_contracts::BackgroundProcessChild,
};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

const BRIDGE_PREFIX: &str = "bridge:";

fn host_mcp_filter(context: &RuntimeContext) -> Option<HostMcpFilter> {
    context.host_mcp.as_ref().map(|mcp| HostMcpFilter {
        command: mcp.command.clone(),
        args: mcp.args.clone(),
    })
}

/// An agent that reports its own background work is the only source for it; the process tree cannot
/// tell a command from a tool server or a hook.
pub(super) fn looks_at_processes(svc: &ServiceContext, provider: &str) -> bool {
    !svc.agent_registry
        .with_provider(provider, |provider| provider.tracks_background_work())
        .unwrap_or(false)
}

#[derive(Default)]
pub(in crate::service::agent_runtime) struct TrackedOsBackground {
    pub(super) thread_id: Option<String>,
    pub(super) entries: HashMap<(u32, u128), Vec<(u32, u128)>>,
}

impl TrackedOsBackground {
    pub(super) fn clear(&mut self) {
        self.thread_id = None;
        self.entries.clear();
    }

    pub(super) fn has_entries_for(&self, root_thread_id: &str) -> bool {
        self.thread_id.as_deref() == Some(root_thread_id) && !self.entries.is_empty()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum RefreshMode {
    /// Background watcher wake: skips OS probing during an active turn with no tracked entries
    /// and may share a short-TTL parent snapshot across concurrent runtimes.
    Background,
    /// Explicit list/stop or watched-process exit: always takes a fresh uncached OS snapshot.
    Exact,
}

impl RefreshMode {
    pub(super) fn snapshot_freshness(
        self,
        last_turn_ended_at: Option<std::time::Instant>,
    ) -> SnapshotFreshness {
        match self {
            Self::Exact => SnapshotFreshness::Exact,
            Self::Background => SnapshotFreshness::Shared {
                min_taken_at: last_turn_ended_at,
            },
        }
    }
}

pub(super) fn should_probe_os_processes(
    looks_at_os: bool,
    mode: RefreshMode,
    active_turn: bool,
    has_tracked_entries: bool,
) -> bool {
    if !looks_at_os {
        return false;
    }
    match mode {
        RefreshMode::Exact => true,
        RefreshMode::Background => !active_turn || has_tracked_entries,
    }
}

pub(super) fn reconcile_os_entries(
    root_thread_id: &str,
    active_turn: bool,
    observed: &[SelectedBackgroundProcess],
    bridge_terminals: &[(String, String, String, u32)],
    tracked: &mut TrackedOsBackground,
) -> (Vec<BackgroundProcessEntry>, HashSet<(u32, u128)>) {
    if tracked.thread_id.as_deref() != Some(root_thread_id) {
        tracked.entries.clear();
        tracked.thread_id = Some(root_thread_id.to_owned());
    }
    let previously_tracked: HashSet<(u32, u128)> = tracked
        .entries
        .iter()
        .flat_map(|(root, members)| std::iter::once(*root).chain(members.iter().copied()))
        .collect();
    let mut kept_ids = HashSet::new();
    let mut next_tracked = HashMap::new();
    let mut entries = Vec::new();
    for item in observed {
        let key = (item.pid, item.born);
        let group_previously_tracked = previously_tracked.contains(&key)
            || item
                .promoted_child
                .is_some_and(|child| previously_tracked.contains(&child))
            || item
                .children
                .iter()
                .any(|child| previously_tracked.contains(&(child.pid, child.born)));
        if active_turn && !group_previously_tracked {
            continue;
        }
        if entries.len() >= MAX_BACKGROUND_PROCESSES {
            break;
        }
        kept_ids.insert(key);
        let mut child_identities =
            Vec::with_capacity(item.children.len() + usize::from(item.promoted_child.is_some()));
        if let Some(promoted) = item.promoted_child {
            kept_ids.insert(promoted);
            child_identities.push(promoted);
        }
        let mut children = Vec::with_capacity(item.children.len());
        for child in &item.children {
            let child_key = (child.pid, child.born);
            kept_ids.insert(child_key);
            child_identities.push(child_key);
            children.push(BackgroundProcessChild {
                command: child.command.clone(),
                os_pid: Some(child.pid),
            });
        }
        next_tracked.insert(key, child_identities);
        entries.push(BackgroundProcessEntry {
            thread_id: root_thread_id.to_owned(),
            process: RuntimeBackgroundProcess {
                process_id: format_os_process_id(item.pid, item.born),
                item_id: format!("os-bg:{}:{}", item.pid, item.born),
                command: item.command.clone(),
                cwd: item.cwd.clone(),
                os_pid: Some(item.pid),
            },
            parent_os_pid: item.parent_pid,
            children: (!children.is_empty()).then_some(children),
        });
    }
    tracked.entries = next_tracked;
    for (id, command, cwd, pid) in bridge_terminals {
        if entries.len() >= MAX_BACKGROUND_PROCESSES {
            break;
        }
        let process_id = format!("{BRIDGE_PREFIX}{id}");
        if process_id.len() > 4096 || process_id.contains('\0') {
            continue;
        }
        let clean_cmd = command.replace('\0', "");
        let clean_cwd = cwd.replace('\0', "");
        entries.push(BackgroundProcessEntry {
            thread_id: root_thread_id.to_owned(),
            process: RuntimeBackgroundProcess {
                process_id: process_id.clone(),
                item_id: process_id,
                command: if clean_cmd.trim().is_empty() {
                    "Terminal".into()
                } else {
                    clean_cmd
                },
                cwd: if clean_cwd.trim().is_empty() || clean_cwd.len() > 4096 {
                    ".".into()
                } else {
                    clean_cwd
                },
                os_pid: Some(*pid),
            },
            parent_os_pid: None,
            children: None,
        });
    }
    (entries, kept_ids)
}

enum Wake {
    Stop,
    Refresh,
    WaitExited,
}

fn cancel_wait(
    wait_cancel: &mut Option<Arc<ExitWaitCancel>>,
    wait_handle: &mut Option<tokio::task::JoinHandle<()>>,
) {
    if let Some(cancel) = wait_cancel.take() {
        cancel.cancel();
    }
    *wait_handle = None;
}

pub(super) fn watch(svc: &ServiceContext, session: &Arc<Session>, process: &Arc<Process>) {
    let (svc, session, process) = (svc.clone(), session.clone(), process.clone());
    let epoch = session.context.lock().epoch;
    let mut ended = process.ended.clone();
    let mut pipe = process.client.ended();
    crate::async_runtime::spawn(async move {
        let mut wait_cancel: Option<Arc<ExitWaitCancel>> = None;
        let mut wait_handle: Option<tokio::task::JoinHandle<()>> = None;
        loop {
            if ended.borrow().is_some() || pipe.borrow().is_some() {
                break;
            }
            let wake = if let Some(handle) = wait_handle.as_mut() {
                tokio::select! {
                    biased;
                    _ = ended.changed() => Wake::Stop,
                    _ = pipe.changed() => Wake::Stop,
                    _ = process.background_changed.notified() => Wake::Refresh,
                    _ = handle => Wake::WaitExited,
                }
            } else {
                tokio::select! {
                    biased;
                    _ = ended.changed() => Wake::Stop,
                    _ = pipe.changed() => Wake::Stop,
                    _ = process.background_changed.notified() => Wake::Refresh,
                }
            };
            let mode = match wake {
                Wake::Stop => break,
                Wake::WaitExited => {
                    wait_cancel = None;
                    wait_handle = None;
                    RefreshMode::Exact
                }
                Wake::Refresh => {
                    cancel_wait(&mut wait_cancel, &mut wait_handle);
                    RefreshMode::Background
                }
            };
            let context = session.context.lock().clone();
            if context.epoch != epoch || engine::validate_binding(&svc, &session).is_err() {
                break;
            }
            let Some(root_thread_id) = context.thread_id.clone() else {
                continue;
            };
            let authority = BackgroundProcessAuthority {
                root_thread_id,
                binding_nonce: context.binding_nonce.clone(),
                epoch,
            };
            match refresh_with_handles(&svc, &session, &process, &context, &authority, mode).await {
                Ok((_, handles)) if !handles.is_empty() => match ExitWaitCancel::new() {
                    Ok(cancel) => {
                        let cancel = Arc::new(cancel);
                        let waiter_cancel = Arc::clone(&cancel);
                        let handle = tokio::task::spawn_blocking(move || {
                            wait_for_any_exit(handles, waiter_cancel);
                        });
                        wait_cancel = Some(cancel);
                        wait_handle = Some(handle);
                    }
                    Err(reason) => {
                        log::debug!(
                            "[background-work] tab={} exit waiter unavailable: {reason}",
                            context.tab_id
                        );
                    }
                },
                Ok(_) => {}
                Err(reason) => {
                    log::debug!(
                        "[background-work] tab={} os roster: {reason}",
                        context.tab_id
                    );
                }
            }
        }
        cancel_wait(&mut wait_cancel, &mut wait_handle);
        process.tracked_os_background.lock().clear();
        let context = session.context.lock().clone();
        if context.epoch == epoch {
            roster::publish(&svc, &context, None);
        }
    });
}

async fn refresh_with_handles(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    context: &RuntimeContext,
    authority: &BackgroundProcessAuthority,
    mode: RefreshMode,
) -> Result<
    (
        BackgroundProcessSnapshot,
        Vec<crate::service::agent_runtime::process_boundary::NativeMember>,
    ),
    RuntimeFailure,
> {
    let _operation = process.background_operation.lock().await;
    refresh_locked(svc, session, process, context, authority, mode).await
}

async fn refresh_locked(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    context: &RuntimeContext,
    authority: &BackgroundProcessAuthority,
    mode: RefreshMode,
) -> Result<
    (
        BackgroundProcessSnapshot,
        Vec<crate::service::agent_runtime::process_boundary::NativeMember>,
    ),
    RuntimeFailure,
> {
    validate_current_session(svc, &context.tab_id, authority, session)?;
    let active_turn_before = session.context.lock().active_turn_id.is_some();
    let has_tracked = process
        .tracked_os_background
        .lock()
        .has_entries_for(&authority.root_thread_id);
    let observed = if should_probe_os_processes(
        looks_at_processes(svc, &session.provider),
        mode,
        active_turn_before,
        has_tracked,
    ) {
        process
            .observe_background(
                host_mcp_filter(context),
                context.cwd.clone(),
                mode.snapshot_freshness(process.last_turn_ended_at()),
            )
            .await?
    } else {
        OsBackgroundSnapshot::default()
    };
    validate_current_session(svc, &context.tab_id, authority, session)?;
    let current = session.context.lock().clone();
    let active_turn = current.active_turn_id.is_some();
    let bridge_terminals = client_bridge::active_terminals(&current);
    let (entries, kept_ids) = {
        let mut tracked = process.tracked_os_background.lock();
        reconcile_os_entries(
            &authority.root_thread_id,
            active_turn,
            &observed.entries,
            &bridge_terminals,
            &mut tracked,
        )
    };
    let handles = observed
        .watch_handles
        .into_iter()
        .filter_map(|(pid, born, member)| kept_ids.contains(&(pid, born)).then_some(member))
        .collect();
    let snap = snapshot(authority, entries);
    roster::publish(svc, &current, Some(&snap));
    Ok((snap, handles))
}

pub(super) async fn list(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    context: &RuntimeContext,
    authority: &BackgroundProcessAuthority,
) -> Result<BackgroundProcessSnapshot, RuntimeFailure> {
    let (snap, _) = refresh_with_handles(
        svc,
        session,
        process,
        context,
        authority,
        RefreshMode::Exact,
    )
    .await?;
    Ok(snap)
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct PlannedOsStop {
    pub(super) targets: Vec<(u32, u128)>,
    pub(super) others: Vec<(u32, u128)>,
}

pub(super) fn plan_os_stop(
    tracked: &TrackedOsBackground,
    root_thread_id: &str,
    pid: u32,
    born: u128,
) -> Option<PlannedOsStop> {
    if tracked.thread_id.as_deref() != Some(root_thread_id) {
        return None;
    }
    let children = tracked.entries.get(&(pid, born))?;
    let mut targets = Vec::with_capacity(1 + children.len());
    targets.push((pid, born));
    targets.extend(children.iter().copied());
    let target_set: HashSet<(u32, u128)> = targets.iter().copied().collect();
    let others: Vec<(u32, u128)> = tracked
        .entries
        .iter()
        .flat_map(|(root, members)| std::iter::once(*root).chain(members.iter().copied()))
        .filter(|item| !target_set.contains(item))
        .collect();
    Some(PlannedOsStop { targets, others })
}

pub(super) async fn stop(
    svc: &ServiceContext,
    tab: &str,
    session: &Arc<Session>,
    process: &Arc<Process>,
    context: &RuntimeContext,
    authority: &BackgroundProcessAuthority,
    thread_id: &str,
    process_id: &str,
) -> Result<BackgroundStopResult, RuntimeFailure> {
    let _operation = process.background_operation.lock().await;
    validate_current_session(svc, tab, authority, session)?;
    if thread_id != authority.root_thread_id {
        return Err(RuntimeFailure::Superseded);
    }
    let cleanup = if let Some(terminal_id) = process_id.strip_prefix(BRIDGE_PREFIX) {
        client_bridge::stop_terminal(context, terminal_id)
            .await
            .map(|_| ())
            .map_err(|reason| {
                log::debug!("[background-work] tab={tab} bridge stop: {reason}");
                BackgroundStopDegradation::ExitUnconfirmed
            })
    } else if let Some((pid, born)) = parse_os_process_id(process_id) {
        let planned = {
            let tracked = process.tracked_os_background.lock();
            plan_os_stop(&tracked, &authority.root_thread_id, pid, born)
        };
        let Some(planned) = planned else {
            let _ = refresh_locked(
                svc,
                session,
                process,
                context,
                authority,
                RefreshMode::Exact,
            )
            .await;
            process.background_changed.notify_one();
            return Err(refused("Background process is not owned by this session"));
        };
        let outcome = process
            .stop_os_background(planned.targets, planned.others)
            .await;
        process
            .tracked_os_background
            .lock()
            .entries
            .remove(&(pid, born));
        outcome.map_err(|reason| {
            log::debug!("[background-work] tab={tab} os stop: {reason}");
            BackgroundStopDegradation::ExitUnconfirmed
        })
    } else {
        return Err(refused("Unknown background process id"));
    };
    let (snap, _) = refresh_locked(
        svc,
        session,
        process,
        context,
        authority,
        RefreshMode::Exact,
    )
    .await?;
    process.background_changed.notify_one();
    Ok(match cleanup {
        Ok(()) => BackgroundStopResult::Stopped { snapshot: snap },
        Err(reason) => BackgroundStopResult::Degraded { reason },
    })
}

#[cfg(test)]
mod tests;
