//! Claude session-file enumeration, parsing, and detection.
//!
//! Claude Code stores per-project sessions as JSONL files under
//! `~/.claude/projects/<encoded-cwd>/<uuid>.jsonl`. The encoding is lossy
//! (every non-alphanumeric collapses to `-`), so the source of truth for the
//! real cwd is the `cwd` field on every JSONL message line.

use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::provider::{self, SessionMessage, SessionMetadata};
use codeterm_types::agent::SessionModelTranscriptBoundary;

/// Encode a CWD path the same way Claude CLI does for project directories.
pub(super) fn encode_cwd(cwd: &str) -> String {
    cwd.chars()
        .map(|c| if c.is_alphanumeric() { c } else { '-' })
        .collect()
}

/// Get the sessions directory for a given CWD.
///
/// Claude canonicalizes the cwd (resolving symlinks) before encoding the
/// project dir name — on macOS `/var/...` becomes `/private/var/...`, so a
/// raw cwd would encode to a dir that doesn't exist. Canonicalize to match;
/// fall back to the raw cwd if the path can't be resolved (e.g. it was removed).
pub(super) fn sessions_dir(cwd: &str) -> Option<PathBuf> {
    let home = super::read_home::config_root()?;
    let encoded = encode_cwd(&codeterm_paths::canonical_cwd(cwd));
    Some(home.join("projects").join(encoded))
}

/// Read the real cwd out of a Claude session JSONL. Claude's directory
/// encoding collapses both `/` and `_` (and other non-alphanumerics)
/// into `-`, so the dir name like `-Users-x-eco-iq` ambiguously maps
/// back to several real paths (`/Users/x/eco/iq`, `/Users/x/eco_iq`,
/// `/Users/x/e-co/iq`, …). Pick up the authoritative value from the
/// first few JSONL lines, where every message carries a `cwd` field.
fn read_session_cwd(file_path: &Path) -> Option<String> {
    use std::io::{BufRead, BufReader};
    let f = crate::provider_account::open_read(file_path).ok()?;
    let reader = BufReader::new(f);
    // cwd appears on every message line but not on the permission-mode header, so bound the scan to the first ~20 lines.
    for line in reader.lines().take(20).map_while(Result::ok) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
            if let Some(cwd) = v.get("cwd").and_then(|c| c.as_str()) {
                return Some(cwd.to_string());
            }
        }
    }
    None
}

pub(super) fn session_file_path(cwd: &str, session_id: &str) -> Option<PathBuf> {
    // Hook-reported evidence wins over id-based reconstruction; absence falls through.
    if let Some(stored) = crate::session_evidence::stored_transcript_path(session_id) {
        return crate::provider_account::read_allowed(&stored).then_some(stored);
    }
    let dir = sessions_dir(cwd)?;
    let path = dir.join(format!("{}.jsonl", session_id));
    crate::provider_account::read_allowed(&path).then_some(path)
}

/// Build a structured pending prompt for this session from its OWN JSONL — the
/// live, unanswered AskUserQuestion if one is on the wire. Reads only a bounded
/// tail (the prompt and its eventual answer are always near the end) so it's
/// safe to call on the hot path's marker-gated branch. Returns `None` when no
/// structured question is pending. The permission picker has no structured
/// transcript handle, so it falls through to the native detector.
pub(super) fn structured_pending_prompt(
    cwd: &str,
    session_id: &str,
) -> Option<codeterm_types::pty::PendingPrompt> {
    const TAIL_BYTES: u64 = 256 * 1024;
    let path = session_file_path(cwd, session_id)?;
    let messages = read_rich_tail(&path, TAIL_BYTES);
    crate::structured_prompt::active_question_prompt(&messages)
}

