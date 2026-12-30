use std::path::{Path, PathBuf};

use super::{session_window, ChatMsg};
use crate::service::ServiceContext;

const MAX_OPAQUE_FORK_CURSOR_BYTES: usize = 256;

pub fn is_valid_opaque_cursor(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_OPAQUE_FORK_CURSOR_BYTES
        && value != "latest"
        && !value
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
}

pub fn is_complete_own_assistant_row(row: &ChatMsg) -> bool {
    row.kind == "assistant"
        && row.inherited_from_session_id.is_none()
        && row.system_subtype.is_none()
        && !row.content.is_empty()
}

pub fn is_valid_fork_cursor_for_row(row: &ChatMsg, cursor: &str) -> bool {
    is_complete_own_assistant_row(row) && is_valid_opaque_cursor(cursor)
}

pub fn sanitize_row_fork_cursor(row: &mut ChatMsg) {
    let invalid = match row.fork_cursor.as_deref() {
        Some(cursor) => !is_valid_fork_cursor_for_row(row, cursor),
        None => false,
    };
    if invalid {
        row.fork_cursor = None;
    }
}

pub fn verified_row_fork_cursor(row: &ChatMsg) -> Option<&str> {
    row.fork_cursor
        .as_deref()
        .filter(|cursor| is_valid_fork_cursor_for_row(row, cursor))
}

pub fn slice_inherited_prefix_by_cursor(
    mut messages: Vec<ChatMsg>,
    cursor: &str,
) -> Result<Vec<ChatMsg>, String> {
    if !is_valid_opaque_cursor(cursor) {
        return Err(format!(
            "invalid_cursor: '{cursor}' is not a valid opaque assistant fork cursor"
        ));
    }
    let mut all_cursor_matches = 0usize;
    let mut assistant_matches = Vec::new();
    for (idx, row) in messages.iter().enumerate() {
        if row.fork_cursor.as_deref() == Some(cursor) {
            all_cursor_matches += 1;
            if is_complete_own_assistant_row(row) {
                assistant_matches.push(idx);
            }
        }
    }
    if all_cursor_matches == 0 {
        return Err(format!(
            "cursor_missing: verified assistant fork cursor '{cursor}' is absent from bounded history"
        ));
    }
    if all_cursor_matches > 1 || assistant_matches.len() > 1 {
        return Err(format!(
            "cursor_ambiguous: verified assistant fork cursor '{cursor}' matched multiple rows"
        ));
    }
    let [idx] = assistant_matches.as_slice() else {
        return Err(format!(
            "cursor_not_assistant: fork cursor '{cursor}' is not a complete own assistant boundary"
        ));
    };
    messages.truncate(*idx + 1);
    Ok(messages)
}

fn inherited_source(own_missing: bool, source: Option<&str>) -> Option<&str> {
    source.filter(|id| own_missing && !id.is_empty())
}

fn tab_fork_cursor(tab: &crate::multiplexer::types::Tab) -> Option<String> {
    tab.agent_runtime_config
        .as_ref()
        .and_then(|config| config.get("forkCursor"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|cursor| !cursor.is_empty())
        .map(str::to_owned)
}

enum HistorySource {
    Own,
    Inherited { session_id: String, path: PathBuf },
    Unavailable,
}

fn history_source(
    svc: &ServiceContext,
    tab_id: &str,
    provider_id: &str,
    cwd: &str,
    session_id: &str,
    own_path: &Path,
) -> HistorySource {
    let (source, has_fork_cursor, store_binding) = {
        let mux = svc.mux.read();
        let tab = mux
            .get_tab(tab_id)
            .filter(|tab| tab.agent_session_id.as_deref() == Some(session_id));
        (
            tab.and_then(|tab| tab.fork_source_session_id.clone()),
            tab.is_some_and(|tab| tab_fork_cursor(tab).is_some()),
            tab.and_then(|tab| {
                tab.restorable_launch
                    .session_store
                    .as_ref()
                    .filter(|store| store.provider == provider_id)
                    .cloned()
            }),
        )
    };
    let own_missing = std::fs::metadata(own_path)
        .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound);
    let Some(source) = inherited_source(own_missing, source.as_deref()) else {
        return HistorySource::Own;
    };
    if has_fork_cursor {
        // Cursor forks must never fall back to full inherited PTY/JSONL parent history.
        return HistorySource::Unavailable;
    }
    let store_env =
        crate::service::agent_runtime::session_store::overlay_for_binding(store_binding.as_ref())
            .or_else(|| {
                crate::service::agent_runtime::session_store::default_overlay_for_provider(
                    svc,
                    provider_id,
                )
            });
    codeterm_plugin::provider_account::with_store_environment(store_env, || {
        svc.agent_registry
            .with_provider(provider_id, |provider| {
                provider.session_jsonl_path(cwd, source)
            })
            .flatten()
    })
    .map_or(HistorySource::Unavailable, |path| {
        HistorySource::Inherited {
            session_id: source.to_owned(),
            path,
        }
    })
}

