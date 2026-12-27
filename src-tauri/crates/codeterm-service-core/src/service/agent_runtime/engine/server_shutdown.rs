use super::super::{authority, capture, cli_exception, environment, login};
use super::*;

pub struct PendingAgentShutdown {
    sessions: Vec<(String, String, Arc<Process>, Option<String>)>,
}

/// Immediately sends termination to every owned agent process handle/group (Windows Job
/// Object or Unix process group) without waiting, even when the wait budget is zero.
pub fn kill_all_for_server_exit(svc: &ServiceContext) -> PendingAgentShutdown {
    let sessions: Vec<_> = SESSIONS
        .lock()
        .iter()
        .map(|(tab, session)| (tab.clone(), session.clone()))
        .collect();
    let owned: Vec<_> = sessions
        .into_iter()
        .filter(|(id, session)| {
            let context = session.context.lock().clone();
            svc.mux.read().get_tab(id).is_some_and(|tab| {
                tab.agent_type.as_deref() == Some(session.provider.as_str())
                    && tab.session_binding_nonce.as_deref() == Some(context.binding_nonce.as_str())
            })
        })
        .collect();
    let mut pending = Vec::new();
    for (tab, session) in owned {
        session.recovery.cancel();
        cancel_stop_retry(svc, &tab);
        session.gate.close();
        if let Some(process) = session.process.close() {
            let terminate_error = process.force_terminate_tree().err().map(|e| e.to_string());
            pending.push((
                tab.clone(),
                session.provider.clone(),
                process,
                terminate_error,
            ));
        }
        {
            let mut active = SESSIONS.lock();
            if active
                .get(&tab)
                .is_some_and(|current| Arc::ptr_eq(current, &session))
            {
                active.remove(&tab);
            }
        }
        authority::revoke(&tab);
        environment::revoke(&tab);
        capture::revoke(&tab);
        let _ = cli_exception::revoke(&tab);
        login::forget(&session);
    }
    PendingAgentShutdown { sessions: pending }
}

impl PendingAgentShutdown {
    /// Waits in parallel up to `timeout` for every killed agent process to confirm exit,
    /// returning only the sessions whose exit could not be confirmed.
    pub fn wait_bounded(self, timeout: Duration) -> Vec<String> {
        if self.sessions.is_empty() {
            return Vec::new();
        }
        if timeout.is_zero() {
            return self
                .sessions
                .into_iter()
                .filter_map(|(tab, provider, process, err)| {
                    format_unconfirmed_agent_exit(
                        &tab,
                        &provider,
                        process.terminated(),
                        err.as_deref(),
                    )
                })
                .collect();
        }
        let finish = || {
            crate::async_runtime::block_on(async move {
                let deadline = tokio::time::Instant::now() + timeout;
                let mut waits = tokio::task::JoinSet::new();
                for (tab, provider, process, terminate_error) in self.sessions {
                    waits.spawn(async move {
                        let exited = process.wait_ended(deadline).await;
                        format_unconfirmed_agent_exit(
                            &tab,
                            &provider,
                            exited,
                            terminate_error.as_deref(),
                        )
                    });
                }
                let mut leftovers = Vec::new();
                while let Some(result) = waits.join_next().await {
                    match result {
                        Ok(Some(leftover)) => leftovers.push(leftover),
                        Ok(None) => {}
                        Err(error) => {
                            leftovers.push(format!("Agent runtime exit wait failed: {error}"))
                        }
                    }
                }
                leftovers
            })
        };
        match tokio::runtime::Handle::try_current() {
            Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
                tokio::task::block_in_place(finish)
            }
            Ok(_) => self
                .sessions
                .into_iter()
                .filter_map(|(tab, provider, process, err)| {
                    format_unconfirmed_agent_exit(
                        &tab,
                        &provider,
                        process.terminated(),
                        err.as_deref(),
                    )
                })
                .collect(),
            Err(_) => finish(),
        }
    }
}

fn format_unconfirmed_agent_exit(
    tab: &str,
    provider: &str,
    terminated: bool,
    terminate_error: Option<&str>,
) -> Option<String> {
    if terminated {
        return None;
    }
    match terminate_error {
        Some(error) => Some(format!(
            "Agent runtime {tab} ({provider}) exit unconfirmed (force-terminate error: {error})"
        )),
        None => Some(format!(
            "Agent runtime {tab} ({provider}) exit unconfirmed before shutdown deadline"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn confirmed_exit_produces_no_leftover_even_if_force_terminate_raced_with_exit() {
        assert_eq!(
            format_unconfirmed_agent_exit(
                "tab-1",
                "fixture",
                true,
                Some("Owned process group leader identity changed"),
            ),
            None
        );
        let err = format_unconfirmed_agent_exit("tab-1", "fixture", false, Some("EPERM")).unwrap();
        assert!(err.contains("tab-1"));
        assert!(err.contains("EPERM"));
        let deadline = format_unconfirmed_agent_exit("tab-2", "fixture", false, None).unwrap();
        assert!(deadline.contains("tab-2"));
        assert!(deadline.contains("shutdown deadline"));
    }
}