/// Parse the tail of a claude session JSONL into enriched [`RichMessage`]s —
/// just enough structure (role + typed content blocks + `interactive`) for
/// [`crate::structured_prompt::active_question_prompt`]. Bounded read;
/// the first (possibly partial) line after a mid-file seek is dropped.
fn read_rich_tail(
    path: &Path,
    tail_bytes: u64,
) -> Vec<codeterm_types::agent::chat_types::RichMessage> {
    use codeterm_types::agent::chat_types::{MessageBlock, RichMessage};
    use std::io::{Read, Seek, SeekFrom};

    let Ok(mut f) = crate::provider_account::open_read(path) else {
        return Vec::new();
    };
    let Ok(len) = f.metadata().map(|m| m.len()) else {
        return Vec::new();
    };
    if len == 0 {
        return Vec::new();
    }
    let start = len.saturating_sub(tail_bytes);
    if f.seek(SeekFrom::Start(start)).is_err() {
        return Vec::new();
    }
    let mut buf = Vec::new();
    if f.read_to_end(&mut buf).is_err() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&buf);
    let mut lines: Vec<&str> = text.split('\n').collect();
    if start > 0 && !lines.is_empty() {
        // Drop the partial first line produced by the mid-file seek.
        lines.remove(0);
    }

    let mut out = Vec::new();
    for line in lines {
        if line.trim().is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let role = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
        if role != "user" && role != "assistant" {
            continue;
        }
        let Some(serde_json::Value::Array(content)) =
            v.get("message").and_then(|m| m.get("content"))
        else {
            continue;
        };
        let blocks: Vec<MessageBlock> = content
            .iter()
            .filter_map(|b| {
                let kind = b.get("type").and_then(|t| t.as_str())?.to_string();
                let mut data = b.clone();
                if kind == "tool_use" {
                    add_canonical_tool_fields(&mut data);
                }
                Some(MessageBlock { kind, data })
            })
            .collect();
        let mut msg = RichMessage {
            provider_session_id: v
                .get("sessionId")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned),
            background_work: super::background_work::parse(&v),
            background_tool_calls: super::background_work::parse_tool_calls(&v),
            provider_observations: super::signals::session(&v),
            context_usage: super::context::parse(&v),
            role: role.to_string(),
            blocks,
            ..Default::default()
        };
        msg.interactive = super::interactive::parse_interactive_events(&msg);
        out.push(msg);
    }
    out
}

fn add_canonical_tool_fields(data: &mut serde_json::Value) {
    let name = data.get("name").and_then(|v| v.as_str()).unwrap_or("");
    let input = data
        .get("input")
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    let (kind, summary, detail, edits) = canonical_tool_fields(name, &input);
    if let Some(object) = data.as_object_mut() {
        object.insert("tool_kind".into(), serde_json::Value::String(kind));
        object.insert("tool_summary".into(), serde_json::Value::String(summary));
        object.insert("tool_detail".into(), serde_json::Value::String(detail));
        object.insert("tool_edits".into(), edits);
    }
}

fn canonical_tool_fields(
    name: &str,
    input: &serde_json::Value,
) -> (String, String, String, serde_json::Value) {
    let tool = name.trim();
    let object = input.as_object();
    let text = |key: &str| {
        object
            .and_then(|value| value.get(key))
            .and_then(|value| value.as_str())
            .unwrap_or("")
    };
    let command = text("command");
    let path = [text("file_path"), text("filePath"), text("path")]
        .into_iter()
        .find(|value| !value.is_empty())
        .unwrap_or("");
    let pattern = text("pattern");
    let edits = extract_canonical_edits(object);
    let lower = tool.to_ascii_lowercase();
    if matches!(lower.as_str(), "bash" | "shell" | "exec") {
        return (
            "command".into(),
            clean_tool_text(command, "Command"),
            command.into(),
            serde_json::Value::Array(Vec::new()),
        );
    }
    if matches!(lower.as_str(), "edit" | "multiedit" | "write") {
        return (
            "edit".into(),
            if path.is_empty() { "File edit" } else { path }.into(),
            path.into(),
            edits,
        );
    }
    if lower == "read" {
        return (
            "read".into(),
            if path.is_empty() { "Read file" } else { path }.into(),
            path.into(),
            serde_json::Value::Array(Vec::new()),
        );
    }
    if matches!(lower.as_str(), "glob" | "grep" | "search") {
        let detail = if !pattern.is_empty() { pattern } else { path };
        return (
            "search".into(),
            clean_tool_text(detail, "Search"),
            detail.into(),
            serde_json::Value::Array(Vec::new()),
        );
    }
    (
        "generic".into(),
        clean_tool_text(tool, "Tool"),
        tool.into(),
        edits,
    )
}