fn mark_inherited(messages: Vec<ChatMsg>, source: &str) -> Vec<ChatMsg> {
    messages
        .into_iter()
        .map(|mut message| {
            message.inherited_from_session_id = Some(source.to_owned());
            message.interactive.clear();
            message
        })
        .collect()
}

pub(super) fn stored_inherited_messages(
    svc: &ServiceContext,
    tab_id: &str,
    since: usize,
) -> Result<Option<(Vec<ChatMsg>, usize)>, String> {
    Ok(stored_inherited_window(svc, tab_id, since)?.map(|(rows, total, _)| (rows, total)))
}

fn stored_inherited_window(
    svc: &ServiceContext,
    tab_id: &str,
    since: usize,
) -> Result<Option<(Vec<ChatMsg>, usize, bool)>, String> {
    let tab = {
        let mux = svc.mux.read();
        mux.get_tab(tab_id).cloned().ok_or("Tab not found")?
    };
    let Some(provider_id) = tab.agent_type.as_deref() else {
        return Ok(None);
    };
    let Some(own_session) = tab.agent_session_id.as_deref().filter(|id| !id.is_empty()) else {
        return Ok(None);
    };
    let Some(source_session) = tab
        .fork_source_session_id
        .as_deref()
        .filter(|id| !id.is_empty() && *id != own_session)
    else {
        return Ok(None);
    };
    let Some(provider) = svc.agent_registry.provider_arc(provider_id) else {
        return Ok(None);
    };
    if !provider
        .agent_runtime()
        .is_some_and(|capability| capability.stored_history)
    {
        return Ok(None);
    }
    let cwd = tab.cwd.as_deref().unwrap_or_default();
    let fork_cursor = tab_fork_cursor(&tab);
    let launch_profile = crate::service::agent_runtime::launch_profile::of_tab(&tab);
    let store_binding = tab.restorable_launch.session_store.as_ref();
    if let Some(store) = store_binding {
        if store.provider != provider_id
            || (store.profile.is_some() && store.profile != launch_profile)
        {
            return Err(
                "store_mismatch: tab session store disagrees with provider or launch profile"
                    .into(),
            );
        }
    }
    let is_isolated_account = tab
        .restorable_launch
        .account_id
        .as_deref()
        .is_some_and(|id| !id.is_empty() && id != "default");
    if fork_cursor.is_some() && is_isolated_account && store_binding.is_none() {
        return Err(
            "store_unavailable: isolated-account cursor fork lacks exact session store binding"
                .into(),
        );
    }
    let store_env = match store_binding {
        Some(store) => {
            crate::service::agent_runtime::session_store::overlay_for_binding(Some(store))
        }
        None if fork_cursor.is_some() || is_isolated_account => None,
        None => crate::service::agent_runtime::session_store::default_overlay_for_provider(
            svc,
            provider_id,
        ),
    };

    let inherited = codeterm_plugin::provider_account::with_store_environment(store_env, || {
        if let Some(own_path) = provider.session_file_path_checked(cwd, own_session)? {
            if own_path.try_exists().map_err(|error| error.to_string())? {
                return Ok::<Option<(Vec<ChatMsg>, bool)>, String>(None);
            }
        }
        let Some(source_path) = provider.session_file_path_checked(cwd, source_session)? else {
            return if fork_cursor.is_some() {
                Err("source_transcript_unavailable: inherited fork source transcript is unavailable".into())
            } else {
                Ok(Some((Vec::new(), false)))
            };
        };
        if !source_path
            .try_exists()
            .map_err(|error| error.to_string())?
        {
            return if fork_cursor.is_some() {
                Err(format!(
                    "source_transcript_unavailable: inherited fork source transcript is missing for session '{source_session}'"
                ))
            } else {
                Ok(Some((Vec::new(), false)))
            };
        }
        let Some((projected, start_offset)) =
            super::runtime_stored::archived_window(svc, provider_id, cwd, source_session)?
        else {
            return if fork_cursor.is_some() {
                Err("source_transcript_unavailable: bounded stored history is unavailable".into())
            } else {
                Ok(Some((Vec::new(), false)))
            };
        };
        let scoped = match fork_cursor.as_deref() {
            Some(cursor) => slice_inherited_prefix_by_cursor(projected, cursor)?,
            None => projected,
        };
        Ok(Some((
            mark_inherited(scoped, source_session),
            start_offset > 0,
        )))
    })?;

    let Some((messages, lost)) = inherited else {
        return Ok(None);
    };
    let total = messages.len();
    Ok(Some((
        messages.into_iter().skip(since).collect(),
        total,
        lost,
    )))
}

