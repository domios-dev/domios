use super::*;

fn log(root: PathBuf, bytes: usize) -> EpochLog {
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("archive.jsonl"), vec![b'x'; bytes]).unwrap();
    EpochLog {
        epoch: uuid::Uuid::new_v4().to_string(),
        first_sequence: 0,
        files: Arc::new(EpochFiles {
            root,
            lost: AtomicBool::new(false),
            write_failed: AtomicBool::new(false),
        }),
    }
}

fn append(log: &EpochLog, bytes: usize) -> std::io::Result<()> {
    use std::io::Write;
    std::fs::OpenOptions::new()
        .append(true)
        .open(log.files.root.join("archive.jsonl"))?
        .write_all(&vec![b'x'; bytes])
}

#[test]
fn disk_limits_refuse_growth_without_deleting_active_history() {
    let root = tempfile::tempdir().unwrap();
    let budget = DiskBudget::default();
    let current = log(root.path().join("current"), 8);
    let error = budget
        .write(&current, 5, 12, 32, || append(&current, 5))
        .unwrap_err();
    assert!(permanent_disk_limit(&error));
    assert_eq!(used(&current.files.root).unwrap(), 8);
    budget
        .write(&current, 4, 12, 32, || append(&current, 4))
        .unwrap();
    assert_eq!(used(&current.files.root).unwrap(), 12);
    let other = log(root.path().join("other"), 16);
    let error = budget
        .write(&other, 8, 32, 32, || append(&other, 8))
        .unwrap_err();
    assert!(!permanent_disk_limit(&error));
    assert_eq!(used(&current.files.root).unwrap(), 12);
    assert_eq!(used(&other.files.root).unwrap(), 16);
}

#[test]
fn closed_epochs_are_reclaimed_before_an_active_chat_loses_space() {
    let root = tempfile::tempdir().unwrap();
    let budget = DiskBudget::default();
    let closed = log(root.path().join("closed"), 8);
    budget.write(&closed, 0, 32, 20, || Ok(())).unwrap();
    let active = log(root.path().join("active"), 8);
    assert!(budget
        .write(&active, 8, 32, 20, || append(&active, 8))
        .is_err());
    let removed = closed.files.root.clone();
    drop(closed);
    budget
        .write(&active, 8, 32, 20, || append(&active, 8))
        .unwrap();
    assert!(!removed.exists());
    assert_eq!(used(&active.files.root).unwrap(), 16);
}