fn extract_canonical_edits(
    object: Option<&serde_json::Map<String, serde_json::Value>>,
) -> serde_json::Value {
    let Some(object) = object else {
        return serde_json::Value::Array(Vec::new());
    };
    let parent_path = ["file_path", "filePath", "path"]
        .into_iter()
        .filter_map(|key| object.get(key).and_then(|value| value.as_str()))
        .find(|value| !value.is_empty())
        .unwrap_or("");
    let pair = |value: &serde_json::Value| {
        let item = value.as_object()?;
        let old = item
            .get("old_string")
            .or_else(|| item.get("oldString"))
            .and_then(|value| value.as_str());
        let new = item
            .get("new_string")
            .or_else(|| item.get("newString"))
            .and_then(|value| value.as_str());
        if old.is_none() && new.is_none() {
            return None;
        }
        let path = ["file_path", "filePath", "path"]
            .into_iter()
            .filter_map(|key| item.get(key).and_then(|value| value.as_str()))
            .find(|value| !value.is_empty())
            .unwrap_or(parent_path);
        Some(serde_json::json!({
            "path": path,
            "old": old.unwrap_or(""),
            "new": new.unwrap_or(""),
        }))
    };
    if let Some(edits) = object.get("edits").and_then(|value| value.as_array()) {
        return serde_json::Value::Array(edits.iter().filter_map(pair).collect());
    }
    pair(&serde_json::Value::Object(object.clone()))
        .map(|edit| serde_json::Value::Array(vec![edit]))
        .unwrap_or_else(|| serde_json::Value::Array(Vec::new()))
}

fn clean_tool_text(value: &str, fallback: &str) -> String {
    let text = value
        .chars()
        .map(|c| {
            if matches!(c, '\r' | '\n' | '\t') {
                ' '
            } else {
                c
            }
        })
        .collect::<String>()
        .trim()
        .to_string();
    if text.is_empty() {
        fallback.into()
    } else if text.chars().count() > 120 {
        format!("{}...", text.chars().take(117).collect::<String>())
    } else {
        text
    }
}

pub(super) fn detect_session_model(cwd: &str, session_id: &str) -> Option<String> {
    let path = session_file_path(cwd, session_id)?;
    // hundreds of KB of file-backup/tool-call metadata trailing the last message. 4MB is plenty without hitting the disk hard.
    scan_tail(&path, 64 * 1024)
        .or_else(|| scan_tail(&path, 512 * 1024))
        .or_else(|| scan_tail(&path, 4 * 1024 * 1024))
}

pub(super) fn session_model_transcript_boundary(
    cwd: &str,
    session_id: &str,
) -> Option<SessionModelTranscriptBoundary> {
    let path = session_file_path(cwd, session_id)?;
    let contents = read_model_tail(&path)?;
    transcript_model_boundary(&contents)
}

pub(super) fn detect_session_model_after_boundary(
    cwd: &str,
    session_id: &str,
    boundary: &SessionModelTranscriptBoundary,
) -> Option<String> {
    let path = session_file_path(cwd, session_id)?;
    let contents = read_model_tail(&path)?;
    transcript_model_after_boundary(&contents, boundary)
}

fn transcript_model_boundary(contents: &str) -> Option<SessionModelTranscriptBoundary> {
    if contents.is_empty() {
        return Some(SessionModelTranscriptBoundary {
            last_entry_uuid: None,
            last_entry_timestamp: None,
            last_entry_type: None,
            boundary_found: true,
        });
    }
    if contents.lines().all(|line| line.trim().is_empty()) {
        return Some(SessionModelTranscriptBoundary {
            last_entry_uuid: None,
            last_entry_timestamp: None,
            last_entry_type: None,
            boundary_found: true,
        });
    }
    for line in contents
        .lines()
        .rev()
        .filter(|line| !line.trim().is_empty())
    {
        let Ok(entry) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        if let Some(uuid) = entry
            .get("uuid")
            .and_then(serde_json::Value::as_str)
            .filter(|uuid| !uuid.is_empty())
        {
            return Some(SessionModelTranscriptBoundary {
                last_entry_uuid: Some(uuid.to_string()),
                last_entry_timestamp: None,
                last_entry_type: None,
                boundary_found: true,
            });
        }
        let entry_type = entry.get("type").and_then(serde_json::Value::as_str);
        if matches!(entry_type, Some("user" | "assistant")) {
            let timestamp = entry
                .get("timestamp")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|timestamp| {
                    !timestamp.is_empty()
                        && !timestamp
                            .chars()
                            .any(|character| character <= '\u{1f}' || character == '\u{7f}')
                });
            let Some(timestamp) = timestamp else {
                return None;
            };
            return Some(SessionModelTranscriptBoundary {
                last_entry_uuid: None,
                last_entry_timestamp: Some(timestamp.to_string()),
                last_entry_type: entry_type.map(str::to_string),
                boundary_found: true,
            });
        }
    }
    None
}

