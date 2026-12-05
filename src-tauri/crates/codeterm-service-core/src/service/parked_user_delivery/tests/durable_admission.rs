use super::*;

fn written_listener(fixture: &ServiceFixture, tab: &str) -> (usize, mpsc::Receiver<String>) {
    let (tx, rx) = mpsc::channel();
    let tab = tab.to_string();
    let listener = fixture.ui.listen("chat-send-status", move |event| {
        if event["tab_id"].as_str() == Some(tab.as_str()) && event["state"] == "written" {
            let _ = tx.send(event["send_id"].as_str().unwrap_or_default().to_string());
        }
    });
    (listener, rx)
}

#[test]
fn qualified_store_failure_and_revocation_refuse_fresh_and_replay_reservations() {
    let (fixture, tab) = queue_fixture(true, None);
    let store = &fixture.service.pending_delivery_payloads.user_sends;
    let authority = fixture.service.user_send_authority(&tab).unwrap();
    let reservation = store
        .reserve(authority.clone(), Some("client-a".into()), || {
            (uuid::Uuid::new_v4().to_string(), 1)
        })
        .unwrap();
    store.set_persistence_boundary(Some(Arc::new(|stage| {
        if stage == "index" {
            Err("opaque-index-failure".into())
        } else {
            Ok(())
        }
    })));
    assert!(store
        .admit(&reservation, FIRST_PAYLOAD, FIRST_PAYLOAD, None)
        .unwrap_err()
        .contains("opaque-index-failure"));
    drop(reservation);
    for token in ["client-b", "client-a"] {
        let error = store
            .reserve(authority.clone(), Some(token.into()), || {
                panic!("failed storage must not allocate a send identity")
            })
            .err()
            .unwrap();
        assert!(error.contains("opaque-index-failure"));
    }
    store.set_persistence_boundary(None);
    assert!(store.records(&tab).unwrap().is_empty());
    assert!(!store.tab(&tab).failed.load(Ordering::Acquire));
    store.tab(&tab).revoked.store(true, Ordering::Release);
    for token in ["client-b", "client-a"] {
        let error = store
            .reserve(authority.clone(), Some(token.into()), || {
                panic!("revoked storage must not allocate a send identity")
            })
            .err()
            .unwrap();
        assert!(error.contains("revoked"));
    }
}

