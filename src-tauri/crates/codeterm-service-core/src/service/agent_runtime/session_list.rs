use super::engine;
use crate::agent::provider::SessionMetadata;
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::{RuntimeListedSession, RuntimeOperation, RuntimeResult};
use std::time::Duration;

fn parse_iso_unix_secs(raw: Option<&str>) -> Option<i64> {
    let raw = raw?.trim();
    if raw.is_empty() {
        return None;
    }
    if let Ok(ts) = raw.parse::<i64>() {
        return Some(if ts > 1_000_000_000_000 {
            ts / 1000
        } else {
            ts
        });
    }
    chrono::DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|dt| dt.timestamp())
}

fn is_windows_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// Normalizes Windows URI leading-slash drive paths (`/C:/...` -> `C:/...`),
/// backslashes, trailing slashes, and ASCII drive-letter casing.
pub fn normalize_workspace_path(path: &str) -> String {
    let mut normalized = path.trim().replace('\\', "/");
    if normalized.len() >= 3 {
        let bytes = normalized.as_bytes();
        if bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':' {
            normalized.remove(0);
        }
    }
    if is_windows_drive_path(&normalized) {
        let drive = normalized.as_bytes()[0].to_ascii_uppercase() as char;
        normalized.replace_range(0..1, &drive.to_string());
    }
    while normalized.len() > 1
        && normalized.ends_with('/')
        && !(normalized.len() == 3 && is_windows_drive_path(&normalized))
    {
        normalized.pop();
    }
    normalized
}

pub fn workspace_paths_match(left: &str, right: &str) -> bool {
    let left = normalize_workspace_path(left);
    let right = normalize_workspace_path(right);
    if is_windows_drive_path(&left) && is_windows_drive_path(&right) {
        left.eq_ignore_ascii_case(&right)
    } else {
        left == right
    }
}

async fn query_session_list(
    svc: &ServiceContext,
    session: &std::sync::Arc<engine::Session>,
    process: &std::sync::Arc<super::process::Process>,
    cwd: &str,
) -> Option<Vec<RuntimeListedSession>> {
    let reply = tokio::time::timeout(
        Duration::from_secs(3),
        engine::run(
            svc,
            &session.provider,
            session,
            process,
            RuntimeOperation::Control {
                thread_id: None,
                action: "listSessions".into(),
                value: serde_json::json!({ "cwd": cwd }),
            },
        ),
    )
    .await;
    match reply {
        Ok(Ok(RuntimeResult::SessionsListed { sessions, .. })) => Some(sessions),
        _ => None,
    }
}

fn supports_live_session_get(svc: &ServiceContext, provider: &str) -> bool {
    svc.agent_registry
        .with_provider(provider, |adapter| {
            let Some(cap) = adapter.agent_runtime() else {
                return false;
            };
            let Some(control) = cap.request_methods.get("control") else {
                return false;
            };
            let Some(resume) = cap.request_methods.get("resumeThread") else {
                return false;
            };
            control.iter().any(|method| resume.contains(method))
        })
        .unwrap_or(false)
}

async fn query_get_session(
    svc: &ServiceContext,
    session: &std::sync::Arc<engine::Session>,
    process: &std::sync::Arc<super::process::Process>,
    session_id: &str,
) -> Option<RuntimeListedSession> {
    let reply = tokio::time::timeout(
        Duration::from_secs(3),
        engine::run(
            svc,
            &session.provider,
            session,
            process,
            RuntimeOperation::Control {
                thread_id: None,
                action: "getSession".into(),
                value: serde_json::json!({ "sessionId": session_id }),
            },
        ),
    )
    .await;
    match reply {
        Ok(Ok(RuntimeResult::SessionsListed { sessions, .. })) => sessions
            .into_iter()
            .find(|item| item.session_id == session_id),
        _ => None,
    }
}

fn metadata_from_listed(provider: &str, item: RuntimeListedSession) -> SessionMetadata {
    let item_cwd = normalize_workspace_path(&item.cwd);
    let modified_ts = parse_iso_unix_secs(item.updated_at.as_deref());
    SessionMetadata {
        session_id: item.session_id,
        provider: provider.to_owned(),
        project_path: Some(item_cwd),
        title: item.title,
        summary: None,
        file_path: String::new(),
        transcript_path: None,
        created_ts: modified_ts,
        modified_ts,
    }
}

