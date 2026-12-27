use super::{chatbackend_history, ChatMsg};

pub(super) fn read(
    svc: &crate::service::ServiceContext,
    tab_id: &str,
    since: usize,
) -> Result<(Vec<ChatMsg>, usize), String> {
    match super::runtime_stored::messages(svc, tab_id, since) {
        Ok(Some(snapshot)) => return Ok(snapshot),
        Ok(None) => {
            if let Some(snapshot) =
                super::fork_history::stored_inherited_messages(svc, tab_id, since)?
            {
                return Ok(snapshot);
            }
        }
        Err(error) => {
            if matches!(
                super::runtime_stored::StoredHistoryFailure::from_error(&error),
                Some(super::runtime_stored::StoredHistoryFailure::Missing)
            ) {
                if let Some(snapshot) =
                    super::fork_history::stored_inherited_messages(svc, tab_id, since)?
                {
                    return Ok(snapshot);
                }
            }
            return Err(error);
        }
    }
    let tab = svc
        .mux
        .read()
        .get_tab(tab_id)
        .cloned()
        .ok_or("Tab not found")?;
    let runtime = super::snapshot_source::runtime_backing_provider(svc, &tab).is_some();
    let cwd = tab.cwd.clone().unwrap_or_default();
    match tab.backing {
        crate::multiplexer::types::TabBacking::Surface(_) => Ok((Vec::new(), 0)),
        crate::multiplexer::types::TabBacking::ChatBackend {
            plugin_id,
            session_id,
        } if !runtime => {
            let path = chatbackend_history::session_path(&plugin_id, &session_id);
            let messages = match chatbackend_history::read_tail(&path)
                .map(|window| window.keep_last(super::snapshot_rows::SNAPSHOT_ROW_LIMIT))
            {
                Ok(window) => super::history_gap::bounded(
                    crate::agent::chat_types::ChatHistorySource::ChatBackend,
                    &session_id,
                    window.start_offset,
                    window.messages,
                ),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
                Err(error) => return Err(format!("Stored chat transcript: {error}")),
            };
            let count = messages.len();
            Ok((messages.into_iter().skip(since).collect(), count))
        }
        backing => {
            let (provider, session) = match backing {
                crate::multiplexer::types::TabBacking::ChatBackend {
                    plugin_id,
                    session_id,
                } => (Some(plugin_id), Some(session_id)),
                _ => (tab.agent_type.clone(), tab.agent_session_id.clone()),
            };
            match (provider, session.filter(|id| !id.is_empty())) {
                (Some(provider), Some(session)) => {
                    if runtime {
                        if let Some(capability) = svc
                            .agent_registry
                            .with_provider(&provider, |p| p.agent_runtime())
                            .flatten()
                        {
                            if let Some(rows) =
                                crate::service::agent_runtime::engine::retained_transcript(
                                    &provider,
                                    &session,
                                    &capability,
                                )
                                .map_err(|error| {
                                    super::runtime_stored::StoredHistoryFailure::Unavailable
                                        .error(error)
                                })?
                            {
                                let count = rows.len();
                                return Ok((rows.into_iter().skip(since).collect(), count));
                            }
                            if let Some(rows) =
                                crate::service::agent_runtime::transcript::fallback_rows(
                                    &provider, &session,
                                )
                                .map_err(|error| {
                                    super::runtime_stored::StoredHistoryFailure::Unavailable
                                        .error(error)
                                })?
                            {
                                let count = rows.len();
                                return Ok((rows.into_iter().skip(since).collect(), count));
                            }
                            if tab.agent_booting || tab.agent_type.is_none() {
                                return Ok((Vec::new(), 0));
                            }
                        }
                    }
                    super::fork_history::messages(svc, tab_id, &provider, &cwd, &session, since)
                }
                _ => Ok((Vec::new(), 0)),
            }
        }
    }
}
