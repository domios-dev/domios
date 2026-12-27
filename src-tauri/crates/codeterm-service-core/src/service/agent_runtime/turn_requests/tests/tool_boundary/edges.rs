use super::*;

#[test]
fn compaction_holds_queue_across_async_ack_and_turn_id_none_then_merges_without_timers() {
    // Sub-case A: asyncCompaction RPC replies {} immediately; sends stay held until ContextCompacted.
    {
        let caps = FixtureCapabilities {
            holds_busy_sends: true,
            tool_boundary: true,
            mid_turn_input: true,
            mid_turn_reply: Some("queued"),
            async_compaction: true,
            compact_method: Some("fixture/compact"),
            ..Default::default()
        };
        let (fixture, tab, peer, _cleanup) =
            runtime_fixture_with_capabilities(&boundary_source(caps), caps);
        let svc = &fixture.service;
        svc.bind_user_send_owner();
        let session = engine::for_tab(&tab).unwrap();
        session.state.lock().session_capabilities =
            Some(codeterm_plugin::agent_runtime::RuntimeSessionCapabilities {
                compact: true,
                ..Default::default()
            });
        let mut peer = BufReader::new(peer);
        let ctx = session.context.lock().clone();

        let compact_task = crate::async_runtime::spawn({
            let svc = svc.clone();
            let tab = tab.clone();
            let req = compact_mod::Request {
                action: compact_mod::Action::Compact,
                thread_id: ctx.thread_id.clone().unwrap(),
                binding_nonce: ctx.binding_nonce.clone(),
                epoch: Some(ctx.epoch),
                operation_id: uuid::Uuid::new_v4().to_string(),
                typed: true,
            };
            async move { compact_mod::operate(&svc, &tab, req).await }
        });
        let rpc = crate::async_runtime::block_on(read_rpc(&mut peer));
        assert_eq!(rpc["method"], "fixture/compact");
        crate::async_runtime::block_on(reply_ok(&mut peer, &rpc["id"], json!({})));
        crate::async_runtime::block_on(compact_task)
            .unwrap()
            .unwrap();

        // session.gate is released now, yet async compaction STILL holds queued sends!
        let m1 = admit_person(svc, &tab, "COMPACT_1");
        let m2 = admit_person(svc, &tab, "COMPACT_2");
        assert!(matches!(
            user_delivery_mod::drain(svc, &tab).unwrap(),
            UserDrain::Idle
        ));
        for send in [&m1, &m2] {
            assert_eq!(
                svc.chat_send_ledger
                    .status(&send.send_id)
                    .unwrap()
                    .pending_reason
                    .as_deref(),
                Some(ACTIVE_TURN_HOLD)
            );
        }
        assert_no_pending_rpc(&mut peer);

        // ContextCompacted releases the hold and flushes [M1, M2] as ONE merged turn.
        let server = crate::async_runtime::spawn(async move {
            let merged = read_rpc(&mut peer).await;
            reply_ok(&mut peer, &merged["id"], json!({ "idle": true })).await;
            (peer, merged)
        });
        crate::async_runtime::block_on(subscriber::publish_events(
            svc,
            &session,
            ctx.epoch,
            vec![AgentRuntimeEvent::ContextCompacted {
                thread_id: ctx.thread_id.unwrap(),
                item_id: "cmp-1".into(),
            }],
            now(),
        ))
        .unwrap();
        let (mut peer, merged) = crate::async_runtime::block_on(server).unwrap();
        crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);
        let text = merged["params"]["text"].as_str().unwrap();
        assert!(
            text.contains("COMPACT_1") && text.contains("COMPACT_2"),
            "{text}"
        );
        assert_no_pending_rpc(&mut peer);
    }

    // Sub-case B: Working(Compacting) with turn_id: None holds sends, Idle releases as one batch.
    {
        let caps = FixtureCapabilities {
            holds_busy_sends: false,
            tool_boundary: true,
            async_compaction: true,
            ..Default::default()
        };
        let (fixture, tab, peer, _cleanup) =
            runtime_fixture_with_capabilities(&boundary_source(caps), caps);
        let svc = &fixture.service;
        svc.bind_user_send_owner();
        let session = engine::for_tab(&tab).unwrap();
        session.state.lock().session_capabilities =
            Some(codeterm_plugin::agent_runtime::RuntimeSessionCapabilities {
                compact: true,
                ..Default::default()
            });
        let mut peer = BufReader::new(peer);
        let ctx = session.context.lock().clone();

        crate::async_runtime::block_on(subscriber::publish_events(
            svc,
            &session,
            ctx.epoch,
            vec![AgentRuntimeEvent::TurnState {
                thread_id: ctx.thread_id.clone().unwrap(),
                turn_id: None,
                parent_thread_id: None,
                state: RuntimeTurnState::Working,
                detail: Some(RuntimeTurnDetail::Compacting),
                status_line: None,
                started_at: None,
                completed_at: None,
            }],
            now(),
        ))
        .unwrap();

        let m1 = admit_person(svc, &tab, "OC_COMPACT_1");
        let m2 = admit_person(svc, &tab, "OC_COMPACT_2");
        assert!(matches!(
            user_delivery_mod::drain(svc, &tab).unwrap(),
            UserDrain::Idle
        ));
        for send in [&m1, &m2] {
            assert_eq!(
                svc.chat_send_ledger
                    .status(&send.send_id)
                    .unwrap()
                    .pending_reason
                    .as_deref(),
                Some(ACTIVE_TURN_HOLD)
            );
        }
        assert_no_pending_rpc(&mut peer);

        let server = crate::async_runtime::spawn(async move {
            let merged = read_rpc(&mut peer).await;
            reply_ok(&mut peer, &merged["id"], json!({ "idle": true })).await;
            (peer, merged)
        });
        crate::async_runtime::block_on(publish_idle(svc, &session, None, None));
        let (mut peer, merged) = crate::async_runtime::block_on(server).unwrap();
        crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);
        let text = merged["params"]["text"].as_str().unwrap();
        assert!(
            text.contains("OC_COMPACT_1") && text.contains("OC_COMPACT_2"),
            "{text}"
        );
        assert_no_pending_rpc(&mut peer);
    }

    // Sub-case C: Stop during async compaction interrupts compaction, releases the hold,
    // and flushes all queued messages as ONE merged turn.
    {
        let caps = FixtureCapabilities {
            holds_busy_sends: true,
            tool_boundary: true,
            mid_turn_input: true,
            mid_turn_reply: Some("queued"),
            async_compaction: true,
            compact_method: Some("fixture/compact"),
            ..Default::default()
        };
        let (fixture, tab, peer, _cleanup) =
            runtime_fixture_with_capabilities(&boundary_source(caps), caps);
        let svc = &fixture.service;
        svc.bind_user_send_owner();
        let session = engine::for_tab(&tab).unwrap();
        session.state.lock().session_capabilities =
            Some(codeterm_plugin::agent_runtime::RuntimeSessionCapabilities {
                compact: true,
                ..Default::default()
            });
        let mut peer = BufReader::new(peer);
        let ctx = session.context.lock().clone();

        let compact_task = crate::async_runtime::spawn({
            let svc = svc.clone();
            let tab = tab.clone();
            let req = compact_mod::Request {
                action: compact_mod::Action::Compact,
                thread_id: ctx.thread_id.clone().unwrap(),
                binding_nonce: ctx.binding_nonce.clone(),
                epoch: Some(ctx.epoch),
                operation_id: uuid::Uuid::new_v4().to_string(),
                typed: true,
            };
            async move { compact_mod::operate(&svc, &tab, req).await }
        });
        let rpc = crate::async_runtime::block_on(read_rpc(&mut peer));
        assert_eq!(rpc["method"], "fixture/compact");
        crate::async_runtime::block_on(reply_ok(&mut peer, &rpc["id"], json!({})));
        crate::async_runtime::block_on(compact_task)
            .unwrap()
            .unwrap();

        let m1 = admit_person(svc, &tab, "STOP_CMP_1");
        let m2 = admit_person(svc, &tab, "STOP_CMP_2");
        assert!(matches!(
            user_delivery_mod::drain(svc, &tab).unwrap(),
            UserDrain::Idle
        ));
        assert_no_pending_rpc(&mut peer);

        let server = crate::async_runtime::spawn({
            let svc = svc.clone();
            let session = session.clone();
            async move {
                let stop_req = read_rpc(&mut peer).await;
                assert_eq!(stop_req["method"], "fixture/interrupt");
                reply_ok(&mut peer, &stop_req["id"], json!({})).await;
                publish_idle(&svc, &session, None, Some(RuntimeTurnDetail::Interrupted)).await;
                let merged = read_rpc(&mut peer).await;
                reply_ok(&mut peer, &merged["id"], json!({ "idle": true })).await;
                (peer, merged)
            }
        });
        let stopped = crate::async_runtime::block_on(
            crate::service::stop_execution::stop_agent_turn(svc.clone(), tab.clone()),
        )
        .unwrap();
        assert_eq!(stopped["stopped"], json!(true));
        let (mut peer, merged) = crate::async_runtime::block_on(server).unwrap();
        let text = merged["params"]["text"].as_str().unwrap();
        assert!(
            text.contains("STOP_CMP_1") && text.contains("STOP_CMP_2"),
            "merged={merged} queued={:?}",
            svc.pending_delivery_payloads.user_sends.queued(&tab)
        );
        assert!(text.find("STOP_CMP_1").unwrap() < text.find("STOP_CMP_2").unwrap());
        crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);
        assert_no_pending_rpc(&mut peer);
        let _ = (m1, m2);
    }
}

