use super::*;
use serde_json::json;

fn opened(question: Value) -> Opened {
    let prompt: PendingPrompt =
        serde_json::from_value(json!({ "request_id": "token", "question": "Pick", "options": [] }))
            .unwrap();
    let identity = PromptIdentity::new(PromptKind::Structured, &prompt);
    let detail = json!({ "elicitation": { "mode": "questions", "questions": [question] } });
    Opened::new(
        "tab-1",
        "Worker".into(),
        "token".into(),
        prompt,
        identity,
        Some(&detail),
    )
    .unwrap()
}

#[test]
fn a_question_reaches_its_owner_and_never_a_run_nobody_watches() {
    let agent = || Some(ConditionOwner::Reporter(Some("boss".into())));
    let orphan = || Some(ConditionOwner::Reporter(None));
    assert_eq!(
        audience(agent(), false, true, false),
        Audience::Agent("boss".into())
    );
    assert_eq!(
        audience(agent(), false, false, false),
        Audience::Agent("boss".into())
    );
    assert_eq!(
        audience(agent(), false, true, true),
        Audience::Person,
        "a secret never passes through another agent"
    );
    assert_eq!(
        audience(Some(ConditionOwner::User), false, true, false),
        Audience::Person
    );
    assert_eq!(audience(orphan(), false, true, false), Audience::Person);
    assert_eq!(audience(orphan(), true, true, false), Audience::Nobody);
    assert_eq!(audience(None, false, true, false), Audience::Nobody);
}

#[test]
fn only_recent_activity_in_the_open_tab_counts_as_looking() {
    assert!(is_looking(Some("tab"), "tab", 1_000, 1_000 + LOOKING_MS));
    assert!(!is_looking(Some("tab"), "tab", 1_000, 1_001 + LOOKING_MS));
    assert!(!is_looking(Some("other"), "tab", 1_000, 1_000));
    assert!(!is_looking(None, "tab", 1_000, 1_000));
}

#[test]
fn one_choice_offers_its_options_bound_to_the_exact_request() {
    let opened = opened(
        json!({ "id": "q", "question": "Pick", "options": [{ "value": "a", "label": "A" }] }),
    );
    let actions = opened.actions();
    let [NotificationAction::RespondPromptOption {
        label, identity, ..
    }] = actions.as_slice()
    else {
        panic!("expected one answer button: {actions:?}");
    };
    assert_eq!(label, "A");
    assert_eq!(identity.request_id.as_deref(), Some("token"));
}

#[test]
fn an_answer_a_button_cannot_carry_opens_the_tab() {
    for question in [
        json!({ "id": "q", "question": "Pick", "multiSelect": true, "options": [{ "value": "a", "label": "A" }] }),
        json!({ "id": "q", "question": "Password?", "secret": true }),
    ] {
        let actions = opened(question).actions();
        assert!(
            matches!(actions.as_slice(), [NotificationAction::Url { value, .. }] if value == "domios://tab/tab-1"),
            "{actions:?}"
        );
    }
}

#[test]
fn request_keys_name_one_request() {
    assert_eq!(request_key("one"), request_key("one"));
    assert_ne!(request_key("one"), request_key("two"));
    assert_eq!(request_key("one").len(), 12);
}