#[test]
fn held_persistence_keeps_mux_ledger_and_unrelated_admission_available_without_false_acceptance() {
    let (fixture, tab) = queue_fixture(true, None);
    let (held_tx, held_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let release_rx = Arc::new(Mutex::new(release_rx));
    fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .set_persistence_boundary(Some(Arc::new(move |stage| {
            if stage == "index" {
                held_tx.send(()).unwrap();
                release_rx.lock().recv_timeout(TEST_DEADLINE).unwrap();
            }
            Ok(())
        })));
    let svc = fixture.service.clone();
    let reserved = svc
        .reserve_user_send(&tab, Some("client-a".into()))
        .unwrap();
    let send_id = reserved.send_id.clone();
    let (accepted_tx, accepted_rx) = mpsc::channel();
    let admission = std::thread::spawn(move || {
        let result = svc.prepare_and_admit_user_send(
            reserved,
            crate::service::messenger::HumanInput::composer(FIRST_PAYLOAD),
            false,
        );
        accepted_tx.send(result.is_ok()).unwrap();
    });
    held_rx.recv_timeout(TEST_DEADLINE).unwrap();
    assert!(matches!(
        accepted_rx.try_recv(),
        Err(mpsc::TryRecvError::Empty)
    ));
    let (probe_tx, probe_rx) = mpsc::channel();
    let svc = fixture.service.clone();
    let probe_tab = tab.clone();
    let probe_id = send_id.clone();
    let probe = std::thread::spawn(move || {
        let mux_available = svc.mux.try_write().is_some();
        let unpublished = svc.chat_send_ledger.status(&probe_id).is_none();
        let reserved = svc
            .reserve_user_send(&probe_tab, Some("client-b".into()))
            .unwrap();
        probe_tx
            .send((mux_available, unpublished, reserved.ledger_sequence))
            .unwrap();
    });
    let observed = probe_rx.recv_timeout(TEST_DEADLINE);
    release_tx.send(()).unwrap();
    let (mux_available, unpublished, sequence) = observed.unwrap();
    assert!(mux_available);
    assert!(unpublished);
    assert!(sequence > 0);
    probe.join().unwrap();
    assert!(accepted_rx.recv_timeout(TEST_DEADLINE).unwrap());
    admission.join().unwrap();
    fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .set_persistence_boundary(None);
    assert_eq!(
        fixture
            .service
            .pending_delivery_payloads
            .user_sends
            .original(&tab, &send_id)
            .unwrap(),
        FIRST_PAYLOAD
    );
}

#[test]
fn close_during_durable_claim_revokes_before_any_writer_handoff_and_preserves_both() {
    let (fixture, tab) = queue_fixture(true, None);
    let first = start_current_chat_send(&fixture, &tab, FIRST_PAYLOAD, "client-a");
    let second = start_current_chat_send(&fixture, &tab, SECOND_PAYLOAD, "client-b");
    let writes = Arc::new(AtomicUsize::new(0));
    let count = writes.clone();
    let _boundary = UserSubmitBoundary::install(
        &tab,
        Arc::new(move |_, _| {
            count.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }),
    );
    let (held_tx, held_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let release_rx = Arc::new(Mutex::new(release_rx));
    let once = Arc::new(std::sync::atomic::AtomicBool::new(false));
    fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .set_persistence_boundary(Some(Arc::new(move |stage| {
            if stage == "index" && !once.swap(true, Ordering::SeqCst) {
                held_tx.send(()).unwrap();
                release_rx.lock().recv_timeout(TEST_DEADLINE).unwrap();
            }
            Ok(())
        })));
    mark_ready(&fixture, &tab);
    fixture.service.wake_parked_user_send(&tab);
    held_rx.recv_timeout(TEST_DEADLINE).unwrap();
    fixture
        .service
        .prepare_tab_close(&tab, crate::multiplexer::types::TabCloseReason::User)
        .unwrap();
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .tab(&tab)
        .revoked
        .load(Ordering::Acquire));
    let (listener, settled) = settled_listener(&fixture, &tab, &first.send_id);
    release_tx.send(()).unwrap();
    assert_eq!(
        settled.recv_timeout(TEST_DEADLINE).unwrap()["send_id"],
        first.send_id
    );
    fixture.ui.unlisten(listener);
    fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .set_persistence_boundary(None);
    fixture.service.wake_parked_user_send(&tab);
    assert_eq!(writes.load(Ordering::SeqCst), 0);
    assert_reopened_originals(&fixture, &[first, second]);
}

#[test]
fn production_preparation_archives_exact_owned_body_and_preserves_it_after_pad_removal() {
    let (fixture, tab) = queue_fixture(true, Some(8));
    let ticket = fixture
        .service
        .reserve_user_send(&tab, Some("opaque-client".into()))
        .unwrap();
    let result = fixture
        .service
        .prepare_and_admit_user_send(
            ticket,
            crate::service::messenger::HumanInput::composer(FIRST_PAYLOAD),
            false,
        )
        .unwrap();
    let body_path = std::path::PathBuf::from(result.pad_file.unwrap());
    let expected = fixture
        .service
        .ensure_agent_pad(&tab)
        .unwrap()
        .path()
        .to_path_buf();
    assert!(!body_path.starts_with(&expected));
    assert_eq!(std::fs::read(&body_path).unwrap(), FIRST_PAYLOAD.as_bytes());
    fixture.service.revoke_agent_pad(&tab).unwrap();
    let reopened = UserSendStore::open(fixture.temp.path()).unwrap();
    let record = reopened.records(&tab).unwrap().remove(0);
    assert_eq!(
        reopened.original(&tab, &result.status.send_id).unwrap(),
        FIRST_PAYLOAD
    );
    assert_eq!(
        std::fs::read(reopened.body_path(&record).unwrap().unwrap()).unwrap(),
        FIRST_PAYLOAD.as_bytes()
    );
    assert!(reopened
        .prepared(&record)
        .unwrap()
        .ends_with(&codeterm_paths::strip_verbatim_prefix(
            body_path.to_str().unwrap()
        )));
}

#[test]
fn reversed_service_preparation_keeps_intake_order_before_first_handoff() {
    let (fixture, tab) = queue_fixture(false, None);
    let first = fixture
        .service
        .reserve_user_send(&tab, Some("client-a".into()))
        .unwrap();
    let second = fixture
        .service
        .reserve_user_send(&tab, Some("client-b".into()))
        .unwrap();
    let (writes_tx, writes_rx) = mpsc::channel();
    let _boundary = UserSubmitBoundary::install(
        &tab,
        Arc::new(move |record, text| {
            writes_tx
                .send((record.send_id.clone(), text.to_string()))
                .unwrap();
            Err(DeliveryError::SubmitUnconfirmed {
                tab: record.authority.tab_id.clone(),
                detail: "opaque-uncertainty".into(),
            })
        }),
    );
    // The boundary reports a write before the owner marks it written; evidence must follow the mark.
    let (written_listener, written_rx) = written_listener(&fixture, &tab);
    mark_ready(&fixture, &tab);
    let b = fixture
        .service
        .prepare_and_admit_user_send(
            second,
            crate::service::messenger::HumanInput::composer(SECOND_PAYLOAD),
            false,
        )
        .unwrap();
    await_owner_idle(&fixture, &tab);
    assert!(matches!(
        writes_rx.try_recv(),
        Err(mpsc::TryRecvError::Empty)
    ));
    let a = fixture
        .service
        .prepare_and_admit_user_send(
            first,
            crate::service::messenger::HumanInput::composer(FIRST_PAYLOAD),
            false,
        )
        .unwrap();
    let (first_write, first_text) = writes_rx.recv_timeout(TEST_DEADLINE).unwrap();
    assert_eq!(first_write, a.status.send_id);
    assert!(matches!(
        writes_rx.try_recv(),
        Err(mpsc::TryRecvError::Empty)
    ));
    assert_eq!(written_rx.recv_timeout(TEST_DEADLINE).unwrap(), first_write);
    append_turn(&fixture, &first_text);
    let first_confirmation = live_turn(
        &fixture,
        &tab,
        "opaque-session",
        "opaque-current-nonce",
        "first-turn",
        &first_text,
    );
    assert_eq!(first_confirmation.len(), 1);
    assert_eq!(first_confirmation[0].send_id, a.status.send_id);
    let (second_write, second_text) = writes_rx.recv_timeout(TEST_DEADLINE).unwrap();
    assert_eq!(second_write, b.status.send_id);
    assert_eq!(
        written_rx.recv_timeout(TEST_DEADLINE).unwrap(),
        second_write
    );
    append_turn(&fixture, &second_text);
    let second_confirmation = live_turn(
        &fixture,
        &tab,
        "opaque-session",
        "opaque-current-nonce",
        "second-turn",
        &second_text,
    );
    assert_eq!(second_confirmation.len(), 1);
    assert_eq!(second_confirmation[0].send_id, b.status.send_id);
    fixture.ui.unlisten(written_listener);
    await_owner_idle(&fixture, &tab);
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .records(&tab)
        .unwrap()
        .is_empty());
    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&a.status.send_id)
            .unwrap()
            .state,
        ChatSendState::Sent
    );
    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&b.status.send_id)
            .unwrap()
            .state,
        ChatSendState::Sent
    );
}

