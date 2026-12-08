use super::*;
use std::cell::Cell;

#[test]
fn scans_only_until_found_and_again_after_the_file_leaves() {
    let index = Mutex::new(Index::default());
    let root = Path::new("root");
    let path = root.join("project").join("id.jsonl");
    let scans = Cell::new(0);
    let exists = Cell::new(false);
    let lookup = || {
        resolve(
            &index,
            root,
            "id.jsonl",
            || None,
            |_| exists.get(),
            || {
                scans.set(scans.get() + 1);
                exists.get().then(|| path.clone())
            },
        )
    };

    assert_eq!(lookup(), None);
    assert_eq!(lookup(), None);
    assert_eq!(scans.get(), 2, "a miss is never remembered");
    exists.set(true);
    assert_eq!(lookup(), Some(path.clone()));
    assert_eq!(lookup(), Some(path.clone()));
    assert_eq!(scans.get(), 3, "a known transcript is not rescanned");
    exists.set(false);
    assert_eq!(lookup(), None);
    assert_eq!(scans.get(), 4);
}

#[test]
fn reported_evidence_replaces_the_scan_only_inside_the_root() {
    let root = Path::new("root");
    let inside = root.join("project").join("id.jsonl");
    let outside = Path::new("elsewhere").join("project").join("id.jsonl");
    let lookup = |reported: PathBuf| {
        resolve(
            &Mutex::new(Index::default()),
            root,
            "id.jsonl",
            || Some(reported),
            |_| true,
            || None,
        )
    };

    assert_eq!(lookup(inside.clone()), Some(inside));
    assert_eq!(lookup(outside), None);
}
