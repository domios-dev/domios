use crate::{
    multiplexer::types::{Tab, TabBacking},
    service::ServiceContext,
};

#[derive(Debug, PartialEq, Eq)]
pub enum SnapshotSource {
    Stored,
    Live,
    Waking,
}

pub struct SnapshotState {
    pub frozen: bool,
    pub runtime_requested: bool,
    pub runtime_present: bool,
    pub has_session: bool,
}

pub fn runtime_backing_provider(svc: &ServiceContext, tab: &Tab) -> Option<String> {
    if tab.restorable_launch.execution_mode.is_some() || live_terminal(svc, tab) {
        return None;
    }
    if let Some(provider) = tab.agent_type.as_deref() {
        if crate::service::agent_runtime::engine::requested(svc, provider) {
            return Some(provider.to_owned());
        }
    }
    if let TabBacking::ChatBackend { plugin_id, .. } = &tab.backing {
        if crate::service::agent_runtime::engine::requested(svc, plugin_id) {
            return Some(plugin_id.clone());
        }
    }
    None
}

fn live_terminal(svc: &ServiceContext, tab: &Tab) -> bool {
    if !matches!(tab.backing, TabBacking::Pty)
        || tab.frozen
        || tab.slept_at_ms.is_some()
        || tab.agent_booting
        || tab
            .close_restore
            .as_ref()
            .is_some_and(|closed| closed.stopped)
        || bound_runtime(tab)
    {
        return false;
    }
    tab.pty_id
        .as_deref()
        .and_then(|id| svc.pty.lock().get_session(id))
        .is_some_and(|session| session.child_exit_code().is_none())
}

fn bound_runtime(tab: &Tab) -> bool {
    crate::service::agent_runtime::engine::for_tab(&tab.id).is_some_and(|session| {
        let context = session.context.lock().clone();
        session.provider == tab.agent_type.as_deref().unwrap_or_default()
            && context.tab_id == tab.id
            && context.thread_id == tab.agent_session_id
            && Some(context.binding_nonce.as_str()) == tab.session_binding_nonce.as_deref()
            && session.account_id()
                == tab
                    .restorable_launch
                    .account_id
                    .as_deref()
                    .unwrap_or("default")
    })
}

pub fn runtime_backing_session(tab: &Tab, provider: &str) -> Option<String> {
    if tab.agent_type.as_deref() == Some(provider) {
        if let Some(session) = tab.agent_session_id.as_deref().filter(|id| !id.is_empty()) {
            return Some(session.to_owned());
        }
    }
    if let TabBacking::ChatBackend {
        plugin_id,
        session_id,
    } = &tab.backing
    {
        if plugin_id == provider && !session_id.is_empty() {
            return Some(session_id.clone());
        }
    }
    tab.exited_chat_recipient()
        .or_else(|| tab.resuming_exited_chat_recipient())
        .filter(|exit| exit.provider_id == provider && !exit.session_id.is_empty())
        .map(|exit| exit.session_id.clone())
}

pub fn effective_tab_provider_session(tab: &Tab) -> Option<(String, String)> {
    if let (Some(provider), Some(session)) = (
        tab.agent_type.as_deref(),
        tab.agent_session_id.as_deref().filter(|id| !id.is_empty()),
    ) {
        return Some((provider.to_owned(), session.to_owned()));
    }
    if let TabBacking::ChatBackend {
        plugin_id,
        session_id,
    } = &tab.backing
    {
        if !session_id.is_empty() {
            return Some((plugin_id.clone(), session_id.clone()));
        }
    }
    tab.exited_chat_recipient()
        .or_else(|| tab.resuming_exited_chat_recipient())
        .filter(|exit| !exit.session_id.is_empty())
        .map(|exit| (exit.provider_id.clone(), exit.session_id.clone()))
}

pub fn snapshot_source(state: SnapshotState) -> SnapshotSource {
    if state.frozen {
        SnapshotSource::Stored
    } else if !state.runtime_requested || state.runtime_present {
        SnapshotSource::Live
    } else if state.has_session {
        SnapshotSource::Stored
    } else {
        SnapshotSource::Waking
    }
}

pub fn for_tab(svc: &ServiceContext, tab_id: &str) -> Result<SnapshotSource, String> {
    let tab = svc
        .mux
        .read()
        .get_tab(tab_id)
        .cloned()
        .ok_or("Tab not found")?;
    let runtime_provider = runtime_backing_provider(svc, &tab);
    let session = match &tab.backing {
        TabBacking::ChatBackend { session_id, .. } if !session_id.is_empty() => {
            Some(session_id.as_str())
        }
        _ => tab.agent_session_id.as_deref(),
    };
    let has_session = session.is_some_and(|id| !id.is_empty())
        || runtime_provider
            .as_deref()
            .and_then(|provider| runtime_backing_session(&tab, provider))
            .is_some();
    Ok(snapshot_source(SnapshotState {
        frozen: tab.frozen,
        runtime_requested: runtime_provider.is_some(),
        runtime_present: crate::service::agent_runtime::engine::has_live_bound_session(&tab),
        has_session,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_source_covers_sleeping_pty_runtime_and_wake_states() {
        for (frozen, runtime_requested, runtime_present, has_session, expected) in [
            (true, true, false, true, SnapshotSource::Stored),
            (true, false, false, true, SnapshotSource::Stored),
            (true, true, true, true, SnapshotSource::Stored),
            (false, true, false, true, SnapshotSource::Stored),
            (false, true, false, false, SnapshotSource::Waking),
            (false, true, true, true, SnapshotSource::Live),
            (false, false, false, true, SnapshotSource::Live),
        ] {
            assert_eq!(
                snapshot_source(SnapshotState {
                    frozen,
                    runtime_requested,
                    runtime_present,
                    has_session,
                }),
                expected
            );
        }
    }
}