#[test]
fn refused_durable_service_admission_never_publishes_acceptance_or_evicts_first() {
    let (fixture, tab) = queue_fixture(true, None);
    let accepted = start_current_chat_send(&fixture, &tab, FIRST_PAYLOAD, "client-a");
    fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .set_persistence_boundary(Some(Arc::new(|stage| {
            if stage == "index" {
                Err("opaque-index-error".into())
            } else {
                Ok(())
            }
        })));
    let reserved = fixture
        .service
        .reserve_user_send(&tab, Some("client-b".into()))
        .unwrap();
    let refused_id = reserved.send_id.clone();
    let (idle_tx, idle_rx) = mpsc::channel();
    let _idle = OwnerIdleBoundary::install(
        &tab,
        Arc::new(move || {
            let _ = idle_tx.send(());
        }),
    );
    let error = fixture
        .service
        .prepare_and_admit_user_send(
            reserved,
            crate::service::messenger::HumanInput::composer(SECOND_PAYLOAD),
            false,
        )
        .err()
        .unwrap();
    assert!(error.starts_with("admission_unknown:"));
    assert!(fixture
        .service
        .chat_send_ledger
        .status(&refused_id)
        .is_none());
    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&accepted.send_id)
            .unwrap()
            .state,
        ChatSendState::Pending
    );
    idle_rx.recv_timeout(TEST_DEADLINE).unwrap();
    let reopened = UserSendStore::open(fixture.temp.path()).unwrap();
    assert_eq!(reopened.records(&tab).unwrap().len(), 1);
    assert_eq!(
        reopened.original(&tab, &accepted.send_id).unwrap(),
        FIRST_PAYLOAD
    );
}

