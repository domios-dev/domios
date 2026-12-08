use super::*;
use codeterm_types::pty::{PendingPrompt, PromptKind, PromptOption};
use std::time::Duration;

fn identity(label: &str) -> PromptIdentity {
    PromptIdentity::new(
        PromptKind::Provider,
        &PendingPrompt {
            request_id: None,
            question: "opaque".into(),
            options: vec![PromptOption {
                label: label.into(),
                value: "1".into(),
            }],
            sections: None,
            multi_select: None,
            submit_available: None,
            selected_values: None,
        },
    )
}

fn fence(pty: &str, nonce: Option<&str>, occurrence: Option<Instant>, label: &str) -> AnswerFence {
    AnswerFence {
        pty_id: pty.into(),
        binding_nonce: nonce.map(str::to_string),
        occurrence,
        identity: Some(identity(label)),
    }
}

fn claimed(fence: AnswerFence, absence_epoch: u64) -> AnswerClaim {
    AnswerClaim {
        fence,
        absence_epoch,
    }
}

#[test]
fn one_answer_per_occurrence_and_launch() {
    let first = Instant::now();
    let later = first + Duration::from_millis(1);
    let answered = claimed(fence("pty", Some("n1"), Some(first), "a"), 4);

    assert_eq!(
        decide(None, &fence("pty", Some("n1"), Some(first), "a"), 4),
        ClaimVerdict::Granted
    );
    // A concurrent or re-mounted answer to the same occurrence, even after absence.
    assert_eq!(
        decide(
            Some(&answered),
            &fence("pty", Some("n1"), Some(first), "a"),
            9
        ),
        ClaimVerdict::AlreadyAnswered
    );
    // Re-detected while the written answer may still be landing.
    assert_eq!(
        decide(
            Some(&answered),
            &fence("pty", Some("n1"), Some(later), "a"),
            4
        ),
        ClaimVerdict::AnswerInFlight
    );
    // The screen was seen without the prompt: a new occurrence is a new question.
    assert_eq!(
        decide(
            Some(&answered),
            &fence("pty", Some("n1"), Some(later), "a"),
            5
        ),
        ClaimVerdict::Granted
    );
    // A different prompt, or a new launch, is never blocked by the old claim.
    assert_eq!(
        decide(
            Some(&answered),
            &fence("pty", Some("n1"), Some(later), "b"),
            4
        ),
        ClaimVerdict::Granted
    );
    assert_eq!(
        decide(
            Some(&answered),
            &fence("pty", Some("n2"), Some(first), "a"),
            4
        ),
        ClaimVerdict::Granted
    );
    assert_eq!(
        decide(
            Some(&answered),
            &fence("pty-2", Some("n1"), Some(first), "a"),
            4
        ),
        ClaimVerdict::Granted
    );
}

#[test]
fn unknown_occurrence_waits_for_absence() {
    let answered = claimed(fence("pty", None, None, "a"), 2);
    assert_eq!(
        decide(Some(&answered), &fence("pty", None, None, "b"), 2),
        ClaimVerdict::AnswerInFlight
    );
    assert_eq!(
        decide(Some(&answered), &fence("pty", None, None, "a"), 3),
        ClaimVerdict::Granted
    );
}

#[test]
fn concurrent_claims_grant_exactly_one() {
    let tab = format!("claim-{}", uuid::Uuid::new_v4());
    let occurrence = Some(Instant::now());
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
    let verdicts = (0..8)
        .map(|_| {
            let (tab, barrier) = (tab.clone(), barrier.clone());
            std::thread::spawn(move || {
                barrier.wait();
                claim(&tab, fence("pty", Some("n"), occurrence, "a"), 0)
            })
        })
        .collect::<Vec<_>>()
        .into_iter()
        .map(|handle| handle.join().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        verdicts
            .iter()
            .filter(|verdict| **verdict == ClaimVerdict::Granted)
            .count(),
        1
    );
    forget_tab(&tab);
    assert_eq!(
        claim(&tab, fence("pty", Some("n"), occurrence, "a"), 0),
        ClaimVerdict::Granted
    );
    forget_tab(&tab);
}
