use super::*;
use crate::service::messenger::HumanInput;
use std::time::Duration;

fn submissions(fixture: &RuntimeFixture) -> Vec<String> {
    fixture
        .requests()
        .iter()
        .filter(|frame| frame["method"] == "submitTurn")
        .map(|frame| serde_json::to_string(&frame["params"]).unwrap())
        .collect()
}

fn wait_submissions(fixture: &RuntimeFixture, expected: usize) {
    crate::async_runtime::block_on(async {
        let mut events = fixture.request_events.clone();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                events.borrow_and_update();
                if submissions(fixture).len() >= expected {
                    return;
                }
                events.changed().await.unwrap();
            }
        })
        .await
        .unwrap();
    });
}

#[test]
fn messages_sent_during_a_switch_follow_the_handoff_once_and_in_order() {
    let (fixture, _, _) = switch_worker_fixture();
    let service = &fixture.service;
    let sends = service
        .hold_sends_for_provider_switch(&fixture.tab)
        .unwrap();
    for text in ["first held message", "second held message"] {
        service
            .start_human_chat_send(&fixture.tab, HumanInput::composer(text), None, None)
            .unwrap();
    }
    service
        .switch_provider_in_place(
            &fixture.tab,
            PROVIDER,
            Some("supplied-model".into()),
            None,
            None,
            true,
        )
        .unwrap();
    let handoff = submissions(&fixture);
    assert_eq!(handoff.len(), 1, "{handoff:?}");
    assert!(handoff[0].contains("provider-handoff"));

    drop(sends);
    wait_submissions(&fixture, 3);
    let written = submissions(&fixture);
    assert_eq!(written.len(), 3, "{written:?}");
    assert!(written[1].contains("first held message"));
    assert!(written[2].contains("second held message"));
}