#[test]
fn pty_large_png_admission_defers_conversion_off_admission_and_delivers_with_exact_evidence() {
    let (fixture, tab) = queue_fixture(false, None);
    let source = fixture.temp.path().join("oversized.png");
    let small_png = fixture.temp.path().join("small.png");
    let small_jpg = fixture.temp.path().join("small.jpg");
    let pdf = fixture.temp.path().join("sample.pdf");
    let txt = fixture.temp.path().join("notes.txt");
    let wav = fixture.temp.path().join("large.wav");

    // 2200x20 valid PNG triggers ImagePlan::Jpeg conversion off admission.
    image::RgbImage::from_pixel(2200, 20, image::Rgb([12, 80, 190]))
        .save(&source)
        .unwrap();
    image::RgbImage::from_pixel(64, 64, image::Rgb([200, 10, 10]))
        .save(&small_png)
        .unwrap();
    image::RgbImage::from_pixel(64, 64, image::Rgb([10, 200, 10]))
        .save(&small_jpg)
        .unwrap();
    std::fs::write(&pdf, b"%PDF-1.4\nopaque\n").unwrap();
    std::fs::write(&txt, b"opaque-notes\n").unwrap();
    std::fs::write(&wav, vec![0u8; 1_200_000]).unwrap();

    let payload = format!(
        "opaque-body\n\n<domios type=\"attachment\" kind=\"image\" path=\"{}\" />\n<domios type=\"attachment\" kind=\"image\" path=\"{}\" />\n<domios type=\"attachment\" kind=\"image\" path=\"{}\" />\n<domios type=\"attachment\" kind=\"file\" path=\"{}\" />\n<domios type=\"attachment\" kind=\"file\" path=\"{}\" />\n<domios type=\"attachment\" kind=\"voice\" path=\"{}\" />",
        source.display(),
        small_png.display(),
        small_jpg.display(),
        pdf.display(),
        txt.display(),
        wav.display(),
    );

    let reservation = fixture
        .service
        .reserve_user_send(&tab, Some("client-deferred-ok".into()))
        .unwrap();
    let admitted = fixture
        .service
        .prepare_and_admit_user_send(
            reservation,
            crate::service::messenger::HumanInput::composer(payload),
            false,
        )
        .unwrap();

    // Held before readiness: record must carry deferred_image_prep=true and zero -model.jpg on disk.
    let records = fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .records(&tab)
        .unwrap();
    assert_eq!(records.len(), 1);
    assert!(records[0].deferred_image_prep);
    assert!(!fixture
        .temp
        .path()
        .join("runtime")
        .join("model-preview-authority")
        .exists());

    let (writes_tx, writes_rx) = mpsc::channel();
    let _boundary = UserSubmitBoundary::install(
        &tab,
        Arc::new(move |record, text| {
            writes_tx
                .send((record.send_id.clone(), text.to_string()))
                .unwrap();
            Err(DeliveryError::SubmitUnconfirmed {
                tab: record.authority.tab_id.clone(),
                detail: "opaque-awaiting-evidence".into(),
            })
        }),
    );
    let (written_listener, written_rx) = written_listener(&fixture, &tab);
    mark_ready(&fixture, &tab);
    fixture.service.wake_parked_user_send(&tab);

    let (written_id, written_text) = writes_rx.recv_timeout(TEST_DEADLINE).unwrap();
    assert_eq!(written_id, admitted.status.send_id);
    assert!(
        written_text.contains("-model.jpg"),
        "deferred drain must rewrite large image to model copy before PTY write"
    );
    assert!(written_text.contains(&small_png.display().to_string()));
    assert!(written_text.contains(&wav.display().to_string()));
    assert_eq!(written_rx.recv_timeout(TEST_DEADLINE).unwrap(), written_id);

    // Exact own-session turn evidence matches the finalized written payload.
    append_turn(&fixture, &written_text);
    let confirmed = live_turn(
        &fixture,
        &tab,
        "opaque-session",
        "opaque-current-nonce",
        "deferred-turn",
        &written_text,
    );
    assert_eq!(confirmed.len(), 1);
    assert_eq!(confirmed[0].send_id, admitted.status.send_id);
    assert_eq!(confirmed[0].state, ChatSendState::Sent);
    fixture.ui.unlisten(written_listener);
    await_owner_idle(&fixture, &tab);
}

