use super::provider::AgentProvider;
use super::tab_state::{TabState, TabStateClassification, TabStateSnapshot};
use codeterm_types::pty::{PendingPrompt, PromptKind};

pub fn parse_live_prompt(
    provider: &dyn AgentProvider,
    screen: &str,
) -> Option<(PendingPrompt, PromptKind)> {
    let snapshot = TabStateSnapshot {
        tab_id: String::new(),
        agent_type: provider.id().to_string(),
        session_id: None,
        cwd: None,
        screen_text: screen.to_string(),
    };
    let classification = provider.classify_tab_state(&snapshot);
    let directory_trust = provider
        .parse_directory_trust_prompt(screen)
        .map(|prompt| (prompt, PromptKind::DirectoryTrust));
    let parsed = live_prompt_candidate(directory_trust, classification.as_ref(), || {
        provider
            .parse_prompt(screen)
            .map(|prompt| (prompt, PromptKind::Provider))
    });
    let resolved = resolve_live_prompt(parsed, classification.as_ref());
    log::trace!(
        "[live-prompt] provider={} classification={:?} interactive={}",
        provider.id(),
        classification.as_ref().map(|value| value.state),
        resolved.is_some()
    );
    resolved
}

/// The parsed candidate `resolve_live_prompt` sees. A classification that vetoes
/// provider prompts discards any `parse_prompt` result, so the parse is skipped.
fn live_prompt_candidate(
    directory_trust: Option<(PendingPrompt, PromptKind)>,
    classification: Option<&TabStateClassification>,
    parse_prompt: impl FnOnce() -> Option<(PendingPrompt, PromptKind)>,
) -> Option<(PendingPrompt, PromptKind)> {
    if directory_trust.is_some() || !admits_provider_prompt(classification) {
        return directory_trust;
    }
    parse_prompt()
}

fn admits_provider_prompt(classification: Option<&TabStateClassification>) -> bool {
    classification.is_none_or(|value| {
        value.confidence >= 0.8
            && matches!(
                value.state,
                TabState::WaitingOnAuth
                    | TabState::UpdatePrompt
                    | TabState::RateLimited
                    | TabState::ClarifyingQuestion
            )
    })
}

fn resolve_live_prompt(
    parsed: Option<(PendingPrompt, PromptKind)>,
    classification: Option<&TabStateClassification>,
) -> Option<(PendingPrompt, PromptKind)> {
    let directory_trust = parsed
        .as_ref()
        .is_some_and(|(_, kind)| *kind == PromptKind::DirectoryTrust);
    if !directory_trust && !admits_provider_prompt(classification) {
        return None;
    }
    parsed.or_else(|| {
        classification
            .filter(|value| {
                matches!(
                    value.state,
                    TabState::ClarifyingQuestion | TabState::WaitingOnAuth
                )
            })
            .map(|_| {
                (
                    PendingPrompt {
                        question: "Answer in terminal".into(),
                        options: vec![],
                        request_id: None,
                        sections: None,
                        multi_select: None,
                        submit_available: None,
                        selected_values: None,
                    },
                    PromptKind::Provider,
                )
            })
    })
}

#[cfg(test)]
mod tests;
