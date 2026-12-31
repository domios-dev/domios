use super::*;
use parking_lot::Mutex;
use std::sync::{mpsc, Arc};

fn row(id: &str, body: &str) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        kind: if id == "tool" {
            "tool_call"
        } else {
            "assistant"
        }
        .into(),
        tool_status: (id == "tool").then(|| body.to_owned()),
        content: body.into(),
        ..Default::default()
    }
}

fn during_read(change: impl FnOnce(&mut ItemCache)) -> Result<ReadCut, String> {
    let cache = Arc::new(Mutex::new(ItemCache::default()));
    cache.lock().reconcile(row("tool", "running"));
    let cut = ReadCut::capture(&cache.lock());
    let (reading, opened) = mpsc::sync_channel(0);
    let (release, resumed) = mpsc::sync_channel(0);
    let reader = cache.clone();
    let pending = std::thread::spawn(move || {
        reading.send(()).unwrap();
        resumed.recv().unwrap();
        let result = cut.finish(&reader.lock(), &[row("tool", "running")]);
        result
    });
    opened.recv().unwrap();
    change(&mut cache.lock());
    release.send(()).unwrap();
    pending.join().unwrap()
}

#[test]
fn completion_and_reset_during_an_external_read_reject_the_cut() {
    assert!(
        matches!(during_read(|cache| { cache.reconcile(row("tool", "completed")); }), Err(error) if error == CHANGED)
    );
    assert!(matches!(during_read(ItemCache::reset), Err(error) if error == CHANGED));
}

#[test]
fn unrelated_change_stamps_the_current_revision_without_replacing_the_page() {
    let cut = during_read(|cache| {
        cache.reconcile(row("later", "later body"));
    })
    .unwrap();
    assert_eq!(cut.revision, 2);
}
