use super::*;

#[test]
fn shared_read_pressure_is_a_retryable_transport_failure_instead_of_source_loss() {
    let (mux, _) = codeterm_service_core::multiplexer::state::MultiplexerState::new();
    let fixture = codeterm_service_core::service::test_fixture::ServiceFixture::new(mux);
    let _held: Vec<_> = (0..4)
        .map(|_| host_reader::try_admit_read(&fixture.service).unwrap())
        .collect();
    let error = host_reader::try_admit_read(&fixture.service).err().unwrap();
    let (status, body) = read_failure(error);
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    let body: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["code"], "request_busy");
    assert_eq!(body["retryable"], true);
    assert_eq!(body["resource"], "host_transcript");
    assert_eq!(
        read_failure("opaque source error".into()).0,
        StatusCode::CONFLICT
    );
}

#[test]
fn start_accepts_the_host_cut_and_preserves_the_callers_close_lease() {
    let body: ChatSubscriptionBody = serde_json::from_value(serde_json::json!({
        "host_transcript":true, "subscriptionId":"own-reader", "known_cut":{"epoch":"owner-epoch","revision":17}
    }))
    .unwrap();
    assert_eq!(body.subscription_id, "own-reader");
    assert!(require_host_transcript(body.host_transcript).is_ok());
    let cut = body.known_cut.unwrap();
    assert_eq!(cut.epoch, "owner-epoch");
    assert_eq!(cut.revision, 17);
    let page: ChatPageBody = serde_json::from_value(serde_json::json!({
        "host_transcript":true, "epoch":"owner-epoch", "target":{"kind":"around","id":"visit:first-A:row"}
    }))
    .unwrap();
    assert_eq!(page.epoch, "owner-epoch");
    assert!(
        matches!(page.target, codeterm_types::host_transcript::HostTranscriptTarget::Around { id } if id == "visit:first-A:row")
    );
}

#[test]
fn old_chat_requests_require_an_interface_update_before_source_work() {
    for marker in [None, Some(false), Some(true)] {
        let mut start = serde_json::json!({"subscriptionId":"reader"});
        let mut resume = serde_json::json!({});
        let mut backfill = serde_json::json!({"before_offset":0});
        let mut page = serde_json::json!({"epoch":"own", "target":{"kind":"before","id":"row"}});
        if let Some(marker) = marker {
            for body in [&mut start, &mut resume, &mut backfill, &mut page] {
                body["host_transcript"] = marker.into();
            }
        }
        let start: ChatSubscriptionBody = serde_json::from_value(start).unwrap();
        let resume: ChatResumeBody = serde_json::from_value(resume).unwrap();
        let backfill: ChatBackfillBody = serde_json::from_value(backfill).unwrap();
        let page: ChatPageBody = serde_json::from_value(page).unwrap();
        for enabled in [
            start.host_transcript,
            resume.host_transcript,
            backfill.host_transcript,
            page.host_transcript,
        ] {
            match require_host_transcript(enabled) {
                Ok(()) => assert_eq!(marker, Some(true)),
                Err((status, body)) => {
                    assert_ne!(marker, Some(true));
                    assert_eq!(status, StatusCode::UPGRADE_REQUIRED);
                    let body: serde_json::Value = serde_json::from_str(&body).unwrap();
                    assert_eq!(body["code"], "version_unsupported");
                }
            }
        }
    }
}