#[test]
fn pty_deferred_image_decode_failure_settles_failed_with_zero_writes() {
    let (fixture, tab) = queue_fixture(false, None);
    let broken = fixture.temp.path().join("corrupt-body.png");
    let mut header_only = Vec::new();
    image::RgbImage::from_pixel(2200, 20, image::Rgb([1, 2, 3]))
        .write_to(
            &mut std::io::Cursor::new(&mut header_only),
            image::ImageFormat::Png,
        )
        .unwrap();
    header_only.truncate(33);
    header_only.resize(4096, 0xff);
    std::fs::write(&broken, &header_only).unwrap();

    let payload = format!(
        "opaque-body <domios type=\"attachment\" kind=\"image\" path=\"{}\" />",
        broken.display()
    );
    let reservation = fixture
        .service
        .reserve_user_send(&tab, Some("client-deferred-err".into()))
        .unwrap();
    let admitted = fixture
        .service
        .prepare_and_admit_user_send(
            reservation,
            crate::service::messenger::HumanInput::composer(payload),
            false,
        )
        .unwrap();

    let (writes_tx, writes_rx) = mpsc::channel();
    let _boundary = UserSubmitBoundary::install(
        &tab,
        Arc::new(move |record, text| {
            writes_tx
                .send((record.send_id.clone(), text.to_string()))
                .unwrap();
            Ok(())
        }),
    );
    mark_ready(&fixture, &tab);
    fixture.service.wake_parked_user_send(&tab);
    await_owner_idle(&fixture, &tab);

    assert!(
        matches!(writes_rx.try_recv(), Err(mpsc::TryRecvError::Empty)),
        "decode failure must never write to PTY"
    );
    let status = fixture
        .service
        .chat_send_ledger
        .status(&admitted.status.send_id)
        .unwrap();
    assert_eq!(status.state, ChatSendState::Failed);
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .records(&tab)
        .unwrap()
        .is_empty());
}

fn write_corrupt_oversized_png(path: &std::path::Path) {
    let mut header_only = Vec::new();
    image::RgbImage::from_pixel(2200, 20, image::Rgb([1, 2, 3]))
        .write_to(
            &mut std::io::Cursor::new(&mut header_only),
            image::ImageFormat::Png,
        )
        .unwrap();
    header_only.truncate(33);
    header_only.resize(4096, 0xff);
    std::fs::write(path, &header_only).unwrap();
}

#[test]
fn pty_ready_deferred_image_failure_releases_submit_claim_for_model_commands() {
    let (fixture, tab) = queue_fixture(false, None);
    mark_ready(&fixture, &tab);
    let pty_id = fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .and_then(|tab| tab.pty_id.clone())
        .unwrap();
    let broken = fixture.temp.path().join("ready-corrupt.png");
    write_corrupt_oversized_png(&broken);
    let payload = format!(
        "opaque-body <domios type=\"attachment\" kind=\"image\" path=\"{}\" />",
        broken.display()
    );

    let (writes_tx, writes_rx) = mpsc::channel();
    let _boundary = UserSubmitBoundary::install(
        &tab,
        Arc::new(move |record, text| {
            writes_tx
                .send((record.send_id.clone(), text.to_string()))
                .unwrap();
            Ok(())
        }),
    );
    let reservation = fixture
        .service
        .reserve_user_send(&tab, Some("client-ready-err".into()))
        .unwrap();
    let admitted = fixture
        .service
        .prepare_and_admit_user_send(
            reservation,
            crate::service::messenger::HumanInput::composer(payload),
            false,
        )
        .unwrap();
    await_owner_idle(&fixture, &tab);

    assert!(matches!(
        writes_rx.try_recv(),
        Err(mpsc::TryRecvError::Empty)
    ));
    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&admitted.status.send_id)
            .unwrap()
            .state,
        ChatSendState::Failed
    );
    // Pre-claimed submit reservation must be released so model commands are not blocked.
    let command = crate::service::pty_io::submit_transaction::reserve_command_input(
        &pty_id,
        std::time::Instant::now() + std::time::Duration::from_millis(200),
    );
    assert!(
        command.is_ok(),
        "model command reservation must succeed after deferred prep failure: {:?}",
        command.err()
    );
}

