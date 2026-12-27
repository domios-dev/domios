//! Regressions for re-review round 2 P2 fixes (each fails on bf6490faf1):
//! 1. Envelope starvation bound: an envelope may be passed by at most one owner batch.
//! 2. Stop continuation release requires exact bound turn completion (missing turn_id is never a wildcard;
//!    pre-submit crash keeps envelopes parked; unprovable turn falls back to owner's next send).
//! 3. Retryable or foreign-turn errors never clear an active compaction hold.
//! 4. Compaction deadline notice reports honestly when an active turn still holds queued messages.

use super::*;

#[test]
fn envelope_passed_by_one_owner_batch_goes_before_next_owner_batch_at_boundary_and_natural_end() {
    // Sub-case A: Natural turn ends with a steady owner stream [Env1, OwnerA] -> OwnerA passes Env1
    // once; OwnerB arrives during OwnerA's turn -> at OwnerA's natural end, Env1 MUST go before OwnerB!
    {
        let caps = FixtureCapabilities {
            holds_busy_sends: true,
            ..Default::default()
        };
        let (fixture, tab, peer, _cleanup) =
            runtime_fixture_with_capabilities(&boundary_source(caps), caps);
        let svc = &fixture.service;
        svc.bind_user_send_owner();
        let session = engine::for_tab(&tab).unwrap();
        let mut peer = BufReader::new(peer);

        crate::async_runtime::block_on(publish_working(svc, &session, "turn-1"));
        let _env1 = admit_envelope(
            svc,
            &tab,
            "w-starve",
            "<domios from=\"tab\" label=\"Worker\">ENV_OLDER</domios>",
        );
        let _owner_a = admit_person(svc, &tab, "OWNER_PASSES_ONCE");
        assert!(matches!(
            user_delivery_mod::drain(svc, &tab).unwrap(),
            UserDrain::Idle
        ));

        // Turn 1 ends naturally: OwnerA passes Env1 once and starts turn 2.
        let server1 = crate::async_runtime::spawn(async move {
            let first = read_rpc(&mut peer).await;
            reply_ok(&mut peer, &first["id"], json!({})).await;
            (peer, first)
        });
        crate::async_runtime::block_on(publish_idle(svc, &session, Some("turn-1"), None));
        let (mut peer, first) = crate::async_runtime::block_on(server1).unwrap();
        crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);
        assert_eq!(first["params"]["text"], "OWNER_PASSES_ONCE");
        let turn2 = first["params"]["sendId"].as_str().unwrap().to_owned();

        // While turn 2 runs, owner queues another message.
        let _owner_b = admit_person(svc, &tab, "OWNER_SECOND_WAVE");
        assert!(matches!(
            user_delivery_mod::drain(svc, &tab).unwrap(),
            UserDrain::Idle
        ));

        // Turn 2 ends naturally: Env1 was already passed once, so Env1 MUST go next before OwnerB!
        let server2 = crate::async_runtime::spawn(async move {
            let second = read_rpc(&mut peer).await;
            reply_ok(&mut peer, &second["id"], json!({ "idle": true })).await;
            let third = read_rpc(&mut peer).await;
            reply_ok(&mut peer, &third["id"], json!({ "idle": true })).await;
            (peer, second, third)
        });
        crate::async_runtime::block_on(publish_idle(svc, &session, Some(&turn2), None));
        let (mut peer, second, third) = crate::async_runtime::block_on(server2).unwrap();
        crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);
        assert!(
            second["params"]["text"]
                .as_str()
                .unwrap()
                .contains("ENV_OLDER"),
            "envelope passed once must go before next owner batch: got {}",
            second["params"]["text"]
        );
        assert_eq!(third["params"]["text"], "OWNER_SECOND_WAVE");
        assert_no_pending_rpc(&mut peer);
    }

    // Sub-case B: First tool boundary on turn 2 flushes the previously passed envelope first,
    // followed by OwnerB in the same completion boundary snapshot without stranding either.
    {
        let caps = FixtureCapabilities {
            holds_busy_sends: true,
            mid_turn_input: true,
            mid_turn_reply: Some("queued"),
            tool_boundary: true,
            proves_withdrawal: false,
            ..Default::default()
        };
        let (fixture, tab, peer, _cleanup) =
            runtime_fixture_with_capabilities(&boundary_source(caps), caps);
        let svc = &fixture.service;
        svc.bind_user_send_owner();
        let session = engine::for_tab(&tab).unwrap();
        let mut peer = BufReader::new(peer);

        crate::async_runtime::block_on(publish_working(svc, &session, "turn-b1"));
        let _env1 = admit_envelope(
            svc,
            &tab,
            "w-starve-b",
            "<domios from=\"tab\" label=\"Worker\">ENV_BOUNDARY_FIRST</domios>",
        );
        let _owner_a = admit_person(svc, &tab, "OWNER_B1");

        let server1 = crate::async_runtime::spawn(async move {
            let first = read_rpc(&mut peer).await;
            reply_ok(&mut peer, &first["id"], json!({})).await;
            (peer, first)
        });
        crate::async_runtime::block_on(publish_idle(svc, &session, Some("turn-b1"), None));
        let (mut peer, first) = crate::async_runtime::block_on(server1).unwrap();
        crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);
        assert_eq!(first["params"]["text"], "OWNER_B1");
        let turn2 = first["params"]["sendId"].as_str().unwrap().to_owned();

        let _owner_b = admit_person(svc, &tab, "OWNER_B2");
        crate::async_runtime::block_on(publish_tool(
            svc, &session, &turn2, "tool-b2", "running", false,
        ));
        let server2 = crate::async_runtime::spawn(async move {
            let s1 = read_rpc(&mut peer).await;
            reply_ok(&mut peer, &s1["id"], json!({})).await;
            let s2 = read_rpc(&mut peer).await;
            reply_ok(&mut peer, &s2["id"], json!({})).await;
            (peer, s1, s2)
        });
        crate::async_runtime::block_on(publish_tool(
            svc,
            &session,
            &turn2,
            "tool-b2",
            "completed",
            false,
        ));
        let (mut peer, s1, s2) = crate::async_runtime::block_on(server2).unwrap();
        crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);
        assert_eq!(s1["method"], "fixture/steer");
        assert!(
            s1["params"]["text"]
                .as_str()
                .unwrap()
                .contains("ENV_BOUNDARY_FIRST"),
            "previously passed envelope must flush first at turn 2 boundary: got {}",
            s1["params"]["text"]
        );
        assert_eq!(s2["method"], "fixture/steer");
        assert_eq!(s2["params"]["text"], "OWNER_B2");
        assert_no_pending_rpc(&mut peer);
    }
}

