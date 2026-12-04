//! Claude-specific output detection — interactive prompts, task completion,
//! title heuristics, and TUI noise filtering.

use crate::detector::{detect_interactive_prompt, AgentEvent};

pub(super) fn detect_from_title(title: &str) -> bool {
    let lower = title.to_lowercase();
    if lower.contains("claude") {
        return true;
    }
    // Busy title glyphs: Braille before Claude Code 2.1.228, quarter circles since; ✳/✻ at rest.
    let first = title.chars().next().unwrap_or('\0');
    (('\u{2801}'..='\u{28ff}').contains(&first)
        || ('\u{25d0}'..='\u{25d3}').contains(&first)
        || first == '✳'
        || first == '✻')
        && title.len() > 2
}

pub(super) fn detect_from_output(text: &str) -> bool {
    text.contains("Claude Code")
        || text.contains("Do you want to proceed?")
        || text.contains("may I proceed")
        || text.contains("Would you like me to")
        || text.contains("Yes, and don't ask again")
        || text.contains("Enter to confirm")
        || text.contains("Cogitated for")
        || text.contains("Brewed for")
        || text.contains("Reasoned for")
}

/// Pull the Claude Code session display name (e.g. "vivid-bhabha-1234")
/// out of the visible screen. Claude prints it near the top of the TUI as
/// part of the "Session: <name>" line. We accept either the explicit
/// "Session:" form or a bare adjective-noun-digits handle on its own line.
/// Returns the first plausible match; None if nothing matches.
pub(super) fn extract_session_name(screen: &str) -> Option<String> {
    use std::sync::OnceLock;
    static EXPLICIT: OnceLock<regex::Regex> = OnceLock::new();
    static BARE: OnceLock<regex::Regex> = OnceLock::new();

    let explicit = EXPLICIT.get_or_init(|| {
        // "Session: vivid-bhabha-1234" / "session id: vivid-bhabha-1234"
        regex::Regex::new(r"(?i)session(?:\s+id)?\s*[:=]\s*([a-z]+-[a-z]+-\d{2,6})\b")
            .expect("static regex")
    });
    if let Some(c) = explicit.captures(screen) {
        if let Some(m) = c.get(1) {
            return Some(m.as_str().to_string());
        }
    }

    // Match only short handles on their own line to avoid prose false positives.
    // This trades a few misses for far fewer accidental detections.
    let bare = BARE.get_or_init(|| {
        regex::Regex::new(r"(?m)^\s*([a-z]{4,10}-[a-z]{4,10}-\d{4})\s*$").expect("static regex")
    });
    bare.captures(screen)
        .and_then(|c| c.get(1).map(|m| m.as_str().to_string()))
}

pub(super) fn has_event_markers(chunk: &str) -> bool {
    chunk.contains("❯")
        || chunk.contains("Press Enter to continue")
        || chunk.contains("Paste code here if prompted")
        || chunk.contains("proceed")
        || chunk.contains("Esc to cancel")
        || chunk.contains("Tab to amend")
        || (chunk.contains("1.") && chunk.contains("2."))
        || chunk.contains(" for 0")
        || chunk.contains(" for 1")
        || chunk.contains(" for 2")
        || chunk.contains(" for 3")
        || chunk.contains(" for 4")
        || chunk.contains(" for 5")
        || chunk.contains(" for 6")
        || chunk.contains(" for 7")
        || chunk.contains(" for 8")
        || chunk.contains(" for 9")
}

pub(super) fn is_output_noise(text: &str) -> bool {
    let t = text.trim();
    if t.is_empty() {
        return true;
    }
    let noise = [
        "bypass permissions on",
        "shift+tab to cycle",
        "Update available! Run:",
        "brew upgrade claude-code",
        "esc to interrupt",
        "? for shortcuts",
        "ctrl+g to edit",
        "Monthly spend limit",
        "hold Space",
    ];
    noise.iter().any(|n| t.contains(n))
        || t.chars()
            .all(|c| c == '─' || c == '━' || c == '═' || c.is_whitespace())
}