fn transcript_model_after_boundary(
    contents: &str,
    boundary: &SessionModelTranscriptBoundary,
) -> Option<String> {
    if !boundary.boundary_found {
        return None;
    }
    let entries = contents
        .lines()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .collect::<Vec<_>>();
    let start_index = match boundary.last_entry_uuid.as_deref() {
        Some(uuid) => entries
            .iter()
            .rposition(|entry| entry.get("uuid").and_then(serde_json::Value::as_str) == Some(uuid))?
            .saturating_add(1),
        None => match (
            boundary.last_entry_type.as_deref(),
            boundary.last_entry_timestamp.as_deref(),
        ) {
            (Some(entry_type), Some(timestamp)) => entries
                .iter()
                .rposition(|entry| {
                    entry.get("type").and_then(serde_json::Value::as_str) == Some(entry_type)
                        && entry
                            .get("timestamp")
                            .and_then(serde_json::Value::as_str)
                            .map(str::trim)
                            == Some(timestamp)
                })?
                .saturating_add(1),
            _ => 0,
        },
    };
    let entries = &entries[start_index..];
    entries.iter().rev().find_map(|entry| {
        if entry.get("type").and_then(serde_json::Value::as_str) != Some("assistant") {
            return None;
        }
        let model = entry
            .get("message")
            .and_then(|message| message.get("model"))
            .and_then(serde_json::Value::as_str)?;
        (!model.is_empty() && model != "<synthetic>").then(|| family_from_model_id(model))
    })
}

fn read_model_tail(path: &Path) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};

    const TAIL_BYTES: u64 = 4 * 1024 * 1024;
    let mut file = crate::provider_account::open_read(path).ok()?;
    let length = file.metadata().ok()?.len();
    let start = length.saturating_sub(TAIL_BYTES);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::with_capacity((length - start) as usize);
    file.read_to_end(&mut bytes).ok()?;
    if start > 0 {
        if let Some(line_end) = bytes.iter().position(|byte| *byte == b'\n') {
            bytes.drain(..=line_end);
        }
    }
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

pub(super) fn detect_session_reasoning_effort(cwd: &str, session_id: &str) -> Option<String> {
    let path = session_file_path(cwd, session_id)?;
    scan_effort_tail(&path, 64 * 1024)
        .or_else(|| scan_effort_tail(&path, 512 * 1024))
        .or_else(|| scan_effort_tail(&path, 4 * 1024 * 1024))
}

fn scan_effort_tail(path: &Path, tail_bytes: u64) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = crate::provider_account::open_read(path).ok()?;
    let len = file.metadata().ok()?.len();
    if len == 0 {
        return None;
    }
    let start = len.saturating_sub(tail_bytes);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::with_capacity((len - start) as usize);
    file.read_to_end(&mut bytes).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    let mut lines: Vec<&str> = text.split('\n').collect();
    if start > 0 && !lines.is_empty() {
        lines.remove(0);
    }
    let commands = super::schemas::model_switch_commands();
    let confirmations: Vec<_> = commands
        .effort
        .iter()
        .flat_map(|command| {
            ["low", "medium", "high", "xhigh", "max"]
                .into_iter()
                .filter_map(move |effort| {
                    regex::Regex::new(&command.confirmation.replace("{effort}", effort))
                        .ok()
                        .map(|pattern| (effort, pattern))
                })
        })
        .collect();
    lines.iter().rev().find_map(|line| {
        let value = serde_json::from_str::<serde_json::Value>(line).ok()?;
        if let Some(stdout) = commands.transcript.record_stdout(&value) {
            if let Some((effort, _)) = confirmations
                .iter()
                .find(|(_, pattern)| pattern.is_match(&stdout))
            {
                return Some((*effort).to_owned());
            }
        }
        session_entry_reasoning_effort(&value)
    })
}

