use super::*;

#[test]
fn mixed_queue_owner_envelope_owner_flushes_separately_at_boundary_natural_end_and_stop_for_both_modes(
) {
    for proves_withdrawal in [true, false] {
        let caps = FixtureCapabilities {
            holds_busy_sends: true,
            tool_boundary: true,
            mid_turn_input: true,
            mid_turn_reply: Some("queued"),
            proves_withdrawal,
            ..Default::default()
        };

        // 1. Tool boundary: [Owner A, Envelope E1, Owner B, Envelope E2]
        // Owner batch [A, B] flushes FIRST (never mixed with envelope text), then [E1, E2] SECOND
        // in the same boundary; completion boundary is consumed only after the snapshot drains.
        {
            let (fixture, tab, peer, _cleanup) =
                runtime_fixture_with_capabilities(&boundary_source(caps), caps);
            let svc = &fixture.service;
            let session = engine::for_tab(&tab).unwrap();
            let mut peer = BufReader::new(peer);

            crate::async_runtime::block_on(publish_working(svc, &session, "turn-mix-b"));
            let _a = admit_person(svc, &tab, "OWNER_A");
            let _e1 = admit_envelope(
                svc,
                &tab,
                "w1",
                "<domios from=\"tab\" label=\"W1\">ENV_1</domios>",
            );
            let _b = admit_person(svc, &tab, "OWNER_B");
            let _e2 = admit_envelope(
                svc,
                &tab,
                "w2",
                "<domios from=\"tab\" label=\"W2\">ENV_2</domios>",
            );

            crate::async_runtime::block_on(publish_tool(
                svc,
                &session,
                "turn-mix-b",
                "t1",
                "running",
                false,
            ));
            if !proves_withdrawal {
                crate::async_runtime::block_on(publish_tool(
                    svc,
                    &session,
                    "turn-mix-b",
                    "t1",
                    "completed",
                    false,
                ));
            }

            let drain = std::thread::spawn({
                let svc = svc.clone();
                let tab = tab.clone();
                move || user_delivery_mod::drain(&svc, &tab).unwrap()
            });
            let first = crate::async_runtime::block_on(read_rpc(&mut peer));
            assert_eq!(first["method"], "fixture/steer");
            crate::async_runtime::block_on(reply_ok(&mut peer, &first["id"], json!({})));

            let second = crate::async_runtime::block_on(read_rpc(&mut peer));
            assert_eq!(second["method"], "fixture/steer");
            crate::async_runtime::block_on(reply_ok(&mut peer, &second["id"], json!({})));
            drain.join().unwrap();

            let owner_text = first["params"]["text"].as_str().unwrap();
            assert!(
                owner_text.contains("OWNER_A") && owner_text.contains("OWNER_B"),
                "proves_withdrawal={proves_withdrawal}: owner batch must merge A+B: {owner_text}"
            );
            assert!(
                owner_text.find("OWNER_A").unwrap() < owner_text.find("OWNER_B").unwrap(),
                "owner order must hold"
            );
            assert!(
                !owner_text.contains("ENV_1") && !owner_text.contains("ENV_2"),
                "owner frame must never mix agent envelopes: {owner_text}"
            );

            let env_text = second["params"]["text"].as_str().unwrap();
            assert!(
                env_text.contains("ENV_1") && env_text.contains("ENV_2"),
                "proves_withdrawal={proves_withdrawal}: envelope batch must merge E1+E2 in same boundary: {env_text}"
            );
            assert!(
                env_text.find("ENV_1").unwrap() < env_text.find("ENV_2").unwrap(),
                "envelope order must hold"
            );
            assert!(
                !env_text.contains("OWNER_A") && !env_text.contains("OWNER_B"),
                "envelope frame must never mix owner text: {env_text}"
            );

            // After completion boundary drains, a new message arriving during sampling stays held.
            if !proves_withdrawal {
                let late = admit_person(svc, &tab, "LATE_SAMPLING");
                assert!(matches!(
                    user_delivery_mod::drain(svc, &tab).unwrap(),
                    UserDrain::Idle
                ));
                assert_eq!(
                    svc.chat_send_ledger
                        .status(&late.send_id)
                        .unwrap()
                        .pending_reason
                        .as_deref(),
                    Some(ACTIVE_TURN_HOLD)
                );
            }
            assert_no_pending_rpc(&mut peer);
        }

        // 2. Slash command stays a strict barrier for owner messages even with an envelope in the queue:
        // [Owner A, /review, Owner B, Envelope E] at boundary -> A alone, then E; /review and B stay held.
        {
            let (fixture, tab, peer, _cleanup) =
                runtime_fixture_with_capabilities(&boundary_source(caps), caps);
            let svc = &fixture.service;
            let session = engine::for_tab(&tab).unwrap();
            let mut peer = BufReader::new(peer);

            crate::async_runtime::block_on(publish_working(svc, &session, "turn-mix-cmd"));
            let _a = admit_person(svc, &tab, "OWNER_BEFORE_SLASH");
            let _cmd = admit_person(svc, &tab, "/review");
            let _b = admit_person(svc, &tab, "OWNER_AFTER_SLASH");
            let _e = admit_envelope(
                svc,
                &tab,
                "w-cmd",
                "<domios from=\"tab\" label=\"W\">ENV_CMD</domios>",
            );

            crate::async_runtime::block_on(publish_tool(
                svc,
                &session,
                "turn-mix-cmd",
                "t1",
                "running",
                false,
            ));
            if !proves_withdrawal {
                crate::async_runtime::block_on(publish_tool(
                    svc,
                    &session,
                    "turn-mix-cmd",
                    "t1",
                    "completed",
                    false,
                ));
            }
            let drain = std::thread::spawn({
                let svc = svc.clone();
                let tab = tab.clone();
                move || user_delivery_mod::drain(&svc, &tab).unwrap()
            });
            let r1 = crate::async_runtime::block_on(read_rpc(&mut peer));
            assert_eq!(r1["method"], "fixture/steer");
            crate::async_runtime::block_on(reply_ok(&mut peer, &r1["id"], json!({})));
            let r2 = crate::async_runtime::block_on(read_rpc(&mut peer));
            assert_eq!(r2["method"], "fixture/steer");
            crate::async_runtime::block_on(reply_ok(&mut peer, &r2["id"], json!({})));
            drain.join().unwrap();

            let t1 = r1["params"]["text"].as_str().unwrap();
            assert!(t1.contains("OWNER_BEFORE_SLASH"));
            assert!(
                !t1.contains("/review")
                    && !t1.contains("OWNER_AFTER_SLASH")
                    && !t1.contains("ENV_CMD")
            );
            let t2 = r2["params"]["text"].as_str().unwrap();
            assert!(t2.contains("ENV_CMD"));
            assert!(!t2.contains("/review") && !t2.contains("OWNER_AFTER_SLASH"));
            assert_no_pending_rpc(&mut peer);
        }

        // 3. Natural turn end: [Owner A, Envelope E, Owner B]
        // Owner batch [A, B] starts the next turn; E stays held and follows at its first boundary or end.
        {
            let (fixture, tab, peer, _cleanup) =
                runtime_fixture_with_capabilities(&boundary_source(caps), caps);
            let svc = &fixture.service;
            svc.bind_user_send_owner();
            let session = engine::for_tab(&tab).unwrap();
            let mut peer = BufReader::new(peer);

            crate::async_runtime::block_on(publish_working(svc, &session, "turn-mix-nat"));
            let _a = admit_person(svc, &tab, "NAT_OWNER_A");
            let e = admit_envelope(
                svc,
                &tab,
                "w-nat",
                "<domios from=\"tab\" label=\"W\">NAT_ENV</domios>",
            );
            let _b = admit_person(svc, &tab, "NAT_OWNER_B");

            let server = crate::async_runtime::spawn(async move {
                // Reply without `idle: true` so the new owner turn stays active while we check E is held.
                let next_turn = read_rpc(&mut peer).await;
                reply_ok(&mut peer, &next_turn["id"], json!({})).await;
                (peer, next_turn)
            });
            crate::async_runtime::block_on(publish_idle(svc, &session, Some("turn-mix-nat"), None));
            let (mut peer, next_turn) = crate::async_runtime::block_on(server).unwrap();
            crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);

            assert_eq!(next_turn["method"], "fixture/submit");
            let owner_text = next_turn["params"]["text"].as_str().unwrap();
            assert!(
                owner_text.contains("NAT_OWNER_A") && owner_text.contains("NAT_OWNER_B"),
                "{owner_text}"
            );
            assert!(!owner_text.contains("NAT_ENV"), "{owner_text}");
            assert_eq!(
                svc.chat_send_ledger
                    .status(&e.send_id)
                    .unwrap()
                    .pending_reason
                    .as_deref(),
                Some(ACTIVE_TURN_HOLD),
                "envelope must wait for the new owner turn's boundary or end"
            );
            assert_no_pending_rpc(&mut peer);

            // When that new turn hits its first tool boundary, E flushes cleanly.
            let new_turn_id = next_turn["params"]["sendId"].as_str().unwrap().to_owned();
            let server_env = crate::async_runtime::spawn(async move {
                let steer = read_rpc(&mut peer).await;
                reply_ok(&mut peer, &steer["id"], json!({})).await;
                (peer, steer)
            });
            crate::async_runtime::block_on(publish_tool(
                svc,
                &session,
                &new_turn_id,
                "t-next",
                "running",
                false,
            ));
            if !proves_withdrawal {
                crate::async_runtime::block_on(publish_tool(
                    svc,
                    &session,
                    &new_turn_id,
                    "t-next",
                    "completed",
                    false,
                ));
            }
            let (mut peer, steer) = crate::async_runtime::block_on(server_env).unwrap();
            assert_eq!(steer["method"], "fixture/steer");
            assert!(steer["params"]["text"]
                .as_str()
                .unwrap()
                .contains("NAT_ENV"));
            assert_no_pending_rpc(&mut peer);
        }

        // 4. On Stop: [Owner A, Envelope E, Owner B]
        // Stop sends [A, B] together as ONE continuation turn; E is parked during that turn and
        // released automatically when the continuation turn ends naturally.
        {
            let (fixture, tab, peer, _cleanup) =
                runtime_fixture_with_capabilities(&boundary_source(caps), caps);
            let svc = &fixture.service;
            svc.bind_user_send_owner();
            let session = engine::for_tab(&tab).unwrap();
            let mut peer = BufReader::new(peer);

            crate::async_runtime::block_on(publish_working(svc, &session, "turn-mix-stop"));
            let _a = admit_person(svc, &tab, "STOP_OWNER_A");
            let e = admit_envelope(
                svc,
                &tab,
                "w-stop",
                "<domios from=\"tab\" label=\"W\">STOP_ENV</domios>",
            );
            let _b = admit_person(svc, &tab, "STOP_OWNER_B");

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
                        Some("turn-mix-stop"),
                        Some(RuntimeTurnDetail::Interrupted),
                    )
                    .await;
                    // Continuation turn stays active first (no `idle: true` yet).
                    let cont = read_rpc(&mut peer).await;
                    reply_ok(&mut peer, &cont["id"], json!({})).await;
                    (peer, cont)
                }
            });
            let stopped = crate::async_runtime::block_on(
                crate::service::stop_execution::stop_agent_turn(svc.clone(), tab.clone()),
            )
            .unwrap();
            assert_eq!(stopped["stopped"], json!(true));
            let (mut peer, cont) = crate::async_runtime::block_on(server).unwrap();
            crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);

            let cont_text = cont["params"]["text"].as_str().unwrap();
            assert!(
                cont_text.contains("STOP_OWNER_A") && cont_text.contains("STOP_OWNER_B"),
                "{cont_text}"
            );
            assert!(!cont_text.contains("STOP_ENV"), "{cont_text}");
            assert_eq!(
                svc.chat_send_ledger
                    .status(&e.send_id)
                    .unwrap()
                    .pending_reason
                    .as_deref(),
                Some("stopped_by_person")
            );
            assert_no_pending_rpc(&mut peer);

            // Natural completion of the continuation turn releases E automatically!
            let cont_turn_id = cont["params"]["sendId"].as_str().unwrap().to_owned();
            let server_after = crate::async_runtime::spawn(async move {
                let env_turn = read_rpc(&mut peer).await;
                reply_ok(&mut peer, &env_turn["id"], json!({ "idle": true })).await;
                (peer, env_turn)
            });
            crate::async_runtime::block_on(publish_idle(svc, &session, Some(&cont_turn_id), None));
            let (mut peer, env_turn) = crate::async_runtime::block_on(server_after).unwrap();
            crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);
            assert!(env_turn["params"]["text"]
                .as_str()
                .unwrap()
                .contains("STOP_ENV"));
            assert_no_pending_rpc(&mut peer);
        }
    }
}