#[test]
fn pty_lazy_first_turn_deferred_image_failure_preserves_permit_for_second_send() {
    let (fixture, tab) = queue_fixture_with_session_mode(false, None, true);
    super::lazy_session::mark_lazy_composer_ready(&fixture, &tab);
    let broken = fixture.temp.path().join("lazy-corrupt.png");
    write_corrupt_oversized_png(&broken);
    let bad_payload = format!(
        "opaque-first <domios type=\"attachment\" kind=\"image\" path=\"{}\" />",
        broken.display()
    );

    let (writes_tx, writes_rx) = mpsc::channel();
    let _boundary = UserSubmitBoundary::install(
        &tab,
        Arc::new(move |record, text| {
            writes_tx
                .send((record.send_id.clone(), text.to_string()))
                .unwrap();
            Err(DeliveryError::SubmitUnconfirmed {
                tab: record.authority.tab_id.clone(),
                detail: "opaque-awaiting-evidence".into(),
            })
        }),
    );

    let first_res = fixture
        .service
        .reserve_user_send(&tab, Some("lazy-first-fail".into()))
        .unwrap();
    let first = fixture
        .service
        .prepare_and_admit_user_send(
            first_res,
            crate::service::messenger::HumanInput::composer(bad_payload),
            false,
        )
        .unwrap();
    await_owner_idle(&fixture, &tab);

    assert!(matches!(
        writes_rx.try_recv(),
        Err(mpsc::TryRecvError::Empty)
    ));
    assert_eq!(
        fixture
            .service
            .chat_send_ledger
            .status(&first.status.send_id)
            .unwrap()
            .state,
        ChatSendState::Failed
    );
    assert!(
        fixture
            .service
            .mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .provisional_launch
            .as_ref()
            .unwrap()
            .first_turn_admitted_send_id
            .is_none(),
        "failed deferred first image send must not burn lazy first-turn permit"
    );

    let second_res = fixture
        .service
        .reserve_user_send(&tab, Some("lazy-second-ok".into()))
        .unwrap();
    let second = fixture
        .service
        .prepare_and_admit_user_send(
            second_res,
            crate::service::messenger::HumanInput::composer(SECOND_PAYLOAD),
            false,
        )
        .unwrap();
    let (written_id, written_text) = writes_rx.recv_timeout(TEST_DEADLINE).unwrap();
    assert_eq!(written_id, second.status.send_id);
    assert_eq!(written_text, SECOND_PAYLOAD);
    await_owner_idle(&fixture, &tab);
}