#[test]
fn stop_continuation_never_releases_on_missing_turn_id_or_unsubmitted_claim_and_falls_back_to_next_owner_send(
) {
    use crate::service::pending_delivery_payloads::user_sends::continuity::StopContinuation;

    let caps = FixtureCapabilities {
        holds_busy_sends: true,
        tool_boundary: true,
        ..Default::default()
    };
    let (fixture, tab, peer, _cleanup) =
        runtime_fixture_with_capabilities(&boundary_source(caps), caps);
    let svc = &fixture.service;
    svc.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    let mut peer = BufReader::new(peer);
    let store = &svc.pending_delivery_payloads.user_sends;

    // Park an envelope as held_after_stop and persist a continuation with submitted=true, turn_id=None
    // (e.g., daemon died or provider never supplied a turn id for the continuation).
    let env = admit_envelope(
        svc,
        &tab,
        "w-unproven",
        "<domios from=\"tab\" label=\"Worker\">ENV_NEEDS_PROOF</domios>",
    );
    let held = store.hold_queued_envelopes_on_stop(&tab).unwrap();
    assert_eq!(held, vec![env.send_id.clone()]);
    store
        .set_stop_continuation(
            &tab,
            Some(StopContinuation {
                thread_id: Some("own-thread".into()),
                turn_id: None,
                send_id: Some("missing-turn-send".into()),
                submitted: true,
            }),
        )
        .unwrap();

    // 1. Missing turn_id is NEVER a wildcard in on_turn_ended (neither turnless nor named Idle).
    user_delivery_mod::on_turn_ended(svc, &tab, "own-thread", None, None);
    user_delivery_mod::on_turn_ended(svc, &tab, "own-thread", Some("unrelated-turn"), None);
    assert!(
        store.queued(&tab).unwrap()[0].held_after_stop,
        "missing turn_id must never act as a wildcard in on_turn_ended"
    );

    // 2. Missing turn_id is NEVER a wildcard in reconcile_idle_after_restart.
    assert!(
        !user_delivery_mod::reconcile_idle_after_restart(svc, &tab, &session),
        "reconcile_idle_after_restart must refuse to release without a bound turn_id"
    );
    assert!(store.queued(&tab).unwrap()[0].held_after_stop);

    // 3. Even WITH a bound turn_id, an interrupted/failed completion (including via generic
    // record_completed_turn / Idle(Interrupted)) MUST NOT mark natural completion or release on restart.
    store
        .set_stop_continuation(
            &tab,
            Some(StopContinuation {
                thread_id: Some("own-thread".into()),
                turn_id: Some("turn-cont-exact".into()),
                send_id: Some("bound-send".into()),
                submitted: true,
            }),
        )
        .unwrap();
    engine::record_completed_turn(&session, "own-thread", Some("turn-cont-exact"));
    assert!(
        !session
            .completions
            .lock()
            .contains_natural("own-thread", "turn-cont-exact"),
        "generic record_completed_turn must never mark a turn as naturally completed"
    );
    crate::async_runtime::block_on(publish_idle(
        svc,
        &session,
        Some("turn-cont-exact"),
        Some(RuntimeTurnDetail::Interrupted),
    ));
    assert!(
        !session
            .completions
            .lock()
            .contains_natural("own-thread", "turn-cont-exact"),
        "interrupted Idle must never mark natural completion"
    );
    assert!(
        !user_delivery_mod::reconcile_idle_after_restart(svc, &tab, &session),
        "non-natural (interrupted/failed) completion must not release parked envelopes"
    );
    assert!(store.queued(&tab).unwrap()[0].held_after_stop);

    // 4. Pre-submit crash (submitted=false, continuation still queued) keeps envelopes parked.
    store
        .set_stop_continuation(
            &tab,
            Some(StopContinuation {
                thread_id: Some("own-thread".into()),
                turn_id: None,
                send_id: Some("still-queued-cont".into()),
                submitted: false,
            }),
        )
        .unwrap();
    assert!(!user_delivery_mod::reconcile_idle_after_restart(
        svc, &tab, &session
    ));
    assert!(store.queued(&tab).unwrap()[0].held_after_stop);

    // 5. Fallback: if proof can never arrive (submitted=true, turn_id=None), a fresh owner send
    // releases the parked envelope so it is never stranded silently.
    store
        .set_stop_continuation(
            &tab,
            Some(StopContinuation {
                thread_id: Some("own-thread".into()),
                turn_id: None,
                send_id: Some("unprovable-send".into()),
                submitted: true,
            }),
        )
        .unwrap();
    let fresh_owner = admit_person(svc, &tab, "FRESH_OWNER_UNBLOCKS");
    let server = crate::async_runtime::spawn(async move {
        let first = read_rpc(&mut peer).await;
        reply_ok(&mut peer, &first["id"], json!({ "idle": true })).await;
        (peer, first)
    });
    svc.wake_user_owner_on_state_change(&tab);
    let (mut peer, first) = crate::async_runtime::block_on(server).unwrap();
    crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);
    let text = first["params"]["text"].as_str().unwrap();
    assert_eq!(text.matches("FRESH_OWNER_UNBLOCKS").count(), 1);
    assert_eq!(text.matches("ENV_NEEDS_PROOF").count(), 1);
    assert!(text.find("ENV_NEEDS_PROOF").unwrap() < text.find("FRESH_OWNER_UNBLOCKS").unwrap());
    assert!(store.queued(&tab).unwrap().is_empty());
    for send in [&env.send_id, &fresh_owner.send_id] {
        assert!(svc
            .chat_send_ledger
            .user_payload_may_have_been_written(send));
    }
    assert!(store.stop_continuation(&tab).unwrap().is_none());
    assert_no_pending_rpc(&mut peer);
}

