use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use super::{session_window, ChatMsg};
use crate::service::ServiceContext;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedAssistantCursor {
    pub session_id: String,
    pub cursor_uuid: String,
    pub message_id: Option<String>,
    pub record_index: usize,
    pub prefix_record_count: usize,
}

pub fn is_native_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    bytes.iter().enumerate().all(|(idx, byte)| match idx {
        8 | 13 | 18 | 23 => *byte == b'-',
        _ => byte.is_ascii_hexdigit(),
    })
}

fn non_empty_str<'a>(value: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(|entry| entry.as_str())
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

fn is_image_display_metadata(text: &str) -> bool {
    let trimmed = text.trim();
    trimmed.starts_with("[Image: original ")
        && trimmed.contains(", displayed at ")
        && trimmed.ends_with(']')
}

fn is_tool_result_only_user_record(raw: &serde_json::Value) -> bool {
    if raw.get("type").and_then(serde_json::Value::as_str) != Some("user") {
        return false;
    }
    if raw.get("isCompactSummary").and_then(serde_json::Value::as_bool) == Some(true) {
        return false;
    }
    let msg = raw
        .get("message")
        .filter(|entry| entry.is_object())
        .unwrap_or(raw);
    let Some(blocks) = msg.get("content").and_then(serde_json::Value::as_array) else {
        return false;
    };
    if blocks.is_empty() {
        return false;
    }
    let mut saw_tool_result = false;
    for block in blocks {
        let Some(kind) = block.get("type").and_then(serde_json::Value::as_str) else {
            return false;
        };
        if kind == "tool_result" {
            saw_tool_result = true;
            continue;
        }
        if kind == "text" {
            if let Some(text) = block.get("text").and_then(serde_json::Value::as_str) {
                if text.trim().is_empty() || is_image_display_metadata(text) {
                    continue;
                }
            }
        }
        return false;
    }
    saw_tool_result
}

struct AssistantStats {
    has_text: bool,
    has_tool_use: bool,
    msg_id: Option<String>,
    synthetic_model: bool,
    tool_use_stop_reason: bool,
}

fn assistant_stats(raw: &serde_json::Value) -> AssistantStats {
    let raw_msg = raw.get("message").filter(|entry| entry.is_object());
    let msg = raw_msg.unwrap_or(raw);
    let msg_id = raw_msg.and_then(|entry| non_empty_str(entry, "id")).map(str::to_owned);
    let synthetic_model = raw_msg
        .and_then(|entry| entry.get("model"))
        .and_then(serde_json::Value::as_str)
        == Some("<synthetic>");
    let tool_use_stop_reason = raw_msg
        .and_then(|entry| entry.get("stop_reason"))
        .and_then(serde_json::Value::as_str)
        == Some("tool_use");
    let Some(content) = msg.get("content") else {
        return AssistantStats {
            has_text: false,
            has_tool_use: false,
            msg_id,
            synthetic_model,
            tool_use_stop_reason,
        };
    };
    if let Some(text) = content.as_str() {
        return AssistantStats {
            has_text: !text.is_empty(),
            has_tool_use: false,
            msg_id,
            synthetic_model,
            tool_use_stop_reason,
        };
    }
    let Some(blocks) = content.as_array() else {
        return AssistantStats {
            has_text: false,
            has_tool_use: false,
            msg_id,
            synthetic_model,
            tool_use_stop_reason,
        };
    };
    let mut has_text = false;
    let mut has_tool_use = false;
    for block in blocks {
        match block.get("type").and_then(serde_json::Value::as_str) {
            Some("tool_use") => has_tool_use = true,
            Some("text") => {
                if block
                    .get("text")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|text| !text.is_empty())
                {
                    has_text = true;
                }
            }
            _ => {}
        }
    }
    AssistantStats {
        has_text,
        has_tool_use,
        msg_id,
        synthetic_model,
        tool_use_stop_reason,
    }
}