fn session_entry_reasoning_effort(value: &serde_json::Value) -> Option<String> {
    let candidates = [
        value.get("effort"),
        value.get("reasoning_effort"),
        value.get("reasoningEffort"),
        value
            .get("message")
            .and_then(|message| message.get("effort")),
        value
            .get("message")
            .and_then(|message| message.get("reasoning_effort")),
        value
            .get("message")
            .and_then(|message| message.get("metadata"))
            .and_then(|metadata| metadata.get("effort")),
    ];
    candidates
        .into_iter()
        .flatten()
        .filter_map(serde_json::Value::as_str)
        .map(str::trim)
        .find(|effort| matches!(*effort, "low" | "medium" | "high" | "xhigh" | "max"))
        .map(str::to_string)
}

fn scan_tail(path: &Path, tail_bytes: u64) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = crate::provider_account::open_read(path).ok()?;
    let len = f.metadata().ok()?.len();
    if len == 0 {
        return None;
    }
    let start = len.saturating_sub(tail_bytes);
    f.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = Vec::with_capacity((len - start) as usize);
    f.read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    let mut lines: Vec<&str> = text.split('\n').collect();
    if start > 0 && !lines.is_empty() {
        lines.remove(0);
    }
    let source = super::schemas::model_switch_commands().transcript;
    for v in source
        .records(&lines.join("\n"))
        .filter_map(Result::ok)
        .rev()
    {
        // /model X writes "Set model to X" before the next assistant turn.
        if let Some(stdout) = source.record_stdout(&v) {
            if let Some(family) = set_model_family(&stdout) {
                return Some(family);
            }
        }
        // Last assistant turn carries the authoritative model id.
        if let Some(m) = v
            .get("message")
            .and_then(|m| m.get("model"))
            .and_then(|m| m.as_str())
        {
            if !m.is_empty() && m != "<synthetic>" {
                return Some(family_from_model_id(m));
            }
        }
    }
    None
}

#[cfg(test)]
fn extract_set_model_family(raw: &str) -> Option<String> {
    let source = super::schemas::model_switch_commands().transcript;
    set_model_family(source.stdout(raw)?)
}

fn set_model_family(stdout: &str) -> Option<String> {
    let after = stdout.strip_prefix("Set model to ")?;
    let cleaned = strip_ansi(after);
    let family: String = cleaned
        .trim_start()
        .trim_start_matches('`')
        .chars()
        .take_while(|c| c.is_ascii_alphabetic())
        .collect();
    if family.is_empty() {
        return None;
    }
    Some(capitalize_family(&family))
}

fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' && chars.peek() == Some(&'[') {
            chars.next();
            while let Some(c) = chars.next() {
                if c.is_ascii_alphabetic() {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn family_from_model_id(id: &str) -> String {
    let m = id.to_ascii_lowercase();
    for fam in ["opus", "sonnet", "haiku"] {
        if m.contains(fam) {
            return capitalize_family(fam);
        }
    }
    let body = m.strip_prefix("claude-").unwrap_or(&m);
    let head = body.split('-').next().unwrap_or(body);
    capitalize_family(head)
}

fn capitalize_family(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        Some(c) => c.to_ascii_uppercase().to_string() + &chars.as_str().to_ascii_lowercase(),
        None => String::new(),
    }
}

#[cfg(test)]
mod model_label_tests;

type SessionsIndex = std::collections::HashMap<String, serde_json::Value>;

fn claude_projects_root() -> Option<PathBuf> {
    super::read_home::config_root().map(|home| home.join("projects"))
}

fn is_session_stem(stem: &str) -> bool {
    stem.len() >= 32 && stem.contains('-')
}

pub(super) fn enumerate_sessions() -> Vec<SessionMetadata> {
    claude_projects_root()
        .map(|root| enumerate_sessions_under(&root))
        .unwrap_or_default()
}

pub(crate) fn enumerate_sessions_under(projects_root: &Path) -> Vec<SessionMetadata> {
    let Ok(entries) = crate::provider_account::read_directory(projects_root) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.filter_map(|e| e.ok()) {
        if !entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false) {
            continue;
        }
        let dir_path = entry.path();
        let index = read_sessions_index(&dir_path);
        let Ok(files) = crate::provider_account::read_directory(&dir_path) else {
            continue;
        };
        for f in files.filter_map(|e| e.ok()) {
            let name = f.file_name().to_string_lossy().to_string();
            let Some(stem) = name.strip_suffix(".jsonl") else {
                continue;
            };
            if is_session_stem(stem) {
                out.push(session_metadata(stem, &f.path(), &index));
            }
        }
    }
    out
}

pub(super) fn find_session(session_id: &str) -> Option<SessionMetadata> {
    find_session_under(&claude_projects_root()?, session_id)
}

/// Probes `<project>/<id>.jsonl` once per project dir, so the cost follows the
/// project count and never the number of stored sessions.
pub(crate) fn find_session_under(
    projects_root: &Path,
    session_id: &str,
) -> Option<SessionMetadata> {
    if !crate::session_evidence::valid_session_id(session_id) || !is_session_stem(session_id) {
        return None;
    }
    let file_name = format!("{session_id}.jsonl");
    crate::provider_account::read_directory(projects_root)
        .ok()?
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|ft| ft.is_dir()).unwrap_or(false))
        .find_map(|e| {
            let dir_path = e.path();
            let path = dir_path.join(&file_name);
            path.is_file()
                .then(|| session_metadata(session_id, &path, &read_sessions_index(&dir_path)))
        })
}