pub(super) fn host_inherited_messages(
    svc: &ServiceContext,
    tab_id: &str,
) -> Result<Option<(Vec<ChatMsg>, bool)>, String> {
    let tab = svc
        .mux
        .read()
        .get_tab(tab_id)
        .cloned()
        .ok_or("Tab not found")?;
    let (Some(provider), Some(session), Some(parent)) = (
        tab.agent_type.as_deref(),
        tab.agent_session_id.as_deref(),
        tab.fork_source_session_id.as_deref(),
    ) else {
        return Ok(None);
    };
    if parent.is_empty() || parent == session {
        return Ok(None);
    }
    let invocation = crate::service::provider_accounts::recorded_invocation(
        svc,
        provider,
        tab.restorable_launch.account_id.as_deref(),
        tab.restorable_launch.account_namespace.as_deref(),
    )?;
    let result = codeterm_plugin::provider_account::with_context(
        invocation,
        || -> Result<Option<(Vec<ChatMsg>, bool)>, String> {
            if let Some((rows, _, lost)) = stored_inherited_window(svc, tab_id, 0)? {
                return Ok(Some((rows, lost)));
            }
            let cwd = tab.cwd.as_deref().unwrap_or_default();
            let own_path = svc
                .agent_registry
                .with_provider(provider, |agent| agent.session_jsonl_path(cwd, session))
                .flatten();
            let Some(own_path) = own_path else {
                return Ok(None);
            };
            match history_source(svc, tab_id, provider, cwd, session, &own_path) {
                HistorySource::Own => Ok(None),
                HistorySource::Unavailable => Err("Inherited fork source is unavailable".into()),
                HistorySource::Inherited { session_id, path } => {
                    let snapshot = session_window::snapshot(&svc.agent_registry, provider, &path);
                    Ok(Some((
                        mark_inherited(snapshot.messages, &session_id),
                        snapshot.start_offset > 0,
                    )))
                }
            }
        },
    )?;
    let Some((mut rows, mut lost)) = result else {
        return Ok(None);
    };
    rows.retain(|row| {
        if matches!(
            row.timeline_marker,
            Some(crate::agent::chat_types::ChatTimelineMarker::HistoryGap { .. })
        ) {
            lost = true;
            false
        } else {
            true
        }
    });
    Ok(Some((rows, lost)))
}

pub fn snapshot(
    svc: &ServiceContext,
    tab_id: &str,
    provider_id: &str,
    cwd: &str,
    session_id: &str,
    own_path: &Path,
) -> session_window::SessionSnapshot {
    let (source, source_path) =
        match history_source(svc, tab_id, provider_id, cwd, session_id, own_path) {
            HistorySource::Own => {
                return session_window::snapshot(&svc.agent_registry, provider_id, own_path)
            }
            HistorySource::Unavailable => return session_window::SessionSnapshot::default(),
            HistorySource::Inherited { session_id, path } => (session_id, path),
        };
    let inherited = session_window::snapshot(&svc.agent_registry, provider_id, &source_path);
    log::debug!(
        "[tab_chat.fork_history] tab={tab_id} session={session_id} inherited_from={source}"
    );
    // Source offsets and observations must never become fork cursors or delivery evidence.
    session_window::SessionSnapshot {
        messages: mark_inherited(inherited.messages, &source),
        ..Default::default()
    }
}

pub(super) fn messages(
    svc: &ServiceContext,
    tab_id: &str,
    provider_id: &str,
    cwd: &str,
    session_id: &str,
    since: usize,
) -> Result<(Vec<ChatMsg>, usize), String> {
    let path = svc
        .agent_registry
        .with_provider(provider_id, |provider| {
            (!provider.uses_structured_chat())
                .then(|| provider.session_jsonl_path(cwd, session_id))
                .flatten()
        })
        .flatten();
    let Some(path) = path else {
        return super::session_chat_snapshot(svc, provider_id, cwd, session_id, since);
    };
    let tails = &svc.chat_registry.tail_cache;
    let source = history_source(svc, tab_id, provider_id, cwd, session_id, &path);
    if matches!(source, HistorySource::Own) {
        match std::fs::metadata(&path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok((Vec::new(), 0));
            }
            Err(error) => return Err(format!("{}: {error}", path.display())),
            Ok(_) => {}
        }
    }
    let messages = match source {
        HistorySource::Own => {
            tails
                .jsonl_tail(
                    &svc.agent_registry,
                    provider_id,
                    &path,
                    &format!("tab:{tab_id}"),
                )?
                .0
        }
        HistorySource::Unavailable => Vec::new(),
        HistorySource::Inherited {
            session_id: source,
            path,
        } => mark_inherited(
            tails
                .jsonl_tail(
                    &svc.agent_registry,
                    provider_id,
                    &path,
                    &format!("tab:{tab_id}/inherited:{source}"),
                )?
                .0,
            &source,
        ),
    };
    let total = messages.len();
    Ok((
        messages
            .into_iter()
            .skip(since)
            .map(ChatMsg::with_segments)
            .collect(),
        total,
    ))
}

#[cfg(test)]
mod tests;