pub fn verify_native_assistant_cursor_jsonl(
    session_id: &str,
    jsonl: &str,
    cursor_uuid: &str,
) -> Result<VerifiedAssistantCursor, String> {
    if session_id.trim().is_empty() {
        return Err("session_mismatch: source session id is empty".into());
    }
    if !is_native_uuid(cursor_uuid) {
        return Err(format!(
            "invalid_cursor: '{cursor_uuid}' is not a verified native assistant UUID"
        ));
    }
    let mut records = Vec::new();
    for (line_no, line) in jsonl.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let value: serde_json::Value = serde_json::from_str(trimmed).map_err(|error| {
            format!(
                "corrupt_transcript: invalid JSONL record at line {}: {error}",
                line_no + 1
            )
        })?;
        let record_sid = non_empty_str(&value, "sessionId")
            .or_else(|| non_empty_str(&value, "session_id"));
        if let Some(sid) = record_sid {
            if sid != session_id {
                return Err(format!(
                    "session_mismatch: transcript record belongs to session '{sid}', expected '{session_id}'"
                ));
            }
        }
        records.push(value);
    }

    let mut all_uuid_matches = Vec::new();
    let mut non_sidechain_uuid_counts: HashMap<String, usize> = HashMap::new();
    let mut by_uuid: HashMap<String, usize> = HashMap::new();
    let mut msg_ids_with_tool_use: HashSet<String> = HashSet::new();
    let mut last_text_index_by_msg_id: HashMap<String, usize> = HashMap::new();
    let mut has_chain_links = false;
    let mut active_leaf_uuid: Option<String> = None;

    for (idx, raw) in records.iter().enumerate() {
        let uuid = non_empty_str(raw, "uuid");
        if uuid == Some(cursor_uuid) {
            all_uuid_matches.push(idx);
        }
        if raw.get("isSidechain").and_then(serde_json::Value::as_bool) == Some(true) {
            continue;
        }
        let kind = raw.get("type").and_then(serde_json::Value::as_str);
        if let Some(id) = uuid {
            *non_sidechain_uuid_counts.entry(id.to_owned()).or_insert(0) += 1;
            if kind != Some("progress") {
                by_uuid.insert(id.to_owned(), idx);
                let has_parent = non_empty_str(raw, "parentUuid").is_some()
                    || non_empty_str(raw, "logicalParentUuid").is_some();
                if has_parent {
                    has_chain_links = true;
                }
                let is_chain_node = matches!(kind, Some("user" | "assistant" | "attachment"))
                    || (kind == Some("system")
                        && raw.get("subtype").and_then(serde_json::Value::as_str)
                            == Some("compact_boundary"));
                if is_chain_node && has_parent {
                    active_leaf_uuid = Some(id.to_owned());
                }
            }
        }
        if kind == Some("assistant")
            && raw.get("isMeta").and_then(serde_json::Value::as_bool) != Some(true)
            && raw
                .get("parent_tool_use_id")
                .is_none_or(serde_json::Value::is_null)
        {
            let stats = assistant_stats(raw);
            if let Some(mid) = stats.msg_id {
                if stats.has_tool_use || stats.tool_use_stop_reason {
                    msg_ids_with_tool_use.insert(mid.clone());
                }
                if stats.has_text {
                    last_text_index_by_msg_id.insert(mid, idx);
                }
            }
        }
    }

    if all_uuid_matches.is_empty() {
        return Err(format!(
            "cursor_missing: native assistant UUID '{cursor_uuid}' was not found in session '{session_id}'"
        ));
    }
    if all_uuid_matches.len() > 1
        || non_sidechain_uuid_counts.get(cursor_uuid).copied().unwrap_or(0) > 1
    {
        return Err(format!(
            "cursor_ambiguous: native assistant UUID '{cursor_uuid}' appears multiple times in session '{session_id}'"
        ));
    }

    let target_idx = all_uuid_matches[0];
    let target = &records[target_idx];
    if target.get("isSidechain").and_then(serde_json::Value::as_bool) == Some(true)
        || target.get("isMeta").and_then(serde_json::Value::as_bool) == Some(true)
        || target
            .get("parent_tool_use_id")
            .is_some_and(|value| !value.is_null())
    {
        return Err(format!(
            "cursor_synthetic_or_meta: cursor '{cursor_uuid}' belongs to a sidechain, meta, or subagent record"
        ));
    }
    if target.get("type").and_then(serde_json::Value::as_str) != Some("assistant") {
        return Err(format!(
            "cursor_not_assistant: cursor '{cursor_uuid}' is not a persisted assistant message"
        ));
    }

    if has_chain_links {
        if let Some(leaf) = active_leaf_uuid {
            let mut active_chain = HashSet::new();
            let mut current = Some(leaf);
            while let Some(node_uuid) = current {
                if !active_chain.insert(node_uuid.clone()) {
                    break;
                }
                let Some(&node_idx) = by_uuid.get(&node_uuid) else {
                    break;
                };
                let node = &records[node_idx];
                current = non_empty_str(node, "parentUuid")
                    .or_else(|| non_empty_str(node, "logicalParentUuid"))
                    .map(str::to_owned);
            }
            if !active_chain.contains(cursor_uuid) {
                return Err(format!(
                    "cursor_stale_or_off_branch: cursor '{cursor_uuid}' is not on the active branch of session '{session_id}'"
                ));
            }
        }
    }

    let stats = assistant_stats(target);
    if stats.synthetic_model {
        return Err(format!(
            "cursor_synthetic_or_meta: cursor '{cursor_uuid}' is a synthetic assistant message"
        ));
    }
    if stats.tool_use_stop_reason || stats.has_tool_use || !stats.has_text {
        return Err(format!(
            "cursor_partial_or_incomplete: cursor '{cursor_uuid}' is not a complete assistant text boundary"
        ));
    }
    if let Some(ref mid) = stats.msg_id {
        if msg_ids_with_tool_use.contains(mid)
            || last_text_index_by_msg_id.get(mid) != Some(&target_idx)
        {
            return Err(format!(
                "cursor_partial_or_incomplete: cursor '{cursor_uuid}' is an incomplete block of assistant message '{mid}'"
            ));
        }
    }
    for next in &records[target_idx + 1..] {
        if next.get("isSidechain").and_then(serde_json::Value::as_bool) == Some(true)
            || next.get("isMeta").and_then(serde_json::Value::as_bool) == Some(true)
        {
            continue;
        }
        let next_type = next.get("type").and_then(serde_json::Value::as_str);
        if matches!(next_type, Some("progress" | "system")) {
            continue;
        }
        if is_tool_result_only_user_record(next) {
            return Err(format!(
                "cursor_partial_or_incomplete: cursor '{cursor_uuid}' precedes a tool_result continuation"
            ));
        }
        break;
    }

    Ok(VerifiedAssistantCursor {
        session_id: session_id.to_owned(),
        cursor_uuid: cursor_uuid.to_owned(),
        message_id: stats.msg_id,
        record_index: target_idx,
        prefix_record_count: target_idx + 1,
    })
}