fn read_sessions_index(dir_path: &Path) -> SessionsIndex {
    crate::provider_account::read_to_string(dir_path.join("sessions-index.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| {
            v.get("entries").and_then(|e| e.as_array()).map(|arr| {
                arr.iter()
                    .filter_map(|it| {
                        it.get("sessionId")
                            .and_then(|s| s.as_str())
                            .map(|sid| (sid.to_string(), it.clone()))
                    })
                    .collect()
            })
        })
        .unwrap_or_default()
}

fn session_metadata(stem: &str, file_path: &Path, index: &SessionsIndex) -> SessionMetadata {
    let meta = std::fs::metadata(file_path).ok();
    let entry_meta = index.get(stem);
    let index_field = |field: &str| {
        entry_meta
            .and_then(|v| v.get(field).and_then(|s| s.as_str()))
            .map(String::from)
    };
    SessionMetadata {
        session_id: stem.to_string(),
        provider: "claude".to_string(),
        project_path: read_session_cwd(file_path),
        title: index_field("title"),
        summary: index_field("summary"),
        file_path: file_path.to_string_lossy().to_string(),
        transcript_path: crate::session_evidence::stored_transcript_path(stem)
            .map(|p| p.to_string_lossy().to_string()),
        created_ts: meta
            .as_ref()
            .and_then(|m| provider::fs_time_to_unix(m.created().ok())),
        modified_ts: meta
            .as_ref()
            .and_then(|m| provider::fs_time_to_unix(m.modified().ok())),
    }
}

fn is_turn_interrupted_text(text: &str) -> bool {
    let Some(inner) = text
        .trim()
        .strip_prefix("[Request interrupted by user")
        .and_then(|rest| rest.strip_suffix(']'))
    else {
        return false;
    };
    if inner.is_empty() {
        return true;
    }
    let Some(rest) = inner.strip_prefix(|c: char| matches!(c, ' ' | '\t')) else {
        return false;
    };
    let Some(after_for) = rest.trim_start_matches([' ', '\t']).strip_prefix("for") else {
        return false;
    };
    let Some(reason) = after_for.strip_prefix(|c: char| matches!(c, ' ' | '\t')) else {
        return false;
    };
    let reason = reason.trim_start_matches([' ', '\t']);
    !reason.is_empty()
        && reason.len() <= 48
        && reason.as_bytes()[0].is_ascii_alphanumeric()
        && !reason.ends_with(' ')
        && reason
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b' ' | b'_' | b'-'))
}

