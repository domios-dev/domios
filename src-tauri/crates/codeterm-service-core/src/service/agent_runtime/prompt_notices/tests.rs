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
    let question = Asked::default();
    let answerable = Asked {
        agent_can_answer: true,
        ..question
    };
    assert_eq!(
        audience(agent(), answerable),
        Audience::Agent("boss".into())
    );
    assert_eq!(audience(agent(), question), Audience::Person);
    assert_eq!(
        audience(
            agent(),
            Asked {
                scheduled: true,
                ..answerable
            }
        ),
        Audience::Person,
        "the person hears about a scheduled run"
    );
    assert_eq!(
        audience(Some(ConditionOwner::User), question),
        Audience::Person
    );
    assert_eq!(audience(orphan(), question), Audience::Person);
    let nobody = Asked {
        nobody_to_ask: true,
        ..question
    };
    assert_eq!(audience(orphan(), nobody), Audience::Nobody);
    assert_eq!(audience(None, question), Audience::Nobody);
}

#[test]
fn a_password_form_is_a_secret_and_a_bare_request_is_a_permission() {
    let request = |detail: Option<Value>| {
        let prompt: PendingPrompt = serde_json::from_value(
            json!({ "request_id": "token", "question": "Token?", "options": [] }),
        )
        .unwrap();
        let identity = PromptIdentity::new(PromptKind::Structured, &prompt);
        Opened::new(
            "tab-1",
            "Worker".into(),
            "token".into(),
            prompt,
            identity,
            detail.as_ref(),
        )
        .unwrap()
    };
    let form = |format: &str| {
        request(Some(json!({ "elicitation": { "mode": "form", "fields": [
            { "name": "token", "type": "string", "format": format }
        ] } })))
    };
    assert!(form("password").secret());
    assert!(!form("email").secret());
    assert!(form("email").form && !form("email").permission());
    assert!(request(None).permission());
    assert!(request(Some(json!({ "elicitation": null, "fileDiffs": [] }))).permission());
}

#[test]
fn one_choice_offers_its_options_bound_to_the_exact_request() {
    let opened = opened(
        json!({ "id": "q", "question": "Pick", "options": [{ "label": "A", "description": "" }] }),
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
        json!({ "id": "q", "question": "Pick", "multiSelect": true, "options": [{ "label": "A" }] }),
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
fn a_long_plan_is_shortened_at_a_line_end() {
    assert_eq!(opening(" short plan\n"), "short plan");
    let text = opening(&"step → done\n".repeat(200));
    assert!(text.chars().count() < 700);
    assert!(text.lines().rev().skip(1).all(|line| line == "step → done"));
}

#[test]
fn request_keys_name_one_request() {
    assert_eq!(request_key("one"), request_key("one"));
    assert_ne!(request_key("one"), request_key("two"));
    assert_eq!(request_key("one").len(), 12);
}