pub fn verify_native_assistant_cursor_in_file(
    path: &Path,
    session_id: &str,
    cursor_uuid: &str,
) -> Result<VerifiedAssistantCursor, String> {
    let jsonl = std::fs::read_to_string(path).map_err(|error| {
        format!(
            "source_transcript_unavailable: cannot read transcript {}: {error}",
            path.display()
        )
    })?;
    verify_native_assistant_cursor_jsonl(session_id, &jsonl, cursor_uuid)
}

pub fn slice_inherited_prefix_by_cursor(
    mut messages: Vec<ChatMsg>,
    cursor_uuid: &str,
) -> Result<Vec<ChatMsg>, String> {
    if !is_native_uuid(cursor_uuid) {
        return Err(format!(
            "invalid_cursor: '{cursor_uuid}' is not a verified native assistant UUID"
        ));
    }
    let matches: Vec<usize> = messages
        .iter()
        .enumerate()
        .filter_map(|(idx, row)| {
            (row.kind == "assistant"
                && (row.tool_flow_id.as_deref() == Some(cursor_uuid) || row.id == cursor_uuid))
                .then_some(idx)
        })
        .collect();
    match matches.as_slice() {
        [] => Err(format!(
            "cursor_missing: native assistant UUID '{cursor_uuid}' is absent from projected history"
        )),
        [idx] => {
            messages.truncate(*idx + 1);
            Ok(messages)
        }
        _ => Err(format!(
            "cursor_ambiguous: native assistant UUID '{cursor_uuid}' matched multiple projected rows"
        )),
    }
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
    let (source, store_binding) = {
        let mux = svc.mux.read();
        let tab = mux
            .get_tab(tab_id)
            .filter(|tab| tab.agent_session_id.as_deref() == Some(session_id));
        (
            tab.and_then(|tab| tab.fork_source_session_id.clone()),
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
    let tab = {
        let mux = svc.mux.read();
        mux.get_tab(tab_id).cloned().ok_or("Tab not found")?
    };
    let Some(provider_id) = tab.agent_type.as_deref() else {
        return Ok(None);
    };
    let Some(own_session) = tab
        .agent_session_id
        .as_deref()
        .filter(|id| !id.is_empty())
    else {
        return Ok(None);
    };
    let Some(source_session) = tab
        .fork_source_session_id
        .as_deref()
        .filter(|id| !id.is_empty())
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
    let store_env = crate::service::agent_runtime::session_store::overlay_for_binding(
        tab.restorable_launch
            .session_store
            .as_ref()
            .filter(|store| store.provider == provider_id),
    )
    .or_else(|| {
        crate::service::agent_runtime::session_store::default_overlay_for_provider(svc, provider_id)
    });

    let inherited = codeterm_plugin::provider_account::with_store_environment(store_env, || {
        if let Some(own_path) = provider.session_file_path_checked(cwd, own_session)? {
            if own_path.try_exists().map_err(|error| error.to_string())? {
                return Ok::<Option<Vec<ChatMsg>>, String>(None);
            }
        }
        let Some(source_path) = provider.session_file_path_checked(cwd, source_session)? else {
            return if fork_cursor.is_some() {
                Err("source_transcript_unavailable: inherited fork source transcript is unavailable".into())
            } else {
                Ok(Some(Vec::new()))
            };
        };
        if !source_path.try_exists().map_err(|error| error.to_string())? {
            return if fork_cursor.is_some() {
                Err(format!(
                    "source_transcript_unavailable: inherited fork source transcript is missing for session '{source_session}'"
                ))
            } else {
                Ok(Some(Vec::new()))
            };
        }
        let raw_jsonl = std::fs::read_to_string(&source_path)
            .map_err(|error| format!("source_transcript_unavailable: {}: {error}", source_path.display()))?;
        if let Some(cursor) = fork_cursor.as_deref() {
            verify_native_assistant_cursor_jsonl(source_session, &raw_jsonl, cursor)?;
        }
        let projected = provider.runtime_stored_history(source_session, &raw_jsonl)?;
        let scoped = match fork_cursor.as_deref() {
            Some(cursor) => slice_inherited_prefix_by_cursor(projected, cursor)?,
            None => projected,
        };
        Ok(Some(mark_inherited(scoped, source_session)))
    })?;

    let Some(messages) = inherited else {
        return Ok(None);
    };
    let total = messages.len();
    Ok(Some((
        messages
            .into_iter()
            .skip(since)
            .map(ChatMsg::with_segments)
            .collect(),
        total,
    )))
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