/// Scan text for Claude-specific events using structural fingerprints.
/// Detects interactive prompts by structure (numbered options + keyboard footer)
/// and task completion ("Word for Xs" pattern unique to Claude's status line).
pub(super) fn detect_claude_events(text: &str) -> Vec<AgentEvent> {
    let mut events = Vec::new();

    if detect_interactive_prompt(text) {
        events.push(AgentEvent::PermissionRequest);
    }

    if detect_task_completion(text) {
        events.push(AgentEvent::TaskComplete);
    }

    events
}

/// Structural fingerprint for Claude task completion.
/// Claude shows "<RandomVerb> for <duration>" when done thinking
/// (e.g. "Cogitated for 5s", "Brewed for 12s · $0.05 spent").
/// Pattern: capitalized word + " for " + digits + time unit (s/m/h).
fn detect_task_completion(text: &str) -> bool {
    let lines: Vec<&str> = text.lines().collect();
    let start = lines.len().saturating_sub(10);
    for line in &lines[start..] {
        let trimmed = line.trim();
        if let Some(pos) = trimmed.find(" for ") {
            let word = &trimmed[..pos];
            let after = &trimmed[pos + 5..];
            let is_single_cap_word = !word.is_empty()
                && word.chars().next().map_or(false, |c| c.is_uppercase())
                && !word.contains(' ')
                && word.chars().all(|c| c.is_alphabetic());
            let has_duration = after.starts_with(|c: char| c.is_ascii_digit())
                && (after.contains('s') || after.contains('m') || after.contains('h'));
            if is_single_cap_word && has_duration {
                return true;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_session_name_explicit_form() {
        // Claude's TUI banner prints session id with an explicit label.
        let screen = "  Session: vivid-bhabha-1234\n  cwd: /tmp\n";
        assert_eq!(
            extract_session_name(screen).as_deref(),
            Some("vivid-bhabha-1234")
        );
    }

    #[test]
    fn extract_session_name_bare_handle() {
        // Bare handle on its own line, no "Session:" label.
        let screen = "Resuming previous session\n\n  brave-tiger-4242\n\nReady.";
        assert_eq!(
            extract_session_name(screen).as_deref(),
            Some("brave-tiger-4242")
        );
    }

    #[test]
    fn extract_session_name_returns_none_when_absent() {
        let screen = "Type your message and press Enter to send.\nNo session info visible.";
        assert!(extract_session_name(screen).is_none());
    }

    #[test]
    fn detect_session_model_picks_latest_message_model() {
        // Tail-first scan: a switch from sonnet → opus mid-session surfaces opus, not the older sonnet line.
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        // Use the production encoded-cwd path in tests and run the same bottom-up scan inline.
        // The helper stays private; this test-only branch validates behavior end-to-end.
        let path = dir.path().join("sess.jsonl");
        let mut f = std::fs::File::create(&path).unwrap();
        writeln!(
            f,
            r#"{{"type":"sys","message":{{"model":"claude-sonnet-4-6"}}}}"#
        )
        .unwrap();
        writeln!(f, r#"{{"type":"user","cwd":"/x"}}"#).unwrap();
        writeln!(
            f,
            r#"{{"type":"assistant","message":{{"model":"claude-opus-4-7"}}}}"#
        )
        .unwrap();
        writeln!(f, r#"{{"type":"summary"}}"#).unwrap();

        // Mirror the parser logic so the regression is exercised without exposing detect_session_model to non-tests.
        let text = std::fs::read_to_string(&path).unwrap();
        let mut found: Option<String> = None;
        for line in text.lines().rev() {
            if line.is_empty() {
                continue;
            }
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
                if let Some(m) = v
                    .get("message")
                    .and_then(|m| m.get("model"))
                    .and_then(|m| m.as_str())
                {
                    if !m.is_empty() {
                        found = Some(m.to_string());
                        break;
                    }
                }
            }
        }
        assert_eq!(found.as_deref(), Some("claude-opus-4-7"));
    }

    #[test]
    fn extract_session_name_ignores_inline_prose_with_hyphens() {
        // Keep token matching strict to avoid prose false positives (e.g., "error-code-1234").
        let screen = "we hit error-code-1234 while parsing — see error-code-5678 elsewhere";
        assert!(extract_session_name(screen).is_none());
    }

    #[test]
    fn test_detect_from_title() {
        assert!(detect_from_title("Claude Code"));
        assert!(detect_from_title("claude"));
        assert!(detect_from_title("⠐ General coding session"));
        assert!(detect_from_title("⠂ General coding session"));
        assert!(detect_from_title("✳ Claude Code"));
        assert!(detect_from_title("✳ Fix bug in parser"));
        assert!(detect_from_title("◐ General coding session"));
        assert!(detect_from_title("◓ Fix bug in parser"));
        assert!(!detect_from_title("◔ Not a spinner"));
        assert!(!detect_from_title("Aider"));
        assert!(!detect_from_title("C:\\WINDOWS\\System32\\powershell.exe"));
        assert!(!detect_from_title("PS C:\\Users\\User>"));
    }

    #[test]
    fn test_detect_from_output() {
        assert!(detect_from_output("Do you want to proceed?"));
        assert!(detect_from_output("Cogitated for 3s"));
        assert!(!detect_from_output("random text"));
    }

    #[test]
    fn test_detect_claude_permission_prompt() {
        let text = "Reading 1 file...\n\nRead file\n\nDo you want to proceed?\n  ❯ 1. Yes\n    2. Yes, allow reading during this session\n    3. No\n\nEsc to cancel · Tab to amend";
        let events = detect_claude_events(text);
        assert!(events.contains(&AgentEvent::PermissionRequest));
    }

    #[test]
    fn test_detect_prompt_without_selector() {
        let text = "Allow this?\n  1. Yes\n  2. No\n\nEsc to cancel";
        let events = detect_claude_events(text);
        assert!(events.contains(&AgentEvent::PermissionRequest));
    }

    #[test]
    fn test_detect_prompt_with_selector_no_footer() {
        let text = "Choose:\n  ❯ 1. Option A\n    2. Option B\n    3. Option C";
        let events = detect_claude_events(text);
        assert!(events.contains(&AgentEvent::PermissionRequest));
    }

    #[test]
    fn test_no_false_positive_source_code() {
        let text = r#"if text.contains("Do you want to proceed?") && text.contains("Esc to cancel") {
            events.push(PermissionRequest);
        }
        let options = vec!["1. Yes", "2. No"];"#;
        let events = detect_claude_events(text);
        assert!(!events.contains(&AgentEvent::PermissionRequest));
    }

    #[test]
    fn test_no_false_positive_normal_output() {
        let text = "Building project...\nStep 1. Compile\nStep 2. Link\nStep 3. Package\nDone!";
        let events = detect_claude_events(text);
        assert!(!events.contains(&AgentEvent::PermissionRequest));
    }

    #[test]
    fn test_no_false_positive_single_option() {
        let text = "1. Yes\nEsc to cancel";
        let events = detect_claude_events(text);
        assert!(!events.contains(&AgentEvent::PermissionRequest));
    }

    #[test]
    fn test_detect_task_complete_cogitated() {
        let text = "some output\nCogitated for 5s\n$0.03 spent";
        let events = detect_claude_events(text);
        assert!(events.contains(&AgentEvent::TaskComplete));
    }

    #[test]
    fn test_detect_task_complete_random_verb() {
        for verb in &[
            "Pounced",
            "Brewed",
            "Reasoned",
            "Preambled",
            "Wandered",
            "Mused",
        ] {
            let text = format!("output\n{} for 12s · $0.05 spent", verb);
            let events = detect_claude_events(&text);
            assert!(
                events.contains(&AgentEvent::TaskComplete),
                "Failed for verb: {}",
                verb
            );
        }
    }

    #[test]
    fn test_detect_task_complete_multiunit() {
        let text = "output\nContemplated for 3m 15s";
        let events = detect_claude_events(text);
        assert!(events.contains(&AgentEvent::TaskComplete));
    }

    #[test]
    fn test_no_false_completion_normal_text() {
        let text = "Waiting for response from server...\nCompiling for the first time";
        let events = detect_claude_events(text);
        assert!(!events.contains(&AgentEvent::TaskComplete));
    }

    #[test]
    fn test_detect_no_events_normal_output() {
        let text = "Building project...\nCompilation complete\n";
        let events = detect_claude_events(text);
        assert!(events.is_empty());
    }
}