#[test]
fn stop_continuation_releases_parked_envelopes_on_natural_end_across_daemon_restart_and_double_stop(
) {
    let caps = FixtureCapabilities {
        holds_busy_sends: true,
        tool_boundary: true,
        mid_turn_input: true,
        mid_turn_reply: Some("queued"),
        proves_withdrawal: false,
        ..Default::default()
    };

    // Case A: Stop with queued owner continuation -> continuation starts -> simulated daemon
    // restart while continuation is in flight -> natural turn end after restart releases envelope.
    {
        let (fixture, tab, peer, _cleanup) =
            runtime_fixture_with_capabilities(&boundary_source(caps), caps);
        let svc = &fixture.service;
        svc.bind_user_send_owner();
        let session = engine::for_tab(&tab).unwrap();
        let mut peer = BufReader::new(peer);

        crate::async_runtime::block_on(publish_working(svc, &session, "turn-orig"));
        let _owner = admit_person(svc, &tab, "CONT_OWNER");
        let env = admit_envelope(
            svc,
            &tab,
            "w-restart",
            "<domios from=\"tab\" label=\"Worker\">WORKER_QUESTION</domios>",
        );

        let server = crate::async_runtime::spawn({
            let svc = svc.clone();
            let session = session.clone();
            async move {
                let stop_req = read_rpc(&mut peer).await;
                reply_ok(&mut peer, &stop_req["id"], json!({})).await;
                publish_idle(
                    &svc,
                    &session,
                    Some("turn-orig"),
                    Some(RuntimeTurnDetail::Interrupted),
                )
                .await;
                let cont = read_rpc(&mut peer).await;
                reply_ok(&mut peer, &cont["id"], json!({})).await;
                (peer, cont)
            }
        });
        let stopped = crate::async_runtime::block_on(
            crate::service::stop_execution::stop_agent_turn(svc.clone(), tab.clone()),
        )
        .unwrap();
        assert_eq!(stopped["stopped"], json!(true));
        let (mut peer, cont) = crate::async_runtime::block_on(server).unwrap();
        crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);
        let cont_turn_id = cont["params"]["sendId"].as_str().unwrap().to_owned();

        // Simulate daemon restart: verify BOTH held_after_stop AND submitted StopContinuation
        // persisted on disk in UserSendStore!
        let restarted_store = UserSendStore::open(fixture.temp.path()).unwrap();
        let reloaded = restarted_store.queued(&tab).unwrap();
        assert_eq!(reloaded.len(), 1);
        assert_eq!(reloaded[0].send_id, env.send_id);
        assert!(reloaded[0].held_after_stop);
        let persisted_cont = restarted_store
            .stop_continuation(&tab)
            .unwrap()
            .expect("stop continuation must persist across daemon restart");
        assert!(persisted_cont.submitted);
        assert_eq!(persisted_cont.thread_id.as_deref(), Some("own-thread"));
        assert_eq!(
            persisted_cont.turn_id.as_deref(),
            Some(cont_turn_id.as_str())
        );

        // Simulate a fresh restarted daemon resuming the thread while idle:
        // Without restored completion proof of `cont_turn_id`, parked envelopes MUST stay parked;
        // once natural completion of that exact turn is verified on restore, they release.
        {
            let mut ctx = session.context.lock();
            ctx.active_turn_id = None;
            ctx.binding_nonce = uuid::Uuid::new_v4().to_string();
        }
        assert!(
            !user_delivery_mod::reconcile_idle_after_restart(svc, &tab, &session),
            "restarting idle without verified completion of the continuation turn must NOT release"
        );
        session
            .completions
            .lock()
            .record_with_detail("own-thread", &cont_turn_id, true);
        assert!(
            user_delivery_mod::reconcile_idle_after_restart(svc, &tab, &session),
            "restarting idle with verified natural completion of the continuation turn must release parked envelopes"
        );
        let after = svc
            .pending_delivery_payloads
            .user_sends
            .queued(&tab)
            .unwrap();
        assert_eq!(after.len(), 1);
        assert!(!after[0].held_after_stop);
        assert!(svc
            .pending_delivery_payloads
            .user_sends
            .stop_continuation(&tab)
            .unwrap()
            .is_none());
        let _ = &mut peer;
    }

    // Case B: Double-Stop — Stop #1 runs continuation; owner presses Stop #2 on that continuation
    // with NO queued owner messages -> continuation clears, envelope stays parked across restart
    // until owner sends a fresh message!
    {
        let (fixture, tab, peer, _cleanup) =
            runtime_fixture_with_capabilities(&boundary_source(caps), caps);
        let svc = &fixture.service;
        svc.bind_user_send_owner();
        let session = engine::for_tab(&tab).unwrap();
        let mut peer = BufReader::new(peer);

        crate::async_runtime::block_on(publish_working(svc, &session, "turn-d1"));
        let _owner = admit_person(svc, &tab, "CONT_1");
        let env = admit_envelope(
            svc,
            &tab,
            "w-double",
            "<domios from=\"tab\" label=\"Worker\">DOUBLE_STOP_ENV</domios>",
        );

        let server1 = crate::async_runtime::spawn({
            let svc = svc.clone();
            let session = session.clone();
            async move {
                let stop1 = read_rpc(&mut peer).await;
                reply_ok(&mut peer, &stop1["id"], json!({})).await;
                publish_idle(
                    &svc,
                    &session,
                    Some("turn-d1"),
                    Some(RuntimeTurnDetail::Interrupted),
                )
                .await;
                let cont = read_rpc(&mut peer).await;
                reply_ok(&mut peer, &cont["id"], json!({})).await;
                (peer, cont)
            }
        });
        let s1 = crate::async_runtime::block_on(crate::service::stop_execution::stop_agent_turn(
            svc.clone(),
            tab.clone(),
        ))
        .unwrap();
        assert_eq!(s1["stopped"], json!(true));
        let (mut peer, cont) = crate::async_runtime::block_on(server1).unwrap();
        crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);
        let cont_turn_id = cont["params"]["sendId"].as_str().unwrap().to_owned();

        // Owner presses Stop #2 during the continuation turn with NO queued owner messages!
        let server2 = crate::async_runtime::spawn({
            let svc = svc.clone();
            let session = session.clone();
            let cont_turn_id = cont_turn_id.clone();
            async move {
                let stop2 = read_rpc(&mut peer).await;
                assert_eq!(stop2["method"], "fixture/interrupt");
                reply_ok(&mut peer, &stop2["id"], json!({})).await;
                publish_idle(
                    &svc,
                    &session,
                    Some(&cont_turn_id),
                    Some(RuntimeTurnDetail::Interrupted),
                )
                .await;
                peer
            }
        });
        let s2 = crate::async_runtime::block_on(crate::service::stop_execution::stop_agent_turn(
            svc.clone(),
            tab.clone(),
        ))
        .unwrap();
        assert_eq!(s2["stopped"], json!(true));
        let mut peer = crate::async_runtime::block_on(server2).unwrap();
        crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);

        // Envelope must stay parked and stop_continuation must be cleared even across restart!
        let restarted_store = UserSendStore::open(fixture.temp.path()).unwrap();
        let reloaded = restarted_store.queued(&tab).unwrap();
        assert_eq!(reloaded.len(), 1);
        assert_eq!(reloaded[0].send_id, env.send_id);
        assert!(reloaded[0].held_after_stop);
        assert!(restarted_store.stop_continuation(&tab).unwrap().is_none());
        assert!(
            !user_delivery_mod::reconcile_idle_after_restart(svc, &tab, &session),
            "double-stopped tab with no continuation must NOT auto-release on restart"
        );
        assert_no_pending_rpc(&mut peer);
    }
}