#[test]
fn holds_busy_sends_parks_agent_envelopes_on_stop_survives_restart_and_releases_on_next_owner_send()
{
    let caps = FixtureCapabilities {
        holds_busy_sends: true,
        tool_boundary: true,
        mid_turn_input: true,
        mid_turn_reply: Some("queued"),
        proves_withdrawal: false,
        ..Default::default()
    };
    let (fixture, tab, peer, _cleanup) =
        runtime_fixture_with_capabilities(&boundary_source(caps), caps);
    let svc = &fixture.service;
    svc.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    let mut peer = BufReader::new(peer);

    crate::async_runtime::block_on(publish_working(svc, &session, "turn-env"));
    let env_msg = admit_envelope(
        svc,
        &tab,
        "worker-1",
        "<domios from=\"tab\" label=\"Worker\">REPORT_1</domios>",
    );

    // Stop with NO queued owner messages interrupts turn-env and keeps env_msg parked until
    // the owner sends a new message (surviving a daemon restart).
    let server = crate::async_runtime::spawn({
        let svc = svc.clone();
        let session = session.clone();
        async move {
            let stop_req = read_rpc(&mut peer).await;
            assert_eq!(stop_req["method"], "fixture/interrupt");
            reply_ok(&mut peer, &stop_req["id"], json!({})).await;
            publish_idle(
                &svc,
                &session,
                Some("turn-env"),
                Some(RuntimeTurnDetail::Interrupted),
            )
            .await;
            peer
        }
    });
    let stopped = crate::async_runtime::block_on(crate::service::stop_execution::stop_agent_turn(
        svc.clone(),
        tab.clone(),
    ))
    .unwrap();
    assert_eq!(stopped["stopped"], json!(true));
    let mut peer = crate::async_runtime::block_on(server).unwrap();
    crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);

    // Verify parked envelope is persisted on disk and survives a simulated daemon restart!
    let restarted_store = UserSendStore::open(fixture.temp.path()).unwrap();
    let reloaded = restarted_store.queued(&tab).unwrap();
    assert_eq!(reloaded.len(), 1);
    assert_eq!(reloaded[0].send_id, env_msg.send_id);
    assert!(
        reloaded[0].held_after_stop,
        "parked envelope must survive daemon restart"
    );
    assert_eq!(
        svc.chat_send_ledger
            .status(&env_msg.send_id)
            .unwrap()
            .pending_reason
            .as_deref(),
        Some("stopped_by_person")
    );
    assert_no_pending_rpc(&mut peer);

    // Owner's next send releases the parked envelope cleanly.
    let next_owner = admit_person(svc, &tab, "OWNER_FOLLOWUP");
    let server2 = crate::async_runtime::spawn(async move {
        let r1 = read_rpc(&mut peer).await;
        reply_ok(&mut peer, &r1["id"], json!({ "idle": true })).await;
        (peer, r1)
    });
    svc.wake_user_owner_on_state_change(&tab);
    let (mut peer, r1) = crate::async_runtime::block_on(server2).unwrap();
    crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);
    let text = r1["params"]["text"].as_str().unwrap();
    assert_eq!(text.matches("OWNER_FOLLOWUP").count(), 1);
    assert_eq!(text.matches("REPORT_1").count(), 1);
    assert!(text.find("REPORT_1").unwrap() < text.find("OWNER_FOLLOWUP").unwrap());
    assert!(svc
        .pending_delivery_payloads
        .user_sends
        .queued(&tab)
        .unwrap()
        .is_empty());
    for send in [&env_msg.send_id, &next_owner.send_id] {
        assert!(svc
            .chat_send_ledger
            .user_payload_may_have_been_written(send));
    }
    assert_no_pending_rpc(&mut peer);
}

