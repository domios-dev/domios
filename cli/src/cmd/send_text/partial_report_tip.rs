use std::path::Path;
use std::process::Command;

const MIN_SHA_PREFIX_LEN: usize = 7;

/// Formats the partial-report CLI tip when a task-bound Worker sends a plain message to its
/// Orchestrator containing the SHA of its own lane tip.
pub(super) fn partial_report_tip_for_send(
    resolved_text: &str,
    system_context: Option<&str>,
    target_is_orchestrator: bool,
) -> Option<String> {
    if system_context.is_some() || !target_is_orchestrator {
        return None;
    }
    let has_task = crate::nonempty_env("CODETERM_TASK_ID").is_some();
    if !has_task {
        return None;
    }
    let cwd = std::env::current_dir().ok()?;
    let head_sha = read_git_head_sha(&cwd)?;
    partial_report_tip_for_head(resolved_text, &head_sha)
}

pub(super) fn probe_tab_target(
    client: &mut impl crate::client::RpcClient,
    tab_id: &str,
    caller_tab_id: Option<&str>,
) -> Result<(super::TabKind, bool), crate::cmd::print::CliError> {
    let params = serde_json::json!({ "focused_workspace": false });
    match client.call_detailed("tab.list", Some(params)) {
        Ok(value) => {
            let tabs = value.as_array().map(Vec::as_slice).unwrap_or(&[]);
            let kind = super::find_target_record(tabs, tab_id)
                .map(super::classify_tab_kind)
                .unwrap_or(super::TabKind::Unknown);
            let is_orch = target_is_worker_orchestrator(tabs, caller_tab_id, tab_id);
            Ok((kind, is_orch))
        }
        Err(error) => {
            let error = crate::cmd::print::CliError::from(error);
            Err(error.neighbor_refusal().unwrap_or(error))
        }
    }
}

pub(super) fn target_is_worker_orchestrator(
    tabs: &[serde_json::Value],
    caller_tab_id: Option<&str>,
    target_tab_id: &str,
) -> bool {
    let Some(target) = super::find_target_record(tabs, target_tab_id) else {
        return false;
    };
    let resolved_target_id = target
        .get("id")
        .and_then(|v| v.as_str())
        .or_else(|| target.get("tab_id").and_then(|v| v.as_str()))
        .unwrap_or(target_tab_id);
    let target_is_orchestrator = target
        .get("role_profile")
        .and_then(|v| v.as_str())
        .is_some_and(|profile| profile == "orchestrator")
        || target
            .get("role")
            .and_then(|v| v.as_str())
            .is_some_and(|role| role.eq_ignore_ascii_case("manager"));
    let target_is_parent = caller_tab_id
        .and_then(|caller| super::find_target_record(tabs, caller))
        .and_then(|caller| caller.get("parent_tab_id").and_then(|v| v.as_str()))
        .is_some_and(|parent| parent == resolved_target_id);
    target_is_orchestrator || target_is_parent
}

pub(super) fn partial_report_tip_for_head(text: &str, head_sha: &str) -> Option<String> {
    let matched = find_matching_sha_token(text, head_sha)?;
    Some(format!(
        "Finished part? Report it: domios agent report --status partial --sha {matched}"
    ))
}

fn find_matching_sha_token<'a>(text: &'a str, head_sha: &str) -> Option<&'a str> {
    let head = head_sha.trim();
    if head.len() < MIN_SHA_PREFIX_LEN || !head.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let head_lower = head.to_ascii_lowercase();
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if !bytes[i].is_ascii_hexdigit() {
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len() && bytes[i].is_ascii_hexdigit() {
            i += 1;
        }
        let before_alnum = start > 0 && bytes[start - 1].is_ascii_alphanumeric();
        let after_alnum = i < bytes.len() && bytes[i].is_ascii_alphanumeric();
        if before_alnum || after_alnum {
            continue;
        }
        let token = &text[start..i];
        if (MIN_SHA_PREFIX_LEN..=head_lower.len()).contains(&token.len())
            && head_lower.starts_with(&token.to_ascii_lowercase())
        {
            return Some(token);
        }
    }
    None
}

fn read_git_head_sha(cwd: &Path) -> Option<String> {
    let output = Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(["rev-parse", "--verify", "HEAD"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let sha = String::from_utf8(output.stdout).ok()?;
    let trimmed = sha.trim();
    if trimmed.len() >= MIN_SHA_PREFIX_LEN && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(trimmed.to_string())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const HEAD: &str = "1e3e6cbe39a4b5c6d7e8f90123456789abcdef01";

    #[test]
    fn matches_full_and_short_head_sha_tokens() {
        assert_eq!(
            partial_report_tip_for_head("Part A ready at 1e3e6cbe39.", HEAD).as_deref(),
            Some("Finished part? Report it: domios agent report --status partial --sha 1e3e6cbe39")
        );
        assert_eq!(
            partial_report_tip_for_head(&format!("Committed {HEAD} in lane"), HEAD).as_deref(),
            Some(format!(
                "Finished part? Report it: domios agent report --status partial --sha {HEAD}"
            ))
            .as_deref()
        );
    }

    #[test]
    fn ignores_too_short_or_unrelated_or_embedded_hex_tokens() {
        assert!(partial_report_tip_for_head("short 1e3e6c only", HEAD).is_none());
        assert!(partial_report_tip_for_head("other deadbeef01 commit", HEAD).is_none());
        assert!(partial_report_tip_for_head("word1e3e6cbe39word", HEAD).is_none());
    }

    #[test]
    fn identifies_orchestrator_or_parent_target() {
        let tabs = vec![
            json!({ "id": "orch1", "role_profile": "orchestrator" }),
            json!({ "id": "worker1", "parent_tab_id": "orch1", "role": "worker" }),
            json!({ "id": "peer1", "role": "worker" }),
        ];
        assert!(target_is_worker_orchestrator(
            &tabs,
            Some("worker1"),
            "orch1"
        ));
        assert!(!target_is_worker_orchestrator(
            &tabs,
            Some("worker1"),
            "peer1"
        ));
    }
}
