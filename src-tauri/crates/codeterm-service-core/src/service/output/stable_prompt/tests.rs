use super::*;
use codeterm_plugin::tab_state::{TabState, TabStateClassification, TabStateData};

fn classification(
    state: TabState,
    confidence: f32,
    question: Option<&str>,
) -> TabStateClassification {
    TabStateClassification {
        state,
        confidence,
        data: question.map(|q| TabStateData {
            questions: Some(vec![q.to_string()]),
            ..Default::default()
        }),
        action: None,
    }
}

#[test]
fn does_not_classify_before_working_grace_stability() {
    let mut called = false;
    let (verdict, q) = resolve_stable_prompt_verdict(
        StablePromptCheckInput {
            verdict: TabVerdict {
                state: TimelineState::Working,
                subtype: None,
            },
            has_picker_question: false,
            screen_lines: &["Select login method:".into()],
            semantic_idle_ms: WORKING_GRACE_MS - 1,
        },
        || {
            called = true;
            Some(classification(TabState::WaitingOnAuth, 0.95, None))
        },
    );
    assert!(!called);
    assert_eq!(verdict.state, TimelineState::Working);
    assert_eq!(q, None);
}

#[test]
fn classifies_auth_and_clarifying_prompts_after_stability() {
    let (auth, _) = resolve_stable_prompt_verdict(
        StablePromptCheckInput {
            verdict: TabVerdict {
                state: TimelineState::Idle,
                subtype: None,
            },
            has_picker_question: false,
            screen_lines: &["Select login method:".into()],
            semantic_idle_ms: WORKING_GRACE_MS,
        },
        || Some(classification(TabState::WaitingOnAuth, 0.95, None)),
    );
    assert_eq!(auth.state, TimelineState::Question);
    assert_eq!(auth.subtype, Some(QuestionSubtype::Auth));

    let (clarify, question) = resolve_stable_prompt_verdict(
        StablePromptCheckInput {
            verdict: TabVerdict {
                state: TimelineState::Idle,
                subtype: None,
            },
            has_picker_question: false,
            screen_lines: &["Security notes:".into(), "Press Enter to continue".into()],
            semantic_idle_ms: WORKING_GRACE_MS,
        },
        || {
            Some(classification(
                TabState::ClarifyingQuestion,
                0.9,
                Some("Security notes:"),
            ))
        },
    );
    assert_eq!(clarify.state, TimelineState::Question);
    assert_eq!(clarify.subtype, Some(QuestionSubtype::Unknown));
    assert_eq!(question.as_deref(), Some("Security notes:"));
}

#[test]
fn clears_stale_classifier_question_when_output_resumes_or_prompt_clears() {
    let (resumed, _) = resolve_stable_prompt_verdict(
        StablePromptCheckInput {
            verdict: TabVerdict {
                state: TimelineState::Question,
                subtype: Some(QuestionSubtype::Auth),
            },
            has_picker_question: false,
            screen_lines: &["Signing in...".into()],
            semantic_idle_ms: 100,
        },
        || unreachable!("should not classify while screen is changing"),
    );
    assert_eq!(resumed.state, TimelineState::Working);
    assert_eq!(resumed.subtype, None);

    let (cleared, _) = resolve_stable_prompt_verdict(
        StablePromptCheckInput {
            verdict: TabVerdict {
                state: TimelineState::Question,
                subtype: Some(QuestionSubtype::Unknown),
            },
            has_picker_question: false,
            screen_lines: &["Welcome".into()],
            semantic_idle_ms: WORKING_GRACE_MS,
        },
        || Some(classification(TabState::Working, 0.0, None)),
    );
    assert_eq!(cleared.state, TimelineState::Idle);
    assert_eq!(cleared.subtype, None);
}