#[test]
fn older_build_uncertain_steered_send_stays_unknown_and_never_replays_across_restart() {
    let caps = FixtureCapabilities {
        holds_busy_sends: true,
        tool_boundary: true,
        mid_turn_input: true,
        mid_turn_reply: Some("queued"),
        proves_withdrawal: false,
        ..Default::default()
    };
    let (fixture, tab, peer, _cleanup) =
        runtime_fixture_with_capabilities(&boundary_source(caps), caps);
    let svc = &fixture.service;
    let mut peer = BufReader::new(peer);
    // Simulate a previous daemon epoch that wrote and left a steered send Uncertain.
    let old_store = UserSendStore::open(fixture.temp.path()).unwrap();
    let authority: UserSendAuthority = svc.user_send_authority(&tab).unwrap();
    let res = old_store
        .reserve(authority, Some("old-tok".into()), || {
            svc.chat_send_ledger.reserve_identity()
        })
        .unwrap();
    let old_rec = old_store
        .admit(&res, "OLD_STEERED", "OLD_STEERED", None)
        .unwrap();
    drop(res);
    assert!(old_store.claim(&old_rec, Some("own-thread")).unwrap());
    old_store.finish_handoff(&old_rec, false).unwrap();

    // Current daemon restarts against the same store directory: never replays old_rec!
    let _ = svc.restore_durable_user_statuses(&tab);
    assert!(matches!(
        user_delivery_mod::drain(svc, &tab).unwrap(),
        UserDrain::Idle
    ));
    assert_no_pending_rpc(&mut peer);
    let st = svc.chat_send_ledger.status(&old_rec.send_id).unwrap();
    assert_eq!(st.state, ChatSendState::Unknown);
}

