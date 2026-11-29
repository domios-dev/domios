use super::*;

fn sample_query() -> ReceiverStatusQuery {
    let mut request = vec![0u8; 64];
    request[0] = 85;
    request[1] = 170;
    ReceiverStatusQuery {
        usage_page: 65424,
        usage: 1,
        report_id: 85,
        request,
    }
}

fn report_with(tx1_connected: u8, tx2_connected: u8, tx1_pct: u8, tx2_pct: u8) -> Vec<u8> {
    let mut report = vec![0u8; 64];
    report[0] = 85;
    report[1] = 187;
    report[2] = 221;
    report[3] = 16;
    report[4] = 128;
    report[5] = 0;
    report[6] = 4;
    report[7] = tx1_connected;
    report[8] = tx2_connected;
    report[9] = tx1_pct;
    report[10] = tx2_pct;
    report
}

#[test]
fn report_diff_notifies_on_transmitter_swap_and_deduplicates_identical_frames() {
    let query = sample_query();
    let tx1_only = report_with(1, 0, 90, 0);
    let none_connected = report_with(0, 0, 0, 0);
    let tx2_only = report_with(0, 1, 0, 74);
    let tx2_lower = report_with(0, 1, 0, 73);

    let mut filter = StatusReportFilter::new(&query, Some(tx1_only.clone()), 100);
    assert_eq!(
        filter.observe_raw_report(&tx1_only, 110),
        StatusReportDecision::Unchanged
    );
    assert_eq!(
        filter.observe_raw_report(&none_connected, 120),
        StatusReportDecision::NotifyChanged
    );
    assert_eq!(
        filter.observe_raw_report(&none_connected, 130),
        StatusReportDecision::Unchanged
    );
    assert_eq!(
        filter.observe_raw_report(&tx2_only, 140),
        StatusReportDecision::NotifyChanged
    );
    assert_eq!(
        filter.observe_raw_report(&tx2_lower, 150),
        StatusReportDecision::NotifyChanged
    );
}

#[test]
fn self_query_echo_never_triggers_refresh_loop_regardless_of_arrival_order() {
    let query = sample_query();
    let initial = report_with(1, 0, 88, 0);
    let updated = report_with(0, 1, 0, 62);

    // Ordering 1: ReadFile finishes first, then WM_INPUT delivers the delayed echo.
    let mut filter = StatusReportFilter::new(&query, Some(initial.clone()), 100);
    filter.begin_self_query();
    assert_eq!(
        filter.finish_self_query(Some(&updated), 120),
        StatusReportDecision::Unchanged
    );
    assert_eq!(
        filter.observe_raw_report(&updated, 135),
        StatusReportDecision::Unchanged
    );

    // Ordering 2: WM_INPUT delivers the reply while ReadFile is still in flight.
    let next = report_with(0, 1, 0, 61);
    filter.begin_self_query();
    assert_eq!(
        filter.observe_raw_report(&next, 200),
        StatusReportDecision::SuppressedSelfQuery
    );
    assert_eq!(
        filter.finish_self_query(Some(&next), 210),
        StatusReportDecision::SuppressedSelfQuery
    );
    assert_eq!(
        filter.observe_raw_report(&next, 220),
        StatusReportDecision::Unchanged
    );
}

#[test]
fn concurrent_different_report_during_self_query_notifies_once_and_failed_query_restores_state() {
    let query = sample_query();
    let initial = report_with(1, 0, 80, 0);
    let query_reply = report_with(0, 0, 0, 0);
    let concurrent_tx2 = report_with(0, 1, 0, 95);

    let mut filter = StatusReportFilter::new(&query, Some(initial), 100);
    filter.begin_self_query();
    assert_eq!(
        filter.observe_raw_report(&concurrent_tx2, 110),
        StatusReportDecision::SuppressedSelfQuery
    );
    assert_eq!(
        filter.finish_self_query(Some(&query_reply), 120),
        StatusReportDecision::NotifyChanged
    );

    // Failed self-query clears in_flight without overwriting last_report.
    filter.begin_self_query();
    assert_eq!(
        filter.observe_raw_report(&concurrent_tx2, 130),
        StatusReportDecision::SuppressedSelfQuery
    );
    assert_eq!(
        filter.finish_self_query(None, 140),
        StatusReportDecision::Ignored
    );
    assert_eq!(
        filter.observe_raw_report(&query_reply, 150),
        StatusReportDecision::Unchanged
    );
    assert_eq!(
        filter.observe_raw_report(&concurrent_tx2, 160),
        StatusReportDecision::NotifyChanged
    );
}

#[test]
fn malformed_reports_are_ignored_and_burst_chatter_is_bounded() {
    let query = sample_query();
    let mut filter = StatusReportFilter::new(&query, None, 0);

    let mut wrong_id = report_with(1, 0, 50, 0);
    wrong_id[0] = 99;
    assert_eq!(
        filter.observe_raw_report(&wrong_id, 10),
        StatusReportDecision::Ignored
    );
    assert_eq!(
        filter.observe_raw_report(&[85, 1, 2], 20),
        StatusReportDecision::Ignored
    );

    // First 4 distinct frames in a burst fire immediately; the 5th at the same instant is bounded.
    for pct in 1..=4 {
        assert_eq!(
            filter.observe_raw_report(&report_with(1, 0, pct, 0), 100),
            StatusReportDecision::NotifyChanged
        );
    }
    assert_eq!(
        filter.observe_raw_report(&report_with(1, 0, 5, 0), 100),
        StatusReportDecision::RateLimited
    );
    // After one refill interval, notification resumes.
    assert_eq!(
        filter.observe_raw_report(&report_with(1, 0, 6, 0), 100 + TOKEN_REFILL_MS),
        StatusReportDecision::NotifyChanged
    );
}

#[test]
fn receiver_identity_and_separate_usage_registration_rules_are_exact() {
    let selected = r"\\?\HID#VID_3547&PID_0008&MI_00&Col01#8&2aa4ce89&0&0000#{guid}";
    assert!(matches_selected_receiver(
        selected,
        42,
        &selected.to_ascii_lowercase(),
        42
    ));
    assert!(!matches_selected_receiver(selected, 42, selected, 43));
    assert!(!matches_selected_receiver(
        selected,
        42,
        &selected.replace("2aa4ce89", "other"),
        42
    ));

    let query = sample_query();
    assert!(needs_separate_raw_input_registration(12, 1, &query));
    assert!(!needs_separate_raw_input_registration(65424, 1, &query));
}
