use super::*;
use codeterm_types::agent::chat_types::ChatMsg;
use parking_lot::Mutex;
use serde_json::Value;

#[derive(Default)]
struct CapturedUi(Mutex<Vec<Value>>);

impl UiEvents for CapturedUi {
    fn emit(&self, _: &str, payload: Value) {
        self.0.lock().push(payload);
    }
    fn emit_to(&self, _: &str, event: &str, payload: Value) {
        self.emit(event, payload);
    }
}

fn row(id: &str, body: &str) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        kind: "assistant".into(),
        content: body.into(),
        ..Default::default()
    }
}

#[test]
fn quiet_binding_and_ready_transitions_request_attach_without_a_row() {
    let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let session = engine::for_tab(&tab).unwrap();
    session
        .thread_loaded
        .store(false, std::sync::atomic::Ordering::Release);
    let event = format!("tab-chat-msg-{tab}");
    announce_binding(&fixture.service, &session);
    let first = fixture
        .ui
        .0
        .lock()
        .iter()
        .filter(|(name, _)| *name == event)
        .map(|(_, payload)| payload.clone())
        .collect::<Vec<_>>();
    assert_eq!(first.len(), 1);
    let cut = session.cache.lock().revision();
    assert_eq!(
        first[0]["transcript_change"]["epoch"],
        session.cache.lock().counting_epoch()
    );
    assert_eq!(first[0]["transcript_change"]["revision"], cut);
    assert!(first[0]["transcript_change"]["upserts"]
        .as_array()
        .unwrap()
        .is_empty());
    assert!(session.cache.lock().rows().next().is_none());
    announce_binding(&fixture.service, &session);
    assert_eq!(
        fixture
            .ui
            .0
            .lock()
            .iter()
            .filter(|(name, _)| *name == event)
            .count(),
        1
    );
    session
        .thread_loaded
        .store(true, std::sync::atomic::Ordering::Release);
    announce_binding(&fixture.service, &session);
    let ready = fixture
        .ui
        .0
        .lock()
        .iter()
        .filter(|(name, _)| *name == event)
        .map(|(_, payload)| payload.clone())
        .collect::<Vec<_>>();
    assert_eq!(ready.len(), 2);
    assert!(ready[1]["transcript_change"]["revision"].as_u64().unwrap() > cut + 1);
    assert!(ready[1]["transcript_change"]["upserts"]
        .as_array()
        .unwrap()
        .is_empty());
    let cache = session.cache.lock();
    assert!(cache
        .transcript_changes(cache.counting_epoch(), cut)
        .is_none());
    assert!(cache.rows().next().is_none());
}

#[test]
fn a_nonempty_attached_chat_keeps_replay_across_ready_and_failed_announcements() {
    use crate::service::agent_runtime::{model::RuntimePhase, transport::host_read};
    use codeterm_types::host_transcript::{HostTranscriptCut, HostTranscriptRead};
    for failed in [false, true] {
        let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
        let session = engine::for_tab(&tab).unwrap();
        session
            .thread_loaded
            .store(false, std::sync::atomic::Ordering::Release);
        session.state.lock().phase = RuntimePhase::Loading;
        session
            .cache
            .lock()
            .reconcile(row("already-visible", "opaque"));
        let HostTranscriptRead::Page { page } = host_read(&fixture.service, &tab, None).unwrap()
        else {
            panic!("initial page");
        };
        let cut = HostTranscriptCut {
            epoch: page.epoch,
            revision: page.revision,
        };
        if failed {
            session.state.lock().phase = RuntimePhase::Degraded {
                reason: "fixture failure".into(),
            };
        } else {
            session
                .thread_loaded
                .store(true, std::sync::atomic::Ordering::Release);
            session.state.lock().phase = RuntimePhase::Ready;
        }
        announce_binding(&fixture.service, &session);
        assert!(
            super::super::host_prefix::history_failure(&session).is_none(),
            "a non-stored runtime is not failed history"
        );
        assert_eq!(session.cache.lock().revision(), cut.revision);
        let HostTranscriptRead::Changes {
            epoch,
            revision,
            changes,
        } = host_read(&fixture.service, &tab, Some(&cut)).unwrap()
        else {
            panic!("announcement must preserve replay");
        };
        assert_eq!(epoch, cut.epoch);
        assert_eq!(revision, cut.revision);
        assert!(changes.is_empty());
    }
}

