use super::batch::handle;
use super::bookkeeping::{self, Gap, Recovery, Step};
use super::*;
use codeterm_types::agent::chat_types::ChatMsg;
use serde_json::{json, Value};
use std::sync::atomic::Ordering;

fn event(event: Value) -> RuntimeFrame {
    RuntimeFrame::Notification {
        method: "fixture/compacted".into(),
        params: json!({ "event": event }),
    }
}

fn poison() -> RuntimeFrame {
    RuntimeFrame::Notification {
        method: "fixture/compacted".into(),
        params: json!({"poison": true}),
    }
}

fn row(id: &str) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        kind: "assistant".into(),
        ..Default::default()
    }
}

/// Handles one batch while the provider answers exactly `reads` history requests.
async fn run(
    scene: &mut fixtures::Scene,
    frames: Vec<RuntimeFrame>,
    lagged: bool,
    reads: usize,
) -> Step {
    let process = scene.session.process.lock().clone().unwrap();
    let epoch = scene.session.context.lock().epoch;
    let svc = scene.fixture.service.clone();
    let session = scene.session.clone();
    let sequences = (1..=frames.len() as u64).collect();
    let work = handle(&svc, &session, &process, epoch, frames, sequences, lagged);
    let answer = async {
        for _ in 0..reads {
            let line = fixtures::read(&mut scene.peer).await;
            assert_eq!(line["method"], "thread/read");
            fixtures::write(&mut scene.peer, json!({"id": line["id"], "result": {}})).await;
        }
    };
    tokio::join!(work, answer).0
}

fn notices(scene: &fixtures::Scene) -> usize {
    scene
        .session
        .cache
        .lock()
        .rows()
        .filter(|row| row.system_subtype.as_deref() == Some("runtime_warning"))
        .count()
}

fn alive(scene: &fixtures::Scene) -> bool {
    let process = scene.session.process.lock().clone().unwrap();
    let ended = process.client.ended();
    let open = ended.borrow().is_none();
    open
}

fn history(scene: &fixtures::Scene, ids: &[&str]) {
    *scene.probe.history.lock() = ids.iter().map(ToString::to_string).collect();
}

#[test]
fn a_gap_keeps_its_oldest_floor_and_stops_retrying_until_the_turn_ends() {
    let mut gap = Gap::default();
    assert_eq!(gap.observe(false, false, 5), Recovery::None);
    assert_eq!(gap.observe(false, true, 5), Recovery::None);
    assert_eq!(gap.observe(true, false, 5), Recovery::Read { floor: 5 });
    for newest in 6..13 {
        assert_eq!(
            gap.observe(true, false, newest),
            Recovery::Read { floor: 5 }
        );
    }
    assert_eq!(gap.observe(true, false, 13), Recovery::Suspended);
    assert_eq!(gap.observe(false, false, 14), Recovery::None);
    assert_eq!(gap.observe(false, true, 14), Recovery::Read { floor: 5 });
}

#[test]
fn notice_ids_are_unique_inside_one_epoch() {
    assert_ne!(bookkeeping::warning_id(3), bookkeeping::warning_id(3));
}

#[tokio::test]
async fn a_turn_end_behind_a_rejected_frame_still_ends_the_turn() {
    let mut scene = fixtures::scene();
    scene.session.context.lock().active_turn_id = Some("turn".into());
    let frames = vec![
        event(json!({"kind":"turnState","threadId":"thread","turnId":"turn","state":"working"})),
        poison(),
        event(json!({"kind":"turnState","threadId":"thread","turnId":"turn","state":"idle"})),
    ];
    let step = run(&mut scene, frames, false, 1).await;
    assert!(matches!(step, Step::Continue));
    assert!(scene.session.context.lock().active_turn_id.is_none());
    assert!(scene.session.completions.lock().contains("thread", "turn"));
    assert!(alive(&scene));
    assert!(!scene.session.bookkeeping.lock().is_open());
    assert_eq!(notices(&scene), 0);
}

#[tokio::test]
async fn a_lost_turn_end_is_recovered_from_the_history_read_exactly_once() {
    let mut scene = fixtures::scene();
    scene.session.context.lock().active_turn_id = Some("turn".into());
    let idle = json!({"kind":"turnState","threadId":"thread","turnId":"turn","state":"idle"});
    scene.probe.history_events.lock().push(idle.clone());
    // The rejected frame carried the turn end, so only the provider's own status can report it.
    run(&mut scene, vec![poison()], false, 1).await;
    assert!(scene.session.context.lock().active_turn_id.is_none());
    assert!(scene.session.completions.lock().contains("thread", "turn"));
    assert!(alive(&scene));

    let recorded = scene.session.completions.lock().sequence();
    run(&mut scene, vec![event(idle)], false, 0).await;
    assert_eq!(scene.session.completions.lock().sequence(), recorded);
}

