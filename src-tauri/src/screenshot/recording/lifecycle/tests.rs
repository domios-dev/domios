use super::*;

type Calls = Arc<Mutex<Vec<&'static str>>>;

struct Fake(Calls);

impl Recorder for Fake {
    fn stop(&mut self) {
        self.0.lock().push("stop");
    }

    fn kill(&mut self) {
        self.0.lock().push("kill");
    }
}

fn recorder() -> (Box<dyn Recorder>, Calls) {
    let calls = Calls::default();
    (Box::new(Fake(calls.clone())), calls)
}

fn started(slot: &mut Slot, id: u64) -> Arc<Latch> {
    slot.begin(
        id,
        Some("chat".into()),
        PathBuf::from("a.partial.mp4"),
        false,
    )
    .expect("slot is free")
}

#[test]
fn a_stop_that_arrives_before_the_recorder_reaches_it_on_attach() {
    let mut slot = Slot::new();
    started(&mut slot, 1);
    assert_eq!(slot.stop(false), Some(Some("chat".into())));
    let (fake, calls) = recorder();
    assert!(!slot.attach(1, fake));
    assert_eq!(*calls.lock(), ["stop"]);
    assert!(!slot.wants_control(1));
}

#[test]
fn shutdown_during_recording_stops_it_delivers_nothing_and_can_force_it() {
    let mut slot = Slot::new();
    started(&mut slot, 1);
    let (fake, calls) = recorder();
    assert!(slot.attach(1, fake));
    let exited = slot.abandon().expect("a recording to wait for");
    assert!(!exited.wait(Duration::ZERO));
    slot.kill();
    assert_eq!(*calls.lock(), ["stop", "kill"]);
    let session = slot
        .finish(1)
        .expect("still owned until the backend reports");
    assert!(session.abandoned && session.discard);
}

#[test]
fn a_recorder_that_finished_first_is_stopped_and_cannot_revive_the_session() {
    let mut slot = Slot::new();
    started(&mut slot, 1);
    assert!(slot.finish(1).is_some());
    let (fake, calls) = recorder();
    assert!(!slot.attach(1, fake));
    assert_eq!(*calls.lock(), ["stop"]);
    assert!(slot.finish(1).is_none());
    assert!(!slot.wants_control(1));
}

#[test]
fn a_late_report_never_takes_the_next_recording() {
    let mut slot = Slot::new();
    started(&mut slot, 1);
    assert!(slot.begin(2, None, PathBuf::from("b"), false).is_none());
    assert!(slot.finish(2).is_none());
    assert!(slot.is_busy());
}
