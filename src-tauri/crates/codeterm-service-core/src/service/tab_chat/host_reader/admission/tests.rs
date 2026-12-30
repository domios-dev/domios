use super::*;

#[test]
fn one_shared_raw_record_reservation_refuses_other_chats_without_waiting() {
    let admission = Arc::new(Admission::default());
    let held = admission
        .try_projection(codeterm_plugin::jsonl_window::MAX_RECORD_BYTES)
        .unwrap();
    assert_eq!(admission.raw.available_permits(), 0);
    for _chat in 0..32 {
        let error = admission.try_projection(QUANTUM).err().unwrap();
        assert!(is_busy_error(&error));
        let error: serde_json::Value = serde_json::from_str(&error).unwrap();
        assert_eq!(error["code"], "request_busy");
        assert_eq!(error["retryable"], true);
    }
    assert_eq!(admission.projections.available_permits(), READERS - 1);
    drop(held);
    assert_eq!(admission.raw.available_permits(), RAW_UNITS);
    assert!(admission
        .try_projection(codeterm_plugin::jsonl_window::MAX_RECORD_BYTES)
        .is_ok());
}

#[test]
fn scans_and_projection_slots_are_reserved_before_a_whole_record_is_materialized() {
    let admission = Arc::new(Admission::default());
    let mut scans: Vec<_> = (0..READERS)
        .map(|_| admission.try_projection(QUANTUM).unwrap())
        .collect();
    assert_eq!(admission.raw.available_permits(), RAW_UNITS - READERS);
    assert!(is_busy_error(
        &admission.try_projection(QUANTUM).err().unwrap()
    ));
    let mut last = scans.pop().unwrap();
    drop(scans);
    last.reserve(codeterm_plugin::jsonl_window::MAX_RECORD_BYTES)
        .unwrap();
    assert_eq!(admission.raw.available_permits(), 0);
    drop(last);
    assert_eq!(admission.projections.available_permits(), READERS);
    assert_eq!(admission.raw.available_permits(), RAW_UNITS);
}

#[test]
fn a_rejected_reservation_resize_releases_every_prior_byte_and_slot() {
    let admission = Arc::new(Admission::default());
    let mut first = admission.try_projection(QUANTUM).unwrap();
    let other = admission.try_projection(QUANTUM).unwrap();
    assert!(is_busy_error(
        &first
            .reserve(codeterm_plugin::jsonl_window::MAX_RECORD_BYTES)
            .unwrap_err()
    ));
    assert_eq!(admission.raw.available_permits(), RAW_UNITS - 1);
    drop(other);
    first
        .reserve(codeterm_plugin::jsonl_window::MAX_RECORD_BYTES)
        .unwrap();
    drop(first);
    assert_eq!(admission.raw.available_permits(), RAW_UNITS);
    assert_eq!(admission.projections.available_permits(), READERS);
}

#[test]
fn a_reader_scope_releases_its_permit_and_thread_marker_on_failure() {
    let admission = Arc::new(Admission::default());
    let permit = admission.try_read().unwrap();
    let key = Arc::as_ptr(&admission) as usize;
    let failed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        permit.run(|| {
            assert_eq!(ACTIVE.with(Cell::get), key);
            panic!("opaque read failure");
        })
    }));
    assert!(failed.is_err());
    assert_eq!(ACTIVE.with(Cell::get), 0);
    assert_eq!(admission.readers.available_permits(), READERS);
}