#[tokio::test]
async fn a_failed_approval_stays_pending_and_is_not_refused() {
    let mut scene = fixtures::scene();
    *scene.session.hook_state.lock() = json!({"keep": 1});
    let id = RpcId::String("approval".into());
    let frame = RuntimeFrame::Request {
        request_id: id.clone(),
        method: "fixture/known".into(),
        params: json!({"poison": true}),
    };
    // The helper proves that the history read is the only line the provider receives.
    let step = run(&mut scene, vec![frame], false, 1).await;
    assert!(matches!(step, Step::Continue));
    assert!(scene.session.prompts.lock().contains_key(&id));
    assert_eq!(notices(&scene), 1, "the chat says why the agent waits");
    assert_eq!(*scene.session.hook_state.lock(), json!({"keep": 1}));
    assert!(alive(&scene));
}

#[tokio::test]
async fn the_chat_says_the_same_thing_once_in_a_turn_and_again_in_the_next() {
    let scene = fixtures::scene();
    let svc = scene.fixture.service.clone();
    for turn in ["one", "one", "two"] {
        scene.session.context.lock().active_turn_id = Some(turn.into());
        bookkeeping::tell_in_turn(&svc, &scene.session, "opaque");
    }
    assert_eq!(notices(&scene), 2);
    assert!(
        scene
            .session
            .cache
            .lock()
            .rows()
            .filter(|row| row.system_subtype.as_deref() == Some("runtime_warning"))
            .all(|row| row.timestamp.is_some()),
        "daemon-made runtime_warning rows must carry host timestamps"
    );
}

#[tokio::test]
async fn lag_reads_back_only_to_the_last_known_row() {
    let mut scene = fixtures::scene();
    scene.session.cache.lock().reconcile_live(row("a"), 1);
    history(&scene, &["oldest", "older", "a", "b", "c"]);
    let step = run(&mut scene, Vec::new(), true, 3).await;
    assert!(matches!(step, Step::Continue));
    let ids: Vec<_> = scene
        .session
        .cache
        .lock()
        .rows()
        .map(|row| row.id.clone())
        .collect();
    assert_eq!(ids, ["a", "b", "c"]);
    assert_eq!(
        *scene.probe.history_orders.lock(),
        [Some(HistoryOrder::Desc); 3]
    );
    assert_eq!(notices(&scene), 0);
    assert!(alive(&scene));
}

#[tokio::test]
async fn an_empty_chat_takes_the_newest_page_without_walking_old_history() {
    let mut scene = fixtures::scene();
    let ids: Vec<String> = (0..40).map(|index| format!("m{index}")).collect();
    *scene.probe.history.lock() = ids;
    let step = run(&mut scene, Vec::new(), true, 1).await;
    assert!(matches!(step, Step::Continue));
    assert!(scene.session.cache.lock().get("m39").is_some());
    assert_eq!(scene.probe.history_orders.lock().len(), 1);
    assert_eq!(notices(&scene), 0);
}

#[tokio::test]
async fn recovery_is_bounded_and_reports_one_notice_when_rows_stay_missing() {
    let mut scene = fixtures::scene();
    scene.session.cache.lock().reconcile_live(row("known"), 1);
    let ids: Vec<String> = (0..40).map(|index| format!("m{index}")).collect();
    *scene.probe.history.lock() = ids;
    let step = run(&mut scene, Vec::new(), true, 12).await;
    assert!(matches!(step, Step::Continue));
    assert_eq!(scene.probe.history_orders.lock().len(), 12);
    assert_eq!(notices(&scene), 1);
    assert!(scene.session.bookkeeping.lock().is_open());
    assert!(alive(&scene));
}

#[tokio::test]
async fn repeated_failures_stop_reading_and_never_end_the_runtime() {
    let mut scene = fixtures::scene();
    for attempt in 0..12 {
        let reads = usize::from(attempt < 8);
        // Every read succeeds, so only the suspended tail may leave a notice.
        let step = run(&mut scene, vec![poison()], false, reads).await;
        assert!(matches!(step, Step::Continue));
    }
    assert!(scene.probe.reduce_failures.load(Ordering::SeqCst) >= 12);
    assert_eq!(scene.probe.history_orders.lock().len(), 8);
    assert_eq!(notices(&scene), 1);
    assert!(scene.session.bookkeeping.lock().noticed());
    assert!(alive(&scene));
}

#[tokio::test]
async fn a_foreign_history_page_is_dropped_and_the_runtime_stays() {
    let mut scene = fixtures::scene();
    scene.session.cache.lock().reconcile_live(row("own"), 1);
    history(&scene, &["own", "foreign-row"]);
    *scene.probe.history_thread.lock() = Some("another-thread".into());
    let step = run(&mut scene, Vec::new(), true, 1).await;
    assert!(matches!(step, Step::Continue));
    let cache = scene.session.cache.lock();
    assert!(cache.get("own").is_some());
    assert!(cache.get("foreign-row").is_none());
    drop(cache);
    assert_eq!(notices(&scene), 1);
    assert!(alive(&scene));
}