fn is_model_command_record(text: &str) -> bool {
    static ECHO: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let echo = ECHO.get_or_init(|| {
        regex::Regex::new(
            r"(?is)^\s*<command-name>\s*/model\s*</command-name>\s*<command-message>\s*model\s*</command-message>(?:\s*<command-args>[^<>]*</command-args>)?\s*$",
        )
        .expect("valid model echo regex")
    });
    if echo.is_match(text) {
        return true;
    }
    let trimmed = text.trim();
    let Some(inner) = trimmed
        .strip_prefix("<local-command-stdout>")
        .and_then(|rest| rest.strip_suffix("</local-command-stdout>"))
        .filter(|body| !body.contains("</local-command-stdout>"))
    else {
        return false;
    };
    let clean = strip_ansi(inner);
    let stdout = clean.trim();
    let lower = stdout.to_ascii_lowercase();
    let has_label = |prefix: &str| {
        lower
            .strip_prefix(prefix)
            .map(|rest| rest.trim().trim_matches('`').trim())
            .is_some_and(|label| !label.is_empty())
    };
    has_label("set model to ")
        || has_label("kept model as ")
        || lower == "kept the workspace's current model"
        || lower == "kept the workspace’s current model"
        || lower.starts_with("kept the model")
}

pub(super) fn parse_session_messages(file_path: &Path) -> Vec<SessionMessage> {
    use std::io::{BufRead, BufReader};
    let Ok(f) = crate::provider_account::open_read(file_path) else {
        return Vec::new();
    };
    let reader = BufReader::new(f);
    let mut out = Vec::new();
    for line in reader.lines().map_while(Result::ok) {
        if line.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        let msg_type = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
        if msg_type != "user" && msg_type != "assistant" {
            continue;
        }
        let is_meta = v.get("isMeta").and_then(|b| b.as_bool()).unwrap_or(false);

        // Claude JSONL nests the real content under `message.content`, which can a string or an array of typed blocks.
        let content = v.get("message").and_then(|m| m.get("content"));
        let text = match content {
            Some(serde_json::Value::String(s)) => s.clone(),
            Some(serde_json::Value::Array(blocks)) => blocks
                .iter()
                .filter_map(|b| {
                    if b.get("type").and_then(|t| t.as_str()) == Some("text") {
                        b.get("text").and_then(|t| t.as_str()).map(String::from)
                    } else {
                        None
                    }
                })
                .collect::<Vec<_>>()
                .join(" "),
            _ => continue,
        };
        if text.trim().is_empty() {
            continue;
        }
        if msg_type == "user" && (is_turn_interrupted_text(&text) || is_model_command_record(&text))
        {
            continue;
        }

        let ts = v
            .get("timestamp")
            .and_then(|t| t.as_str())
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|dt| dt.timestamp());

        out.push(SessionMessage {
            role: msg_type.to_string(),
            text,
            ts,
            is_meta,
        });
    }
    out
}

pub(super) fn detect_session_id(
    cwd: &str,
    exclude: &[String],
    max_age: Option<Duration>,
) -> Option<String> {
    let sessions_dir = sessions_dir(cwd)?;

    if !sessions_dir.exists() {
        return None;
    }

    let now = std::time::SystemTime::now();
    let recency_limit = max_age.unwrap_or_else(|| Duration::from_secs(300));
    let mut sessions: Vec<(String, std::time::SystemTime)> = Vec::new();

    if let Ok(entries) = crate::provider_account::read_directory(&sessions_dir) {
        for entry in entries.filter_map(|e| e.ok()) {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.ends_with(".jsonl") {
                let stem = name.trim_end_matches(".jsonl");
                if stem.len() >= 32 && stem.contains('-') && !exclude.contains(&stem.to_string()) {
                    if let Ok(meta) = entry.metadata() {
                        // Recency check uses modification time — a resumed session has an old birth time but recent writes.
                        if let Ok(modified) = meta.modified() {
                            if let Ok(age) = now.duration_since(modified) {
                                if age > recency_limit {
                                    continue;
                                }
                            }
                        }
                        // Sort key uses creation time (birth) when available — a new session creates a new file, so the newest-created file is the current session.
                        // Falls back to modified time (Linux without birth time, or resumed sessions).
                        let sort_key = meta.created().or_else(|_| meta.modified());
                        if let Ok(ts) = sort_key {
                            sessions.push((stem.to_string(), ts));
                        }
                    }
                }
            }
        }
    }

    match sessions.as_slice() {
        [(id, _)] => Some(id.clone()),
        _ => None,
    }
}

#[cfg(test)]
mod tests;