#[test]
fn retryable_or_foreign_turn_errors_do_not_clear_compaction_hold_while_matching_terminal_error_does(
) {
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

    // Start compaction attributed to `turn-compact`.
    subscriber::compaction::begin_compacting(svc, &session, ctx.epoch, Some("turn-compact".into()));
    let _queued = admit_person(svc, &tab, "WAIT_FOR_COMPACT");
    assert!(matches!(
        user_delivery_mod::drain(svc, &tab).unwrap(),
        UserDrain::Idle
    ));
    assert!(session.compaction.lock().is_compacting(ctx.epoch));

    // 1. Retryable error on the compacting turn MUST NOT clear the compaction hold.
    let retryable_err = ChatMsg {
        id: "err-retryable".into(),
        kind: "system".into(),
        content: "Temporary rate limit; retrying".into(),
        system_subtype: Some("api_error".into()),
        tool_flow_id: Some("turn-compact".into()),
        tool_input: Some(json!({ "retryable": true })),
        ..Default::default()
    };
    crate::async_runtime::block_on(subscriber::publish_events(
        svc,
        &session,
        ctx.epoch,
        vec![AgentRuntimeEvent::ChatItem {
            thread_id: "own-thread".into(),
            item: retryable_err,
        }],
        10,
    ))
    .unwrap();
    assert!(
        session.compaction.lock().is_compacting(ctx.epoch),
        "retryable error must not clear compaction hold"
    );

    // 2. Terminal error attributed to ANOTHER turn MUST NOT clear the compaction hold.
    let foreign_err = ChatMsg {
        id: "err-other-turn".into(),
        kind: "system".into(),
        content: "Unrelated earlier turn failed".into(),
        system_subtype: Some("api_error".into()),
        tool_flow_id: Some("turn-other".into()),
        tool_input: Some(json!({ "retryable": false })),
        ..Default::default()
    };
    crate::async_runtime::block_on(subscriber::publish_events(
        svc,
        &session,
        ctx.epoch,
        vec![AgentRuntimeEvent::ChatItem {
            thread_id: "own-thread".into(),
            item: foreign_err,
        }],
        11,
    ))
    .unwrap();
    assert!(
        session.compaction.lock().is_compacting(ctx.epoch),
        "error attributed to another turn must not clear compaction hold"
    );
    assert_no_pending_rpc(&mut peer);

    // 3. Terminal error attributed to `turn-compact` DOES clear the compaction hold and releases queue.
    let matching_err = ChatMsg {
        id: "err-compact-turn".into(),
        kind: "system".into(),
        content: "Compaction failed".into(),
        system_subtype: Some("api_error".into()),
        tool_flow_id: Some("turn-compact".into()),
        tool_input: Some(json!({ "retryable": false })),
        ..Default::default()
    };
    let server = crate::async_runtime::spawn(async move {
        let req = read_rpc(&mut peer).await;
        reply_ok(&mut peer, &req["id"], json!({ "idle": true })).await;
        (peer, req)
    });
    crate::async_runtime::block_on(subscriber::publish_events(
        svc,
        &session,
        ctx.epoch,
        vec![AgentRuntimeEvent::ChatItem {
            thread_id: "own-thread".into(),
            item: matching_err,
        }],
        12,
    ))
    .unwrap();
    let (mut peer, req) = crate::async_runtime::block_on(server).unwrap();
    assert!(!session.compaction.lock().is_compacting(ctx.epoch));
    assert_eq!(req["params"]["text"], "WAIT_FOR_COMPACT");
    crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);
    assert_no_pending_rpc(&mut peer);
}