#[test]
fn runtime_stream_uses_cache_identity_and_revision_and_publishes_removal_once() {
    let (_fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let session = engine::for_tab(&tab).unwrap();
    let context = session.context.lock().clone();
    let ui = CapturedUi::default();
    for n in 1..=25 {
        let item = session
            .cache
            .lock()
            .reconcile_live(row("answer", &"a".repeat(n)), n as u64);
        crate::service::tab_chat::structured_sink::emit_live_runtime_chat_msg(
            &ui,
            &tab,
            &item,
            None,
            context.thread_id.as_deref(),
            Some(&context.binding_nonce),
            None,
        );
    }
    let before = ui.0.lock().clone();
    assert_eq!(before.len(), 25);
    assert_eq!(before[0]["transcript_change"]["upserts"][0]["seq"], 0);
    for (n, event) in before.iter().enumerate() {
        let change = &event["transcript_change"];
        assert_eq!(change["revision"], (n + 1) as u64);
        assert_eq!(
            change["epoch"],
            session.cache.lock().counting_epoch().to_owned()
        );
        if n > 0 {
            assert_eq!(change["appends"][0]["seq"], 0);
            assert_eq!(change["appends"][0]["append"], "a");
        }
    }
    session.cache.lock().withdraw("answer");
    publish_to(&ui, &session, None);
    let count = ui.0.lock().len();
    publish_to(&ui, &session, None);
    assert_eq!(ui.0.lock().len(), count);
    assert_eq!(
        ui.0.lock().last().unwrap()["transcript_change"]["removals"][0],
        "answer"
    );
}

#[test]
fn host_warning_is_readable_and_emitted_once_and_cached_copies_cannot_regress_it() {
    let (_fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let session = engine::for_tab(&tab).unwrap();
    let context = session.context.lock().clone();
    let ui = CapturedUi::default();
    let warning = ChatMsg {
        id: "cloud-hours-exhausted-123".into(),
        kind: "system".into(),
        content: "Machine sleep notice".into(),
        ..Default::default()
    };
    for _ in 0..2 {
        crate::service::tab_chat::structured_sink::emit_chat_msgs(
            &ui,
            &tab,
            std::slice::from_ref(&warning),
            None,
            context.thread_id.as_deref(),
            Some(&context.binding_nonce),
        );
    }
    assert_eq!(
        session.cache.lock().get(&warning.id).unwrap().content,
        warning.content
    );
    assert_eq!(ui.0.lock().len(), 1);
    assert_eq!(
        ui.0.lock()[0]["transcript_change"]["upserts"][0]["id"],
        warning.id
    );
    let mut updated = warning.clone();
    updated.content.push_str(" updated");
    session.cache.lock().reconcile(updated.clone());
    crate::service::tab_chat::structured_sink::emit_cached_runtime_chat_msgs(
        &ui,
        &tab,
        &[warning],
        None,
        context.thread_id.as_deref(),
        Some(&context.binding_nonce),
    );
    assert_eq!(
        session.cache.lock().get(&updated.id).unwrap().content,
        updated.content
    );
    assert_eq!(ui.0.lock().len(), 2);
}

#[test]
fn unreplayable_mutation_skips_a_revision_instead_of_inventing_a_snapshot_patch() {
    let (_fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture();
    let session = engine::for_tab(&tab).unwrap();
    let ui = CapturedUi::default();
    session
        .cache
        .lock()
        .reconcile_live(row("answer", "body"), 1);
    publish_to(&ui, &session, None);
    let previous = session.cache.lock().revision();
    {
        let mut cache = session.cache.lock();
        cache.begin_cached_backfill();
        cache.reconcile_backfill(vec![row("older", "older")]);
    }
    publish_to(&ui, &session, None);
    let event = ui.0.lock().last().unwrap().clone();
    let change = &event["transcript_change"];
    assert!(change["revision"].as_u64().unwrap() > previous + 1);
    assert!(change["upserts"].as_array().unwrap().is_empty());
    assert!(change["removals"].as_array().unwrap().is_empty());
    assert!(change["appends"].as_array().unwrap().is_empty());
}