async fn find_live_session_owners(
    svc: &ServiceContext,
    session_id: &str,
    preferred_tab_id: Option<&str>,
    provider_filter: Option<&str>,
) -> Vec<SessionMetadata> {
    let preferred_store =
        preferred_tab_id.and_then(|tab_id| super::session_store::binding_for_tab(svc, tab_id));
    let mut candidates = engine::all_sessions();
    if let Some(target_tab) = preferred_tab_id {
        if let Some(pos) = candidates.iter().position(|(id, _)| id == target_tab) {
            let preferred = candidates.remove(pos);
            candidates.insert(0, preferred);
        }
    }
    let mut owners = Vec::new();
    let mut matched_providers = std::collections::HashSet::new();
    for (tab_id, session) in candidates {
        if let Some(filter) = provider_filter {
            if session.provider != filter {
                continue;
            }
        }
        if matched_providers.contains(&session.provider) {
            continue;
        }
        if let Some(ref target_store) = preferred_store {
            if preferred_tab_id != Some(tab_id.as_str()) {
                let candidate_store = super::session_store::binding_for_tab(svc, &tab_id);
                if candidate_store.as_ref() != Some(target_store) {
                    continue;
                }
            }
        }
        let Some(process) = session.process.lock().clone() else {
            continue;
        };
        if process.ended.borrow().is_some() {
            continue;
        }
        let Ok(_permit) = session.gate.try_acquire() else {
            continue;
        };
        let found = if supports_live_session_get(svc, &session.provider) {
            query_get_session(svc, &session, &process, session_id).await
        } else if session
            .state
            .lock()
            .session_capabilities
            .as_ref()
            .is_some_and(|caps| caps.list)
        {
            let raw_cwd = normalize_workspace_path(&session.context.lock().cwd);
            query_session_list(svc, &session, &process, &raw_cwd)
                .await
                .and_then(|items| items.into_iter().find(|item| item.session_id == session_id))
        } else {
            None
        };
        if let Some(item) = found {
            matched_providers.insert(session.provider.clone());
            owners.push(metadata_from_listed(&session.provider, item));
        }
    }
    owners
}

pub async fn find_live_session(
    svc: &ServiceContext,
    session_id: &str,
    preferred_tab_id: Option<&str>,
    provider_filter: Option<&str>,
) -> Option<SessionMetadata> {
    find_live_session_owners(svc, session_id, preferred_tab_id, provider_filter)
        .await
        .into_iter()
        .next()
}

pub async fn verify_live_session_provider(
    svc: &ServiceContext,
    tab_id: &str,
    session_id: &str,
) -> Option<String> {
    let mut owners = find_live_session_owners(svc, session_id, Some(tab_id), None)
        .await
        .into_iter()
        .map(|meta| meta.provider);
    let owner = owners.next()?;
    owners.next().is_none().then_some(owner)
}

pub async fn list_live_sessions(
    svc: &ServiceContext,
    project_path: Option<&str>,
    provider_filter: Option<&str>,
) -> Vec<SessionMetadata> {
    let mut results = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let target_cwd = project_path.map(normalize_workspace_path);

    for (_tab_id, session) in engine::all_sessions() {
        if let Some(filter) = provider_filter {
            if session.provider != filter {
                continue;
            }
        }
        let supports_list = session
            .state
            .lock()
            .session_capabilities
            .as_ref()
            .is_some_and(|caps| caps.list);
        if !supports_list {
            continue;
        }
        let Some(process) = session.process.lock().clone() else {
            continue;
        };
        let Ok(_permit) = session.gate.try_acquire() else {
            continue;
        };
        let raw_cwd = target_cwd
            .clone()
            .unwrap_or_else(|| normalize_workspace_path(&session.context.lock().cwd));
        let mut sessions = query_session_list(svc, &session, &process, &raw_cwd)
            .await
            .unwrap_or_default();
        if sessions.is_empty() && is_windows_drive_path(&raw_cwd) {
            let uri_cwd = format!("/{raw_cwd}");
            if let Some(fallback) = query_session_list(svc, &session, &process, &uri_cwd).await {
                sessions = fallback;
            }
        }
        for item in sessions {
            let item_cwd = normalize_workspace_path(&item.cwd);
            if let Some(ref want) = target_cwd {
                if !workspace_paths_match(&item_cwd, want) {
                    continue;
                }
            }
            if !seen.insert((session.provider.clone(), item.session_id.clone())) {
                continue;
            }
            let modified_ts = parse_iso_unix_secs(item.updated_at.as_deref());
            results.push(SessionMetadata {
                session_id: item.session_id,
                provider: session.provider.clone(),
                project_path: Some(item_cwd),
                title: item.title,
                summary: None,
                file_path: String::new(),
                transcript_path: None,
                created_ts: modified_ts,
                modified_ts,
            });
        }
    }
    results
}

#[cfg(test)]
mod tests {
    use super::{normalize_workspace_path, workspace_paths_match};

    #[test]
    fn normalizes_windows_leading_slash_and_backslash_drive_paths() {
        assert_eq!(
            normalize_workspace_path("/C:/Developer/codeterm/codeterm"),
            "C:/Developer/codeterm/codeterm"
        );
        assert_eq!(
            normalize_workspace_path(r"C:\Developer\codeterm\codeterm\"),
            "C:/Developer/codeterm/codeterm"
        );
        assert_eq!(
            normalize_workspace_path("/c:/Developer/codeterm/codeterm/"),
            "C:/Developer/codeterm/codeterm"
        );
        assert_eq!(normalize_workspace_path("/work/project/"), "/work/project");
        assert_eq!(normalize_workspace_path("C:/"), "C:/");
    }

    #[test]
    fn matches_equivalent_windows_drive_path_forms() {
        let forms = [
            "C:/Developer/codeterm/codeterm",
            r"C:\Developer\codeterm\codeterm",
            "/C:/Developer/codeterm/codeterm",
            "/c:/Developer/codeterm/codeterm/",
        ];
        for left in forms {
            for right in forms {
                assert!(
                    workspace_paths_match(left, right),
                    "expected {left:?} to match {right:?}"
                );
            }
        }
        assert!(!workspace_paths_match(
            "C:/Developer/codeterm/codeterm",
            "C:/Developer/codeterm/other"
        ));
        assert!(!workspace_paths_match("/work/project", "/work/other"));
    }
}