#[test]
fn pty_deferred_image_retries_after_cwd_drift_during_conversion_and_delivers() {
    let (fixture, tab) = queue_fixture(false, None);
    let source = fixture.temp.path().join("cwd-drift.png");
    image::RgbImage::from_pixel(2200, 20, image::Rgb([15, 110, 210]))
        .save(&source)
        .unwrap();
    let payload = format!(
        "opaque-cwd <domios type=\"attachment\" kind=\"image\" path=\"{}\" />",
        source.display()
    );

    let drifted = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let drifted_flag = drifted.clone();
    let _drift_hook = DeferredModelRecordBoundary::install(
        &tab,
        Arc::new(move |service, tab_id, _send_id| {
            if !drifted_flag.swap(true, Ordering::AcqRel) {
                service.mux.write().get_tab_mut(tab_id).unwrap().cwd =
                    Some("/opaque/osc7-updated-cwd".into());
            }
        }),
    );

    let (writes_tx, writes_rx) = mpsc::channel();
    let _boundary = UserSubmitBoundary::install(
        &tab,
        Arc::new(move |record, text| {
            writes_tx
                .send((record.send_id.clone(), text.to_string()))
                .unwrap();
            Err(DeliveryError::SubmitUnconfirmed {
                tab: record.authority.tab_id.clone(),
                detail: "opaque-awaiting-evidence".into(),
            })
        }),
    );
    let (written_listener, written_rx) = written_listener(&fixture, &tab);
    mark_ready(&fixture, &tab);
    let reservation = fixture
        .service
        .reserve_user_send(&tab, Some("client-cwd-drift".into()))
        .unwrap();
    let admitted = fixture
        .service
        .prepare_and_admit_user_send(
            reservation,
            crate::service::messenger::HumanInput::composer(payload),
            false,
        )
        .unwrap();

    let (written_id, written_text) = writes_rx.recv_timeout(TEST_DEADLINE).unwrap();
    assert!(drifted.load(Ordering::Acquire));
    assert_eq!(written_id, admitted.status.send_id);
    assert!(written_text.contains("-model.jpg"));
    assert_eq!(written_rx.recv_timeout(TEST_DEADLINE).unwrap(), written_id);
    append_turn(&fixture, &written_text);
    let confirmed = live_turn(
        &fixture,
        &tab,
        "opaque-session",
        "opaque-current-nonce",
        "cwd-drift-turn",
        &written_text,
    );
    assert_eq!(confirmed.len(), 1);
    assert_eq!(confirmed[0].send_id, admitted.status.send_id);
    assert_eq!(confirmed[0].state, ChatSendState::Sent);
    fixture.ui.unlisten(written_listener);
    await_owner_idle(&fixture, &tab);
}

#[test]
fn small_send_queued_behind_deferred_large_image_preserves_admission_order() {
    let (fixture, tab) = queue_fixture(false, None);
    let source = fixture.temp.path().join("order-large.png");
    image::RgbImage::from_pixel(2200, 20, image::Rgb([30, 140, 200]))
        .save(&source)
        .unwrap();
    let first_payload = format!(
        "opaque-first <domios type=\"attachment\" kind=\"image\" path=\"{}\" />",
        source.display()
    );

    let first_res = fixture
        .service
        .reserve_user_send(&tab, Some("client-order-1".into()))
        .unwrap();
    let first = fixture
        .service
        .prepare_and_admit_user_send(
            first_res,
            crate::service::messenger::HumanInput::composer(first_payload),
            false,
        )
        .unwrap();
    let second_res = fixture
        .service
        .reserve_user_send(&tab, Some("client-order-2".into()))
        .unwrap();
    let second = fixture
        .service
        .prepare_and_admit_user_send(
            second_res,
            crate::service::messenger::HumanInput::composer(SECOND_PAYLOAD),
            false,
        )
        .unwrap();

    let (writes_tx, writes_rx) = mpsc::channel();
    let _boundary = UserSubmitBoundary::install(
        &tab,
        Arc::new(move |record, text| {
            writes_tx
                .send((record.send_id.clone(), text.to_string()))
                .unwrap();
            Err(DeliveryError::SubmitUnconfirmed {
                tab: record.authority.tab_id.clone(),
                detail: "opaque-awaiting-evidence".into(),
            })
        }),
    );
    let (written_listener, written_rx) = written_listener(&fixture, &tab);
    mark_ready(&fixture, &tab);
    fixture.service.wake_parked_user_send(&tab);

    let (first_written_id, first_written_text) = writes_rx.recv_timeout(TEST_DEADLINE).unwrap();
    assert_eq!(first_written_id, first.status.send_id);
    assert!(first_written_text.contains("-model.jpg"));
    assert_eq!(
        written_rx.recv_timeout(TEST_DEADLINE).unwrap(),
        first_written_id
    );
    let (second_written_id, second_written_text) = writes_rx.recv_timeout(TEST_DEADLINE).unwrap();
    assert_eq!(second_written_id, second.status.send_id);
    assert!(second_written_text.ends_with(SECOND_PAYLOAD));
    assert_eq!(
        written_rx.recv_timeout(TEST_DEADLINE).unwrap(),
        second_written_id
    );

    append_turn(&fixture, &first_written_text);
    let c1 = live_turn(
        &fixture,
        &tab,
        "opaque-session",
        "opaque-current-nonce",
        "order-turn-1",
        &first_written_text,
    );
    assert_eq!(c1.len(), 1);
    assert_eq!(c1[0].send_id, first.status.send_id);
    append_turn(&fixture, &second_written_text);
    let c2 = live_turn(
        &fixture,
        &tab,
        "opaque-session",
        "opaque-current-nonce",
        "order-turn-2",
        &second_written_text,
    );
    assert_eq!(c2.len(), 1);
    assert_eq!(c2[0].send_id, second.status.send_id);
    fixture.ui.unlisten(written_listener);
    await_owner_idle(&fixture, &tab);
}

