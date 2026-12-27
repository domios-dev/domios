use super::*;

#[test]
fn startup_recovery_retries_only_typed_availability_failures() {
    let absent = HelperFailure::Exit {
        code: Some(codeterm_types::server_bootstrap::BOOTSTRAP_ATTACH_UNAVAILABLE_EXIT_CODE),
        request_forwarded: true,
        detail: None,
    };
    assert!(ClientStartupFailure::attach(&absent).retryable());
    let stalled = ClientStartupFailure::attach(&HelperFailure::Deadline {
        request_forwarded: true,
        last_step: Some("opaque-step-9".into()),
    });
    assert!(stalled.retryable());
    assert!(stalled.message().contains("opaque-step-9"));
    assert!(ClientStartupFailure::launch(&HelperFailure::Exit {
        code: Some(3),
        request_forwarded: true,
        detail: Some("existing owner".into()),
    })
    .retryable());
    for failure in [
        HelperFailure::PreDispatch(ExactServerShutdownRefusal::HelperArtifactInvalid),
        HelperFailure::Exit {
            code: Some(1),
            request_forwarded: true,
            detail: Some("unsafe identity".into()),
        },
        HelperFailure::Io {
            message: "unknown transport failure".into(),
            request_forwarded: true,
        },
    ] {
        assert!(!ClientStartupFailure::attach(&failure).retryable());
        assert!(!ClientStartupFailure::launch(&failure).retryable());
    }
    assert!(!ClientStartupFailure::from("unclassified failure").retryable());
    assert!(ClientStartupFailure::native_connection(io::ErrorKind::NotFound.into()).retryable());
    assert!(
        !ClientStartupFailure::native_connection(io::ErrorKind::PermissionDenied.into())
            .retryable()
    );
}

#[test]
fn start_failures_name_a_transient_server_cause_or_none() {
    let exit = |code| HelperFailure::Exit {
        code: Some(code),
        request_forwarded: true,
        detail: Some("opaque-detail-5".into()),
    };
    let absent = exit(codeterm_types::server_bootstrap::BOOTSTRAP_ATTACH_UNAVAILABLE_EXIT_CODE);
    assert_eq!(
        ClientStartupFailure::attach(&absent).transient(),
        Some(TransientStart::ConnectionRefused)
    );
    assert_eq!(
        ClientStartupFailure::launch(&exit(3)).transient(),
        Some(TransientStart::ServerRestarting)
    );
    let stalled = HelperFailure::Deadline {
        request_forwarded: true,
        last_step: None,
    };
    assert_eq!(
        ClientStartupFailure::attach(&stalled).transient(),
        Some(TransientStart::Deadline)
    );
    for refused in [
        exit(1),
        HelperFailure::PreDispatch(ExactServerShutdownRefusal::HelperArtifactInvalid),
        HelperFailure::Io {
            message: "opaque-transport-6".into(),
            request_forwarded: true,
        },
    ] {
        assert_eq!(ClientStartupFailure::launch(&refused).transient(), None);
    }
    assert_eq!(ClientStartupFailure::from("opaque-7").transient(), None);
    assert_eq!(
        ClientStartupFailure::from("opaque-8")
            .with_transient(TransientStart::HelperMissing)
            .transient(),
        Some(TransientStart::HelperMissing)
    );
    for (kind, cause) in [
        (
            io::ErrorKind::NotFound,
            Some(TransientStart::ConnectionRefused),
        ),
        (io::ErrorKind::TimedOut, Some(TransientStart::Deadline)),
        (io::ErrorKind::PermissionDenied, None),
    ] {
        assert_eq!(
            ClientStartupFailure::native_connection(kind.into()).transient(),
            cause
        );
    }
}

#[tokio::test]
async fn newline_observation_never_replaces_exact_eof_validation() {
    let (mut writer, stream) = tokio::io::duplex(64);
    let (observed, newline) = tokio::sync::oneshot::channel();
    let read = tokio::spawn(async move {
        let mut reader = tokio::io::BufReader::new(stream);
        read_single_bounded_line_observed(&mut reader, 32, || {
            let _ = observed.send(());
        })
        .await
    });
    writer.write_all(b"opaque\n").await.unwrap();
    newline.await.unwrap();
    assert!(!read.is_finished());
    writer.write_all(b"trailing").await.unwrap();
    writer.shutdown().await.unwrap();
    assert_eq!(
        read.await.unwrap().unwrap_err().kind(),
        io::ErrorKind::InvalidData
    );
}

#[test]
fn shutdown_helper_failure_preserves_exit_code_and_server_error_detail() {
    let exited = HelperFailure::Exit {
        code: Some(1),
        request_forwarded: true,
        detail: Some(
            "domios-server refused: Server closed bootstrap channel before shutdown reply".into(),
        ),
    };
    let uncertainty = uncertainty_from_helper_failure(&exited);
    let formatted = uncertainty.to_string();
    assert!(formatted.contains("HelperOutcomeUnknown"));
    assert!(formatted.contains("exit_code=1"));
    assert!(formatted.contains("Server closed bootstrap channel before shutdown reply"));

    let timed_out = HelperFailure::Deadline {
        request_forwarded: true,
        last_step: Some("attach process started".into()),
    };
    let deadline_text = uncertainty_from_helper_failure(&timed_out).to_string();
    assert!(deadline_text.contains("HelperDeadlineAfterDispatch"));
    assert!(deadline_text.contains("attach process started"));

    let unobserved = format_unobserved_detail(
        "Exact process exit deadline",
        &["PTY tab-9 reap timed out".into()],
    );
    assert!(unobserved.contains("Exact process exit deadline"));
    assert!(unobserved.contains("PTY tab-9 reap timed out"));

    let pre_dispatch = HelperFailure::Exit {
        code: Some(127),
        request_forwarded: false,
        detail: Some("missing shared library".into()),
    };
    let refusal = refusal_from_helper_failure(&pre_dispatch).to_string();
    assert!(refusal.contains("HelperUnavailable"));
    assert!(refusal.contains("exit_code=127"));
    assert!(refusal.contains("missing shared library"));
}
