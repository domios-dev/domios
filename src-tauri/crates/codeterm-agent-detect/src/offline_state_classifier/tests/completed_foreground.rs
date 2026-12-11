use super::{classify_state, quiescent_input, working, Motion, QuestionSubtype, TimelineState};

const CAPTURED_COMPLETED: &str = include_str!(
    "../../../../../../plugins/provider-claude/tests/fixtures/tab-state/completed-background-shell.txt"
);
const CONTROLLED_ACTIVE: &str = include_str!(
    "../../../../../../plugins/provider-claude/tests/fixtures/tab-state/active-foreground-background-shell.txt"
);

fn screen(text: &str) -> Vec<String> {
    text.lines().map(str::to_string).collect()
}

#[test]
fn completed_foreground_with_background_roster_is_idle_without_quiescence() {
    let rows = screen(CAPTURED_COMPLETED);
    for motion in [Motion::Still, Motion::Animating, Motion::Streaming] {
        let mut input = quiescent_input(&rows);
        input.byte_idle_ms = 0;
        input.semantic_idle_ms = 0;
        input.motion = motion;
        assert_eq!(classify_state(&input, working()).state, TimelineState::Idle);
    }
}

#[test]
fn newer_foreground_owns_state_despite_prior_completion_and_background_roster() {
    use codeterm_types::pty::{reconcile_status, BootStage, TabStatus};

    for text in [
        CONTROLLED_ACTIVE.to_string(),
        CONTROLLED_ACTIVE.replace("esc to interrupt · ", ""),
    ] {
        let rows = screen(&text);
        let mut input = quiescent_input(&rows);
        input.byte_idle_ms = 0;
        input.semantic_idle_ms = 0;
        let verdict = classify_state(&input, working());
        assert_eq!(verdict, working());
        assert_eq!(
            reconcile_status(
                TabStatus::Idle,
                Some(BootStage::AgentReady),
                Some(verdict.state),
                true,
                false,
            ),
            TabStatus::Working
        );
    }
}

#[test]
fn completion_requires_the_current_structural_empty_composer() {
    let completed = CAPTURED_COMPLETED.replace("\r\n", "\n");
    for text in [
        completed.replace("❯\n", "❯ Opaque next turn.\n"),
        completed.replace("✻ Cogitated for 1s", "Opaque text for 1s"),
        completed.replace("❯\n", "❯ 1. Opaque choice\n"),
        completed.replace(
            "────────────────────────────────────────────────────────────────────────────────",
            "opaque divider",
        ),
        completed.replace("  ● main", "● Opaque assistant activity"),
        format!("{completed}\nSign in to continue.\nEnter to confirm · Esc to cancel\n"),
        format!(
            "{completed}\nWhich option?\n❯ 1. Alpha\n  2. Beta\nEnter to confirm · Esc to cancel\n"
        ),
        completed.replace("↓ to manage", "esc to interrupt (2s) · ↓ to manage"),
        completed.replace(
            "────────────────\n❯",
            "────────────────\n✻ Working… (2s · ↓ 9 tokens)\n❯",
        ),
    ] {
        let rows = screen(&text);
        let mut input = quiescent_input(&rows);
        input.byte_idle_ms = 0;
        input.semantic_idle_ms = 0;
        assert_eq!(classify_state(&input, working()), working(), "{text}");
    }
}

#[test]
fn current_picker_retains_authority_over_completed_foreground() {
    let rows = screen(CAPTURED_COMPLETED);
    let mut input = quiescent_input(&rows);
    for (question, subtype) in [
        ("Opaque question?", QuestionSubtype::Unknown),
        ("Sign in to continue", QuestionSubtype::Auth),
    ] {
        input.picker_question = Some(question);
        assert_eq!(
            classify_state(&input, working()).state,
            TimelineState::Question
        );
        assert_eq!(classify_state(&input, working()).subtype, Some(subtype));
    }
}