#[test]
fn pty_ready_deferred_image_dismissed_mid_conversion_releases_submit_claim_and_cleans_artifacts() {
    let (fixture, tab) = queue_fixture(false, None);
    mark_ready(&fixture, &tab);
    let pty_id = fixture
        .service
        .mux
        .read()
        .get_tab(&tab)
        .and_then(|tab| tab.pty_id.clone())
        .unwrap();
    let source = fixture.temp.path().join("dismiss-mid-prep.png");
    image::RgbImage::from_pixel(2200, 20, image::Rgb([40, 120, 220]))
        .save(&source)
        .unwrap();
    let payload = format!(
        "opaque-dismiss <domios type=\"attachment\" kind=\"image\" path=\"{}\" />",
        source.display()
    );

    let dismissed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let dismissed_flag = dismissed.clone();
    let _dismiss_hook = DeferredModelRecordBoundary::install(
        &tab,
        Arc::new(move |service, tab_id, send_id| {
            if !dismissed_flag.swap(true, Ordering::AcqRel) {
                let dismissal =
                    crate::service::pending_delivery_payloads::user_sends::UserSendDismissal {
                        send_id: send_id.to_string(),
                        send: crate::service::pending_delivery_payloads::user_sends::dismissal::DismissedBubble {
                            id: send_id.to_string(),
                            correlation_id: "client-dismiss-mid".into(),
                            content: "opaque-dismiss".into(),
                            sent_at_ms: 1,
                            echo: None,
                        },
                    };
                service.delete_chat_send(tab_id, dismissal).unwrap();
            }
        }),
    );

    let (writes_tx, writes_rx) = mpsc::channel();
    let _boundary = UserSubmitBoundary::install(
        &tab,
        Arc::new(move |record, text| {
            writes_tx
                .send((record.send_id.clone(), text.to_string()))
                .unwrap();
            Ok(())
        }),
    );
    let reservation = fixture
        .service
        .reserve_user_send(&tab, Some("client-dismiss-mid".into()))
        .unwrap();
    let _admitted = fixture
        .service
        .prepare_and_admit_user_send(
            reservation,
            crate::service::messenger::HumanInput::composer(payload),
            false,
        )
        .unwrap();
    await_owner_idle(&fixture, &tab);

    assert!(dismissed.load(Ordering::Acquire));
    assert!(matches!(
        writes_rx.try_recv(),
        Err(mpsc::TryRecvError::Empty)
    ));
    assert!(fixture
        .service
        .pending_delivery_payloads
        .user_sends
        .records(&tab)
        .unwrap()
        .is_empty());

    // Pre-claimed submit reservation must be released after mid-conversion dismissal.
    let command = crate::service::pty_io::submit_transaction::reserve_command_input(
        &pty_id,
        std::time::Instant::now() + std::time::Duration::from_millis(200),
    );
    assert!(
        command.is_ok(),
        "model command reservation must succeed after mid-conversion dismissal: {:?}",
        command.err()
    );

    // Recorded -model.jpg copy and authority receipt must be cleaned up on Stale.
    let inbox = fixture
        .temp
        .path()
        .join("runtime")
        .join("agent-pads")
        .join(&tab)
        .join("inbox");
    if inbox.exists() {
        let model_copies: Vec<_> = std::fs::read_dir(&inbox)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().ends_with("-model.jpg"))
            .collect();
        assert!(model_copies.is_empty());
    }
    let receipt_dir = fixture
        .temp
        .path()
        .join("runtime")
        .join("model-preview-authority")
        .join(&tab);
    if receipt_dir.exists() {
        assert!(std::fs::read_dir(&receipt_dir).unwrap().next().is_none());
    }
}
