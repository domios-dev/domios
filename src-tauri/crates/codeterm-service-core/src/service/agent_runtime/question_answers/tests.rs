use super::*;

fn questions(value: Value) -> Vec<Question> {
    asked(Some(
        &json!({ "elicitation": { "mode": "questions", "questions": value } }),
    ))
    .expect("questions")
}

/// The shape every provider publishes: an option is a label and a description.
fn color(extra: Value) -> Value {
    let mut question = json!({
        "id": "q", "header": "", "question": "Which color?",
        "options": [{ "label": "Red", "description": "" }, { "label": "Blue", "description": "calm" }]
    });
    for (key, value) in extra.as_object().unwrap() {
        question[key] = value.clone();
    }
    question
}

fn answered(questions: &[Question], answer: &str) -> Option<Value> {
    let reply: Value = serde_json::from_str(&reply_for(questions, answer)?).unwrap();
    Some(reply["answers"].clone())
}

#[test]
fn only_question_requests_are_read_as_questions() {
    assert!(asked(None).is_none());
    assert!(asked(Some(
        &json!({ "elicitation": { "mode": "permission", "reason": "x" } })
    ))
    .is_none());
    assert!(asked(Some(
        &json!({ "elicitation": { "mode": "questions", "questions": [] } })
    ))
    .is_none());
}

/// Each plugin's own test proves that it produces its file.
#[test]
fn every_provider_question_gets_buttons_numbers_and_a_report() {
    for fixture in [
        include_str!(
            "../../../../../../../plugins/provider-claude/tests/fixtures/question-elicitation.json"
        ),
        include_str!(
            "../../../../../../../plugins/provider-codex/tests/fixtures/question-elicitation.json"
        ),
        include_str!(
            "../../../../../../../plugins/provider-acp/tests/fixtures/question-elicitation.json"
        ),
    ] {
        let fixture: Value = serde_json::from_str(fixture).unwrap();
        let detail = json!({ "elicitation": fixture["elicitation"] });
        let asked = asked(Some(&detail)).expect("a provider question is readable");
        let taps = tap_answers(&asked).expect("its options are buttons");
        let labels: Vec<_> = taps.iter().map(|tap| tap.label.as_str()).collect();
        assert_eq!(labels, ["Staging", "Production"]);
        let id = asked[0].id.clone();
        assert_eq!(answered(&asked, "2"), Some(json!({ id: "Production" })));
        assert!(report_text(&asked, "respond").contains("2. Production"));
    }
}

#[test]
fn one_choice_becomes_buttons_that_carry_the_reply_the_chat_sends() {
    let asked = questions(json!([color(json!({}))]));
    let taps = tap_answers(&asked).unwrap();
    assert_eq!(taps[1].label, "Blue");
    assert_eq!(
        serde_json::from_str::<Value>(&taps[1].reply).unwrap(),
        json!({ "action": "answer", "answers": { "q": "Blue" } })
    );
    let from_chat = r#"{"answers":{"q":"Blue"},"action":"answer"}"#;
    assert_eq!(tapped(&asked, from_chat), Some(taps[1].reply.clone()));
    assert_eq!(
        tapped(&asked, r#"{"action":"answer","answers":{"q":"green"}}"#),
        None
    );
}

#[test]
fn requests_one_tap_cannot_answer_get_no_buttons() {
    for asked in [
        json!([color(json!({ "multiSelect": true }))]),
        json!([color(json!({ "secret": true }))]),
        json!([color(json!({ "options": [] }))]),
        json!([color(
            json!({ "options": [{ "label": "Same" }, { "label": "Same" }] })
        )]),
        json!([color(json!({})), color(json!({ "id": "other" }))]),
    ] {
        assert!(tap_answers(&questions(asked)).is_none());
    }
}

#[test]
fn a_short_answer_becomes_the_reply_for_its_question() {
    let asked = questions(json!([color(json!({}))]));
    assert_eq!(answered(&asked, "2"), Some(json!({ "q": "Blue" })));
    assert_eq!(answered(&asked, "BLUE"), Some(json!({ "q": "Blue" })));
    assert_eq!(
        answered(&asked, "dark green"),
        Some(json!({ "q": "dark green" }))
    );
    assert_eq!(answered(&asked, " "), None);

    let closed = questions(json!([color(json!({ "allowCustom": false }))]));
    assert_eq!(answered(&closed, "dark green"), None);

    let many = questions(json!([color(json!({ "multiSelect": true }))]));
    assert_eq!(
        answered(&many, "2, 1, 2"),
        Some(json!({ "q": ["Blue", "Red"] }))
    );
    assert_eq!(answered(&many, "green"), Some(json!({ "q": ["green"] })));
}

#[test]
fn the_shown_number_wins_over_an_equal_label() {
    let asked = questions(json!([color(
        json!({ "options": [{ "label": "3" }, { "label": "5" }, { "label": "8" }] })
    )]));
    assert_eq!(answered(&asked, "3"), Some(json!({ "q": "8" })));
    assert_eq!(answered(&asked, "5"), Some(json!({ "q": "5" })));
}

#[test]
fn several_questions_and_secrets_need_the_complete_reply() {
    let two = questions(json!([color(json!({})), color(json!({ "id": "other" }))]));
    assert_eq!(answered(&two, "1"), None);
    let complete = r#"{"action":"answer","answers":{"q":"Red","other":"Blue"}}"#;
    assert_eq!(reply_for(&two, complete).as_deref(), Some(complete));

    let secret = questions(json!([color(json!({ "secret": true, "options": [] }))]));
    assert!(asks_for_secret(&secret));
    assert_eq!(answered(&secret, "opaque"), None);
}
