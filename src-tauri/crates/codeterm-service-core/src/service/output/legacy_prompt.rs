pub(crate) struct LegacyAutoApproveResponse {
    pub(crate) kind: &'static str,
    pub(crate) bytes: Vec<u8>,
}

pub(crate) fn legacy_auto_approve_response(
    prompt: &crate::multiplexer::types::PendingPrompt,
    directory_trust_prompt: bool,
) -> Option<LegacyAutoApproveResponse> {
    if directory_trust_prompt {
        return None;
    }
    let is_yes_no = prompt.options.iter().any(|o| {
        let v = o.value.to_lowercase();
        v == "y" || v == "yes"
    });
    if is_yes_no {
        return Some(LegacyAutoApproveResponse {
            kind: "yes/no",
            bytes: b"y\r".to_vec(),
        });
    }

    let is_numbered_yes = prompt
        .options
        .first()
        .map(|o| o.label.to_lowercase().starts_with("yes"))
        .unwrap_or(false);
    if is_numbered_yes {
        Some(LegacyAutoApproveResponse {
            kind: "numbered-yes",
            bytes: b"\r".to_vec(),
        })
    } else {
        None
    }
}

pub(crate) fn default_prompt_response(option_index: usize) -> Vec<Vec<u8>> {
    let mut steps = Vec::new();
    for _ in 0..option_index {
        steps.push(b"\x1b[B".to_vec());
    }
    steps.push(b"\r".to_vec());
    steps
}

/// Does the screen's last non-empty line look like a bare shell prompt? Combined
/// with "no agent markers", this is what makes a frame suspect the agent exited.
pub(crate) fn screen_ends_in_shell_prompt(screen: &str) -> bool {
    screen
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .map(|l| {
            let t = l.trim();
            t.ends_with('>') || t.ends_with('$') || t.ends_with('%') || t.ends_with('#')
        })
        .unwrap_or(false)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AgentOutputLifecycleDecision {
    PreserveIdentity,
    PreserveIdentityAndLogShellLikeFrame,
}

pub(crate) fn decide_agent_output_lifecycle(
    screen: &str,
    has_agent_markers: bool,
) -> AgentOutputLifecycleDecision {
    if !screen.is_empty() && !has_agent_markers && screen_ends_in_shell_prompt(screen) {
        AgentOutputLifecycleDecision::PreserveIdentityAndLogShellLikeFrame
    } else {
        AgentOutputLifecycleDecision::PreserveIdentity
    }
}