#[test]
fn steer_racing_turn_end_refuses_zero_write_and_starts_one_merged_turn() {
    let caps = FixtureCapabilities {
        holds_busy_sends: true,
        tool_boundary: true,
        mid_turn_input: true,
        mid_turn_reply: Some("queued"),
        proves_withdrawal: false,
        ..Default::default()
    };
    let (fixture, tab, peer, _cleanup) =
        runtime_fixture_with_capabilities(&boundary_source(caps), caps);
    let svc = &fixture.service;
    svc.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    let mut peer = BufReader::new(peer);

    crate::async_runtime::block_on(publish_working(svc, &session, "turn-race"));
    let m1 = admit_person(svc, &tab, "RACE_1");
    let m2 = admit_person(svc, &tab, "RACE_2");
    crate::async_runtime::block_on(publish_tool(
        svc,
        &session,
        "turn-race",
        "t1",
        "running",
        false,
    ));
    crate::async_runtime::block_on(publish_tool(
        svc,
        &session,
        "turn-race",
        "t1",
        "completed",
        false,
    ));

    // Unwithdrawable steering races turn completion and returns a steerRefused continuation
    // (beforeAcceptance=true) which immediately falls back to one merged fixture/submit turn!
    let steer = crate::async_runtime::block_on(read_rpc(&mut peer));
    assert_eq!(steer["method"], "fixture/steer");
    let err = json!({
        "id": steer["id"],
        "error": {
            "code": -32000,
            "message": "no active turn to steer",
            "data": { "steerRefused": true }
        }
    });
    crate::async_runtime::block_on(async {
        peer.get_mut()
            .write_all(format!("{err}\n").as_bytes())
            .await
            .unwrap();
    });
    let merged = crate::async_runtime::block_on(read_rpc(&mut peer));
    crate::async_runtime::block_on(reply_ok(&mut peer, &merged["id"], json!({ "idle": true })));
    crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);

    assert_eq!(merged["method"], "fixture/submit");
    let text = merged["params"]["text"].as_str().unwrap();
    assert!(text.contains("RACE_1") && text.contains("RACE_2"), "{text}");
    assert!(text.find("RACE_1").unwrap() < text.find("RACE_2").unwrap());
    assert_no_pending_rpc(&mut peer);
    let _ = (m1, m2);
}