#[test]
fn compaction_without_terminal_event_releases_on_turnless_error_on_turnless_runtime_stop_and_on_deadline(
) {
    // Sub-case A: Provider error notification without a turn id clears the compaction hold and
    // flushes queued messages as ONE merged turn.
    {
        let caps = FixtureCapabilities {
            holds_busy_sends: true,
            tool_boundary: true,
            async_compaction: true,
            compact_method: Some("fixture/compact"),
            no_before_first_turn: true,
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

        let _m1 = admit_person(svc, &tab, "ERR_CMP_1");
        let _m2 = admit_person(svc, &tab, "ERR_CMP_2");
        assert!(matches!(
            user_delivery_mod::drain(svc, &tab).unwrap(),
            UserDrain::Idle
        ));
        assert_no_pending_rpc(&mut peer);

        // Turnless provider error item clears the compaction hold and flushes [M1, M2] as one turn.
        let server = crate::async_runtime::spawn(async move {
            let merged = read_rpc(&mut peer).await;
            reply_ok(&mut peer, &merged["id"], json!({ "idle": true })).await;
            (peer, merged)
        });
        crate::async_runtime::block_on(subscriber::publish_events(
            svc,
            &session,
            ctx.epoch,
            vec![AgentRuntimeEvent::ChatItem {
                thread_id: ctx.thread_id.unwrap(),
                item: ChatMsg {
                    id: "thread-error-1".into(),
                    kind: "system".into(),
                    system_subtype: Some("api_error".into()),
                    content: "compaction failed upstream".into(),
                    ..Default::default()
                },
            }],
            now(),
        ))
        .unwrap();
        let (mut peer, merged) = crate::async_runtime::block_on(server).unwrap();
        let text = merged["params"]["text"].as_str().unwrap();
        assert!(
            text.contains("ERR_CMP_1") && text.contains("ERR_CMP_2"),
            "{text}"
        );
        assert!(!session.compaction.lock().is_compacting(ctx.epoch));
        crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);
        assert_no_pending_rpc(&mut peer);
    }

    // Sub-case B: Turnless compaction without `beforeFirstTurn` interrupt support that never
    // exposes a turn or confirms completion + owner presses Stop -> Stop succeeds (never refuses
    // or degrades), marks outcome Unknown, tells user honestly, and flushes [M1, M2] as ONE turn.
    {
        struct ResetWait;
        impl Drop for ResetWait {
            fn drop(&mut self) {
                crate::service::agent_runtime::controls::set_compaction_stop_wait_for_test(None);
            }
        }
        crate::service::agent_runtime::controls::set_compaction_stop_wait_for_test(Some(
            Duration::from_millis(25),
        ));
        let _reset = ResetWait;

        let caps = FixtureCapabilities {
            holds_busy_sends: true,
            tool_boundary: true,
            async_compaction: true,
            compact_method: Some("fixture/compact"),
            no_before_first_turn: true,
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

        let _m1 = admit_person(svc, &tab, "TURNLESS_STOP_CMP_1");
        let _m2 = admit_person(svc, &tab, "TURNLESS_STOP_CMP_2");
        assert!(matches!(
            user_delivery_mod::drain(svc, &tab).unwrap(),
            UserDrain::Idle
        ));
        assert_no_pending_rpc(&mut peer);

        // Stop releases the hold and flushes while the runtime has no interruptible turn.
        let server = crate::async_runtime::spawn(async move {
            let merged = read_rpc(&mut peer).await;
            reply_ok(&mut peer, &merged["id"], json!({ "idle": true })).await;
            (peer, merged)
        });
        let stopped = crate::async_runtime::block_on(
            crate::service::stop_execution::stop_agent_turn(svc.clone(), tab.clone()),
        )
        .unwrap();
        assert_eq!(
            stopped["stopped"],
            json!(true),
            "turnless compaction Stop must succeed"
        );
        let (mut peer, merged) = crate::async_runtime::block_on(server).unwrap();
        assert_eq!(merged["method"], "fixture/submit");
        let text = merged["params"]["text"].as_str().unwrap();
        assert!(
            text.contains("TURNLESS_STOP_CMP_1") && text.contains("TURNLESS_STOP_CMP_2"),
            "{text}"
        );
        assert_eq!(
            session.compaction.lock().last_outcome(ctx.epoch),
            Some(subscriber::compaction::CompactionOutcome::Unknown)
        );
        assert!(session.compaction.lock().live_snapshot(ctx.epoch).is_null());
        assert!(matches!(
            session.state.lock().phase,
            crate::service::agent_runtime::model::RuntimePhase::Ready
        ));
        assert!(!session
            .cache
            .lock()
            .snapshot()
            .iter()
            .any(|row| row.id.contains("compaction-unknown-")));
        crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);
        assert_no_pending_rpc(&mut peer);
    }

    // Sub-case C: Compaction that never ends WITHOUT Stop hits the epoch-scoped failure deadline:
    // marks outcome Unknown in live state, releases queue ONCE as one merged turn, never
    // infers success, and never repeats compact.
    {
        let caps = FixtureCapabilities {
            holds_busy_sends: true,
            tool_boundary: true,
            async_compaction: true,
            compact_method: Some("fixture/compact"),
            no_before_first_turn: true,
            ..Default::default()
        };
        let (fixture, tab, peer, _cleanup) =
            runtime_fixture_with_capabilities(&boundary_source(caps), caps);
        let svc = &fixture.service;
        svc.bind_user_send_owner();
        let session = engine::for_tab(&tab).unwrap();
        let mut peer = BufReader::new(peer);
        let ctx = session.context.lock().clone();

        // The deadline must outlast admission and the drain below: once it fires, the owner's
        // submit waits for the peer, which only starts to answer afterwards.
        subscriber::compaction::begin_compacting_with_deadline(
            svc,
            &session,
            ctx.epoch,
            None,
            Duration::from_secs(3),
        );
        let _m1 = admit_person(svc, &tab, "DEADLINE_CMP_1");
        let _m2 = admit_person(svc, &tab, "DEADLINE_CMP_2");
        assert!(matches!(
            user_delivery_mod::drain(svc, &tab).unwrap(),
            UserDrain::Idle
        ));
        assert!(session.compaction.lock().is_compacting(ctx.epoch));

        // When the deadline expires, the watchdog marks outcome Unknown, notifies the user, and
        // releases [M1, M2] ONCE as one merged turn without ever sending a compact RPC.
        let server = crate::async_runtime::spawn(async move {
            let merged = read_rpc(&mut peer).await;
            reply_ok(&mut peer, &merged["id"], json!({ "idle": true })).await;
            (peer, merged)
        });
        let (mut peer, merged) = crate::async_runtime::block_on(server).unwrap();
        assert_eq!(merged["method"], "fixture/submit");
        let text = merged["params"]["text"].as_str().unwrap();
        assert!(
            text.contains("DEADLINE_CMP_1") && text.contains("DEADLINE_CMP_2"),
            "{text}"
        );
        assert!(!session.compaction.lock().is_compacting(ctx.epoch));
        assert!(
            !session.compaction.lock().observed(ctx.epoch),
            "must never infer compaction success"
        );
        assert_eq!(
            session.compaction.lock().last_outcome(ctx.epoch),
            Some(subscriber::compaction::CompactionOutcome::Unknown)
        );
        assert!(!session.compaction.lock().live_snapshot(ctx.epoch).is_null());
        assert!(!session
            .cache
            .lock()
            .snapshot()
            .iter()
            .any(|row| row.id.contains("compaction-unknown-")));
        crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);
        assert_no_pending_rpc(&mut peer);
    }
}