#[test]
fn compaction_deadline_notice_states_waiting_for_running_turn_when_active_turn_still_holds_queue() {
    let caps = FixtureCapabilities {
        holds_busy_sends: true,
        tool_boundary: true,
        async_compaction: true,
        compact_method: Some("fixture/compact"),
        ..Default::default()
    };
    let (fixture, tab, peer, _cleanup) =
        runtime_fixture_with_capabilities(&boundary_source(caps), caps);
    let svc = &fixture.service;
    svc.bind_user_send_owner();
    let session = engine::for_tab(&tab).unwrap();
    let mut peer = BufReader::new(peer);
    let ctx = session.context.lock().clone();

    // Active turn is running (no open tool boundary) AND compaction runs inside it with a short deadline.
    crate::async_runtime::block_on(publish_working(svc, &session, "turn-still-running"));
    let mut dispatches = svc
        .pending_delivery_payloads
        .user_sends
        .tab(&tab)
        .dispatch_events
        .subscribe();
    let before_dispatch = *dispatches.borrow_and_update();
    subscriber::compaction::begin_compacting_with_deadline(
        svc,
        &session,
        ctx.epoch,
        Some("turn-still-running".into()),
        Duration::from_millis(30),
    );
    let _queued = admit_person(svc, &tab, "HELD_BY_RUNNING_TURN");
    assert!(matches!(
        user_delivery_mod::drain(svc, &tab).unwrap(),
        UserDrain::Idle
    ));

    // Wait via control_changes + dispatch_events (no sleeps) until the deadline clears compacting,
    // posts its notice, and wakes the user-send owner, then drain that owner before teardown.
    crate::async_runtime::block_on(async {
        let mut changes = session.control_changes.subscribe();
        tokio::time::timeout(Duration::from_secs(2), async {
            while session.compaction.lock().is_compacting(ctx.epoch)
                || !session
                    .cache
                    .lock()
                    .snapshot()
                    .iter()
                    .any(|row| row.id.contains("compaction-unknown-"))
            {
                changes.changed().await.unwrap();
            }
            while *dispatches.borrow_and_update() <= before_dispatch {
                dispatches.changed().await.unwrap();
            }
        })
        .await
        .expect("compaction deadline must expire promptly");
    });
    crate::service::parked_user_delivery::test_support::await_owner_idle(&fixture, &tab);

    // Queued message must STILL be held by the running turn (no RPC sent).
    assert_eq!(
        svc.pending_delivery_payloads
            .user_sends
            .queued(&tab)
            .unwrap()
            .len(),
        1
    );
    assert_no_pending_rpc(&mut peer);

    // Chat notice MUST NOT falsely claim queued messages were released; it must say they are still
    // waiting for the running turn and name Stop as the way out.
    let rows = session.cache.lock().snapshot();
    let notice = rows
        .iter()
        .find(|row| row.id.contains("compaction-unknown-"))
        .expect("deadline notice must be posted");
    assert!(
        !notice.content.contains("Queued messages were released"),
        "false release claim when active turn still holds queue: {}",
        notice.content
    );
    assert!(
        notice
            .content
            .contains("still waiting for the running turn")
            && notice.content.contains("Stop"),
        "notice must honestly state queue is waiting for running turn with Stop as way out: {}",
        notice.content
    );
}