#[test]
fn slash_command_in_middle_keeps_strict_fifo_and_image_attachments_merge_in_order() {
    // Part A: [M1, /review, M3] -> strict FIFO: M1 alone at tool boundary, /review never overtaken or joined mid-turn.
    {
        let caps = FixtureCapabilities {
            holds_busy_sends: true,
            tool_boundary: true,
            mid_turn_input: true,
            mid_turn_reply: Some("queued"),
            proves_withdrawal: false,
            ..Default::default()
        };
        let (fixture, tab, peer, _cleanup) =
            runtime_fixture_with_capabilities(&boundary_source(caps), caps);
        let svc = &fixture.service;
        let session = engine::for_tab(&tab).unwrap();
        session.state.lock().session_capabilities =
            Some(codeterm_plugin::agent_runtime::RuntimeSessionCapabilities {
                compact: true,
                ..Default::default()
            });
        let mut peer = BufReader::new(peer);

        crate::async_runtime::block_on(publish_working(svc, &session, "turn-cmd"));
        let _m1 = admit_person(svc, &tab, "BEFORE_CMD");
        let _cmd = admit_person(svc, &tab, "/review");
        let _m3 = admit_person(svc, &tab, "AFTER_CMD");

        crate::async_runtime::block_on(publish_tool(
            svc, &session, "turn-cmd", "t1", "running", false,
        ));
        crate::async_runtime::block_on(publish_tool(
            svc,
            &session,
            "turn-cmd",
            "t1",
            "completed",
            false,
        ));

        // Completion flush sends ONLY BEFORE_CMD (stops at /review, does NOT overtake into AFTER_CMD).
        let drain = std::thread::spawn({
            let svc = svc.clone();
            let tab = tab.clone();
            move || user_delivery_mod::drain(&svc, &tab).unwrap()
        });
        let steer = crate::async_runtime::block_on(read_rpc(&mut peer));
        assert_eq!(steer["method"], "fixture/steer");
        let steer_text = steer["params"]["text"].as_str().unwrap();
        assert!(steer_text.contains("BEFORE_CMD"));
        assert!(!steer_text.contains("/review") && !steer_text.contains("AFTER_CMD"));
        crate::async_runtime::block_on(reply_ok(&mut peer, &steer["id"], json!({})));
        drain.join().unwrap();

        // /review is now head of queue: even another tool boundary MUST NOT join /review mid-turn!
        crate::async_runtime::block_on(publish_tool(
            svc, &session, "turn-cmd", "t2", "running", false,
        ));
        crate::async_runtime::block_on(publish_tool(
            svc,
            &session,
            "turn-cmd",
            "t2",
            "completed",
            false,
        ));
        assert!(matches!(
            user_delivery_mod::drain(svc, &tab).unwrap(),
            UserDrain::Idle
        ));
        assert_no_pending_rpc(&mut peer);

        // On natural turn end, /review goes alone first, then AFTER_CMD.
        crate::async_runtime::block_on(publish_idle(svc, &session, Some("turn-cmd"), None));
        let drain2 = std::thread::spawn({
            let svc = svc.clone();
            let tab = tab.clone();
            move || user_delivery_mod::drain(&svc, &tab).unwrap()
        });
        let req_cmd = crate::async_runtime::block_on(read_rpc(&mut peer));
        assert_eq!(req_cmd["method"], "fixture/submit");
        assert_eq!(req_cmd["params"]["text"].as_str().unwrap(), "/review");
        crate::async_runtime::block_on(reply_ok(
            &mut peer,
            &req_cmd["id"],
            json!({ "idle": true }),
        ));
        let req_after = crate::async_runtime::block_on(read_rpc(&mut peer));
        assert_eq!(req_after["method"], "fixture/submit");
        assert!(req_after["params"]["text"]
            .as_str()
            .unwrap()
            .contains("AFTER_CMD"));
        crate::async_runtime::block_on(reply_ok(
            &mut peer,
            &req_after["id"],
            json!({ "idle": true }),
        ));
        drain2.join().unwrap();
    }

    // Part B: [M1 + img1, M2(text), M3 + img2] -> merged in order with ALL image attachments preserved.
    {
        let caps = FixtureCapabilities {
            holds_busy_sends: true,
            tool_boundary: true,
            mid_turn_input: true,
            mid_turn_reply: Some("queued"),
            proves_withdrawal: false,
            ..Default::default()
        };
        let (fixture, tab, peer, _cleanup) =
            runtime_fixture_with_capabilities(&boundary_source(caps), caps);
        let svc = &fixture.service;
        let session = engine::for_tab(&tab).unwrap();
        session.state.lock().session_capabilities =
            Some(codeterm_plugin::agent_runtime::RuntimeSessionCapabilities {
                compact: true,
                ..Default::default()
            });
        let mut peer = BufReader::new(peer);

        crate::async_runtime::block_on(publish_working(svc, &session, "turn-img"));
        // Minimal valid 1x1 PNG on disk for merged path-only image tags.
        let png_bytes: &[u8] = &[
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
            0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78,
            0x9C, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
            0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
        ];
        let img1 = fixture.temp.path().join("one.png");
        let img2 = fixture.temp.path().join("two.png");
        std::fs::write(&img1, png_bytes).unwrap();
        std::fs::write(&img2, png_bytes).unwrap();
        let img1_str = img1.to_string_lossy().replace('\\', "/");
        let img2_str = img2.to_string_lossy().replace('\\', "/");
        let _m1 = admit_person(
            svc,
            &tab,
            &format!("<domios type=\"attachment\" kind=\"image\" path=\"{img1_str}\" />\nIMG_ONE"),
        );
        let _m2 = admit_person(svc, &tab, "TEXT_TWO");
        let _m3 = admit_person(
            svc,
            &tab,
            &format!(
                "<domios type=\"attachment\" kind=\"image\" path=\"{img2_str}\" />\nIMG_THREE"
            ),
        );

        crate::async_runtime::block_on(publish_idle(svc, &session, Some("turn-img"), None));
        let drain = std::thread::spawn({
            let svc = svc.clone();
            let tab = tab.clone();
            move || user_delivery_mod::drain(&svc, &tab).unwrap()
        });
        let merged = crate::async_runtime::block_on(read_rpc(&mut peer));
        crate::async_runtime::block_on(reply_ok(&mut peer, &merged["id"], json!({ "idle": true })));
        drain.join().unwrap();

        let text = merged["params"]["text"].as_str().unwrap();
        assert!(
            text.contains("IMG_ONE") && text.contains("TEXT_TWO") && text.contains("IMG_THREE")
        );
        assert!(text.contains(&img1_str) && text.contains(&img2_str));
        assert!(text.find(&img1_str).unwrap() < text.find("TEXT_TWO").unwrap());
        assert!(text.find("TEXT_TWO").unwrap() < text.find(&img2_str).unwrap());
        let attachments = merged["params"]["attachments"].as_array().unwrap();
        assert!(
            attachments.is_empty(),
            "path-only image tags travel in merged text with no separate attachment payload"
        );
    }
}

#[test]
fn inbound_claim_is_off_when_mid_turn_input_is_true_and_on_when_false() {
    for mid_turn_input in [true, false] {
        let caps = FixtureCapabilities {
            holds_busy_sends: true,
            tool_boundary: true,
            mid_turn_input,
            mid_turn_reply: mid_turn_input.then_some("queued"),
            ..Default::default()
        };
        let (fixture, tab, _peer, _cleanup) =
            runtime_fixture_with_capabilities(&boundary_source(caps), caps);
        let svc = &fixture.service;
        let session = engine::for_tab(&tab).unwrap();
        let nonce = session.context.lock().binding_nonce.clone();
        crate::async_runtime::block_on(publish_working(svc, &session, "turn-claim"));

        let _m1 = admit_person(svc, &tab, "CLAIM_PAYLOAD");
        let claimed = svc
            .claim_inbound_tool_messages(&tab, &nonce, "claim-1")
            .unwrap();
        if mid_turn_input {
            assert!(
                claimed.is_none(),
                "midTurnInput=true must keep agent.inbound_claim off"
            );
        } else {
            let block = claimed.expect("midTurnInput=false must keep agent.inbound_claim on");
            assert!(block.contains("CLAIM_PAYLOAD"));
        }
        let mut env = std::collections::HashMap::new();
        environment_mod::mark_runtime_agent(&mut env, !mid_turn_input);
        assert_eq!(
            env.contains_key(codeterm_util::tab_launch::RUNTIME_AGENT_ENV),
            !mid_turn_input
        );
    }
}
